# Architecture review — full findings

Ranked by severity. **P0** = correctness of the money path / active harm.
**P1** = reliability under normal operations (deploys, scale events, restarts).
**P2** = detection, security, scale. **P3** = engineering hygiene.
Citations are `file:line` at commit `005f5b8`, relative to `blackbox/`
unless the path starts with `docs/` or `blackbox/` is written explicitly.

## P0 — Correctness

### P0-1 · Duplicate-payment race in `POST /payments`
`blackbox/services/payment-service/src/index.ts:75-81` guards with
`SELECT … FOR UPDATE`, but `FOR UPDATE` locks *rows that exist* — when no
payment row exists yet it locks nothing, so two concurrent requests both see
zero rows and both insert. `payment-service/schema.sql` has **no unique
constraint on `order_id`**. Result: two `payments` rows, two `order-mark-paid`
jobs, two `order.updated` events, two settlement histogram samples. The
customer avoids a double *charge* only because the PSP idempotency key is
order-scoped (`index.ts:172`) — the invariant lives at the vendor.
**Fix (LLD-R1):** `CREATE UNIQUE INDEX payments_order_live ON payments
(order_id) WHERE status <> 'failed';` plus insert-or-conflict handling.

### P0-2 · The `fail()` terminal path is a silent black hole
`payment-service/src/index.ts:147-150`: writes `status='failed'` **outside
any transaction**, emits **no event**, and logs with bare `console.log` — no
`trace_id`, no span error. The order stays `pending` forever; the SPA is
never told; the settlement histogram (which only records completions,
acknowledged at `index.ts:211-212`) never sees it. psp-mock declines 0.5% of
charges *by design* (`psp-mock/src/index.ts:31`), so this path runs
constantly. **Fix (LLD-R2):** make failure a first-class outcome — same
outbox transaction, `payment.failed` event, order → `payment_failed` status,
`recordError` with trace context.

### P0-3 · DLQs are write-only
`publish-event-dlq` and `order-mark-paid-dlq` are declared
(`payment-service/src/index.ts:121-126`, `order-service/src/index.ts:155-156`)
but nothing consumes them, nothing alerts on them, and there is no replay
tool. Dead letters are visible only if a human opens the DLQ dashboard.
**Fix (LLD-R3 + LLD-O1):** alert on `outbox_queue_depth{queue=~".+-dlq"} > 0`;
add a replay endpoint/CLI.

### P0-4 · psp-mock's declared topology is not what runs
Three compounding defects around the one synchronous third-party dependency
in the purchase path:
1. The blanket kustomize patch (`k8s/app/kustomization.yaml:47-57`, targets
   `kind: Deployment` with **no name filter**) strips `/spec/replicas` from
   every Deployment — silently demoting psp-mock's deliberate `replicas: 2`
   (`k8s/app/psp-mock.yaml:24`; the file's header comment at `:1-6` explains
   at length why the count must stay fixed) to **1**.
2. Its idempotency store is a per-process `Map` (`psp-mock/src/index.ts:65`)
   — at 2 replicas, a retry landing on the other pod re-captures; and
   `charges.clear()` at 50k entries (`:126`) wipes the store entirely.
3. It is **missing from the documented image build/load loop**
   (`docs/running.md:79`, `blackbox/README.md:118` — both iterate 7 services)
   — following the docs verbatim yields `ImagePullBackOff` and every payment
   fails. It also has no HPA, pinned while everything around it scales 2→5.

### P0-5 · ArgoCD stale-branch pin + selfHeal + prune
`argocd/application-app.yaml:12` and `application-obs.yaml:13` pin
`targetRevision: claude/multi-cluster-k8s-observability-790e13` — a stale
*ancestor* of `main`, one merge behind it. With `selfHeal: true` +
`prune: true`, ArgoCD **reverts any manual fix within ~3 minutes and prunes
anything not in the stale branch**. The pin has been re-pointed by hand twice
already (`main` at creation → `4410ac7` → `4fa61a4`, three distinct values);
the repo documents the resulting
incident class in three places (`docs/running.md:334,588`,
`docs/architecture.md:341`). This is also the failure that broke a prior 50-VU
load test. **Fix:** pin `main`, add a CI check failing any PR where
`targetRevision` ≠ `main`/a release tag.

## P1 — Reliability

### P1-1 · Zero graceful shutdown, anywhere
A repo-wide grep for `SIGTERM|process.on` across all services: **zero
matches**. No `server.close()`, no `boss.stop()`, no `pool.end()`, no socket
drain; no `preStop`, no `terminationGracePeriodSeconds`, and **zero
PodDisruptionBudgets** in the cluster manifests. HPA scale-in
(min 2 / max 5, `k8s/app/hpa.yaml`) makes termination routine: every
scale-down SIGKILLs pg-boss workers mid-charge and drops live websockets.

