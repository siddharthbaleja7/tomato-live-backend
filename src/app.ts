import "./env";
import express, { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { randomUUID } from "crypto";
import { db } from "./db";
import { acceptOffer, enqueueDispatch, getETA, locationCell } from "./dispatch";
import { answerWithLocalLlm, LocalLlmError } from "./local-llm";

if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET must be set in production");
}
if (process.env.NODE_ENV === "production" && !process.env.PAYMENT_WEBHOOK_SECRET) {
  throw new Error("PAYMENT_WEBHOOK_SECRET must be set in production");
}
export const JWT_SECRET = process.env.JWT_SECRET || "tomato-dev-secret";
export const subscribers = new Map<string, Set<Response>>();

declare global {
  namespace Express {
    interface Request {
      auth?: { id: string; role: string };
      rawBody?: Buffer;
    }
  }
}

type Actor = { id: string; role: string; capacity: number };

export function issueToken(actor: Actor) {
  return jwt.sign({ id: actor.id, role: actor.role }, JWT_SECRET, { expiresIn: "30d" });
}

export const app = express();

function sendError(res: Response, status: number, code: string, message: string, details?: unknown) {
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}

function auth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return sendError(res, 401, "UNAUTHORIZED", "Bearer token required");
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET) as { id: string; role: string };
    req.auth = { id: payload.id, role: payload.role };
    next();
  } catch {
    sendError(res, 401, "UNAUTHORIZED", "Invalid or expired token");
  }
}

function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction) =>
    req.auth && roles.includes(req.auth.role)
      ? next()
      : sendError(res, 403, "FORBIDDEN", "Role is not allowed to perform this action");
}

