# Enhancement roadmap

Four phases, each independently shippable, each with a hard gate. The
ordering principle: **detection before perfection** — you cannot safely
change a system you cannot see failing, so alerting lands before
refactoring; and money-path correctness outranks everything.

```mermaid
flowchart LR
    P0["Phase 0 · Stop the bleed<br/>(~1 week)<br/>money path + detection"] --> P1["Phase 1 · Survive operations<br/>(~2-3 weeks)<br/>shutdown, probes, QoS, backups"]
    P1 --> P2["Phase 2 · Scale honestly<br/>(~1 month)<br/>CI/CD, pipeline hardening, KEDA"]
    P2 --> P3["Phase 3 · Production platform<br/>(~1 quarter)<br/>EKS, secrets, TLS, chaos"]
```

## Phase 0 — Stop the bleed (~1 week)

| # | Item | LLD | Effort |
|---|---|---|---|
| 0.1 | Unique index + insert-first on payments | R1 | S |
| 0.2 | `payment.failed` event + order `payment_failed` state + `recordError` | R2 | M |
| 0.3 | Alert pack + Alertmanager (settlement burn-rate, DLQ>0, up==0, edge saturation, NoOrdersSettling, pipeline-drop) | O1 | M |
| 0.4 | ArgoCD `targetRevision: main` + CI guard; AppProject `sourceRepos` pinned, ClusterRole whitelist dropped | R8 | S |
| 0.5 | psp-mock: name-filtered kustomize patch (restore replicas 2), add to build loop docs, decide idempotency-store story, add a charge-count endpoint (makes double-captures observable — the soak test needs it) | R5 | S |
| 0.6 | order→product fetch timeout; gateway proxyTimeout; login rate limit | R6 | S |
| 0.7 | Correlation quick wins (recordError in auth/product, exemplars on settlement panels, healthz prefix) | O5 | S |

**Gate:** chaos drill — stop order-service 3min under `order-flow.js` load:
a page fires within 3 minutes; recovery is observable; `audit.sh` green
afterwards. Concurrency test on `POST /payments` yields exactly one live
payment row.

## Phase 1 — Survive normal operations (~2–3 weeks)

| # | Item | LLD | Effort |
|---|---|---|---|
| 1.1 | `_shared/shutdown.ts` + per-service drain steps + `terminationGracePeriodSeconds` | R4 | M |
| 1.2 | `/readyz` (dependency-checking) + liveness `/healthz` + probes on the telemetry edge & obs stack | R5 | M |
| 1.3 | Fix patch scope: requests on StatefulSets/DaemonSet; DBs → Guaranteed QoS; right-size from collected profiles; limits everywhere; PDBs | R5 | M |
| 1.4 | DLQ consumer + `dead_letters` table + replay endpoint | R3 | M |
| 1.5 | Postgres backup CronJobs (nightly `pg_dump` + retention; restore runbook, **tested restore**) | — | M |
| 1.6 | Obs backends: PVCs + retention (Loki compactor/limits, Prometheus retention flag, Pyroscope config) | O4 | M |
| 1.7 | Realtime: ingress cookie affinity + socket.io Redis adapter + reconnect resync; Redis StatefulSet + auth + AOF | R7 | L |
| 1.8 | PSP bulkhead + circuit breaker | R6 | M |
| 1.9 | Test harness: testcontainers-based unit/integration tests for `withOutboxTx` rollback, inbox dedupe, JWT verify, duplicate-payment regression, wrongly-dead-lettered regression | — | L |

**Gate:** `kubectl rollout restart` of every service under `soak.js` load with
zero failed requests and zero lost websocket events; node drain blocked by
PDBs; restore drill from last night's dump succeeds; the two documented
near-miss bugs have red/green regression tests.

## Phase 2 — Scale honestly (~1 month)