### P1-2 · Health probes that cannot fail, and no liveness at all
Every `/healthz` returns a static literal without touching the DB pool or
Redis (`order-service/src/index.ts:27` and siblings) and is wired as the
**readiness** probe — a pod whose DB is gone still takes traffic. Repo-wide:
**zero liveness probes, zero startup probes**; the obs-cluster components
(collector, prom-agent, Loki, Tempo, Prometheus, Pyroscope, Grafana) have
**no probes of any kind** — a wedged collector means total telemetry loss
with a green dashboard. Probe specs set only `periodSeconds: 5`, inheriting a
1s timeout that will flap under GC pressure.

### P1-3 · Missing timeout on the one user-facing internal call
`order-service/src/index.ts:40` fetches product-service with **no deadline**
inside `POST /orders`; payment-service, by contrast, deadlines every outbound
call. The gateway (`http-proxy-middleware` v2) also runs without
`proxyTimeout`. A hung product-service converts directly into unbounded
connection growth at the front door.

### P1-4 · QoS is inverted: the databases evict first
The requests patch (`k8s/app/kustomization.yaml:47-57`) targets
`kind: Deployment` only — the four Postgres **StatefulSets** and the promtail
DaemonSet get no requests at all → **BestEffort QoS** → under node memory
pressure the kubelet evicts the databases *before* the stateless services
they serve (patch scope: `k8s/app/kustomization.yaml:47-57`). No limits
anywhere; uniform `100m/128Mi` requests for wildly different workloads make
the 70%-CPU HPA target 70 millicores — trivially crossed, so HPAs pin to max
under any real load.

### P1-5 · Single-replica everything stateful, no backups, ephemeral telemetry
4× Postgres `replicas: 1` on 1Gi node-local PVCs; **zero** backup artifacts
repo-wide (no CronJob/pg_dump/snapshot/Velero) — and pg-boss queues + DLQ
contents live in those same databases. Obs-cluster storage is all `emptyDir`
(Prometheus/Loki/Tempo/Pyroscope; Grafana has no volume) — a pod restart
erases history, including the evidence for the incident that caused it.

### P1-6 · Redis rollouts silently drop realtime events
Redis is a `Deployment` (`k8s/app/redis.yaml:13`) — default rolling update
briefly runs **two** Redis pods behind one Service, so pub/sub subscribers
on the old pod miss events published via the new one. No persistence, no
`requirepass`, exposed on NodePort 30379. The last hop (Redis→websocket) is
at-most-once with no replay; the SPA only self-corrects if *some* event
arrives.

### P1-7 · Socket.io affinity is a no-op
`realtime-service.yaml:15` sets `sessionAffinity: ClientIP`, but traffic
arrives via the Ingress (`ingress.yaml:18-24`), and ingress-nginx
load-balances across pod endpoints directly — Service affinity never engages,
and there is no cookie-affinity annotation. With HPA min 2, polling-transport
handshakes can land on the wrong pod. `sub.subscribe(...)` at
`realtime-service/src/index.ts:44` also has no `.catch()` — Redis being
unreachable at boot is an unhandled rejection crash-loop.

### P1-8 · No bulkhead around the PSP
`_shared/outbox.ts:167` runs `batchSize: 25` through `Promise.all` with no
circuit breaker: a degraded PSP means 25 concurrent 10s-timeout calls per
poll per replica — the classic pool-exhaustion shape.

### P1-9 · HPA scales on the wrong signal
All 7 HPAs target CPU only, yet the documented settlement incident
(`docs/running.md:214-231`) was poll-bound worker throughput — more replicas
would not have helped, and `outbox_queue_depth` (already emitted — gauge
created at `services/_shared/outbox.ts:55`) is the signal that predicted it. The realtime tier is
connection-bound, which barely moves CPU. No `behavior:` blocks anywhere;
psp-mock/redis/collector/exporters have no HPA and no headroom strategy.

## P2 — Detection, security, scale

### P2-1 · Zero alerting / SLOs (the biggest capability gap)
Verified exhaustively: no `rule_files`, no recording rules, no Alertmanager,
no Grafana alerting provisioning, no Loki ruler, no SLO or burn-rate
definition anywhere. The one documented alerting *intent*
(`docs/architecture.md:204` — `nginx_connections_active/_waiting`) has no
implementation, and three config comments still recommend the
accepted-vs-handled signal that the same doc proves doesn't work.

