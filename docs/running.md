# Running the stack: Kubernetes, ArgoCD, and the observability tour

Developer walkthrough for everything beyond `docker compose up`: running on
Kubernetes (kind), GitOps with ArgoCD, autoscaling, and actually *using*
Grafana/Tempo/Loki/Prometheus once they're up. Quick-start commands also live
in the [blackbox README](../blackbox/README.md); this doc adds verification
steps, usage, and troubleshooting.

All commands run from `blackbox/` unless noted.

## Which target?

| Target | Use when | App | Grafana | Prometheus |
|---|---|---|---|---|
| Docker Compose | day-to-day dev | http://localhost:8080 | http://localhost:3000 | http://localhost:9090 |
| kind, two clusters (k8s) | testing manifests, HPA, ArgoCD, the app/obs split | http://localhost | http://grafana.localhost:8080 | http://prometheus.localhost:8080 |

On kind the stack spans **two clusters** on the shared `kind` docker network
(the local stand-in for two clusters in one VPC): `blackbox-app` runs the app
+ a telemetry edge that *pushes* everything out, `blackbox-obs` runs
Grafana/Prometheus/Loki/Tempo/Pyroscope + ArgoCD — see the
[two-cluster topology](architecture.md#two-cluster-topology).

Grafana runs with anonymous admin (no login) on both targets.

Every screenshot in this guide comes from a real run of these exact steps.

## The app, step by step

Identical on both targets (screenshots from compose, `http://localhost:8080`).

**1. Sign in** — register any email/password:

![Sign-in screen](images/app-01-signin.png)

**2. Browse** — three demo products are seeded on first boot; orders and the
live event feed are empty:

![Products after login](images/app-02-products.png)

**3. Order** — the order appears as `pending`, and `order.created` arrives on
the websocket feed a moment later (published by order-service through Redis,
fanned out by realtime-service):

![Pending order with first live event](images/app-03-order-pending.png)

**4. Pay** — the badge flips to `paid` and two more events land
(`order.updated`, `payment.succeeded`). This is the full loop: REST write →
Redis pub/sub → websocket push:

![Paid order with all three live events](images/app-04-paid-events.png)

## Kubernetes on kind (two clusters)

### 1. Create the clusters

```sh
cd terraform/kind
kind create cluster --name blackbox-app --config kind-app.yaml
kind create cluster --name blackbox-obs --config kind-obs.yaml
```

(`terraform init && terraform apply` defines the same pair, but the
tehcyx/kind provider can hang indefinitely on some Docker Desktop setups —
the kind CLI is the reliable path; both land on the same `kind` docker
network either way.)

`blackbox-app` maps host ports 80/443 (the app ingress at `http://localhost`);
`blackbox-obs` maps 8080/8443 (Grafana/Prometheus ingress).

### 2. Build and load the images

kind can't pull from your local Docker daemon — images must be loaded into the
**app** cluster's node explicitly:

```sh
cd ../..   # back to blackbox/
docker compose build
for svc in api-gateway auth-service product-service order-service payment-service realtime-service frontend; do
  docker tag "blackbox-${svc}" "blackbox/${svc}:latest"
  kind load docker-image "blackbox/${svc}:latest" --name blackbox-app
done
```

### 3. Wire everything: `setup-clusters.sh`

```sh
./scripts/setup-clusters.sh
```

One idempotent script ([source](../blackbox/scripts/setup-clusters.sh)) does
what used to be manual steps 2-5, in order:

1. **ingress-nginx** on both clusters; **metrics-server** (with
   `--kubelet-insecure-tls`) on the app cluster — the HPAs live there.
2. **Cross-cluster DNS** — pods resolve via CoreDNS, which knows nothing about
   docker's DNS, so the script pins each cluster's CoreDNS with a `hosts`
   entry mapping the *peer's* node container name
   (`blackbox-obs-control-plane` / `blackbox-app-control-plane`) to its IP on
   the `kind` docker network. Every cross-cluster endpoint in the manifests
   uses those names + fixed NodePorts.
3. **ArgoCD** on the obs cluster, plus a declarative registration of the app
   cluster (a `cluster`-type Secret built from
   `kind get kubeconfig --internal --name blackbox-app`).
4. `kubectl apply -f argocd/` — the AppProject and both Applications.

### 4. Verify

```sh
kubectl --context kind-blackbox-obs -n argocd get applications   # both Synced/Healthy
kubectl --context kind-blackbox-app -n blackbox get pods         # app + telemetry edge
kubectl --context kind-blackbox-obs -n blackbox get pods         # grafana/prometheus/loki/tempo/pyroscope
```

Expect on the **app** cluster: 4 Postgres StatefulSet pods, redis, the 6
services + frontend (2 replicas each — HPA minimum), otel-collector,
prom-agent, promtail, kube-state-metrics, and the DB/redis exporters. On the
**obs** cluster: grafana, prometheus, loki, tempo, pyroscope.

Sanity checks:

```sh
curl -s http://localhost/api/products | head -c 200    # app cluster, via ingress → gateway
curl -s -H 'Host: grafana.localhost' http://localhost:8080/api/health   # obs cluster
kubectl --context kind-blackbox-app -n blackbox get hpa   # TARGETS shows %, not <unknown>
```

Then open http://localhost and click through register → order → pay, and
http://grafana.localhost:8080 for Grafana.

### Redeploying after a code change

```sh
docker compose build <svc>
docker tag blackbox-<svc> blackbox/<svc>:latest
kind load docker-image blackbox/<svc>:latest --name blackbox-app
kubectl --context kind-blackbox-app -n blackbox rollout restart deployment <svc>
```

(Images are tagged `:latest`, so a restart re-reads the loaded image — there's
no registry or image digest pinning in this POC.)

### Teardown

```sh
kind delete cluster --name blackbox-app
kind delete cluster --name blackbox-obs
```

## Autoscaling (HPA)

[k8s/app/hpa.yaml](../blackbox/k8s/app/hpa.yaml): one HPA per stateless service +
frontend, min 2 / max 5 replicas, target 70% average CPU (of the 100m request
injected by the kustomization patch — so ~70m per pod triggers scaling).

Watch it react:

```sh
kubectl --context kind-blackbox-app -n blackbox get hpa -w
```

Generate load in another shell (any traffic through the gateway works):

```sh
while true; do curl -s -o /dev/null http://localhost/api/products; done
```

Within a minute or two the loaded services scale toward 5 replicas; a few
minutes after you stop, they scale back down to 2. A real run, ~3 minutes into
the load:

```
NAME               REFERENCE                     TARGETS        MINPODS   MAXPODS   REPLICAS
api-gateway        Deployment/api-gateway        cpu: 49%/70%   2         5         5
product-service    Deployment/product-service    cpu: 34%/70%   2         5         4
auth-service       Deployment/auth-service       cpu: 4%/70%    2         5         2
...
```

The "Infra health & scaling" Grafana dashboard shows the same story — the
*HPA replicas: current vs desired* panel below caught a scale-up to 5 and the
scale-down back to 2 (replica counts come from kube-state-metrics):

![Infra dashboard during an HPA scale-up](images/grafana-infra-dashboard.png)

## Load testing (k6)

[blackbox/load/order-flow.js](../blackbox/load/order-flow.js) drives the
**full purchase flow** — register (setup only), create order, pay, then poll
until the outbox worker settles the order to `paid`. That last step is the
point: a plain RPS test only proves the HTTP layer; this one measures the
async **unit of work** end to end (`order_settlement_ms`) and fails its
thresholds if orders don't settle.

```bash
brew install k6
k6 run blackbox/load/order-flow.js          # k8s ingress (default)
```

`BASE_URL=http://localhost:8080/api` targets compose instead; `VUS=40` scales
the virtual users (default 20). Profile: ramp 1m → sustain 3m → drain 30s.
`RATE=26` switches to an **open model** (constant-arrival-rate: 26 purchase
flows started per second for 3m regardless of response times — ~100+ HTTP
req/s) — the right shape for "does the system hold N req/s".
Thresholds: `http_req_failed < 1%`, settlement p95 < 5s, settlement failures
(not paid within 15s) < 1%. Watch the **Outbox health** and **Infra health &
scaling** dashboards while it runs.

### What a real run found (20 VUs, kind cluster)

The first run **failed its settlement thresholds** — and that was the test
doing its job. The HTTP layer was fine (62.7 req/s, 0% errors, p95 46ms;
HPAs scaled api-gateway and order-service 2→5, CPU normalized 183%→66%). But
pg-boss workers were running defaults — batch size 1, ~2s polling ≈ 0.5
jobs/s per pod — so the queues backed up and 82% of orders missed the 15s
settlement window (p95 14s):

![Outbox dashboard: baseline backlog climbing](images/grafana-outbox-load-baseline.png)

Crucially, **nothing was lost**: after the load stopped, the backlog drained
and the audit came back clean — every paid order had exactly one succeeded
payment with the right amount, zero dead letters, zero retries. The unit of
work degraded in *latency*, never in *consistency*.

The fix was worker throughput, not more replicas (workers were poll-bound,
not CPU-bound): `workOutbox` now fetches batches of 25 with 0.5s polling
(`_shared/outbox.ts`). Same test, tuned workers:

| | baseline (defaults) | tuned (batch 25 / 0.5s poll) |
|---|---|---|
| purchase cycles completed | 322 | **4,916** |
| orders settled / s | 0.21 | **18.1** |
| settlement avg / p95 | 7.8s / 14.0s | **324ms / 559ms** |
| settlement failures | 81.7% | **0%** |
| HTTP failures | 0% | 0% (74 req/s) |
| thresholds | ✗ failed | ✓ passed |

The dashboard captured the whole story in one frame — the baseline backlog
plateau, the cliff when the tuned workers deployed and drained it, then the
tuned run holding queue depth at ~0 with ~10x job throughput:

![Outbox dashboard: backlog drained by tuned workers](images/grafana-outbox-load-tuned.png)

Both load waves from the infra side — CPU spikes, HPAs scaling 2→5 (all
three of api-gateway/order/payment hit 5/5 in the tuned run), Postgres commit
rate peaking ~125 tx/s:

![Infra dashboard across both load waves](images/grafana-infra-load-test.png)

Post-run consistency audit (the invariant the outbox/inbox must hold under
load — run the same queries yourself via psql):

```
paid orders == succeeded payments   5,254 == 5,254
payments with amount_cents = 0      0
dead-lettered jobs                  0
jobs that needed a retry            0
```

### 100 req/s across the two-cluster split

Re-run after the app/obs separation (`RATE` mode, telemetry crossing the
cluster boundary the whole time — every number below travelled app cluster →
obs cluster as remote-write/OTLP/push):

| | `RATE=20` | `RATE=25` (~100 req/s) |
|---|---|---|
| HTTP requests / s sustained | 81.2 | **98.9** (18,411 total) |
| HTTP failures | 0% | **0%** (0 of 18,411) |
| HTTP p95 | 25.9ms | 241ms |
| purchase flows settled | 3,601 / 3,601 | **4,500 / 4,500** |
| settlement avg / p95 | 296ms / 520ms | 369ms / 703ms |
| thresholds | ✓ passed | ✓ passed |

So **yes — 100 req/s passes**, with the HPAs scaling api-gateway,
order-service and payment-service 2→5 during the ramp and zero request
failures. The infra dashboard (rendered from the *obs* cluster on data pushed
from the *app* cluster) caught the load waves and the scale-out:

![Infra dashboard during the two-cluster load test](images/two-cluster-infra-load.png)

The outbox stayed at ~0 queue depth with zero dead letters, and the tracing
dashboard's service graph + RED panels ran off Tempo-generated span metrics —
all cross-cluster:

![Outbox dashboard during the two-cluster load test](images/two-cluster-outbox-load.png)

![Tracing dashboard during the two-cluster load test](images/two-cluster-tracing.png)

Pushing further (`RATE=26`, immediately after the earlier waves) found the
knee of *this laptop*, not the architecture: both kind nodes share one Docker
Desktop VM, and with ~40 app pods + the obs stack + 500 k6 VUs on the same
cores, latency ballooned and settlements missed the 15s test window.
Consistency held: after the backlog drained, the audit across **all** waves
(~14k orders) came back clean —

```
paid orders == succeeded payments   13,718 == 13,718
payments with amount_cents = 0      0
dead-lettered jobs                  0
jobs that needed a retry            50 (all eventually succeeded)
```

The only leftovers were 159 `pending` orders with **no payment row at all** —
flows k6 abandoned between `POST /orders` and `POST /payments` under
overload, i.e. requests never made, not updates lost.

## ArgoCD (GitOps, multi-cluster)

ArgoCD runs on the **obs cluster** and deploys to both clusters —
`setup-clusters.sh` installs it, registers the app cluster, and applies
[argocd/](../blackbox/argocd/). What that gives you:

- **AppProject `blackbox`** with two allowed destinations: in-cluster (obs)
  and `https://blackbox-app-control-plane:6443` (the app cluster, reachable
  thanks to the CoreDNS hosts entry the script pins).
- **Application `blackbox-app`** → syncs `blackbox/k8s/app/` to the app
  cluster; **Application `blackbox-obs`** → syncs `blackbox/k8s/observability/`
  in-cluster. Both `prune` + `selfHeal` — ArgoCD owns the `blackbox`
  namespaces and reverts manual `kubectl` edits.

Log in:

```sh
# UI at https://localhost:8081 (self-signed cert), user: admin
kubectl --context kind-blackbox-obs -n argocd port-forward svc/argocd-server 8081:443 &
kubectl --context kind-blackbox-obs -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo
```

Two fields to check in `argocd/application-*.yaml`:

- `repoURL` — must be a remote ArgoCD can reach (the in-cluster ArgoCD cannot
  see your local working copy; it pulls from GitHub).
- `targetRevision` — pinned to the feature branch while it's in review; change
  it to `main` after merge, or the apps deploy stale manifests.

```sh
kubectl --context kind-blackbox-obs -n argocd get applications -w   # wait for Synced / Healthy
```

When it settles both applications show `Synced` / `Healthy` — `blackbox-app`
deploying cross-cluster, `blackbox-obs` in-cluster (real output):

```
NAME           SYNC     HEALTH    DEST                                      PATH
blackbox-app   Synced   Healthy   https://blackbox-app-control-plane:6443   blackbox/k8s/app
blackbox-obs   Synced   Healthy   https://kubernetes.default.svc            blackbox/k8s/observability
```

HPA-scaled ReplicaSets don't fight selfHeal because the app kustomization
strips `spec.replicas`.

Note: images still have to be built and `kind load`-ed by you (step 2 above) —
ArgoCD syncs manifests, nothing builds or pushes images in this POC.

## Using the observability stack

Everything is provisioned — no Grafana setup, no datasource wiring. Generate
some traffic first (click through a purchase at the app URL, or run the smoke
tests) or every screen will be empty.

### Traces (Tempo)

Grafana → Explore → **Tempo** datasource → Search. Filter by service
(`frontend`, `api-gateway`, `order-service`, …).

- Traces **start in the browser** — the frontend exports fetch spans, so a
  single trace covers browser → nginx → gateway → service → DB.
- A purchase trace crosses the Redis pub/sub hop: order/payment publish with
  the trace context embedded, realtime-service continues it in an
  `event.fanout` consumer span. One trace, end to end.
- Spans carry `user.id` and `order.id` attributes — search with
  `{ span.user.id = 1 }` or `{ span.order.id = 3 }` (TraceQL) to find a
  specific user's or order's traces. The values are integers — quoting them
  (`= "1"`) matches nothing.

A payment trace from a real run — 39 spans, rooted in the **frontend** span
the browser exported, descending through the gateway into the services:

![Trace waterfall starting in the browser](images/grafana-trace-waterfall.png)

And the attribute search — `{ span.order.id = 7 }` returns both traces that
touched order 7 (its creation and its payment):

![TraceQL search by order id](images/grafana-traceql-search.png)

### Service graph & RED metrics

Explore → Tempo → **Service Graph** tab, or the *Tracing (RED + service
graph)* dashboard (folder **Blackbox**). Built from span metrics that Tempo's
metrics-generator remote-writes into Prometheus — if the graph is empty, send
traffic and wait ~1 minute for the metrics to accumulate.

### Logs (Loki)

Explore → **Loki**. Useful queries:

```logql
{service="order-service"}                        # same label on compose and k8s
{service=~".+-service"} | json | order_id=`3`    # all logs for order 3
```

(Promtail maps the compose service name / the pod's `app` label to a single
`service` label on both targets; `container` and — on k8s — `namespace`/`pod`
are also available.)

![Loki logs with trace correlation fields](images/grafana-loki-logs.png)

Each request logs one JSON line with `trace_id`/`span_id`/`user_id`/`order_id`.
The `trace_id` field is a **derived-field link** — click it to jump straight
to the trace in Tempo. `/healthz` probes are not logged, by design.

### Metrics (Prometheus)

Prometheus UI: http://localhost:9090 (compose) /
http://prometheus.localhost:8080 (kind, obs cluster).

On compose one Prometheus scrapes everything (12 targets — collector,
node-exporter, redis-exporter, one postgres-exporter per DB):

![Prometheus targets, all up](images/prometheus-targets.png)

On the two-cluster kind setup the same series arrive by **remote-write**: the
app cluster's `prom-agent` scrapes the collector, exporters, kube-state-metrics
and kubelet cAdvisor locally and pushes them to the obs Prometheus (which only
scrapes itself, Tempo, Loki and Grafana directly). Check with
`count(up) by (job)` in the obs Prometheus — all 10 jobs report, even though
9 of the targets live on the other cluster.

### Profiles (Pyroscope)

Every Node service continuously pushes **wall, CPU and heap profiles** to
Pyroscope ([`_shared/profiling.ts`](../blackbox/services/_shared/profiling.ts),
started by a one-line import in each service). The profile's app name is
`OTEL_SERVICE_NAME`, so profiles and traces agree on the service's identity.
Browse them in Explore → **Pyroscope** — profile type `wall-cpu`, label
selector `{service_name="order-service"}` — or hit the raw Pyroscope UI on
http://localhost:4040 (compose).

The headline feature is **traces → profiles**: open any trace, click a span,
and the span detail offers *Profiles for this span* right next to *Logs for
this span* — with the span-scoped flame graph embedded in the drawer:

![Span detail with logs + profiles buttons and embedded flame graph](images/grafana-traces-to-profiles.png)

Clicking it opens the profile in Explore, filtered to that exact span id —
this is the CPU time of *one request*, not the whole process:

![Explore: span-scoped profile with Span ID filter](images/grafana-span-profiles-flamegraph.png)

How the join works (all provisioned, nothing to configure):

- The Tempo datasource's `tracesToProfiles` block points at the Pyroscope
  datasource and maps the span's `service.name` to the `service_name` profile
  label.
- Grafana only shows the button when a span carries a `pyroscope.profile.id`
  attribute. Grafana ships SDK integrations for Go/Java/Python/Ruby but not
  Node, so `profiling.ts` includes a ~20-line span processor (mirroring
  [otel-profiling-go](https://github.com/grafana/otel-profiling-go)): every
  **local root span** gets the attribute, and the profiler samples collected
  while it runs are labeled with `span_id` — Pyroscope indexes that label
  specially and serves the per-span flame graph. Async continuations count
  too: outbox worker jobs and the realtime fanout get their own span profiles.
- Caveat (`ponytail:`): the sample labels are process-global, so overlapping
  requests can cross-attribute samples. Fine for a POC; per-async-context
  propagation is what an official Node integration would add.

### Dashboards

Folder **Blackbox** in Grafana:

- **Infra health & scaling** — per-service CPU/mem, DB/redis health, and (k8s)
  replica counts — the dashboard to watch during the HPA load test.
- **Tracing (RED + service graph)** — request rate/errors/duration per service
  plus the service graph:

![Tracing dashboard with service graph and RED panels](images/grafana-tracing-dashboard.png)

- **Outbox health (pg-boss)** — queue depth by state, job throughput,
  dead-letter queue size (red when non-zero), and the failed-job log stream
  (see next section).
- **Order traceability** — the drill-down board described next.

Grafana also has direct SQL datasources for all 4 Postgres DBs and Redis, so
you can inspect rows (Explore → e.g. **auth_db**) without port-forwarding.

### The order-traceability dashboard: one order, every signal

[order-traceability.json](../blackbox/observability/grafana/dashboards/order-traceability.json)
ties the whole stack together around a single question: *what happened to
order N?* Three textbox variables — **order id**, **user id**, **trace id** —
re-key every panel.

![Order traceability: search, TraceQL results, trace logs](images/grafana-order-traceability-search.png)

The workflow, top to bottom:

1. **Order lifecycle events** (Loki) — one row per lifecycle step, matched by
   `order_id` *or* `user_id`: `POST /orders` (created) → `POST /payments`
   (payment pending) → the outbox job's `PATCH /orders/:id/status` (paid) →
   `payment.succeeded` (finalized). Every `trace_id` cell is a **data link**:
   *Load into this dashboard* rewrites the dashboard variables so all panels
   below jump to that purchase; *Open trace in Explore* goes straight to Tempo.
2. **Traces touching order N** — a TraceQL search (`{ span.order.id = N }`)
   over the domain attributes tagged in `_shared/otel.ts`; typically two hits,
   the order's creation and its payment.
3. **Every log line for the trace** — all services, joined on the `trace_id`
   the access-log middleware stamps on each line.
4. **Trace waterfall** — the full cross-service trace; spans link onward to
   logs and span-scoped profiles (previous section).
5. **DB truth + event bus** — the order row from `order_db`, its payments from
   `payment_db` (direct SQL datasources), and the Redis `publish` rate feeding
   the websocket fanout.
6. **Service graph & RED** — the Tempo-metrics-generator service map plus p95
   latency (the dots are **exemplars** — each links to its trace) and
   request/error rates.
7. **CPU flame graph** — Pyroscope, switchable per service via the
   *flame graph service* variable.

![Order traceability: DB rows, service graph, RED with exemplars, flame graph](images/grafana-order-traceability-bottom.png)

### Outbox, retries, and the DLQ

Payments are asynchronous: `POST /payments` commits a `pending` payment plus
an `order-mark-paid` pg-boss job in one transaction, and the job flips the
order with retries (5 attempts, exponential backoff from 2s, then the
dead-letter queue). Watch it fail and recover:

```bash
docker compose stop order-service
```

Pay an order in the UI (it returns 202 and stays `pending`), then look at the
**Outbox health** dashboard: `order-mark-paid` climbs in `retry` state, the
failed-job panel streams `job_failed` lines, and each line's `trace_id` links
to the Tempo trace where every retry is a span with the exception recorded.

![Outbox health dashboard during an order-service outage](images/grafana-outbox-dashboard.png)

```bash
docker compose start order-service
```

Within a retry interval the job succeeds: the order flips to `paid`, the
payment settles `succeeded`, and the UI catches up via the websocket events.

Useful queries while it's failing:

```
{name="order-mark-paid" && status=error}          # TraceQL: failed job attempts
{service="payment-service"} | json | msg=`job_failed`   # LogQL: with trace_id links
```

Leave order-service down for ~1 minute and the job exhausts its retries and
moves to `order-mark-paid-dlq` — the dashboard's DLQ stat goes red. Inspect
dead letters with plain SQL; pg-boss keeps them in the service's own DB:

```bash
docker compose exec payment-db psql -U payment -d payment_db \
  -c "select id, name, data, output from pgboss.job where name = 'order-mark-paid-dlq'"
```

Re-drive them (move back onto the work queue) once the cause is fixed:

```bash
docker compose exec payment-db psql -U payment -d payment_db -c "
  with moved as (
    delete from pgboss.job where name = 'order-mark-paid-dlq' and state = 'created' returning data
  ) insert into pgboss.job (name, data) select 'order-mark-paid', data from moved"
```

Deliveries are deduplicated on the consumer side: order-service records each
`x-event-id` (the job id, stable across retries) in its `processed_events`
inbox table, so a redelivered job is a 200 no-op — no duplicate `order.updated`
events.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `terraform apply` hangs forever creating the clusters | Known tehcyx/kind provider issue on some Docker Desktop setups — use the kind CLI instead (`kind create cluster --name blackbox-app --config kind-app.yaml`, same for `-obs`). |
| Cross-cluster telemetry missing (no app metrics/logs/traces in Grafana) | The CoreDNS hosts entries are stale — node IPs change when a cluster is recreated. Re-run `./scripts/setup-clusters.sh` (idempotent) to re-pin them. |
| Pods `ErrImagePull` / `ImagePullBackOff` | Images not loaded into kind — redo step 2 (`kind load docker-image ... --name blackbox-app`). |
| HPA `TARGETS` shows `<unknown>` | metrics-server missing or lacks `--kubelet-insecure-tls` on kind — re-run `setup-clusters.sh`; give it ~1 min. |
| `http://localhost` 404 / connection refused | Ingress controller not ready, or the app cluster wasn't created with the port 80/443 mappings (`kind-app.yaml`); Grafana lives on 8080 (`kind-obs.yaml`). |
| `grafana.localhost` doesn't resolve | Most OSes/browsers resolve `*.localhost` to 127.0.0.1; if yours doesn't, add `127.0.0.1 grafana.localhost prometheus.localhost` to `/etc/hosts`. |
| Changed a collector/Tempo/Loki/Grafana config but k8s ignores it | You edited `blackbox/observability/*` — k8s uses the **copies** under `blackbox/k8s/observability/` (obs cluster) and `blackbox/k8s/app/` (telemetry edge); edit both — ArgoCD rolls the pods via the configMapGenerator hash. |
| ArgoCD deploys old manifests | `targetRevision` in `argocd/application-*.yaml` still pins the feature branch — point it at `main` and push your changes to the remote; ArgoCD pulls from GitHub, not your working copy. |
| Manual `kubectl` change keeps reverting | ArgoCD `selfHeal` — that's GitOps working as intended. Change it in git, or delete the Application. |
| Grafana panels empty | No traffic yet — click through a purchase or run the smoke tests; Tempo-derived metrics lag ~1 min. |
| *Profiles for this span* button missing | Only **local root spans** (the first span each service creates) carry `pyroscope.profile.id` — click the service's entry span, not a middleware/pg child span. Profiles also upload every ~10s, so a just-started service has none yet. |
| Tempo/Loki history gone after pod restart | Expected — obs storage is `emptyDir` on k8s (POC shortcut). |
