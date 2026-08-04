# Plan: Blackbox e-commerce microservices POC

> **Historical** — the pre-build design doc, kept as-is. Some details are
> superseded (everything shipped as TypeScript, not `.js`; observability, HPA,
> and ArgoCD came later). Current docs live in [`docs/`](docs/architecture.md).

## Context

We're building a from-scratch reference ("blackbox pattern") e-commerce app that
demonstrates a full microservices stack running identically in Docker Compose and
Kubernetes, provisioned by Terraform and delivered by ArgoCD. The repo
(`obs-stack-poc`) is currently empty.

**User flow the system must support:** a user registers/logs in → browses products →
creates an order → pays for it → sees the order/payment status update in real time.

**Confirmed scope decisions (from the user):**
- **API gateway** service is the single entry point for the frontend (not direct per-service URLs).
- **Database-per-service**: each service owns its own Postgres instance (not one shared DB).
- **Terraform provisions both**: a local `kind` cluster (runnable now) *and* an AWS EKS skeleton (for later).

Everything stays POC-scale: small Express services, minimal deps, one clear happy path.
`ponytail:` comments mark deliberate shortcuts.

## Architecture

```
                    ┌── React (Vite) frontend ──┐
                    │  socket.io-client ─────────┼──────────────┐
                    └──────────┬─────────────────┘              │
                               │ REST (/api/*)                  │ ws
                        ┌──────▼───────┐                 ┌──────▼────────┐
                        │ api-gateway  │                 │ realtime-svc  │
                        │ (http-proxy) │                 │ socket.io     │
                        └──┬──┬──┬──┬──┘                 └──────▲────────┘
             ┌─────────────┘  │  │  └───────────┐               │ subscribe
     ┌───────▼──┐   ┌─────────▼┐ ┌▼─────────┐ ┌─▼────────┐      │
     │ auth-svc │   │product-  │ │order-svc │ │payment-  │──publish──► Redis
     │          │   │ svc      │ │          │ │ svc      │      (pub/sub)
     └────┬─────┘   └────┬─────┘ └────┬─────┘ └────┬─────┘
       auth_db       product_db    order_db     payment_db   (Postgres per service)
```

- **JWT** issued by auth-service, shared secret (`JWT_SECRET`) verified inline by each
  service and the gateway. `ponytail:` symmetric HS256 shared secret; swap for JWKS if services diverge.
- **Realtime event path:** payment-service (and order-service) `PUBLISH` an event to Redis
  channel `events`; realtime-service subscribes and emits to a socket.io room keyed by userId;
  the frontend joins its own room on connect.

## Tech choices (kept minimal)

- **Language: TypeScript everywhere** (services + frontend). Node 20, `tsx` for dev, `tsc` build to `dist/`, run compiled JS in the container. Each service ships a `tsconfig.json` (shared base at `blackbox/tsconfig.base.json`).
- Services: Express + `pg`, `jsonwebtoken`, `bcryptjs`, all with `@types/*`. Gateway uses `http-proxy-middleware`. Realtime uses `socket.io` + `ioredis`.
- Frontend: Vite + React + TypeScript (`.tsx`, plain fetch + `socket.io-client`), served by nginx in its container.
- One multi-stage Dockerfile per service (build stage runs `tsc`, runtime stage runs `node dist/index.js`). One `docker-compose.yml` for local everything.

## File tree to create

```
blackbox/
  README.md                       # run instructions (compose + k8s + tf + argocd)
  .env.example
  docker-compose.yml              # 4 postgres, redis, 6 node services, frontend
  services/
    _shared/auth.js               # tiny JWT verify middleware, copied into each image
    api-gateway/    {package.json, index.js, Dockerfile}
    auth-service/   {package.json, index.js, db.js, schema.sql, Dockerfile}
    product-service/{package.json, index.js, db.js, schema.sql, Dockerfile}
    order-service/  {package.json, index.js, db.js, schema.sql, Dockerfile}
    payment-service/{package.json, index.js, db.js, schema.sql, Dockerfile}
    realtime-service/{package.json, index.js, Dockerfile}
  frontend/         {package.json, index.html, vite.config.js, nginx.conf,
                     Dockerfile, src/{main.jsx, App.jsx, api.js, socket.js}}
  k8s/
    namespace.yaml
    postgres/       # 4 StatefulSets + Services + secrets (per service DB)
    redis.yaml
    <service>.yaml  # Deployment + Service for each of the 6 node services
    frontend.yaml   # Deployment + Service
    ingress.yaml    # routes / -> frontend, /api -> gateway, /socket.io -> realtime
  terraform/
    kind/           {main.tf, kind-config.yaml, README}   # local cluster
    eks/            {main.tf, variables.tf, vpc.tf, outputs.tf}  # AWS skeleton (ECR+EKS+node group)
  argocd/
    project.yaml
    application.yaml   # points at k8s/ dir, auto-sync
```

## Per-service detail

**auth-service** (`auth_db.users`): `POST /register` (bcrypt hash), `POST /login`
(verify + sign JWT), `GET /me` (verify token). Table `users(id, email unique, password_hash, created_at)`.

