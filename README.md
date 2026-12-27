# Tomato Live

A deployable backend for restaurant order dispatch and live rider tracking.

## Run

```bash
npm install
npm run build
NODE_ENV=production \
EVAL_ENABLED=true \
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
JWT_SECRET="$(openssl rand -hex 32)" \
npm start
```

The default SQLite database is `tomato.db` (WAL mode). Set `DATABASE_PATH` to override it and `PORT` to change the default port `3000`.
Production startup requires `JWT_SECRET`. Do not use the development fallback outside local development.

- Health: `GET /health`
- API docs: `GET /docs`
- OpenAPI JSON: `GET /openapi.json`
- Rate limiting: 3,000 requests/minute per authenticated token or unauthenticated IP.

### Docker

```bash
docker build -t tomato-live .
docker run --name tomato-live -p 3000:3000 \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
  -e EVAL_ENABLED=true \
  -v tomato-data:/data \
  tomato-live
```

The named volume persists SQLite data. For horizontally scaled deployments, use a shared queue and shared geospatial/realtime stores instead of the single-process SQLite and in-memory SSE/rate-limit state.

### Render

The included `render.yaml` deploys a Docker web service on Render's Free plan. Create a Blueprint from this repository's `main` branch; Render generates the JWT secret. Free services have ephemeral storage and spin down when idle, so demo orders may be lost after a restart. The hosted service uses the grounded rules responder; local Ollama remains available for development.

## Authentication

Send `Authorization: Bearer <JWT>` on protected endpoints. Evaluation actors return role-specific JWTs:

```http
POST /api/eval/actors
Content-Type: application/json

{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}
```

The evaluation hook is disabled unless `EVAL_ENABLED=true`.

## Order and dispatch flow

1. A customer creates an order with `Idempotency-Key`.
2. The mock payment provider posts a signed success webhook.
3. The restaurant transitions `PLACED -> ACCEPTED -> READY`.
4. The dispatch worker atomically creates one nearest-rider offer and expires it after 30 seconds.
5. A rider accepts before expiry. Acceptance is protected by a SQLite transaction and reserves rider capacity.
6. The rider transitions `READY -> PICKED_UP -> DELIVERED`.

Legal cancellation: customers may cancel `PLACED`, `ACCEPTED`, or `READY`; restaurants may cancel `PLACED` or `ACCEPTED`; admins may cancel any non-delivered order.

## Rider locations and tracking

Riders send pings:

```http
POST /api/riders/:id/location
{"lat":28.614,"lng":77.209}
```

Locations are upserted in SQLite, with a latitude/longitude grid index to narrow nearby-rider candidates before exact distance checks. Pings older than 60 seconds mark a rider offline. ETA uses a road-distance factor over straight-line distance at an estimated 25 km/h and is recomputed whenever an assigned rider pings.

Track an order with an authenticated SSE stream:

```http
GET /api/orders/:id/track
Authorization: Bearer <customer-or-admin-token>
Accept: text/event-stream
```

## Signed payment webhook

Set `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test` for the test provider. The header format is:

```text
X-Signature: t=<unix seconds>,v1=<64-char HMAC-SHA256>
```

The HMAC is over `<unix seconds>.<raw request body>`. Signatures older than five minutes are stale. Event IDs are stored for replay protection.

## AI support

The support endpoint can use a local Ollama model. It only exposes tools scoped to the already-authorized order: `get_order`, `get_rider_location`, and `classify_delay`. The service calls Ollama on loopback, sends no API-key header, and rejects responses that claim a different known order status. Ollama must be running locally and its configured model must support tool calls.

```bash
cp .env.example .env
# Set JWT_SECRET to a long random value before using the service.
ollama pull qwen2.5:0.5b
# In another terminal, start Ollama with `ollama serve` if it is not already running.
npm run dev
```

The default `qwen2.5:0.5b` model needs about 400 MB. Larger tool-capable Ollama models can be configured with `OLLAMA_MODEL`. The assistant uses the model for tool selection, then formats the final status, location, and delay answer from trusted tool results so model-generated claims cannot override stored facts.