function publish(orderId: string, payload: unknown) {
  const listeners = subscribers.get(orderId);
  if (!listeners) return;
  for (const res of listeners) {
    if (res.destroyed || res.writableEnded) {
      listeners.delete(res);
      continue;
    }
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
  if (listeners.size === 0) subscribers.delete(orderId);
}

function canAccessOrder(authenticated: NonNullable<Request["auth"]>, order: any) {
  return authenticated.role === "admin" ||
    (authenticated.role === "customer" && authenticated.id === order.customer_id) ||
    (authenticated.role === "restaurant" && authenticated.id === order.restaurant_id) ||
    (authenticated.role === "rider" && authenticated.id === order.assigned_rider_id);
}

// Raw-body signature verification must happen before express.json() for this route.
app.post("/api/payments/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
  const raw = req.body as Buffer;
  const secret = process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test";
  const header = String(req.headers["x-signature"] || "");
  const parts = Object.fromEntries(header.split(",").map((part) => part.trim().split("=", 2)));
  const timestamp = Number(parts.t);
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${raw.toString("utf8")}`).digest("hex");

  if (!header || !timestamp || !parts.v1) return sendError(res, 401, "INVALID_SIGNATURE", "Missing signature");
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return sendError(res, 401, "STALE_SIGNATURE", "Webhook timestamp is outside tolerance");
  const provided = /^[0-9a-fA-F]{64}$/.test(parts.v1) ? Buffer.from(parts.v1, "hex") : Buffer.alloc(32);
  const valid = crypto.timingSafeEqual(Buffer.from(expected, "hex"), provided);
  if (!valid) return sendError(res, 401, "INVALID_SIGNATURE", "Webhook signature does not match");

  let event: any;
  try { event = JSON.parse(raw.toString("utf8")); } catch { return sendError(res, 400, "INVALID_BODY", "Invalid JSON"); }
  if (!event || typeof event !== "object" || event.type !== "payment.succeeded" ||
      typeof event.id !== "string" || !event.data || typeof event.data.order_id !== "string") {
    return sendError(res, 400, "INVALID_EVENT", "Unsupported or incomplete payment event");
  }
  if (typeof event.data.amount !== "number" || !Number.isFinite(event.data.amount)) {
    return sendError(res, 400, "INVALID_EVENT", "Event id, order_id, and numeric amount are required");
  }
  const transaction = db.transaction(() => {
    if (db.prepare("SELECT event_id FROM payment_events WHERE event_id = ?").get(event.id)) {
      return { kind: "error" as const, error: "WEBHOOK_REPLAYED", status: 409, message: "Payment event was already processed" };
    }
    const order = db.prepare("SELECT id, total FROM orders WHERE id = ?")
      .get(event.data.order_id) as { id: string; total: number } | undefined;
    if (!order) {
      return { kind: "error" as const, error: "ORDER_NOT_FOUND", status: 404, message: "Payment references an unknown order" };
    }
    if (event.data.amount !== Number(order.total)) {
      return { kind: "error" as const, error: "PAYMENT_AMOUNT_MISMATCH", status: 400, message: "Payment amount does not match the order total" };
    }
    db.prepare("INSERT INTO payment_events (event_id, processed_at) VALUES (?, ?)").run(event.id, Date.now());
    db.prepare("UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = ? WHERE id = ?")
      .run(Date.now(), order.id);
    return { kind: "success" as const, order_id: order.id };
  });
  const result = transaction.immediate();
  if (result.kind === "error") return sendError(res, result.status, result.error, result.message);
  publish(event.data.order_id, { type: "payment", status: "SUCCEEDED", order_id: event.data.order_id });
  res.status(200).json({ received: true });
});

app.use(express.json({ limit: "1mb" }));

const requestWindows = new Map<string, { startedAt: number; count: number }>();
app.use((req, res, next) => {
  if (!req.path.startsWith("/api/")) return next();
  const now = Date.now();
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/, "");
  const key = bearer ? `token:${bearer}` : `ip:${req.ip}`;
  let window = requestWindows.get(key);
  if (!window || now - window.startedAt >= 60_000) {
    window = { startedAt: now, count: 0 };
    requestWindows.set(key, window);
  }
  const limit = 3_000;
  if (window.count >= limit) {
    res.setHeader("Retry-After", String(Math.ceil((60_000 - (now - window.startedAt)) / 1000)));
    return sendError(res, 429, "RATE_LIMITED", "Request limit exceeded; retry after the current minute");
  }
  window.count++;
  if (requestWindows.size > 10_000) {
    for (const [entryKey, entry] of requestWindows) {
      if (now - entry.startedAt >= 60_000) requestWindows.delete(entryKey);
    }
  }
  next();
});

app.get("/", (req, res) => {
  if (req.accepts("html")) return res.redirect("/docs");
  res.json({ ok: true, service: "Tomato Live API", docs: "/docs", openapi: "/openapi.json", health: "/health" });
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/eval/actors", (req, res) => {
  if (process.env.EVAL_ENABLED !== "true") return sendError(res, 404, "NOT_FOUND", "Evaluation hooks are disabled");
  const { riders = 0, restaurants = 0, customers = 0, near, rider_capacity = 2 } = req.body || {};
  if (![riders, restaurants, customers, rider_capacity].every((n) => Number.isInteger(n) && n >= 0)) {
    return sendError(res, 400, "VALIDATION_ERROR", "Actor counts and capacity must be non-negative integers");
  }
  if (riders + restaurants + customers > 2000 || rider_capacity > 100) {
    return sendError(res, 400, "VALIDATION_ERROR", "Actor count or rider capacity exceeds the supported limit");
  }
  if (near != null && (!Number.isFinite(Number(near.lat)) || Number(near.lat) < -90 || Number(near.lat) > 90 ||
      !Number.isFinite(Number(near.lng)) || Number(near.lng) < -180 || Number(near.lng) > 180)) {
    return sendError(res, 400, "VALIDATION_ERROR", "near must contain valid latitude and longitude coordinates");
  }
  const make = (role: string, count: number) => Array.from({ length: count }, () => {
    const id = `${role}-${randomUUID().slice(0, 8)}`;
    const capacity = role === "rider" ? rider_capacity : 0;
    db.prepare("INSERT OR REPLACE INTO actors (id, role, capacity, active_orders) VALUES (?, ?, ?, 0)")
      .run(id, role, capacity);
    const token = issueToken({ id, role, capacity });
    if (role === "rider" && near?.lat != null && near?.lng != null) {
      const lat = Number(near.lat), lng = Number(near.lng);
      const cell = locationCell(lat, lng);
      db.prepare(`INSERT OR REPLACE INTO rider_locations (rider_id, lat, lng, lat_cell, lng_cell, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)`).run(id, lat, lng, cell.latCell, cell.lngCell, Date.now());
    }
    return { id, token, ...(role === "rider" ? { capacity } : {}) };
  });
  res.status(200).json({
    riders: make("rider", riders),
    restaurants: make("restaurant", restaurants),
    customers: make("customer", customers),
  });
});

app.post("/api/orders", auth, requireRole("customer", "admin"), (req, res) => {
  const key = req.headers["idempotency-key"];
  if (typeof key !== "string" || !key.trim()) return sendError(res, 400, "VALIDATION_ERROR", "Idempotency-Key header is required");
  const existing = db.prepare("SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?")
    .get(req.auth!.id, key.trim()) as any;
  if (existing) return res.status(existing ? 200 : 201).json(existing);

  const total = Number(req.body?.total);
  const restaurantId = req.body?.restaurant_id;
  if (!Number.isFinite(total) || total < 0) return sendError(res, 400, "VALIDATION_ERROR", "total must be a non-negative number");
  if (!restaurantId || typeof restaurantId !== "string") return sendError(res, 400, "VALIDATION_ERROR", "restaurant_id is required");
  if (!db.prepare("SELECT id FROM actors WHERE id = ? AND role = 'restaurant'").get(restaurantId)) {
    return sendError(res, 404, "NOT_FOUND", "Restaurant not found");
  }
  const id = randomUUID();
  const now = Date.now();
  const customerId = req.auth!.role === "admin" && req.body?.customer_id ? req.body.customer_id : req.auth!.id;
  const coordinates = [
    req.body?.pickup_lat, req.body?.pickup_lng,
    req.body?.dropoff_lat ?? req.body?.delivery_lat,
    req.body?.dropoff_lng ?? req.body?.delivery_lng,
  ];
  if (coordinates.some((value, index) => {
    if (value == null) return false;
    const number = Number(value);
    const max = index % 2 === 0 ? 90 : 180;
    return !Number.isFinite(number) || Math.abs(number) > max;
  })) return sendError(res, 400, "VALIDATION_ERROR", "Order coordinates must be valid latitude/longitude values");
  const [pickupLat, pickupLng, dropoffLat, dropoffLng] = coordinates.map((value) =>
    value == null ? null : Number(value));
  const createOrder = db.transaction(() => {
    const duplicate = db.prepare("SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?")
      .get(customerId, key.trim());
    if (duplicate) return { order: duplicate, created: false };
    db.prepare(`INSERT INTO orders
      (id, customer_id, restaurant_id, status, payment_status, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, customerId, restaurantId, total, pickupLat, pickupLng, dropoffLat, dropoffLng, key.trim(), now, now);
    return { order: db.prepare("SELECT * FROM orders WHERE id = ?").get(id), created: true };
  });
  const result = createOrder.immediate();
  res.status(result.created ? 201 : 200).json(result.order);
});

