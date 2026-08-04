# API reference

All endpoints are reached through the gateway at `http://localhost:8080/api/*`
(compose) or `http://localhost/api/*` (k8s ingress). Paths below show both the
public (gateway) path and the service-local path the handler actually sees.

## Gateway routing

From [api-gateway/src/index.ts](../blackbox/services/api-gateway/src/index.ts):

| Public prefix | Target | Rewrite | Example |
|---|---|---|---|
| `/api/auth` | auth-service:4001 | strip `/api/auth` | `/api/auth/login` → `/login` |
| `/api/products` | product-service:4002 | strip `/api` | `/api/products/1` → `/products/1` |
| `/api/orders` | order-service:4003 | strip `/api` | `/api/orders` → `/orders` |
| `/api/payments` | payment-service:4004 | strip `/api` | `/api/payments` → `/payments` |

The gateway does no body parsing or auth — requests stream through untouched.

## Authentication

- **User auth**: HS256 JWT, hand-rolled and dependency-free in
  [\_shared/auth.ts](../blackbox/services/_shared/auth.ts). Obtain a token from
  `register` or `login`, then send `Authorization: Bearer <token>`.
  Tokens carry `sub` (user id), `email`, `exp` (24 h TTL).
  Missing/invalid token → `401 {"error": "missing bearer token" | "invalid token"}`.
- **Service-to-service**: internal endpoints require the
  `x-internal-token: <INTERNAL_TOKEN>` header instead (`requireInternal`);
  wrong token → `403 {"error": "internal only"}`. Never exposed to browsers.

Every service also exposes `GET /healthz` (service-local, unauthenticated) →
`{"ok": true, "service": "<name>"}`.

## auth-service

### POST /api/auth/register

```json
{ "email": "a@b.co", "password": "secret" }
```

`201`:

```json
{ "token": "<jwt>", "user": { "id": 1, "email": "a@b.co" } }
```

Errors: `400` missing email/password, `409` email already registered.

### POST /api/auth/login

Same request body. `200` with the same `{token, user}` shape.
Errors: `400` missing fields, `401 {"error": "invalid credentials"}`.

### GET /api/auth/me 🔒

`200 { "user": { "id": 1, "email": "a@b.co" } }`

## product-service

### GET /api/products

`200 { "products": [ ... ] }` — all products, ordered by id. Seeded with 3
demo products on first boot.

### GET /api/products/:id

`200` with a single product row; `404 {"error": "product not found"}`.

Product shape (DB columns, snake_case):

```json
{ "id": 1, "name": "Mechanical keyboard", "price_cents": 8900, "stock": 25, "created_at": "..." }
```

### POST /api/products

```json
{ "name": "Widget", "priceCents": 1200, "stock": 10 }
```

`201` with the created row. `stock` defaults to 0. Errors: `400` if `name`
missing or `priceCents` not an integer. Note: unauthenticated (POC shortcut).

## order-service

### POST /api/orders 🔒

```json
{ "productId": 1, "qty": 2 }
```

`qty` defaults to 1. Snapshots the current price from product-service
(`amount_cents = price_cents × qty`), inserts the order as `pending`, and
publishes `order.created`.

`201`:

```json
{ "id": 1, "user_id": 1, "product_id": 1, "qty": 2, "amount_cents": 17800, "status": "pending", "created_at": "..." }
```

Errors: `400` bad input, `404` product not found, `502` product-service unavailable.

### GET /api/orders 🔒

`200 { "orders": [ ... ] }` — the authed user's orders, newest first.

### PATCH /orders/:id/status 🔧 (internal only, not routed via gateway)

Called by payment-service's `order-mark-paid` outbox worker with
`x-internal-token`, plus an idempotency header `x-event-id` (the pg-boss job
id — stable across retries). Body:

```json
{ "status": "paid", "userId": 1 }
```

`200` with the updated order; publishes `order.updated`. A replayed
`x-event-id` is a no-op: `200` with the current row, no second event (inbox
dedup via the `processed_events` table). Errors: `400` (only `status="paid"`
is accepted), `403` bad internal token, `404` order not found for that user.

## payment-service

### POST /api/payments 🔒

```json
{ "orderId": 1 }
```

Fake payment, **asynchronous**: commits a `pending` payment row and an
`order-mark-paid` outbox job in one transaction, then returns immediately.
The job flips the order via order-service's internal endpoint (retries with
backoff, dead-letters after 5 attempts), marks the payment `succeeded` with
the order's `amount_cents`, and publishes `payment.succeeded`. If the order
doesn't exist for that user the payment ends up `failed` (no retry).

`202`:

```json
{ "id": 1, "order_id": 1, "user_id": 1, "amount_cents": 0, "status": "pending", "created_at": "..." }
```

`amount_cents` is filled in when the payment settles; watch `order.updated` /
`payment.succeeded` on the websocket or poll `GET /api/payments`. Errors:
`400` missing orderId. There is no synchronous `404`/`502` anymore — delivery
problems surface as retries, then a `failed` payment or a dead-lettered job.

### GET /api/payments 🔒

`200 { "payments": [ ... ] }` — the authed user's payments, newest first.

## realtime-service (websockets)

socket.io at the same origin (`/socket.io/`, proxied by nginx/ingress).
Connect with the JWT in the handshake:

```js
import { io } from "socket.io-client";
const socket = io({ auth: { token } });          // rejected with "unauthorized" if invalid
socket.on("event", (e) => console.log(e.type));  // order.created | order.updated | payment.succeeded
```

The server joins each connection to room `user:<id>` and emits `event` with
the full pub/sub payload:

```json
{ "type": "payment.succeeded", "userId": 1, "data": { "payment": { "..." : "..." }, "orderId": 1 }, "at": "ISO-8601", "otel": { "traceparent": "..." } }
```

`data` varies by type: `order.created` carries `{order, productName}`,
`order.updated` carries `{order}`, `payment.succeeded` carries
`{payment, orderId}`.

---

🔒 = requires `Authorization: Bearer <jwt>` · 🔧 = requires `x-internal-token`