`.env` is loaded automatically and is excluded from Git. Set `SUPPORT_LLM_PROVIDER=rules` to use the deterministic local responder instead. A Groq key is not used; do not put it in `.env` for this implementation. When using Docker, the default loopback URL points inside the container, so use the host's Ollama endpoint only if it remains restricted to your trusted local machine.

`POST /api/support/ask` accepts `{"order_id":"...","question":"where is my order?"}` or a `why is it late?` question. `POST /api/support/classify-delay` is restricted to admins and the owning restaurant and returns a rule-based delay category using time spent in the current state (payment/confirmation: 10 minutes, preparation: 30 minutes, dispatch: 5 minutes, rider arrival: 10 minutes, delivery: 30 minutes).

## Double-assignment and timeout design

The HTTP status handler only inserts a durable dispatch job. A separate polling worker processes the queue. Dispatch and offer acceptance run in immediate SQLite transactions. A ready order has at most one live offer; the next nearest rider is not offered the order until the prior 30-second offer expires. Acceptance checks offer expiry, order state, and rider capacity in the same transaction, then rejects other pending offers. Accepted rider capacity is released on `DELIVERED` or permitted cancellation.

Expired offers are marked `EXPIRED`; the worker then offers the order to the next nearest rider who has not yet been tried. When every eligible rider has timed out, eligible expired riders are retried in order. A late acceptance is rejected, and an order cannot be assigned twice because the transaction rechecks its state before assignment.

An operator can mint an admin JWT using `npm run admin-token -- <admin-id>` with the same `JWT_SECRET` as the service. Treat the printed token as a credential.

## Test Logins

Protected endpoints require `Authorization: Bearer <JWT>`. You can mint test tokens for all roles in two ways:

1. **Evaluation actor generator** (requires `EVAL_ENABLED=true`):

```bash
curl -s -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.6139,"lng":77.2090},"rider_capacity":2}'
```

Returns `{ "riders": [{"id","token","capacity"}], "restaurants": [{"id","token"}], "customers": [{"id","token"}] }`.

2. **Admin JWT generator**:

```bash
npm run admin-token -- admin-1
```

## Feature Status

| Area | Requirement | Status | Implementation |
|---|---|---|---|
| **M1** | Auth, roles, validation, consistent errors | Done | `src/app.ts` (`auth`, `requireRole`, `sendError`) |
| **M2** | Order state machine & idempotent creation | Done | `src/app.ts`, `src/db.ts` (`idx_orders_customer_idempotency`) |
| **M3** | Rider location pings & 60s offline detection | Done | `src/app.ts`, `src/dispatch.ts` (grid cell index + `OFFLINE_MS`) |
| **M4** | Async dispatch, 30s TTL, concurrency safety | Done | `src/index.ts`, `src/dispatch.ts` (`BEGIN IMMEDIATE` transactions) |
| **M5** | Live tracking (SSE) & dynamic ETA | Done | `GET /api/orders/:id/track`, `getETA` |
| **M6** | Signed payment webhook & replay protection | Done | `POST /api/payments/webhook`, `payment_events` |
| **M7** | Grounded AI support & delay classification | Done | `POST /api/support/ask`, `POST /api/support/classify-delay`, `src/local-llm.ts` |
| **G1** | Integration tests for dispatch & races | Done | `test/api.test.ts`, `test/local-llm.test.ts` |
| **G2** | 300-order / 100-rider simulator | Done | `src/simulator.ts` (`npm run simulator`) |
| **Bonus** | Rate limiting | Done | 3,000 req/min per token or IP (`src/app.ts`) |

## AI Usage Log

- **Tools used**: AI coding assistants were used for scaffolding Express routes, SQLite schema/transactions, integration tests, and documentation (`README.md`, `ARCHITECTURE.md`).
- **Verification**: All generated endpoints, concurrency/race tests, webhook signature checks, and the 300-order simulator were reviewed line-by-line and verified locally (`npm test`, `npm run build`) and against the live Render deployment.

## Tests and simulator

```bash
npm test
npm run build
# With the server running:
npm run simulator
```

The simulator creates 300 paid and READY orders, pings locations for 100 riders, polls and accepts offers, and attempts delivery within two minutes. It requires `EVAL_ENABLED=true` and the same payment webhook secret as the server.