app.post("/api/orders/:id/status", auth, (req, res) => {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id) as any;
  if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found");
  const next = String(req.body?.status || "").toUpperCase();
  const role = req.auth!.role;
  if (role === "restaurant" && req.auth!.id !== order.restaurant_id) return sendError(res, 403, "FORBIDDEN", "This restaurant does not own the order");
  if (role === "customer" && req.auth!.id !== order.customer_id) return sendError(res, 403, "FORBIDDEN", "This customer does not own the order");
  if (["ACCEPTED", "READY"].includes(next) && role !== "restaurant" && role !== "admin") {
    return sendError(res, 403, "FORBIDDEN", "Only the restaurant or admin can accept or mark an order ready");
  }

  const legal: Record<string, string[]> = {
    PLACED: ["ACCEPTED", "CANCELLED"],
    ACCEPTED: ["READY", "CANCELLED"],
    READY: ["PICKED_UP", "CANCELLED"],
    PICKED_UP: ["DELIVERED"],
  };
  if (next === "CANCELLED") {
    const canCancel = role === "admin" ||
      (role === "customer" && ["PLACED", "ACCEPTED", "READY"].includes(order.status)) ||
      (role === "restaurant" && ["PLACED", "ACCEPTED"].includes(order.status));
    if (!canCancel) return sendError(res, 409, "ILLEGAL_TRANSITION", `Cannot cancel order from ${order.status}`);
  } else if (!legal[order.status]?.includes(next)) {
    return sendError(res, 409, "ILLEGAL_TRANSITION", `Transition ${order.status} -> ${next} is not allowed`);
  }
  if (["ACCEPTED", "READY"].includes(next) && order.payment_status !== "SUCCEEDED") {
    return sendError(res, 402, "PAYMENT_REQUIRED", "Payment must succeed before the order is accepted");
  }
  if (next === "PICKED_UP" && role !== "rider") return sendError(res, 403, "FORBIDDEN", "Only a rider can mark an order picked up");
  if (next === "DELIVERED" && role !== "rider") return sendError(res, 403, "FORBIDDEN", "Only a rider can mark an order delivered");
  if (["PICKED_UP", "DELIVERED"].includes(next) && order.assigned_rider_id !== req.auth!.id) {
    return sendError(res, 403, "FORBIDDEN", "Only the assigned rider can update this order");
  }

  const update = db.transaction(() => {
    const current = db.prepare("SELECT status, payment_status, assigned_rider_id FROM orders WHERE id = ?")
      .get(order.id) as any;
    if (!current || current.status !== order.status) return false;
    if (["ACCEPTED", "READY"].includes(next) && current.payment_status !== "SUCCEEDED") return false;
    const changed = db.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?")
      .run(next, Date.now(), order.id, current.status);
    if (changed.changes !== 1) return false;
    if (["DELIVERED", "CANCELLED"].includes(next) && current.assigned_rider_id) {
      db.prepare("UPDATE actors SET active_orders = MAX(active_orders - 1, 0) WHERE id = ?")
        .run(current.assigned_rider_id);
    }
    if (next === "CANCELLED") {
      db.prepare("UPDATE offers SET status = 'REJECTED' WHERE order_id = ? AND status = 'PENDING'").run(order.id);
      db.prepare("UPDATE dispatch_jobs SET status = 'DONE' WHERE order_id = ?").run(order.id);
    }
    if (next === "READY") enqueueDispatch(order.id);
    return true;
  });
  if (!update.immediate()) return sendError(res, 409, "CONCURRENT_UPDATE", "Order changed while processing; retry");
  publish(order.id, { type: "status", status: next, order_id: order.id, eta_seconds: getETA(order.id) });
  res.json(db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id));
});

