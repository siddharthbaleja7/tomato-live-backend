import { randomUUID } from "crypto";
import { db } from "./db";

const OFFER_TTL_MS = 30_000;
const RADIUS_KM = 15;
const OFFLINE_MS = 60_000;
const CELL_DEGREES = 0.05;
const ROAD_DISTANCE_FACTOR = 1.25;
const ESTIMATED_SPEED_KMH = 25;

function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const toRad = (value: number) => value * Math.PI / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function getETA(orderId: string): number {
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as any;
  if (!order) return 0;
  if (!order.assigned_rider_id || order.dropoff_lat == null || order.dropoff_lng == null) {
    return order.status === "DELIVERED" ? 0 : 900;
  }
  const loc = db.prepare("SELECT lat, lng, updated_at FROM rider_locations WHERE rider_id = ?")
    .get(order.assigned_rider_id) as any;
  if (!loc || Date.now() - loc.updated_at > OFFLINE_MS) return 900;
  const km = distanceKm(loc.lat, loc.lng, order.dropoff_lat, order.dropoff_lng);
  return Math.max(60, Math.round(km * ROAD_DISTANCE_FACTOR / ESTIMATED_SPEED_KMH * 3600));
}

export function enqueueDispatch(orderId: string) {
  const now = Date.now();
  db.prepare(`INSERT INTO dispatch_jobs (order_id, status, available_at, created_at)
              VALUES (?, 'PENDING', ?, ?)
              ON CONFLICT(order_id) DO UPDATE SET status = 'PENDING', available_at = excluded.available_at`)
    .run(orderId, now, now);
}

function riderCandidates(order: any, now: number) {
  let rows: any[];
  if (order.pickup_lat == null || order.pickup_lng == null) {
    rows = db.prepare(`
      SELECT a.id, a.capacity, a.active_orders, l.lat, l.lng, l.updated_at
      FROM actors a JOIN rider_locations l ON l.rider_id = a.id
      WHERE a.role = 'rider' AND a.active_orders < a.capacity AND l.updated_at > ?
        AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.order_id = ? AND o.rider_id = a.id AND o.status IN ('PENDING','ACCEPTED'))
      ORDER BY l.updated_at DESC
    `).all(now - OFFLINE_MS, order.id) as any[];
  } else {
    const latPad = RADIUS_KM / 110.574;
    const cosLat = Math.max(0.01, Math.cos(order.pickup_lat * Math.PI / 180));
    const lngPad = RADIUS_KM / (111.320 * cosLat);
    const minLatCell = Math.floor((order.pickup_lat - latPad) / CELL_DEGREES);
    const maxLatCell = Math.floor((order.pickup_lat + latPad) / CELL_DEGREES);
    const minLngCell = Math.floor((order.pickup_lng - lngPad) / CELL_DEGREES);
    const maxLngCell = Math.floor((order.pickup_lng + lngPad) / CELL_DEGREES);
    rows = db.prepare(`
      SELECT a.id, a.capacity, a.active_orders, l.lat, l.lng, l.updated_at
      FROM actors a JOIN rider_locations l ON l.rider_id = a.id
      WHERE a.role = 'rider' AND a.active_orders < a.capacity AND l.updated_at > ?
        AND l.lat_cell BETWEEN ? AND ? AND l.lng_cell BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.order_id = ? AND o.rider_id = a.id AND o.status IN ('PENDING','ACCEPTED'))
      ORDER BY l.updated_at DESC
    `).all(now - OFFLINE_MS, minLatCell, maxLatCell, minLngCell, maxLngCell, order.id) as any[];
  }

  const inRadius = rows.filter((rider) =>
    order.pickup_lat == null || distanceKm(rider.lat, rider.lng, order.pickup_lat, order.pickup_lng) <= RADIUS_KM);
  const neverOffered = inRadius.filter((rider) =>
    !db.prepare("SELECT 1 FROM offers WHERE order_id = ? AND rider_id = ?").get(order.id, rider.id));
  const candidates = neverOffered.length ? neverOffered : inRadius.filter((rider) =>
    db.prepare("SELECT 1 FROM offers WHERE order_id = ? AND rider_id = ? AND status = 'EXPIRED'")
      .get(order.id, rider.id));
  return candidates.sort((a, b) => distanceKm(a.lat, a.lng, order.pickup_lat ?? a.lat, order.pickup_lng ?? a.lng) -
    distanceKm(b.lat, b.lng, order.pickup_lat ?? b.lat, order.pickup_lng ?? b.lng));
}