| # | Item | LLD | Effort |
|---|---|---|---|
| 2.1 | CI: typecheck + lint + unit tests + `kustomize build` + `promtool check rules` + image build with digest tags on every PR; k6 smoke (RATE=2, 1m) on merge | — | L |
| 2.2 | CD: digest-pinned images bumped by CI (ArgoCD Image Updater or kustomize edit) — rebuilds become Git diffs | R8 | M |
| 2.3 | Collector hardening: memory_limiter, file_storage sending_queue, health extension; pipeline-health dashboard row | O3 | M |
| 2.4 | Cardinality: resource-attr allowlist, span-name guard, drop `service.instance.id` labels | O4 | M |
| 2.5 | Span-metrics → collector, verify parity, then tail sampling (keep errors/slow/settlement, 10% baseline) | O2 | L |
| 2.6 | KEDA on `outbox_queue_depth` for worker-heavy services; HPA `behavior:` blocks (scale-up 100%/15s cap, scale-down 10%/60s); connection-count scaling for realtime | R9 | M |
| 2.7 | Obs-config single-sourcing + render step + CI parity check; declared dashboard variants | O6 | M |
| 2.8 | Lockfiles committed; `npm audit` + image scan in CI; commit the full k6 suite to CI schedule (spike weekly, soak nightly on a dedicated runner) | — | M |

**Gate:** `spike-hpa.js` green including per-phase thresholds; series count
in Prometheus flat across an HPA scale event; a PR with a failing unit test
or stale `targetRevision` cannot merge; k6 results land in Prometheus
(`--out experimental-prometheus-rw`) with a trend dashboard.

## Phase 3 — Production platform (~1 quarter, decision-gated)

| # | Item | Notes |
|---|---|---|
| 3.1 | EKS for real: current K8s version, private endpoint + CIDR allowlist, EBS CSI + gp3, IRSA, KMS secret encryption, 3-node multi-AZ, Karpenter, remote Terraform state + locking | The existing skeleton cannot bind a PVC; treat it as a rewrite, and express the two-cluster split (or consolidate to one cluster + workspace separation — decide then) |
| 3.2 | Managed/operated Postgres: RDS or CloudNativePG, multi-AZ, PITR | Replaces the CronJob dumps from 1.5 |
| 3.3 | Secrets: External Secrets Operator + AWS Secrets Manager; per-service internal auth (short-lived tokens or mTLS) replacing the shared `INTERNAL_TOKEN` | Kills the committed-secret class entirely |
| 3.4 | TLS at every hop: cert-manager at ingress; auth in front of all cross-cluster telemetry ingest | LB/mesh decision point — mesh only if service-to-service authz needs outgrow NetworkPolicies |
| 3.5 | NetworkPolicies default-deny both namespaces | Flow table in 02-hld.md is the spec |
| 3.6 | Chaos suite: scripted pod-kill/DB-failover/Redis-loss/PSP-brownout scenarios wrapping the psp-mock knobs, run monthly against staging; game days against the alert pack | The building blocks (env knobs, drill docs) already exist |
| 3.7 | SLO program: error budgets reviewed in planning; burn-rate policy tuned from real pages | |

**Gate:** a full region-blind restore drill (infra from Terraform, data from
PITR, traffic green) documented and timed; on-call rotation running against
the alert pack for a month with <2 false pages/week.

## Sequencing rationale & risks

- **Alerting (0.3) before reliability work (Phase 1)** so every subsequent
  change is made against a system that tells you when you broke it.
- **The k6 suite is the regression harness for the whole roadmap** — spike
  validates 1.1–1.3 and 2.6; soak validates 1.5–1.6 and leak fixes;
  ws-fanout validates 1.7; audit.sh validates 0.1–0.2 and 1.4. Run the
  relevant scenario as each item's acceptance test — that's why the tests
  were built first.
- Biggest schedule risk: 1.7 (realtime rework) and 2.5 (sampling migration)
  both have verify-in-parallel phases that can't be compressed; start their
  observation windows early.
- Biggest architectural decision deferred: one cluster or two on EKS (3.1).
  The two-cluster split is pedagogically valuable locally; in AWS, account/
  VPC separation may serve the same isolation goal at lower cost. Decide with
  real requirements, not by momentum.
