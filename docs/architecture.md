# Architecture

How the blackbox stack fits together. For running it, see the
[blackbox README](../blackbox/README.md); for endpoint details, see the
[API reference](api.md).

## Services

| Service | Port | Owns | Responsibility |
|---|---|---|---|
| frontend | 8080 (host) | — | React SPA served by nginx; nginx is also the single origin proxy |
| api-gateway | 4000 | — | Path-rewriting reverse proxy ([http-proxy-middleware](../blackbox/services/api-gateway/src/index.ts)); no body parsing, streams through |
| auth-service | 4001 | auth_db | Register/login (bcrypt), issues HS256 JWTs |
| product-service | 4002 | product_db | Product catalog; seeds 3 demo products on first boot |
| order-service | 4003 | order_db | Creates orders (snapshots price from product-service); outbox publisher + inbox for status updates |
| payment-service | 4004 | payment_db | Fake payment (async, always succeeds); outbox job flips the order to `paid` with retries |
| realtime-service | 4005 | — | socket.io; subscribes to Redis `events`, fans out to per-user rooms |

Plus infrastructure: 4× Postgres 16 (database-per-service), Redis 7 (pub/sub
only — no caching, no persistence semantics relied on), and the observability
stack (below).

## Request flow

The browser only ever talks to one origin. nginx inside the frontend
container ([nginx.conf](../blackbox/frontend/nginx.conf)) routes:

- `/api/` → api-gateway:4000
- `/otlp/` → otel-collector:4318 (browser trace spans)
- `/socket.io/` → realtime-service:4005 (websocket upgrade)
- everything else → the SPA

The same service names/ports resolve in both compose and k8s, so one nginx
config serves both. No CORS anywhere.

```mermaid
flowchart LR
    B[Browser] -->|"/api/*"| N[nginx]
    B -->|"/socket.io"| N
    B -->|"/otlp (traces)"| N
    N --> GW[api-gateway :4000]
    N --> RT[realtime-service :4005]
    N --> COL[otel-collector :4318]
    GW --> AU[auth-service :4001]
    GW --> PR[product-service :4002]
    GW --> OR[order-service :4003]
    GW --> PA[payment-service :4004]
    OR -->|"GET /products/:id (price snapshot)"| PR
    PA -->|"PATCH /orders/:id/status (async job, x-event-id)"| OR
    OR -->|"outbox job → publish"| RD[(Redis 'events')]
    PA -->|"outbox job → publish"| RD
    RD -->|subscribe| RT
    AU --- ADB[(auth_db)]
    PR --- PDB[(product_db)]
    OR --- ODB[(order_db)]
    PA --- PayDB[(payment_db)]
```