app.post("/api/riders/:id/location", auth, requireRole("rider", "admin"), (req, res) => {
  const riderId = String(req.params.id);
  if (req.auth!.role !== "admin" && req.auth!.id !== riderId) return sendError(res, 403, "FORBIDDEN", "Cannot update another rider");
  if (!db.prepare("SELECT id FROM actors WHERE id = ? AND role = 'rider'").get(riderId)) {
    return sendError(res, 404, "RIDER_NOT_FOUND", "Rider not found");
  }
  const lat = req.body?.lat, lng = req.body?.lng;
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return sendError(res, 400, "VALIDATION_ERROR", "lat and lng must be valid coordinates");
  }
  const cell = locationCell(lat, lng);
  const updatedAt = Date.now();
  db.prepare(`INSERT INTO rider_locations (rider_id, lat, lng, lat_cell, lng_cell, updated_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat, lng=excluded.lng,
                lat_cell=excluded.lat_cell, lng_cell=excluded.lng_cell, updated_at=excluded.updated_at`)
    .run(riderId, lat, lng, cell.latCell, cell.lngCell, updatedAt);
  const assignedOrders = db.prepare(`SELECT id FROM orders WHERE assigned_rider_id = ?
    AND status IN ('READY','PICKED_UP')`).all(riderId) as Array<{ id: string }>;
  for (const order of assignedOrders) {
    publish(order.id, {
      type: "rider_location",
      order_id: order.id,
      rider_id: riderId,
      lat,
      lng,
      updated_at: updatedAt,
      eta_seconds: getETA(order.id),
    });
  }
  res.status(200).json({ ok: true });
});

