# Blackbox e-commerce microservices POC

A from-scratch reference microservices stack that runs identically in Docker Compose
and Kubernetes, provisioned by Terraform and delivered by ArgoCD.

**Flow:** register/login → browse products → create an order → pay → watch the
order/payment status update live over websockets.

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
┌────▼─────┐ ┌────────▼─┐ ┌▼─────────┐ ┌▼─────────┐     │
│ auth-svc │ │ product- │ │order-svc │ │ payment- │──publish──► Redis
│          │ │ svc      │ │          │ │ svc      │     (pub/sub)
└────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘
  auth_db     product_db    order_db     payment_db   (Postgres per service)
```

Everything is TypeScript (Node 20 services, Vite + React frontend). `ponytail:`
comments mark deliberate POC shortcuts.

Further reading: [architecture](../docs/architecture.md) ·
[API reference](../docs/api.md) · [development guide](../docs/development.md) ·
[running k8s/ArgoCD/observability](../docs/running.md).

## Run it — Docker Compose (primary)

```sh
cd blackbox
cp .env.example .env
docker compose up --build
```

Open **http://localhost:8080** → register → order → pay → watch the live event feed.
nginx in the frontend container proxies `/api/*` to the gateway and `/socket.io` to
the realtime service, so the browser only ever talks to one origin.

Smoke checks (stack must be running):

```sh
cd services/auth-service    && npx tsx test.mts   # register/login/me
cd services/payment-service && npx tsx test.mts   # payment -> order status flip
```

## Observability (Grafana + OTel + Tempo + Loki + Prometheus + Pyroscope)

`docker compose up` also starts the full observability stack — open
**http://localhost:3000** (Grafana, anonymous admin, no login).

- **Tracing** — every Node service loads OpenTelemetry zero-code via
  `NODE_OPTIONS=--require @opentelemetry/auto-instrumentations-node/register`
  (express, http/fetch, pg, ioredis, socket.io auto-instrumented). Spans carry
  `user.id` (tagged in `_shared/auth.ts`) and `order.id` (tagged via
  `tagOrder()` where known). Traces flow OTLP → otel-collector → **Tempo**.
- **Service graph** — Tempo's metrics-generator emits service-graph + span (RED)
  metrics and remote-writes them to Prometheus; Grafana's Tempo datasource is
  wired to it (Explore → Tempo → Service Graph, or the tracing dashboard).
- **Logs** — Promtail ships all container stdout to **Loki**, labelled by compose
  service. Services emit one JSON access log per request with `trace_id`,
  `span_id`, `user_id`, `order_id`; Grafana derived fields link log ↔ trace.
- **Metrics** — Prometheus scrapes the collector (service metrics + per-container
  CPU/mem via its `docker_stats` receiver — the signals scaling reacts to),
  node-exporter (host), one postgres-exporter per DB, and redis-exporter.
  http://localhost:9090
- **Profiles** — every Node service pushes wall/CPU profiles to **Pyroscope**
  (`_shared/profiling.ts`, http://localhost:4040). The Tempo datasource links
  traces → profiles: any span offers *Profiles for this span*.
- **Grafana datasources** — Prometheus, Loki, Tempo, Pyroscope, the 4 Postgres
  DBs, and Redis are all provisioned (`observability/grafana/provisioning/`).
- **Dashboards** — folder *Blackbox*: “Infra health & scaling”,
  “Tracing (RED + service graph)”, “Outbox health (pg-boss)”, and
  “Order traceability” — search an order/user/trace id and drill from the
  lifecycle events to the trace waterfall, logs, DB rows, and flame graphs.

The same stack runs on Kubernetes, split across **two clusters** so
observability can be operated separately from the app
([topology](../docs/architecture.md#two-cluster-topology)):

- `k8s/app/` → cluster `blackbox-app`: the app, DBs, and the telemetry edge —
  otel-collector, a Prometheus **agent** that remote-writes everything (incl.
  kubelet cAdvisor + kube-state-metrics) to the obs cluster, Promtail
  (DaemonSet), and the DB/redis exporters.
- `k8s/observability/` → cluster `blackbox-obs`: Tempo, Loki, Prometheus,
  Pyroscope, Grafana. All telemetry is *pushed* here over fixed NodePorts on
  the shared kind docker network.

The node services get their OTel env from one kustomize patch
(`OTEL_SERVICE_NAME` = the pod's `app` label).
Grafana: **http://grafana.localhost:8080**,
Prometheus: **http://prometheus.localhost:8080** (obs-cluster ingress).
`ponytail:` obs storage is emptyDir (nothing survives pod restarts) and the
tempo/loki/datasource configs are copies of `observability/*` — kustomize can't
load files outside its root; keep them in sync.

> Behind a TLS-intercepting proxy? Drop its CA bundle at `blackbox/extra-ca.crt`
> (gitignored) — every Dockerfile picks it up for `npm install` if present.

## Run it — Kubernetes (two kind clusters + ArgoCD)

```sh
# 1. two clusters: blackbox-app (host 80/443) + blackbox-obs (host 8080/8443)
cd blackbox/terraform/kind
kind create cluster --name blackbox-app --config kind-app.yaml
kind create cluster --name blackbox-obs --config kind-obs.yaml
# (terraform init && terraform apply defines the same pair; the tehcyx provider
#  can hang on some Docker Desktop setups — the kind CLI is the reliable path)

# 2. build + load the 7 images into the app cluster
cd ..
docker compose build
for svc in api-gateway auth-service product-service order-service payment-service realtime-service frontend; do
  docker tag "blackbox-${svc}" "blackbox/${svc}:latest"
  kind load docker-image "blackbox/${svc}:latest" --name blackbox-app
done

# 3. ingress + metrics-server + cross-cluster DNS + ArgoCD + both Applications
./scripts/setup-clusters.sh
```

[scripts/setup-clusters.sh](scripts/setup-clusters.sh) is idempotent: it
installs ingress-nginx on both clusters and metrics-server on the app cluster,
pins each cluster's CoreDNS to resolve the peer's node name, installs ArgoCD
on the obs cluster, registers the app cluster declaratively, and applies
`argocd/` — the `blackbox-app` Application syncs `k8s/app/` to the app
cluster and `blackbox-obs` syncs `k8s/observability/` to the obs cluster
(prune + self-heal on). Then:

- App: **http://localhost** · Grafana: **http://grafana.localhost:8080**
- ArgoCD UI: `kubectl --context kind-blackbox-obs -n argocd port-forward svc/argocd-server 8081:443`

Note: the Applications pull from GitHub (`repoURL`/`targetRevision`), not your
working copy — push your branch and point `targetRevision` at it (or `main`).

## Terraform — AWS EKS (skeleton)

`terraform/eks/` holds a VPC + EKS (managed node group) + per-service ECR skeleton.
It is `terraform validate`/`plan` material only — not applied in this POC, and not
wired to CI image push (`ponytail:`).

## Layout

```
services/_shared/auth.ts   dependency-free JWT (HS256) sign/verify + middleware, shared by all services
services/<name>/           package.json, tsconfig.json, src/, Dockerfile (+ schema.sql for DB owners)
frontend/                  Vite + React + TS, served by nginx (proxies /api and /socket.io)
docker-compose.yml         4 Postgres + Redis + 6 services + frontend
k8s/app/                   cluster 1: app, DBs, telemetry edge (kustomize root)
k8s/observability/         cluster 2: Grafana/Prometheus/Loki/Tempo/Pyroscope (kustomize root)
scripts/setup-clusters.sh  ingress + DNS + ArgoCD wiring for the two kind clusters
terraform/kind/            two local clusters   terraform/eks/  AWS skeleton
argocd/                    AppProject + one auto-sync Application per cluster
```

## Deliberate shortcuts (`ponytail:`)

- Fake payment provider — `POST /payments` always succeeds.
- Shared HS256 `JWT_SECRET` + shared `INTERNAL_TOKEN` for service-to-service calls
  (no per-service keys / mTLS).
- Boot-time `CREATE TABLE IF NOT EXISTS` instead of a migration tool.
- 4 separate Postgres instances — the cost of database-per-service at POC scale.
- Committed dev-grade k8s Secret; EKS Terraform is a skeleton, never applied.
