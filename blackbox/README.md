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

The same stack runs on Kubernetes (`k8s/observability/`, applied by
`kubectl apply -k k8s/`): plain manifests for the collector, Tempo, Loki,
Promtail (DaemonSet), Prometheus (also scrapes kubelet cAdvisor for pod
CPU/mem), Pyroscope, kube-state-metrics (HPA/replica state), the DB/redis
exporters and Grafana. The node services get their OTel env from one kustomize patch
(`OTEL_SERVICE_NAME` = the pod's `app` label). Grafana: **http://grafana.localhost**,
Prometheus: **http://prometheus.localhost** via the ingress.
`ponytail:` obs storage is emptyDir (nothing survives pod restarts) and the
tempo/loki/datasource configs are copies of `observability/*` — kustomize can't
load files outside its root; keep them in sync.

> Behind a TLS-intercepting proxy? Drop its CA bundle at `blackbox/extra-ca.crt`
> (gitignored) — every Dockerfile picks it up for `npm install` if present.

## Run it — Kubernetes (kind)

```sh
cd blackbox/terraform/kind
terraform init && terraform apply        # or: kind create cluster --name blackbox --config kind-config.yaml
kubectl config use-context kind-blackbox

# nginx ingress controller for kind
kubectl apply -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
kubectl wait -n ingress-nginx --for=condition=ready pod -l app.kubernetes.io/component=controller --timeout=120s

# metrics-server (the HPAs need it; --kubelet-insecure-tls for kind's self-signed kubelets)
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
kubectl -n kube-system patch deployment metrics-server --type json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'

# build + load the 7 images
cd ../..
docker compose build
for svc in api-gateway auth-service product-service order-service payment-service realtime-service frontend; do
  docker tag blackbox-$svc blackbox/$svc:latest
  kind load docker-image blackbox/$svc:latest --name blackbox
done

kubectl apply -k k8s/
kubectl -n blackbox get pods -w    # wait for Ready, then open http://localhost
```

## ArgoCD (GitOps)

```sh
kubectl create namespace argocd
kubectl apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
# point argocd/application.yaml repoURL at this repo's remote, then:
kubectl apply -f argocd/
```

The `Application` auto-syncs `blackbox/k8s/` into the `blackbox` namespace
(prune + self-heal on).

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
k8s/                       namespace, secrets, StatefulSets, Deployments, ingress (kustomize)
terraform/kind/            local cluster   terraform/eks/  AWS skeleton
argocd/                    AppProject + auto-sync Application
```

## Deliberate shortcuts (`ponytail:`)

- Fake payment provider — `POST /payments` always succeeds.
- Shared HS256 `JWT_SECRET` + shared `INTERNAL_TOKEN` for service-to-service calls
  (no per-service keys / mTLS).
- Boot-time `CREATE TABLE IF NOT EXISTS` instead of a migration tool.
- 4 separate Postgres instances — the cost of database-per-service at POC scale.
- Committed dev-grade k8s Secret; EKS Terraform is a skeleton, never applied.