**product-service** (`product_db.products`): `GET /products`, `GET /products/:id`,
`POST /products` (seed a few on boot). Table `products(id, name, price_cents, stock, created_at)`.

**order-service** (`order_db.orders`): `POST /orders` (auth required; snapshots product
price via internal call to product-service), `GET /orders` (user's own). Publishes
`order.created` to Redis. Table `orders(id, user_id, product_id, qty, amount_cents, status, created_at)`
— status `pending|paid`.

**payment-service** (`payment_db.payments`): `POST /payments` (auth required; marks the
order paid by calling order-service internal endpoint, records payment). Publishes
`payment.succeeded` to Redis. Table `payments(id, order_id, user_id, amount_cents, status, created_at)`.
`ponytail:` fake payment, always succeeds — no real PSP.

**order-service internal endpoint** `PATCH /orders/:id/status` (service-to-service, guarded
by a shared `INTERNAL_TOKEN`) so payment can flip status. `ponytail:` shared internal token, mTLS if this grows.

**realtime-service**: socket.io server; on connect, client sends its JWT → join room `user:<id>`;
subscribes to Redis `events`, emits `event` messages into the matching room.

**api-gateway**: `http-proxy-middleware` maps `/api/auth/* -> auth-service`,
`/api/products/* -> product-service`, `/api/orders/* -> order-service`,
`/api/payments/* -> payment-service`. Health at `/healthz`.

**frontend**: single-page flow — auth form → product list → "Order" button → "Pay" button →
a live event feed populated from socket.io. Talks only to the gateway (`VITE_API_URL`) and
realtime service (`VITE_WS_URL`).

## Infra detail

- **docker-compose.yml**: services `auth-db/product-db/order-db/payment-db` (postgres:16, distinct
  volumes), `redis`, the 6 node services, `frontend`. Each node service gets `DATABASE_URL`,
  `JWT_SECRET`, `REDIS_URL`, `INTERNAL_TOKEN` via env. Schemas applied on service boot (idempotent
  `CREATE TABLE IF NOT EXISTS`) — `ponytail:` boot-time migrate, use a real migration tool if schema churns.
- **k8s/**: one namespace `blackbox`. Each Postgres as a small StatefulSet + ClusterIP Service +
  a Secret for creds. Redis as a Deployment. Each node service a Deployment + ClusterIP Service,
  env from ConfigMap/Secret. Frontend Deployment + Service. Ingress (nginx) routes host paths.
  Images referenced as `blackbox/<svc>:latest` (loaded into kind, or ECR for EKS).
- **terraform/kind**: uses `tehcyx/kind` (or local-exec `kind create`) provider to create a cluster
  from `kind-config.yaml` (extraPortMappings for ingress 80). Output: kubeconfig context.
- **terraform/eks**: `terraform-aws-modules/vpc` + `terraform-aws-modules/eks`, a managed node group,
  and ECR repos per service. Skeleton only — variables for region/cluster name; not applied in this POC.
  `ponytail:` EKS skeleton, not wired to CI image push.
- **argocd/**: an `AppProject` + `Application` (auto-sync, self-heal) that syncs the `k8s/` path from
  this repo to the `blackbox` namespace.

## Verification (end-to-end)

Primary target is **Docker Compose** (fully runnable locally):
1. `cp blackbox/.env.example blackbox/.env && docker compose -f blackbox/docker-compose.yml up --build`
2. Open the frontend (http://localhost:8080), **register** a user, confirm token stored.
3. **Login**, confirm product list loads (proves gateway → product-service → product_db).
4. Click **Order** on a product → order appears (proves order-service + internal product call + Redis publish).
5. Click **Pay** → payment succeeds, order flips to `paid`, and a **live event** appears in the
   feed without refresh (proves payment-service → Redis → realtime-service → socket.io → browser).
6. Quick API smoke via `curl` through the gateway for register/login/products/orders/payments.

Kubernetes path (secondary):
7. `cd terraform/kind && terraform init && terraform apply` → kind cluster up.
8. Build + `kind load` the 7 images, `kubectl apply -k k8s/` (or plain `-f`), verify pods Ready,
   hit the ingress host and repeat the browser flow.
9. `kubectl apply -f argocd/` after installing ArgoCD; confirm the Application syncs to Healthy.

EKS Terraform is `terraform validate` + `plan` only (no apply — needs AWS creds/cost).

A tiny per-service `assert`-style smoke check (`node test.js` hitting the running service) is included
for auth (hash/verify) and the payment→order status flip, per the "one runnable check" rule.

## Notes / deliberate shortcuts

- Fake payment provider (always succeeds).
- Shared HS256 JWT secret + shared internal service token (not per-service keys / mTLS).
- Boot-time `CREATE TABLE IF NOT EXISTS` instead of a migration tool.
- 4 separate Postgres instances (per the DB-per-service choice) — heavier local footprint than one shared DB; noted as the cost of that decision.
- EKS Terraform is a validated skeleton, not applied.