function processDispatchJob(orderId: string, now: number) {
  const run = db.transaction(() => {
    const job = db.prepare("SELECT * FROM dispatch_jobs WHERE order_id = ?").get(orderId) as any;
    if (!job || job.status !== "PENDING" || job.available_at > now) return;

    const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as any;
    if (!order || order.status !== "READY" || order.payment_status !== "SUCCEEDED" || order.assigned_rider_id) {
      db.prepare("UPDATE dispatch_jobs SET status = 'DONE' WHERE order_id = ?").run(orderId);
      db.prepare("UPDATE offers SET status = 'REJECTED' WHERE order_id = ? AND status = 'PENDING'").run(orderId);
      return;
    }

    const activeOffer = db.prepare(`SELECT id, expires_at FROM offers
      WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1`).get(orderId, now) as any;
    if (activeOffer) {
      db.prepare("UPDATE dispatch_jobs SET available_at = ? WHERE order_id = ?")
        .run(activeOffer.expires_at, orderId);
      return;
    }
    db.prepare("UPDATE offers SET status = 'EXPIRED' WHERE order_id = ? AND status = 'PENDING' AND expires_at <= ?")
      .run(orderId, now);

    const candidates = riderCandidates(order, now);
    if (candidates.length === 0) {
      db.prepare("UPDATE dispatch_jobs SET available_at = ? WHERE order_id = ?")
        .run(now + 5_000, orderId);
      return;
    }

    const rider = candidates[0];
    const previous = db.prepare("SELECT id FROM offers WHERE order_id = ? AND rider_id = ?")
      .get(orderId, rider.id) as { id: string } | undefined;
    if (previous) {
      db.prepare("UPDATE offers SET status = 'PENDING', expires_at = ?, created_at = ? WHERE id = ?")
        .run(now + OFFER_TTL_MS, now, previous.id);
    } else {
      db.prepare(`INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at)
                  VALUES (?, ?, ?, 'PENDING', ?, ?)`)
        .run(randomUUID(), orderId, rider.id, now + OFFER_TTL_MS, now);
    }
    db.prepare("UPDATE dispatch_jobs SET available_at = ? WHERE order_id = ?")
      .run(now + OFFER_TTL_MS, orderId);
  });
  run.immediate();
}

export function dispatchReadyOrders(batchSize = 50) {
  const now = Date.now();
  db.prepare(`UPDATE offers SET status = 'EXPIRED'
              WHERE status = 'PENDING' AND expires_at <= ?`).run(now);
  const dueJobs = db.prepare(`SELECT order_id FROM dispatch_jobs
    WHERE status = 'PENDING' AND available_at <= ? ORDER BY available_at LIMIT ?`)
    .all(now, batchSize) as Array<{ order_id: string }>;
  for (const job of dueJobs) processDispatchJob(job.order_id, now);
}

export function acceptOffer(offerId: string, riderId: string) {
  const run = db.transaction(() => {
    const offer = db.prepare("SELECT * FROM offers WHERE id = ?").get(offerId) as any;
    if (!offer) return { status: 404, error: "NOT_FOUND", message: "Offer not found" };
    if (offer.rider_id !== riderId) return { status: 403, error: "FORBIDDEN", message: "Offer belongs to another rider" };
    if (offer.status !== "PENDING") {
      return { status: 409, error: "OFFER_NOT_PENDING", message: `Offer is ${offer.status.toLowerCase()}` };
    }
    if (offer.expires_at <= Date.now()) {
      db.prepare("UPDATE offers SET status = 'EXPIRED' WHERE id = ?").run(offerId);
      return { status: 409, error: "OFFER_EXPIRED", message: "Offer expired" };
    }
    const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(offer.order_id) as any;
    if (!order || order.status !== "READY" || order.assigned_rider_id) {
      return { status: 409, error: "ORDER_NOT_AVAILABLE", message: "Order is no longer available" };
    }
    const rider = db.prepare("SELECT capacity, active_orders FROM actors WHERE id = ?").get(riderId) as any;
    if (!rider || rider.active_orders >= rider.capacity) {
      return { status: 409, error: "RIDER_AT_CAPACITY", message: "Rider has reached capacity" };
    }

    db.prepare("UPDATE offers SET status = 'ACCEPTED' WHERE id = ? AND status = 'PENDING'").run(offerId);
    db.prepare("UPDATE offers SET status = 'REJECTED' WHERE order_id = ? AND id != ? AND status = 'PENDING'")
      .run(order.id, offerId);
    db.prepare("UPDATE orders SET assigned_rider_id = ?, updated_at = ? WHERE id = ? AND assigned_rider_id IS NULL")
      .run(riderId, Date.now(), order.id);
    db.prepare("UPDATE actors SET active_orders = active_orders + 1 WHERE id = ? AND active_orders < capacity")
      .run(riderId);
    db.prepare("UPDATE dispatch_jobs SET status = 'DONE' WHERE order_id = ?").run(order.id);
    return { status: 200, order_id: order.id };
  });
  return run.immediate() as any;
}

export function distanceBetweenKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  return distanceKm(aLat, aLng, bLat, bLng);
}

export function locationCell(lat: number, lng: number) {
  return { latCell: Math.floor(lat / CELL_DEGREES), lngCell: Math.floor(lng / CELL_DEGREES) };
}
