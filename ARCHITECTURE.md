# Tomato Live — Architecture

## System Diagram

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|HTTPS + JWT| API[Express API Server]
  P[Payment Provider] -->|HMAC-SHA256 Webhook| API
  API -->|Read / Write| DB[(SQLite WAL: orders, actors, offers, dispatch_jobs, rider_locations, payment_events)]
  API -->|Publish SSE events| SSE[In-Memory SSE Subscribers]
  SSE -->|text/event-stream| C
  W[Async Dispatch Worker - 250ms poll] -->|Immediate Tx| DB
  API -->|Scoped Tools| AI[Support Assistant - Rules / Local Ollama]
  AI -->|Read-only queries| DB
```

## Components

1. **Order & Actor API (`src/app.ts`)**
   - Handles JWT authentication, role-based access control (`customer`, `restaurant`, `rider`, `admin`), input validation, rate limiting (3,000 req/min per token or IP), and OpenAPI docs (`/docs`, `/openapi.json`).
   - Enforces the order state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus role-specific `CANCELLED` rules).
   - Verifies signed payment webhooks (`POST /api/payments/webhook`) over raw request bytes before JSON parsing, enforcing a 300-second timestamp window and event-ID replay protection.
   - When an order transitions to `READY`, the HTTP handler only enqueues a durable row in `dispatch_jobs` and returns immediately.

2. **Async Dispatch Worker (`src/index.ts`, `src/dispatch.ts`)**
   - Polls `dispatch_jobs` every 250 ms (`dispatchReadyOrders`) outside the HTTP request lifecycle.
   - Marks expired `PENDING` offers (`expires_at <= now`) as `EXPIRED`.
   - For each due `READY` order, queries online riders (`updated_at > now - 60_000`) with remaining capacity (`active_orders < capacity`) in a 15 km radius using the `(lat_cell, lng_cell)` grid index, then sorts by Haversine distance.
   - Creates at most **one** live `PENDING` offer per order with a 30-second TTL (`OFFER_TTL_MS = 30_000`). If no rider is available, reschedules the job 5 seconds later.

3. **Rider Location & Live Tracking (`src/app.ts`, `src/dispatch.ts`)**
   - `POST /api/riders/:id/location` upserts coordinates and 0.05° grid cell indices (`lat_cell`, `lng_cell`) into `rider_locations`.
   - Any `READY` or `PICKED_UP` order assigned to that rider immediately receives a `rider_location` SSE event with updated ETA (`distanceKm * 1.25 / 25 km/h`, minimum 60 seconds).

4. **AI Support (`src/app.ts`, `src/local-llm.ts`)**
   - `POST /api/support/ask` authorizes the caller for the single `order_id`, then exposes only three order-scoped read tools (`get_order`, `get_rider_location`, `classify_delay`).
   - In production (`SUPPORT_LLM_PROVIDER=rules`), answers are formatted deterministically from those tool outputs. In local development (`SUPPORT_LLM_PROVIDER=ollama`), a local Ollama model selects tools and final facts are grounded in trusted tool results.

## Data Model (`src/db.ts`)

| Table | Purpose | Key Columns & Constraints |
|---|---|---|
| `actors` | Users/actors with role & rider capacity | `id` PK, `role`, `capacity`, `active_orders` |
| `orders` | Order lifecycle, payment state, coordinates | `id` PK, `status`, `payment_status`, `assigned_rider_id`, `UNIQUE(customer_id, idempotency_key)` |
| `rider_locations` | Latest rider ping + spatial grid cell | `rider_id` PK, `lat`, `lng`, `lat_cell`, `lng_cell`, `updated_at`, index `(lat_cell, lng_cell, updated_at)` |
| `offers` | Rider dispatch offers with 30s expiry | `id` PK, `order_id`, `rider_id`, `status`, `expires_at`, `UNIQUE(order_id, rider_id)` |
| `dispatch_jobs` | Durable async queue for `READY` orders | `order_id` PK, `status`, `available_at`, index `(status, available_at)` |
| `payment_events` | Webhook replay protection | `event_id` PK, `processed_at` |

## Concurrency & Correctness Guarantees

- **Preventing Double Assignment**: `acceptOffer` runs inside `db.transaction(...).immediate()` (SQLite `BEGIN IMMEDIATE` write lock). It verifies the offer is `PENDING` and unexpired, the order is still `READY` with `assigned_rider_id IS NULL`, and the rider has `active_orders < capacity`. It then atomically marks the offer `ACCEPTED`, rejects any other `PENDING` offers for that order, sets `assigned_rider_id` (`WHERE assigned_rider_id IS NULL`), increments `active_orders` (`WHERE active_orders < capacity`), and marks the dispatch job `DONE`.
- **Late Offer Acceptance**: If a rider accepts after the 30-second TTL, `acceptOffer` detects `offer.expires_at <= Date.now()` (or `status === 'EXPIRED'` if the worker already swept it), updates the offer to `EXPIRED`, and returns `409 OFFER_EXPIRED` / `409 OFFER_NOT_PENDING`. Meanwhile, the worker offers the order to the next nearest eligible rider.
- **Capacity Release**: `active_orders` is decremented (`MAX(active_orders - 1, 0)`) atomically when an assigned order transitions to `DELIVERED` or `CANCELLED`.

## Key Trade-offs

- **SQLite (WAL) vs. Postgres + Redis**: A single-process SQLite WAL database with `busy_timeout = 5000` eliminates external infrastructure dependencies and gives strong serializable write transactions (`BEGIN IMMEDIATE`) for zero double assignment. The trade-off is single-node vertical scaling; horizontally scaling to multiple API/worker replicas would require moving to Postgres/PostGIS, Redis GEO, a shared queue (e.g., BullMQ/SQS), and Redis Pub/Sub for SSE fan-out.
- **Grid Cell Index vs. Full-Table Scan**: Quantizing coordinates into `0.05°` (~5.5 km) `(lat_cell, lng_cell)` buckets lets SQLite narrow candidate riders with a B-tree range scan before computing exact Haversine distances in JS.
- **In-Memory SSE & Rate Limiting**: Keeping `subscribers` and `requestWindows` in memory avoids Redis latency for single-instance deployments, at the cost of state not being shared across multiple instances.
- **Deterministic Rules vs. Local Ollama**: Render runs `SUPPORT_LLM_PROVIDER=rules` so `POST /api/support/ask` works reliably with zero external LLM latency or API keys, while local Ollama tool-calling remains supported for development.