The gateway rewrites paths ([index.ts:7-28](../blackbox/services/api-gateway/src/index.ts)):
`/api/auth/*` has the whole prefix stripped; `/api/products|orders|payments`
only lose `/api`. See the [API reference](api.md#gateway-routing) for the table.

## Service-to-service calls

Only two, both plain `fetch`:

1. **order → product**: `POST /orders` fetches `GET /products/:id` to snapshot
   the current price into `amount_cents` (orders don't drift when prices change).
2. **payment → order**: an `order-mark-paid` outbox job (not the request
   handler) calls `PATCH /orders/:id/status` to flip the order to `paid`, with
   retries and a dead-letter queue. The endpoint is guarded by
   `requireInternal` ([auth.ts](../blackbox/services/_shared/auth.ts)) — a
   shared `x-internal-token` header, not a user JWT — and dedupes deliveries
   via the `x-event-id` header (see below).

## Outbox / inbox (pg-boss)

Anything that must happen *because* a row changed — publishing an event,
calling another service — goes through a [pg-boss](https://github.com/timgit/pg-boss)
job enqueued **in the same Postgres transaction** as the business write
([\_shared/outbox.ts](../blackbox/services/_shared/outbox.ts), `withOutboxTx`).
Commit and the job is delivered (at-least-once, with retries); roll back and
it never existed. pg-boss keeps its `pgboss` schema inside the owning
service's own database — no extra infrastructure.

- **Retry policy**: 5 attempts, exponential backoff from 2s (~1 min total),
  then the job moves to a `*-dlq` dead-letter queue (`RETRIES` in outbox.ts).
- **Outbox queues**: `publish-event` (order + payment, does the actual Redis
  `PUBLISH`) and `order-mark-paid` (payment → order PATCH).
- **Inbox**: order-service's `PATCH /orders/:id/status` inserts the caller's
  `x-event-id` (the pg-boss job id — stable across retries) into
  `processed_events` in the same transaction as the update. A redelivered job
  hits the primary key, skips the update, and returns 200 — exactly-once
  effect on at-least-once delivery.
- **Payment flow is async**: `POST /payments` commits a `pending` payment +
  the `order-mark-paid` job and returns **202**. The worker flips the order,
  then (in a second outbox tx) marks the payment `succeeded` and publishes
  `payment.succeeded`. A 404 from order-service marks the payment `failed`
  without retrying. The UI catches up via the websocket events.

## Events (Redis pub/sub → websockets)

The `publish-event` worker `PUBLISH`es JSON to a single Redis channel
`events`:

```json
{ "type": "order.created", "userId": 1, "data": { "...": "..." }, "at": "ISO-8601", "otel": { "traceparent": "..." } }
```

Event types: `order.created`, `order.updated`, `payment.succeeded`.

[realtime-service](../blackbox/services/realtime-service/src/index.ts)
subscribes and emits each event to the socket.io room `user:<userId>` — only
the owning user sees their events. Clients join their room implicitly: the
socket.io handshake carries the JWT (`auth.token`), and the connection is
rejected if it doesn't verify.

The `otel` field carries the publisher's trace context so the trace survives
the outbox and pub/sub hops (see below).

## Data

Database-per-service; each owning service has a `schema.sql` applied at boot
(`CREATE TABLE IF NOT EXISTS` — no migration tool, deliberate POC shortcut):

- [auth-service/schema.sql](../blackbox/services/auth-service/schema.sql) — `users` (unique email, bcrypt hash)
- [product-service/schema.sql](../blackbox/services/product-service/schema.sql) — `products` (`price_cents`, `stock`)
- [order-service/schema.sql](../blackbox/services/order-service/schema.sql) — `orders` (`status`: `pending` → `paid`) + `processed_events` (the inbox)
- [payment-service/schema.sql](../blackbox/services/payment-service/schema.sql) — `payments` (`status`: `pending` → `succeeded`/`failed`)

Cross-service references (`orders.user_id`, `payments.order_id`) are plain
integers — no foreign keys across databases, by definition. order_db and
payment_db additionally hold pg-boss's `pgboss` schema (job queues, created
automatically at boot).

## Observability

The most deliberate part of the stack. Four signals — traces, logs, metrics,
profiles — all correlated by `trace_id` and `service.name`.
([running.md](running.md#using-the-observability-stack) shows all of this in
action with screenshots from a real run.)

### Tracing

- **Node services**: zero-code OTel — the SDK is loaded via
  `NODE_OPTIONS=--require @opentelemetry/auto-instrumentations-node/register`
  (compose sets it in the shared `x-otel` env anchor; k8s via a kustomize
  patch). express, http/fetch, pg, ioredis, and socket.io are auto-instrumented.
- **Browser**: [frontend/src/otel.ts](../blackbox/frontend/src/otel.ts) runs a
  `WebTracerProvider` with fetch instrumentation, exporting to same-origin
  `/otlp/v1/traces` — so traces *start in the browser* and continue through the
  gateway into the services.
- **Domain tagging**: [\_shared/otel.ts](../blackbox/services/_shared/otel.ts)
  is the hub. `tagUser()` (called from `requireAuth`) puts `user.id` on the
  active span; `tagOrder()` puts `order.id` on it and stashes it for the access
  log.
- **Across async hops**: producers call `eventContext()`
  (`propagation.inject`) to embed the trace context in job/event payloads;
  outbox workers (`workOutbox`) and realtime-service resume it via
  `continueEventAsync()`/`continueEvent()` (`propagation.extract` + a CONSUMER
  span). One trace covers browser → gateway → payment → `order-mark-paid` job
  (each retry a span, failures as exception events) → order → `publish-event`
  job → Redis → websocket fanout.
- **Errors**: `recordError()` in `_shared/otel.ts` attaches the exception to
  the active span (`recordException` + ERROR status → visible/queryable in
  Tempo) and emits a JSON error log line carrying `trace_id`.

### Logs

The `observability` middleware in `_shared/otel.ts` emits exactly one JSON
line per request — `msg`, `method`, `path`, `status`, `duration_ms`,
`trace_id`, `span_id`, `user_id`, `order_id` — and skips `/healthz` so probes
don't drown the signal.

**The edge logs the same way.** nginx
([nginx.conf](../blackbox/frontend/nginx.conf)) emits one JSON line per
request with the same `msg: "http_request"` shape, plus the fields only the
proxy knows: `upstream_addr`, `upstream_status`, `upstream_connect_s`,
`bytes_sent`. It recovers `trace_id` from the browser's own `traceparent`
header via an nginx `map`, so an edge line links to Tempo through the same
derived field the services use — no datasource change. This matters because a
request rejected *by nginx* (a 502 on connect) never reaches a service and so
appears in no service log; before this, such failures were invisible. `$uri`
is logged rather than `$request_uri` to keep query strings — and any tokens in
them — out of the logs. Errors and failed jobs get a `msg: "error"` /
`msg: "job_failed"` line with `trace_id` via `recordError()`. Promtail ships
all container stdout to Loki; Grafana derived fields turn `trace_id` into a
click-through to Tempo.

### Metrics

- otel-collector ([config](../blackbox/observability/otel-collector.yaml))
  receives OTLP (grpc 4317 / http 4318), sends traces to Tempo and exposes
  service metrics to Prometheus on :8889. On compose it also runs a
  `docker_stats` receiver for per-container CPU/mem.
- Tempo's metrics-generator derives RED + service-graph metrics from traces and
  remote-writes them into Prometheus (which runs with
  `--web.enable-remote-write-receiver` and exemplar storage) — that's what
  powers Grafana's service graph.
- Prometheus also scrapes node-exporter, redis-exporter, one postgres-exporter
  per DB, nginx-exporter (the edge, via nginx's `stub_status` on an
  internal-only port 8081), and (k8s only) kubelet cAdvisor +
  kube-state-metrics. The edge signal worth alerting on is
  `nginx_connections_active` / `_waiting`: idle is ~2, and under a real
  port-exhaustion failure they hit 616/601 while the request rate was still
  climbing — they move *before* users see 502s. Note that
  `nginx_connections_accepted` vs `_handled` does **not** catch that failure:
  those count *inbound* connection acceptance, and outbound (upstream) port
  exhaustion leaves them identical. The diagnosis comes from the logs instead —
  a 502 with `upstream_connect_s` of `-` means nginx never connected, so the
  request reached no service and appears in no service log.
- The outbox emits the repo's first hand-written app metrics via the OTel
  metrics API (`_shared/otel.ts`): `outbox_jobs_total{queue,result}` and
  `outbox_queue_depth{queue,state}` (fed from pg-boss's `monitor-states`).
  DLQ size is just `outbox_queue_depth{queue=~".+-dlq", state="created"}`.
- Grafana provisions all datasources (Prometheus, Loki, Tempo, Pyroscope,
  Redis, the 4 Postgres DBs) and four dashboards from
  [observability/grafana/provisioning/](../blackbox/observability/grafana/provisioning/),
  including
  [order-traceability.json](../blackbox/observability/grafana/dashboards/order-traceability.json)
  — the "one order, every signal" drill-down board.

### Profiles (continuous profiling)

- [Pyroscope](https://grafana.com/oss/pyroscope/) runs as one more container;
  every node service pushes wall + CPU profiles to it via
  [\_shared/profiling.ts](../blackbox/services/_shared/profiling.ts)
  (`@pyroscope/nodejs`, imported first thing in each `index.ts`, no-op unless
  `PYROSCOPE_SERVER_ADDRESS` is set).
- The profile's `service_name` label is `OTEL_SERVICE_NAME` — the same value as
  the span's `service.name` resource attribute. That equality powers
  **traces → profiles**: the Grafana Tempo datasource's `tracesToProfiles`
  config joins the two.
- **Span profiles**: Grafana's *Profiles for this span* button additionally
  needs a `pyroscope.profile.id` attribute on the span and a matching `span_id`
  label on the profile samples. Grafana ships SDK integrations for Go, Java,
  Python and Ruby — but not Node — so `profiling.ts` includes a ~20-line span
  processor mirroring
  [otel-profiling-go](https://github.com/grafana/otel-profiling-go): every
  *local root* span gets the attribute, and samples collected while it runs get
  the `span_id` label. It attaches to the zero-code-installed tracer provider
  at import time (`trace.getTracerProvider().getDelegate().addSpanProcessor`),
  so the `auto-instrumentations-node/register` setup stays untouched. Labels
  are process-global, so overlapping requests can cross-attribute samples — a
  documented POC shortcut.

## Deploy targets

| Target | Entry point | Notes |
|---|---|---|
| Docker Compose (primary) | [blackbox/docker-compose.yml](../blackbox/docker-compose.yml) | Everything incl. full obs stack; host ports 8080 (app), 3000 (Grafana), 9090 (Prometheus) |
| Kubernetes — app cluster | `kubectl apply -k blackbox/k8s/app/` | App, DBs, and the telemetry edge; see below |
| Kubernetes — obs cluster | `kubectl apply -k blackbox/k8s/observability/` | Grafana/Prometheus/Loki/Tempo/Pyroscope |
| kind (local k8s) | [terraform/kind/](../blackbox/terraform/kind/) | Two clusters (`blackbox-app`, `blackbox-obs`) on the shared `kind` docker network; wired by [scripts/setup-clusters.sh](../blackbox/scripts/setup-clusters.sh) |
| AWS EKS | [terraform/eks/](../blackbox/terraform/eks/) | Skeleton only (VPC + EKS + ECR) — validated, never applied |
| ArgoCD | [argocd/](../blackbox/argocd/) | Runs on the obs cluster; AppProject + two auto-sync Applications (prune + selfHeal), one per cluster |

## Two-cluster topology

The k8s deployment is split so observability can be operated (and later
hosted) separately from the app. Cluster 1 (`blackbox-app`) runs the
application and a thin **telemetry edge**; cluster 2 (`blackbox-obs`) runs
the observability backends plus ArgoCD, which deploys to both clusters. All
telemetry crosses the cluster boundary as *pushes* from the app side, so the
obs cluster needs no scrape access into the app cluster:

```mermaid
flowchart LR
    subgraph C1["cluster 1: blackbox-app (k8s/app)"]
        SVC[services + frontend]
        DBS[(4x Postgres + Redis)]
        COL[otel-collector]
        PAG[prom-agent]
        PT[promtail DaemonSet]
        EXP[exporters + kube-state-metrics]
        SVC --> COL
        PAG --> COL
        PAG --> EXP
    end
    subgraph C2["cluster 2: blackbox-obs (k8s/observability)"]
        TEMPO[Tempo]
        PROM[Prometheus]
        LOKI[Loki]
        PYRO[Pyroscope]
        GRAF[Grafana]
        CD[ArgoCD]
    end
    COL -->|"OTLP traces :30318"| TEMPO
    PAG -->|"remote_write :30990"| PROM
    PT -->|"push :30310"| LOKI
    SVC -->|"profiles :30440"| PYRO
    GRAF -->|"SQL/Redis :3043x"| DBS
    CD -->|"deploys k8s/app"| C1
```

The pieces:

- **App cluster telemetry edge** — otel-collector (OTLP ingest, forwards
  traces to Tempo), a Prometheus in **agent mode**
  ([prom-agent-config.yaml](../blackbox/k8s/app/prom-agent-config.yaml)) that
  scrapes everything local (collector, exporters, kube-state-metrics, kubelet
  cAdvisor) and remote-writes it to the obs Prometheus, and promtail pushing
  pod logs to Loki. Labels are unchanged, so all dashboards work as before.
- **Cross-cluster networking** — both kind clusters sit on the shared `kind`
  docker network (the local stand-in for "same VPC"). Everything that crosses
  clusters goes through fixed NodePorts
  ([app](../blackbox/k8s/app/external-services.yaml),
  [obs](../blackbox/k8s/observability/external-services.yaml)), addressed by
  the peer's node container name (`blackbox-obs-control-plane`,
  `blackbox-app-control-plane`). Pods resolve those names via a CoreDNS
  `hosts` entry that [setup-clusters.sh](../blackbox/scripts/setup-clusters.sh)
  pins to the peer's docker-network IP on each cluster.
- **ArgoCD multi-cluster** — ArgoCD lives on the obs cluster.
  `blackbox-obs` deploys in-cluster; `blackbox-app` targets
  `https://blackbox-app-control-plane:6443`, registered declaratively by the
  setup script (a `cluster` Secret built from `kind get kubeconfig
  --internal`). The same CoreDNS entry makes the API server name resolvable.
- **Grafana → app cluster** — the direct SQL/Redis datasources (used by the
  order-traceability dashboard) dial back into the app cluster's DB NodePorts.
  This is the only obs→app dependency.

The [app kustomization](../blackbox/k8s/app/kustomization.yaml) does the
per-Deployment heavy lifting: it generates ConfigMaps for the edge configs and
applies two patches — one strips `spec.replicas` and adds resource requests
(`cpu: 100m` / `memory: 128Mi`) so the HPAs own scaling, and one injects the
OTel env vars, with `OTEL_SERVICE_NAME` taken from the pod's `app` label via
fieldRef.

**Autoscaling**: [hpa.yaml](../blackbox/k8s/app/hpa.yaml) defines one HPA per
stateless service + frontend (7 total): min 2, max 5, target 70% CPU. Requires
metrics-server (app cluster only).

## Gotchas / known issues

- **Duplicated observability configs**: `blackbox/observability/*` (compose)
  and the k8s ConfigMap sources (`blackbox/k8s/observability/*-config.yaml`,
  `blackbox/k8s/app/*-config.yaml`) are deliberate copies — kustomize can't
  reference files outside its root. If you change a collector/Tempo/Loki/
  datasource config, **change both** (they diverge only in cross-cluster
  endpoints).
- **ArgoCD branch pin**: [application-app.yaml](../blackbox/argocd/application-app.yaml)
  and [application-obs.yaml](../blackbox/argocd/application-obs.yaml) pin
  `targetRevision` to the feature branch; point them at `main` after merge.
- **Cross-cluster endpoints are unauthenticated NodePorts** — fine on a local
  docker network, but the real-VPC version wants LBs/mesh + auth in front of
  Tempo/Loki/Prometheus/Pyroscope and the DB ports.
- **Nothing persists in the obs stack on k8s** — Tempo/Loki/Prometheus/Grafana
  use `emptyDir`; a pod restart wipes history.
- Security shortcuts are POC-deliberate and marked with `ponytail:` comments —
  shared HS256 secret, shared internal token, committed dev-grade k8s Secret.
  See "Deliberate shortcuts" in the [blackbox README](../blackbox/README.md).