app.get("/api/riders/:id/offers", auth, (req, res) => {
  if (req.auth!.role !== "admin" && req.auth!.id !== req.params.id) return sendError(res, 403, "FORBIDDEN", "Cannot view another rider's offers");
  const offers = db.prepare(`SELECT id AS offer_id, order_id FROM offers
                             WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`)
    .all(req.params.id, Date.now());
  res.json({ offers });
});

app.post("/api/riders/:id/offers/:offerId/accept", auth, requireRole("rider", "admin"), (req, res) => {
  const riderId = String(req.params.id);
  const offerId = String(req.params.offerId);
  if (req.auth!.role !== "admin" && req.auth!.id !== riderId) return sendError(res, 403, "FORBIDDEN", "Cannot accept another rider's offer");
  const result = acceptOffer(offerId, riderId);
  if (result.error) return sendError(res, result.status, result.error, result.message);
  publish(result.order_id!, { type: "status", status: "ASSIGNED", rider_id: req.params.id, order_id: result.order_id, eta_seconds: getETA(result.order_id!) });
  res.json({ accepted: true, order_id: result.order_id });
});

app.get("/api/orders/:id", auth, (req, res) => {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id) as any;
  if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found");
  if (!canAccessOrder(req.auth!, order)) {
    return sendError(res, 403, "FORBIDDEN", "Not allowed to view this order");
  }
  res.json(order);
});

app.get("/api/orders/:id/track", auth, (req, res) => {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id) as any;
  if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found");
  if (!canAccessOrder(req.auth!, order)) return sendError(res, 403, "FORBIDDEN", "Not allowed to track this order");
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const set = subscribers.get(order.id) || new Set<Response>();
  set.add(res);
  subscribers.set(order.id, set);
  const location = order.assigned_rider_id
    ? db.prepare("SELECT lat, lng, updated_at FROM rider_locations WHERE rider_id = ?").get(order.assigned_rider_id)
    : null;
  res.write(`data: ${JSON.stringify({
    type: "snapshot",
    status: order.status,
    rider_id: order.assigned_rider_id,
    location,
    eta_seconds: getETA(order.id),
  })}\n\n`);
  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (set.size === 0) subscribers.delete(order.id);
  });
});

function getOrderTool(orderId: string) {
  return db.prepare("SELECT id, customer_id, restaurant_id, status, payment_status, created_at, updated_at, assigned_rider_id FROM orders WHERE id = ?")
    .get(orderId) as any;
}

function getRiderLocationTool(riderId: string) {
  return db.prepare("SELECT lat, lng, updated_at FROM rider_locations WHERE rider_id = ?")
    .get(riderId) as any;
}

function classifyDelay(order: any, now = Date.now()) {
  const ageMinutes = Math.max(0, Math.floor((now - order.created_at) / 60_000));
  const stageAgeMinutes = Math.max(0, Math.floor((now - order.updated_at) / 60_000));
  const result = (reason: string, threshold: number | null) => ({
    reason,
    delayed: threshold != null && stageAgeMinutes >= threshold,
    age_minutes: ageMinutes,
    stage_age_minutes: stageAgeMinutes,
    threshold_minutes: threshold,
  });
  if (order.status === "DELIVERED" || order.status === "CANCELLED") {
    return result("not_active", null);
  }
  if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
    return result("payment_pending", 10);
  }
  if (order.status === "PLACED") {
    return result("restaurant_confirmation_pending", 10);
  }
  if (order.status === "ACCEPTED") {
    return result("restaurant_preparation", 30);
  }
  if (order.status === "READY" && !order.assigned_rider_id) {
    return result("rider_dispatch_pending", 5);
  }
  if (order.status === "READY") {
    return result("rider_arrival_pending", 10);
  }
  if (order.status === "PICKED_UP") {
    return result("delivery_in_progress", 30);
  }
  return result("unknown", null);
}

