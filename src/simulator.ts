import "./env";
import crypto from "node:crypto";

const base = process.env.BASE_URL || "http://localhost:3000";
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const timeoutMs = 120_000;
const minimumRunMs = 12_000;
const pendingOrders = new Map<string, {
  riderToken?: string;
  state: "awaiting_offer" | "accepted" | "picked_up";
}>();
let delivered = 0;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(base + path, options);
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  return { status: response.status, body };
}

function jsonOptions(token: string, body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function createOrder(index: number, customer: any, restaurant: any) {
  const key = `simulation-${Date.now()}-${index}`;
  const created = await request("/api/orders", {
    ...jsonOptions(customer.token, {
      restaurant_id: restaurant.id,
      total: 300 + index,
      pickup_lat: 28.6139,
      pickup_lng: 77.2090,
      dropoff_lat: 28.6139 + (Math.random() - 0.5) * 0.05,
      dropoff_lng: 77.2090 + (Math.random() - 0.5) * 0.05,
    }),
    headers: {
      authorization: `Bearer ${customer.token}`,
      "content-type": "application/json",
      "idempotency-key": key,
    },
  });
  if (created.status !== 201) throw new Error(`Order creation failed (${created.status}): ${JSON.stringify(created.body)}`);
  const orderId = created.body.id;
  pendingOrders.set(orderId, { state: "awaiting_offer" });

  const event = JSON.stringify({
    id: `simulation-payment-${index}-${Date.now()}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount: 300 + index },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac("sha256", webhookSecret).update(`${timestamp}.${event}`).digest("hex");
  const payment = await request("/api/payments/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature": `t=${timestamp},v1=${signature}` },
    body: event,
  });
  if (payment.status !== 200) throw new Error(`Payment failed (${payment.status}): ${JSON.stringify(payment.body)}`);

  for (const status of ["ACCEPTED", "READY"]) {
    const updated = await request(`/api/orders/${orderId}/status`, jsonOptions(restaurant.token, { status }));
    if (updated.status !== 200) throw new Error(`Order transition failed (${updated.status}): ${JSON.stringify(updated.body)}`);
  }
}

async function advanceDelivery(orderId: string, order: {
  riderToken?: string;
  state: "awaiting_offer" | "accepted" | "picked_up";
}) {
  if (!order.riderToken) return;
  if (order.state === "awaiting_offer") return;
  if (order.state === "accepted") {
    const pickup = await request(`/api/orders/${orderId}/status`,
      jsonOptions(order.riderToken, { status: "PICKED_UP" }));
    if (pickup.status !== 200) return;
    order.state = "picked_up";
  }
  const deliveredResult = await request(`/api/orders/${orderId}/status`,
    jsonOptions(order.riderToken, { status: "DELIVERED" }));
  if (deliveredResult.status === 200) {
    pendingOrders.delete(orderId);
    delivered++;
  }
}

async function main() {
  const startedAt = Date.now();
  const actors = await request("/api/eval/actors", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      riders: 100,
      restaurants: 20,
      customers: 300,
      near: { lat: 28.6139, lng: 77.2090 },
      rider_capacity: 2,
    }),
  });
  if (actors.status !== 200) throw new Error(`Eval hook failed (${actors.status}): ${JSON.stringify(actors.body)}`);
  const { riders, restaurants, customers } = actors.body;

  const locationTimers = riders.map((rider: any) => setInterval(() => {
    const location = {
      lat: 28.6139 + (Math.random() - 0.5) * 0.03,
      lng: 77.2090 + (Math.random() - 0.5) * 0.03,
    };
    void request(`/api/riders/${rider.id}/location`, jsonOptions(rider.token, location))
      .then((result) => {
        if (result.status !== 200) console.error("Rider location ping failed", result.status, result.body);
      })
      .catch((error) => console.error("Rider location ping failed", error));
  }, 5_000));

  const offerTimer = setInterval(() => {
    for (const rider of riders) {
      void request(`/api/riders/${rider.id}/offers`, {
        headers: { authorization: `Bearer ${rider.token}` },
      }).then(async (result) => {
        if (result.status !== 200) {
          console.error("Offer poll failed", result.status, result.body);
          return;
        }
        for (const offer of result.body.offers) {
          if (!pendingOrders.has(offer.order_id)) continue;
          const accepted = await request(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            jsonOptions(rider.token, {}));
          if (accepted.status !== 200) continue;
          const order = { riderToken: rider.token, state: "accepted" as const };
          pendingOrders.set(offer.order_id, order);
          await advanceDelivery(offer.order_id, order);
        }
      }).catch((error) => console.error("Offer polling failed", error));
    }
  }, 2_500);
  const deliveryTimer = setInterval(() => {
    for (const [orderId, order] of pendingOrders) {
      if (order.state !== "awaiting_offer") {
        void advanceDelivery(orderId, order).catch((error) => console.error("Delivery retry failed", error));
      }
    }
  }, 1_000);

  const deadline = startedAt + timeoutMs;
  try {
    for (let start = 0; start < 300; start += 20) {
      const batch = Array.from({ length: Math.min(20, 300 - start) }, (_, offset) => {
        const index = start + offset;
        return createOrder(index, customers[index], restaurants[index % restaurants.length]);
      });
      await Promise.all(batch);
    }
    console.log("Created and paid 300 orders; simulating 100 moving riders and accepting offers.");
    while ((pendingOrders.size > 0 || Date.now() - startedAt < minimumRunMs) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    if (pendingOrders.size > 0) {
      throw new Error(`Timed out with ${pendingOrders.size} orders not delivered; ${delivered} delivered`);
    }
    console.log(`Simulation complete: ${delivered} orders delivered in ${Math.round((Date.now() - startedAt) / 1000)} seconds.`);
  } finally {
    clearInterval(offerTimer);
    clearInterval(deliveryTimer);
    locationTimers.forEach(clearInterval);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
