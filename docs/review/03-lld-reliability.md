# Low-level designs — correctness & reliability

Each LLD is a bounded change with acceptance criteria. Ordered to match the
roadmap phases.

## LLD-R1 · Close the duplicate-payment race

**Problem** ([P0-1](01-architecture-review.md#p0-1--duplicate-payment-race-in-post-payments)):
`FOR UPDATE` on a non-existent row locks nothing; no storage-layer constraint.

**Change** (payment-service):

```sql
-- schema.sql: partial unique index — 'failed' payments may be retried,
-- so uniqueness applies only to live payments
CREATE UNIQUE INDEX IF NOT EXISTS payments_one_live_per_order
  ON payments (order_id) WHERE status <> 'failed';
```

```ts
// POST /payments: replace the FOR UPDATE dance with insert-first and let
// the index arbitrate the race; 23505 = someone else won
try {
  payment = await withOutboxTx(...);           // INSERT + enqueue job
} catch (e) {
  if (e.code === "23505") return res.status(409).json({ error: "payment already exists" });
  throw e;
}
```

**Sequence after the fix:**

```mermaid
sequenceDiagram
    participant A as request A
    participant B as request B (concurrent)
    participant DB as payment_db
    A->>DB: INSERT payments(order_id=7) + job [tx]
    B->>DB: INSERT payments(order_id=7) + job [tx]
    DB-->>A: commit ok
    DB-->>B: 23505 unique_violation → rollback (job never existed)
    B-->>B: 409 payment already exists
```

One consequence worth a line: the index is on `(order_id)` alone (correct —
the invariant is per-order, not per-user), so the 409 path now also fires
when *another user's* payment exists for that order id. The 409 body should
stay generic rather than leak the other payment's details.

**Acceptance:** a concurrency test firing 10 parallel `POST /payments` for
one order yields exactly one non-failed row and one `order-mark-paid` job;
`audit.sh` invariant 3 stays green under `spike-hpa.js`.

## LLD-R2 · Make payment failure a first-class outcome

**Problem** ([P0-2](01-architecture-review.md#p0-2--the-fail-terminal-path-is-a-silent-black-hole)):
declines vanish — no event, no order transition, no trace-correlated log.

**Change:**
1. `fail()` runs inside `withOutboxTx`: update `payments.status='failed'`
   **and** enqueue `publish-event(payment.failed)` atomically.
2. Add order status `payment_failed`; the same PATCH endpoint (guarded by the
   existing inbox) transitions `pending → payment_failed`, so the UI shows a
   truthful terminal state and offers retry. Two code-level gates must open
   for this: the CHECK constraint
   (`order-service/schema.sql:8` allows only `pending|paid`) and the
   endpoint's hard-coded `status !== "paid"` rejection
   (`order-service/src/index.ts:110`). And because schema setup is boot-time
   `CREATE TABLE IF NOT EXISTS`, an existing database will NOT pick up a new
   CHECK — ship an explicit `ALTER TABLE … DROP CONSTRAINT / ADD CONSTRAINT`
   (the pattern already used in `payment-service/schema.sql:11-15`).
3. Replace `console.log` with `recordError` (trace-correlated, span status
   ERROR) — this line is the money path's most important log.
4. Record failed settlements in a second histogram
   (`payment_settlement_failed_duration_ms`) or a `result` attribute, closing
   the acknowledged blind spot (`index.ts:211-212`) that never-settling
   payments are invisible to the SLI.

**Acceptance:** with `PSP_DECLINE_PCT=5`, every declined flow reaches
`payment_failed` visible in the SPA within the settlement deadline; the k6
suite classifies them as `declined` (already implemented in
`load/lib.js`); Loki shows `payment_failed` lines with `trace_id`.

## LLD-R3 · DLQ consumer + replay

**Problem** ([P0-3](01-architecture-review.md#p0-3--dlqs-are-write-only)): dead letters accumulate invisibly, forever.

**Change:** a small `workOutbox` consumer per DLQ that (a) increments
`outbox_jobs_total{queue="…-dlq", result="landed"}`, (b) emits a
`recordError` log with the origin job's `trace_id` (it rides in `job.data.otel`),
and (c) parks the job (pg-boss `complete`) after copying it to a
`dead_letters` table with the payload + error, giving replay a stable home.
Replay = `POST /internal/dlq/:id/replay` (internal-token-guarded) that
re-enqueues the original payload on the origin queue. Alerting on depth is
LLD-O1's job.

**Acceptance:** kill order-service for 3 minutes under load
(the documented chaos drill), watch jobs dead-letter, alert fires, replay
endpoint drains them, `audit.sh` invariant 1 converges to green.

## LLD-R4 · Graceful shutdown (one shared module, every service)

**Problem** ([P1-1](01-architecture-review.md#p1-1--zero-graceful-shutdown-anywhere)): zero SIGTERM handling while HPA makes termination routine.

**Change:** `_shared/shutdown.ts`:

```ts
export function onShutdown(steps: { name: string; fn: () => Promise<void> }[]) {
  let closing = false;
  const handler = async (sig: string) => {
    if (closing) return; closing = true;
    setReady(false);                    // /readyz starts failing NOW
    await sleep(READINESS_DRAIN_MS);    // let endpoints controller notice (~2×period)
    for (const s of steps) await s.fn().catch(e => recordError(e, `shutdown:${s.name}`));
    process.exit(0);
  };
  process.on("SIGTERM", handler); process.on("SIGINT", handler);
}
```

Per-service step lists: HTTP `server.close()` → `boss.stop({ graceful: true })`
(finish in-flight jobs, stop polling) → `pool.end()` → (realtime)
`io.close()` with a client-visible `server_shutdown` event so the SPA
reconnects proactively. Manifests add `terminationGracePeriodSeconds: 30`;
no `preStop` needed once `/readyz` flips first.

**Acceptance:** `kubectl rollout restart` under `soak.js` load produces zero
`http_req_failed` and zero `ws_events_lost`; scale 5→2 mid-load leaves no
`active`-stuck pg-boss jobs.

## LLD-R5 · Real readiness, liveness, QoS, PDBs

**Change set** (manifests + one endpoint per service):
- `/readyz`: checks `pool.query("SELECT 1")` (and Redis ping where used),
  plus the shutdown flag from LLD-R4. `/healthz` stays static and becomes the
  **liveness** probe (restart only if the event loop is truly wedged) with
  `timeoutSeconds: 3`, `failureThreshold: 3`.
- Probes for the telemetry edge: collector `:13133` health_check extension,
  prom-agent `/-/ready`, promtail `/ready`; obs cluster likewise.
- Fix the kustomize patch scope: name-filtered patches (or a
  `LabelSelector`-scoped patch) so StatefulSets/DaemonSets get requests too.
  Databases: `requests = limits` (Guaranteed QoS), e.g. `500m/512Mi` to start.
  Right-size Node services from the Pyroscope/cAdvisor data already collected
  (128Mi is below a Node 20 + OTel SDK RSS).
- PDBs: `minAvailable: 1` for every 2-replica service and each database.
- Restore psp-mock `replicas: 2` via a name-filtered exception, and give its
  idempotency store a real home (its own SQLite/Postgres, or accept
  single-replica and document it — either is fine for a mock; what's not fine
  is topology-by-accident).

**Acceptance:** `kustomize build` diff shows requests on all 23 app-cluster
workloads (18 Deployments, 4 StatefulSets, 1 DaemonSet);
`kubectl drain` of the (only) node is blocked by PDBs rather than silently
evicting the databases first.

## LLD-R6 · Timeouts, bulkhead, and rate limits at the edges

- `order-service:40`: `AbortSignal.timeout(3000)` + map timeout to 503 with
  a client-readable error (matches payment-service's existing pattern).
- Gateway: `proxyTimeout: 10_000, timeout: 15_000` on every proxied route;
  `express-rate-limit` on `/auth/login` + `/auth/register` (bcrypt DoS).
- PSP bulkhead: cap in-flight PSP calls per worker (simple semaphore, size
  ~8) + a breaker (opossum or 30 lines hand-rolled: open after 5 consecutive
  failures, half-open probe every 10s). Breaker-open → job throws →
  existing retry/backoff machinery does the rest — no new failure semantics.

## LLD-R7 · Realtime delivery you can trust

1. **Ingress cookie affinity** (`nginx.ingress.kubernetes.io/affinity: cookie`,
   `affinity-mode: persistent` on the `/socket.io` path) — makes the existing
   comment true.
2. **socket.io Redis adapter** so any pod can emit to any room regardless of
   which pod holds the socket (removes the affinity dependency for emits).
3. **Replay on reconnect:** order/payment services already write every event
   to the outbox; add `GET /orders?since=<cursor>` usage in the SPA's
   `connect` handler (it already refetches — formalize it) and emit a
   `resync` hint on `server_shutdown`. This upgrades the last hop to
   effectively-once *for the UI*, which is the actual requirement.
4. Redis: StatefulSet + `strategy: Recreate`-equivalent (single replica,
   brief gap beats split-brain pub/sub), `requirepass` from Secret,
   `appendonly yes`.
5. `sub.subscribe().catch()` + retry loop; install the `observability`
   middleware so the tier logs like the rest.

**Acceptance:** `ws-fanout.js` runs green (0 lost events) across a
`kubectl rollout restart realtime-service` and a Redis pod delete.

## LLD-R8 · GitOps that can't sabotage you

- `targetRevision: main` in both Applications; CI job greps for anything else
  and fails the PR (the pin has already been re-pointed by hand twice —
  automation, not discipline).
- AppProject: `sourceRepos` pinned to the one repo; drop
  `ClusterRole`/`ClusterRoleBinding` from the whitelist (nothing in
  `k8s/app`/`k8s/observability` needs them except promtail/KSM RBAC — move
  those to a narrowly-whitelisted bootstrap layer).
- Image digests: CI builds push `blackbox/<svc>@sha256:…` tags and bumps a
  kustomize `images:` transformer (or ArgoCD Image Updater) — a rebuild
  becomes a Git diff, restoring "Synced means running the new code".
- Bootstrap: pin ingress-nginx/metrics-server/ArgoCD manifests to versioned
  URLs; replace CoreDNS `sed` surgery with a kustomize-managed ConfigMap.

## LLD-R9 · Scale on the signals that actually move

**Problem** ([P1-9](01-architecture-review.md#p1-9--hpa-scales-on-the-wrong-signal)):
CPU-only HPAs on a 100m request (threshold = 70 millicores) pin to max under
any load, while the two real bottlenecks — outbox queue depth and websocket
connection count — never touch CPU.

**Change:**
1. **KEDA `ScaledObject`** on order- and payment-service using a Prometheus
   trigger over `outbox_queue_depth{state="created"}` (the metric that
   predicted the documented settlement incident), threshold ~50 jobs/replica,
   alongside the existing CPU target as a floor.
2. **HPA `behavior:` blocks everywhere:** scale-up capped at 100%/15s (the
   default burst is fine, make it explicit); scale-down 10%/60s with a 300s
   stabilization window — today's implicit defaults, written down so the
   spike test's expectations are contractual, not accidental.
3. **realtime-service:** scale on connection count — expose
   `socket_io_connected_clients` as a gauge (trivial with the existing meter
   plumbing) and drive KEDA from it; CPU stays as a secondary trigger.
4. Right-size requests first (LLD-R5) — autoscaling math on top of wrong
   requests automates the wrong answer.

**Acceptance:** `spike-hpa.js` shows scale-up driven by queue depth arriving
*before* settlement latency degrades (today it arrives after, via CPU);
`ws-fanout.js` shows realtime replicas tracking connections, not flatlining
at 2.