app.post("/api/support/ask", auth, async (req, res) => {
  const text = String(req.body?.question || req.body?.message || "").toLowerCase();
  const orderId = String(req.body?.order_id || "");
  if (!orderId) return sendError(res, 400, "VALIDATION_ERROR", "order_id is required");
  const order = getOrderTool(orderId);
  if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found");
  if (!canAccessOrder(req.auth!, order)) return sendError(res, 403, "FORBIDDEN", "Not allowed to access this order");

  const provider = process.env.SUPPORT_LLM_PROVIDER || "rules";
  if (provider === "ollama") {
    const result = await answerWithLocalLlm(text, {
      get_order: () => ({
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        order_age_minutes: Math.max(0, Math.floor((Date.now() - order.created_at) / 60_000)),
      }),
      get_rider_location: () => {
        const location = order.assigned_rider_id ? getRiderLocationTool(order.assigned_rider_id) : null;
        if (!location) return { available: false, reason: "No assigned rider location is stored" };
        return { available: true, lat: location.lat, lng: location.lng, eta_seconds: getETA(order.id) };
      },
      classify_delay: () => classifyDelay(order),
    });
    return res.json({ answer: result.answer, tool_calls: result.tool_calls, order_status: order.status });
  }
  if (provider !== "rules") {
    return sendError(res, 500, "INVALID_SUPPORT_PROVIDER", "SUPPORT_LLM_PROVIDER must be 'rules' or 'ollama'");
  }

  const toolCalls = ["get_order"];
  let answer: string;
  if (text.includes("late") || text.includes("delay")) {
    const classification = classifyDelay(order);
    toolCalls.push("classify_delay");
    answer = classification.delayed
      ? `Order ${order.id} is ${order.status}. The recorded delay category is ${classification.reason}; the order is ${classification.age_minutes} minutes old.`
      : `Order ${order.id} is ${order.status}. The available order data does not show it exceeding the delay threshold.`;
  } else if (text.includes("where")) {
    const location = order.assigned_rider_id ? getRiderLocationTool(order.assigned_rider_id) : null;
    toolCalls.push("get_rider_location");
    answer = location
      ? `Order ${order.id} is ${order.status}. Its rider's last recorded location is latitude ${location.lat}, longitude ${location.lng}. ETA: ${getETA(order.id)} seconds.`
      : `Order ${order.id} is ${order.status}. No rider location is available.`;
  } else {
    answer = `Order ${order.id} status is ${order.status}.`;
  }
  res.json({ answer, tool_calls: toolCalls, order_status: order.status });
});

app.post("/api/support/classify-delay", auth, requireRole("admin", "restaurant"), (req, res) => {
  const orderId = String(req.body?.order_id || "");
  if (!orderId) return sendError(res, 400, "VALIDATION_ERROR", "order_id is required");
  const order = getOrderTool(orderId);
  if (!order) return sendError(res, 404, "NOT_FOUND", "Order not found");
  if (req.auth!.role === "restaurant" && req.auth!.id !== order.restaurant_id) {
    return sendError(res, 403, "FORBIDDEN", "This restaurant does not own the order");
  }
  res.json({ order_id: orderId, status: order.status, ...classifyDelay(order) });
});

