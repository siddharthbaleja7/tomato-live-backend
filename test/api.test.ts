import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.DATABASE_PATH = ":memory:";
process.env.EVAL_ENABLED = "true";
process.env.PAYMENT_WEBHOOK_SECRET = "whsec_aiopen_r2_test";
process.env.SUPPORT_LLM_PROVIDER = "rules";

const { app } = require("../src/app");
const { db } = require("../src/db");
const { dispatchReadyOrders, acceptOffer } = require("../src/dispatch");

let server: any;
let base: string;

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function sendPayment(
  orderId: string,
  id: string,
  amount: number,
  mutateSignature = false,
  timestampOffsetSeconds = 0,
) {
  const rawBody = JSON.stringify({ id, type: "payment.succeeded", data: { order_id: orderId, amount } });
  const timestamp = Math.floor(Date.now() / 1000) + timestampOffsetSeconds;
  const digest = crypto.createHmac("sha256", process.env.PAYMENT_WEBHOOK_SECRET!)
    .update(`${timestamp}.${rawBody}`).digest("hex");
  const response = await fetch(`${base}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature": `t=${timestamp},v1=${mutateSignature ? "0".repeat(64) : digest}`,
    },
    body: rawBody,
  });
  return { status: response.status, body: await response.json() };
}

test("payments, idempotency ownership, and legal order transitions", async () => {
  const actors = await request("POST", "/api/eval/actors", {
    riders: 2, restaurants: 1, customers: 2, near: { lat: 28.6, lng: 77.2 }, rider_capacity: 2,
  });
  assert.equal(actors.status, 200);
  const [customer, otherCustomer] = actors.body.customers;
  const restaurant = actors.body.restaurants[0];
  const key = `customer-key-${Date.now()}`;
  const customerHeaders = { Authorization: `Bearer ${customer.token}`, "Idempotency-Key": key };

  const first = await request("POST", "/api/orders", { restaurant_id: restaurant.id, total: 450 }, customerHeaders);
  assert.equal(first.status, 201);
  const retry = await request("POST", "/api/orders", { restaurant_id: restaurant.id, total: 999 }, customerHeaders);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.id, first.body.id);
  const separate = await request("POST", "/api/orders", { restaurant_id: restaurant.id, total: 450 }, {
    Authorization: `Bearer ${otherCustomer.token}`,
    "Idempotency-Key": key,
  });
  assert.equal(separate.status, 201);
  assert.notEqual(separate.body.id, first.body.id);

  const forbidden = await request("GET", `/api/orders/${first.body.id}`, undefined, {
    Authorization: `Bearer ${otherCustomer.token}`,
  });
  assert.equal(forbidden.status, 403);
  const illegal = await request("POST", `/api/orders/${first.body.id}/status`, { status: "DELIVERED" }, customerHeaders);
  assert.equal(illegal.status, 409);
  const malformedResponse = await fetch(`${base}/api/orders`, {
    method: "POST",
    headers: { authorization: `Bearer ${customer.token}`, "content-type": "application/json" },
    body: "{invalid-json",
  });
  const malformedBody = await malformedResponse.json();
  assert.equal(malformedResponse.status, 400);
  assert.equal(malformedBody.error.code, "INVALID_JSON");

  assert.equal((await sendPayment(first.body.id, `bad-${Date.now()}`, 1, true)).status, 401);
  assert.equal((await sendPayment(first.body.id, `stale-${Date.now()}`, 450, false, -301)).status, 401);
  assert.equal((await sendPayment(`missing-${Date.now()}`, `unknown-${Date.now()}`, 450)).status, 404);
  assert.equal((await sendPayment(first.body.id, `mismatch-${Date.now()}`, 1)).status, 400);
  const eventId = `payment-${Date.now()}`;
  assert.equal((await sendPayment(first.body.id, eventId, 450)).status, 200);
  assert.equal((await sendPayment(first.body.id, eventId, 450)).status, 409);

  const restaurantHeaders = { Authorization: `Bearer ${restaurant.token}` };
  assert.equal((await request("POST", `/api/orders/${first.body.id}/status`, { status: "ACCEPTED" }, restaurantHeaders)).status, 200);
  assert.equal((await request("POST", `/api/orders/${first.body.id}/status`, { status: "READY" }, restaurantHeaders)).status, 200);
  assert.equal((await request("POST", `/api/orders/${first.body.id}/status`, { status: "CANCELLED" }, customerHeaders)).status, 200);
});

test("dispatch offers one rider at a time, rejects expired accepts, and emits live location events", async () => {
  const actors = await request("POST", "/api/eval/actors", {
    riders: 2, restaurants: 1, customers: 1, near: { lat: 28.6, lng: 77.2 }, rider_capacity: 1,
  });
  const customer = actors.body.customers[0];
  const restaurant = actors.body.restaurants[0];
  const [firstRider, secondRider] = actors.body.riders;
  const key = `dispatch-key-${Date.now()}`;
  const order = await request("POST", "/api/orders", {
    restaurant_id: restaurant.id, total: 525,
    pickup_lat: 28.6, pickup_lng: 77.2, dropoff_lat: 28.61, dropoff_lng: 77.21,
  }, { Authorization: `Bearer ${customer.token}`, "Idempotency-Key": key });
  assert.equal((await sendPayment(order.body.id, `dispatch-payment-${Date.now()}`, 525)).status, 200);
  const restaurantAuth = { Authorization: `Bearer ${restaurant.token}` };
  assert.equal((await request("POST", `/api/orders/${order.body.id}/status`, { status: "ACCEPTED" }, restaurantAuth)).status, 200);
  assert.equal((await request("POST", `/api/orders/${order.body.id}/status`, { status: "READY" }, restaurantAuth)).status, 200);

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ?").get(order.body.id).count, 0);
  dispatchReadyOrders();
  const firstOffers = await request("GET", `/api/riders/${firstRider.id}/offers`, undefined, {
    Authorization: `Bearer ${firstRider.token}`,
  });
  const secondOffers = await request("GET", `/api/riders/${secondRider.id}/offers`, undefined, {
    Authorization: `Bearer ${secondRider.token}`,
  });
  const offered = firstOffers.body.offers.length ? firstRider : secondRider;
  const waiting = offered.id === firstRider.id ? secondRider : firstRider;
  const offer = (offered.id === firstRider.id ? firstOffers : secondOffers).body.offers[0];
  assert.ok(offer);
  assert.equal((offered.id === firstRider.id ? secondOffers : firstOffers).body.offers.length, 0);

  db.prepare("UPDATE offers SET expires_at = ? WHERE id = ?").run(Date.now() - 1, offer.offer_id);
  db.prepare("UPDATE offers SET status = 'EXPIRED' WHERE id = ?").run(offer.offer_id);
  db.prepare("UPDATE dispatch_jobs SET available_at = ? WHERE order_id = ?").run(Date.now() - 1, order.body.id);
  dispatchReadyOrders();
  assert.equal(acceptOffer(offer.offer_id, offered.id).status, 409);

  const nextOffers = await request("GET", `/api/riders/${waiting.id}/offers`, undefined, {
    Authorization: `Bearer ${waiting.token}`,
  });
  assert.equal(nextOffers.body.offers.length, 1);
  const nextOfferId = nextOffers.body.offers[0].offer_id;
  const competingOfferId = offer.offer_id;
  db.prepare("UPDATE offers SET status = 'PENDING', expires_at = ?, created_at = ? WHERE id = ?")
    .run(Date.now() + 30_000, Date.now(), competingOfferId);
  const accepts = await Promise.all([
    request("POST", `/api/riders/${waiting.id}/offers/${nextOfferId}/accept`, {}, {
      Authorization: `Bearer ${waiting.token}`,
    }),
    request("POST", `/api/riders/${offered.id}/offers/${competingOfferId}/accept`, {}, {
      Authorization: `Bearer ${offered.token}`,
    }),
  ]);
  assert.deepEqual(accepts.map((result) => result.status).sort(), [200, 409]);
  const assignedRiderId = db.prepare("SELECT assigned_rider_id FROM orders WHERE id = ?")
    .get(order.body.id).assigned_rider_id;
  assert.ok([waiting.id, offered.id].includes(assignedRiderId));
  assert.equal(db.prepare("SELECT active_orders FROM actors WHERE id = ?").get(assignedRiderId).active_orders, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ? AND status = 'ACCEPTED'")
    .get(order.body.id).count, 1);
  const winningRider = assignedRiderId === waiting.id ? waiting : offered;
  const capacityLimitedRider = assignedRiderId === waiting.id ? offered : waiting;

  const queuedOrders = [];
  for (let index = 0; index < 2; index++) {
    const queued = await request("POST", "/api/orders", {
      restaurant_id: restaurant.id, total: 600 + index,
      pickup_lat: 28.6, pickup_lng: 77.2, dropoff_lat: 28.61, dropoff_lng: 77.21,
    }, {
      Authorization: `Bearer ${customer.token}`,
      "Idempotency-Key": `capacity-${Date.now()}-${index}`,
    });
    queuedOrders.push(queued.body);
    assert.equal((await sendPayment(queued.body.id, `capacity-payment-${Date.now()}-${index}`, 600 + index)).status, 200);
    assert.equal((await request("POST", `/api/orders/${queued.body.id}/status`, { status: "ACCEPTED" }, restaurantAuth)).status, 200);
    assert.equal((await request("POST", `/api/orders/${queued.body.id}/status`, { status: "READY" }, restaurantAuth)).status, 200);
  }
  dispatchReadyOrders();
  const capacityOffers = await request("GET", `/api/riders/${capacityLimitedRider.id}/offers`, undefined, {
    Authorization: `Bearer ${capacityLimitedRider.token}`,
  });
  const competingCapacityOffers = capacityOffers.body.offers.filter((candidate: any) =>
    queuedOrders.some((queued: any) => queued.id === candidate.order_id));
  assert.equal(competingCapacityOffers.length, 2);
  const capacityRaces = await Promise.all(competingCapacityOffers.map((candidate: any) =>
    request("POST", `/api/riders/${capacityLimitedRider.id}/offers/${candidate.offer_id}/accept`, {}, {
      Authorization: `Bearer ${capacityLimitedRider.token}`,
    })));
  assert.deepEqual(capacityRaces.map((result) => result.status).sort(), [200, 409]);
  assert.equal(db.prepare("SELECT active_orders FROM actors WHERE id = ?")
    .get(capacityLimitedRider.id).active_orders, 1);
  const acceptedCapacityOrder = queuedOrders.find((queued: any) =>
    db.prepare("SELECT assigned_rider_id FROM orders WHERE id = ?").get(queued.id).assigned_rider_id === capacityLimitedRider.id);
  assert.ok(acceptedCapacityOrder);
  assert.equal((await request("POST", `/api/orders/${acceptedCapacityOrder.id}/status`, { status: "PICKED_UP" }, {
    Authorization: `Bearer ${capacityLimitedRider.token}`,
  })).status, 200);
  assert.equal((await request("POST", `/api/orders/${acceptedCapacityOrder.id}/status`, { status: "DELIVERED" }, {
    Authorization: `Bearer ${capacityLimitedRider.token}`,
  })).status, 200);

  db.prepare("UPDATE rider_locations SET updated_at = ? WHERE rider_id != ?")
    .run(Date.now() - 61_000, winningRider.id);
  const offlineOrder = await request("POST", "/api/orders", {
    restaurant_id: restaurant.id, total: 700,
    pickup_lat: 28.6, pickup_lng: 77.2, dropoff_lat: 28.61, dropoff_lng: 77.21,
  }, {
    Authorization: `Bearer ${customer.token}`,
    "Idempotency-Key": `offline-${Date.now()}`,
  });
  assert.equal((await sendPayment(offlineOrder.body.id, `offline-payment-${Date.now()}`, 700)).status, 200);
  await request("POST", `/api/orders/${offlineOrder.body.id}/status`, { status: "ACCEPTED" }, restaurantAuth);
  await request("POST", `/api/orders/${offlineOrder.body.id}/status`, { status: "READY" }, restaurantAuth);
  dispatchReadyOrders();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM offers WHERE order_id = ?")
    .get(offlineOrder.body.id).count, 0);

  const controller = new AbortController();
  const tracking = await fetch(`${base}/api/orders/${order.body.id}/track`, {
    headers: { Authorization: `Bearer ${customer.token}` },
    signal: controller.signal,
  });
  assert.equal(tracking.status, 200);
  const reader = tracking.body!.getReader();
  const initial = await reader.read();
  assert.match(new TextDecoder().decode(initial.value), /"type":"snapshot"/);
  const locationResponse = await request("POST", `/api/riders/${winningRider.id}/location`, { lat: 28.605, lng: 77.205 }, {
    Authorization: `Bearer ${winningRider.token}`,
  });
  assert.equal(locationResponse.status, 200);
  const liveUpdate = await reader.read();
  assert.match(new TextDecoder().decode(liveUpdate.value), /"type":"rider_location"/);
  controller.abort();

  const support = await request("POST", "/api/support/ask", {
    order_id: order.body.id,
    question: "where is my order?",
  }, { Authorization: `Bearer ${customer.token}` });
  assert.equal(support.status, 200);
  assert.ok(support.body.tool_calls.includes("get_order"));
  assert.ok(support.body.tool_calls.includes("get_rider_location"));
  assert.match(support.body.answer, /28\.605/);

  db.prepare("UPDATE orders SET created_at = ?, updated_at = ? WHERE id = ?")
    .run(Date.now() - 3_600_000, Date.now() - 600_000, order.body.id);
  const lateAnswer = await request("POST", "/api/support/ask", {
    order_id: order.body.id,
    question: "why is it late?",
  }, { Authorization: `Bearer ${customer.token}` });
  assert.match(lateAnswer.body.answer, /rider_arrival_pending/);
  assert.ok(lateAnswer.body.tool_calls.includes("classify_delay"));
  assert.equal(lateAnswer.body.order_status, "READY");
  const classification = await request("POST", "/api/support/classify-delay", {
    order_id: order.body.id,
  }, { Authorization: `Bearer ${restaurant.token}` });
  assert.equal(classification.status, 200);
  assert.equal(classification.body.reason, "rider_arrival_pending");
  assert.equal(classification.body.delayed, true);

  const originalFetch = globalThis.fetch;
  const originalProvider = process.env.SUPPORT_LLM_PROVIDER;
  const originalOllamaUrl = process.env.OLLAMA_BASE_URL;
  let modelRequestCount = 0;
  process.env.SUPPORT_LLM_PROVIDER = "ollama";
  process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "http://127.0.0.1:11434/api/chat") {
      modelRequestCount++;
      const message = modelRequestCount === 1
        ? {
          role: "assistant",
          content: "",
          tool_calls: [
            { function: { name: "get_order", arguments: {} } },
            { function: { name: "get_rider_location", arguments: {} } },
          ],
        }
        : { role: "assistant", content: "Your order is READY at the last saved rider location." };
      return new Response(JSON.stringify({ message }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const llmAnswer = await request("POST", "/api/support/ask", {
      order_id: order.body.id,
      question: "where is my order?",
    }, { Authorization: `Bearer ${customer.token}` });
    assert.equal(llmAnswer.status, 200);
    assert.equal(llmAnswer.body.order_status, "READY");
    assert.equal(modelRequestCount, 2);
    assert.ok(llmAnswer.body.tool_calls.includes("get_rider_location"));
  } finally {
    globalThis.fetch = originalFetch;
    if (originalProvider === undefined) delete process.env.SUPPORT_LLM_PROVIDER;
    else process.env.SUPPORT_LLM_PROVIDER = originalProvider;
    if (originalOllamaUrl === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = originalOllamaUrl;
  }

  const docs = await request("GET", "/openapi.json");
  assert.equal(docs.status, 200);
  for (const route of [
    "/api/orders",
    "/api/orders/{id}/status",
    "/api/riders/{id}/location",
    "/api/riders/{id}/offers/{offerId}/accept",
    "/api/orders/{id}/track",
    "/api/payments/webhook",
    "/api/support/classify-delay",
  ]) assert.ok(docs.body.paths[route], `OpenAPI path missing: ${route}`);
});