### P2-2 · The pipeline will fall over exactly when needed
Both collector pipelines are literally `[batch]` — no `memory_limiter`, no
`sending_queue`/retry, no cardinality controls.
`resource_to_telemetry_conversion: enabled` promotes every resource attribute
(including `service.instance.id`) to Prometheus labels — **every pod restart
or HPA scale event mints a fresh series for every metric**. 100% trace
sampling with no tail-sampling story; and since RED metrics are generated in
Tempo *post-ingest*, naively adding head sampling later would silently corrupt
every RED dashboard (migration order documented in LLD-O2). Collector
self-metrics are scraped but never dashboarded or alerted
(`otelcol_exporter_send_failed_spans` is invisible). Loki has no retention,
no compactor, and **no `limits_config`** — logs never expire and nothing
bounds ingest.

### P2-3 · Security posture
All flagged `ponytail:` (deliberate), but the aggregate is material:
committed plaintext secrets that `selfHeal` makes **unrotatable by hand**
(`k8s/app/secrets.yaml:9-11`); hardcoded secret fallbacks in code
(`_shared/auth.ts:7,86` — a missing env var silently signs JWTs with a
committed value); anonymous-**Admin** Grafana holding live SQL datasources
into all four service DBs (an unauthenticated SQL gateway, plus
string-interpolated dashboard variables = injection surface); unauthenticated
NodePorts exposing every Postgres, Redis, and the Prometheus **remote-write
receiver** (metric poisoning); `POST /products` requires no auth
(`product-service/src/index.ts:40`) and is publicly routed; no rate limit on
`/login` with inline bcrypt (CPU DoS); JWT in `localStorage`; zero
NetworkPolicies, zero TLS, zero securityContexts; ArgoCD AppProject with
`sourceRepos: ["*"]` **plus** ClusterRole/ClusterRoleBinding whitelist = a
cluster-admin escalation path.

### P2-4 · Trace-correlation regressions (drift within a strength)
`auth-service:17` and `product-service:15` use bare `console.error` — their
500s carry no `trace_id`; `payment-service:149` logs `payment_failed` with
`console.log` — the most operationally important line in the system is
uncorrelated; realtime-service never installs the `observability` middleware
— the fan-out tier is log-invisible. Exemplars are wired end-to-end but
enabled on exactly one panel; the settlement-latency panels lack them.

## P3 — Hygiene

- **Zero CI** (no `.github/`), zero lint, typecheck only inside `docker build`;
  **zero unit tests** — the outbox/inbox core, the hand-rolled JWT, and both
  documented near-miss bugs (double charge, wrongly dead-lettered jobs) have
  no regression tests. Lockfiles are gitignored → builds unreproducible.
- `:latest` images + `IfNotPresent` + GitOps = rebuilds produce no manifest
  diff; ArgoCD reports Synced while running old code. No digest pinning.
- Boot-time `CREATE TABLE IF NOT EXISTS` instead of migrations; concurrent
  first-boot DDL races (HPA min 2 makes double-seed the normal case —
  `product-service/src/index.ts:59-74`).
- `products.stock` is decorative — never read or decremented; unbounded `qty`
  overflows `INTEGER` `amount_cents` (`order-service/src/index.ts:36`,
  `schema.sql:7`).
- Bootstrap applies three **unpinned upstream manifests** (ingress-nginx from
  `main`, metrics-server `latest`, ArgoCD `stable`) and hand-patches CoreDNS
  with a Docker IP that dies on cluster restart (`scripts/setup-clusters.sh`).
- Terraform: no remote state/locking; the EKS skeleton cannot run this
  workload (no EBS CSI addon → PVCs never bind; t3.medium×2 vs ~4.6 vCPU of
  requests at HPA max; public API endpoint unrestricted; K8s 1.29 EOL-adjacent;
  single NAT gateway; only **one** cluster — the two-cluster architecture has
  no AWS expression).
- Compose/k8s observability configs and all six dashboards are hand-synced
  duplicates; `infra-health.json` has already forked. Nothing enforces parity.
- Docs drift: psp-mock appears nowhere in `docs/` despite reshaping the
  failure model and invalidating the published load-test thresholds
  (see [06-load-testing.md](06-load-testing.md)). `docs/api.md` has drifted
  too: it omits the real `409` conflict on `POST /payments`
  (`payment-service/src/index.ts:99-102`) and describes the
  `payment.succeeded` payload as `{payment, orderId}` where the code emits
  `{paymentId, orderId, amount_cents, chargeId}`.