app.get("/openapi.json", (_req, res) => {
  res.json({
    openapi: "3.0.3",
    info: { title: "Tomato Live API", version: "1.0.0" },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
      },
      schemas: {
        OrderCreate: {
          type: "object",
          required: ["restaurant_id", "total"],
          properties: {
            restaurant_id: { type: "string" },
            total: { type: "number", minimum: 0 },
            pickup_lat: { type: "number", minimum: -90, maximum: 90 },
            pickup_lng: { type: "number", minimum: -180, maximum: 180 },
            dropoff_lat: { type: "number", minimum: -90, maximum: 90 },
            dropoff_lng: { type: "number", minimum: -180, maximum: 180 }
          }
        },
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string" }, message: { type: "string" } }
            }
          }
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/api/eval/actors": {
        post: {
          summary: "Create test actors (requires EVAL_ENABLED=true)",
          security: [],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } }
          },
          responses: { "200": { description: "Actors and role-specific tokens" }, "404": { description: "Evaluation hook disabled" } }
        }
      },
      "/api/orders": {
        post: {
          summary: "Create an idempotent order",
          parameters: [{ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/OrderCreate" } } }
          },
          responses: { "201": { description: "Created" }, "200": { description: "Idempotent replay" }, "400": { description: "Validation error" } }
        }
      },
      "/api/orders/{id}/status": {
        post: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["status"], properties: { status: { type: "string" } } } } }
          },
          responses: { "200": { description: "Updated" }, "409": { description: "Illegal or concurrent transition" } }
        }
      },
      "/api/riders/{id}/location": {
        post: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", required: ["lat", "lng"], properties: {
              lat: { type: "number", minimum: -90, maximum: 90 }, lng: { type: "number", minimum: -180, maximum: 180 }
            } } } }
          },
          responses: { "200": { description: "Location stored and tracking listeners updated" }, "400": { description: "Invalid coordinates" } }
        }
      },
      "/api/riders/{id}/offers": {
        get: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Rider offers", content: { "application/json": { schema: { type: "object" } } } } }
        }
      },
      "/api/riders/{id}/offers/{offerId}/accept": {
        post: {
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "offerId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "Accepted" }, "409": { description: "Expired offer, capacity reached, or order unavailable" } }
        }
      },
      "/api/orders/{id}": {
        get: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Order" }, "403": { description: "Not authorized" } }
        }
      },
      "/api/orders/{id}/track": {
        get: {
          description: "Authorized Server-Sent Events stream of snapshots, status, rider location, and ETA updates",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "text/event-stream" }, "403": { description: "Not authorized" } }
        }
      },
      "/api/payments/webhook": {
        post: {
          security: [],
          summary: "Accept a timestamped HMAC-signed payment event",
          parameters: [{ name: "X-Signature", in: "header", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Payment event accepted" }, "409": { description: "Event replay" }, "401": { description: "Invalid signature" } }
        }
      },
      "/api/support/ask": {
        post: {
          summary: "Answer order tracking questions from stored order tools",
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object",
              required: ["order_id", "question"],
              properties: { order_id: { type: "string" }, question: { type: "string" } }
            } } }
          },
          responses: { "200": { description: "Grounded support answer" }, "403": { description: "Not authorized" } }
        }
      },
      "/api/support/classify-delay": {
        post: {
          summary: "Classify an order delay for operations",
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object",
              required: ["order_id"],
              properties: { order_id: { type: "string" } }
            } } }
          },
          responses: { "200": { description: "Operational delay classification" }, "403": { description: "Not authorized" } }
        }
      }
    }
  });
});

app.get("/docs", (_req, res) => {
  res.type("html").send(`<!doctype html><html><head><title>Tomato Live API</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist/swagger-ui.css"></head><body>
    <div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist/swagger-ui-bundle.js"></script>
    <script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui' })</script></body></html>`);
});

app.use((req, res) => sendError(res, 404, "NOT_FOUND", `Route ${req.method} ${req.path} not found`));

app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
  const status = Number(error?.status || error?.statusCode) || 500;
  const code = error instanceof LocalLlmError ? error.code :
    error?.type === "entity.parse.failed" ? "INVALID_JSON" :
    error?.type === "entity.too.large" ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR";
  if (status >= 500) console.error("Unhandled request error", error);
  const message = error instanceof LocalLlmError
    ? error.message
    : status >= 500 ? "Internal server error" : "Request could not be processed";
  sendError(res, status, code, message);
});
