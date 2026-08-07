# Architecture review — executive summary

*Reviewed at commit `005f5b8` (2026-08-07). Four independent audits — services
& code, observability pipeline, infrastructure & autoscaling, test strategy —
consolidated and cross-validated. Every claim carries a `file:line` citation
in the detailed documents.*

## Verdict

This stack has **world-class explanation and no detection**. The correlation
story — one trace id flowing browser → nginx edge → gateway → services →
pg-boss job → Redis → websocket, joined to logs, metrics, profiles and the
actual database rows — is better than most production systems. The
settlement-latency histogram is a genuine business SLI that most teams never
think to record. The transactional outbox is implemented *correctly*, with
per-job failure settlement that was tuned from measurement, not folklore.

But nothing pages anyone. There is no alert rule, no SLO, no Alertmanager —
six excellent dashboards and zero ways to know you should be looking at them.
And beneath the observability, the money path has one real correctness hole,
the platform has no graceful shutdown at all, and the GitOps loop is pinned
to a stale branch with self-heal enabled, which means it **actively reverts
live fixes during incidents** — a failure mode this repo has already hit
three times.

## The five findings that matter most

| # | Finding | Where | Why it's top-5 |
|---|---|---|---|
| 1 | **Duplicate-payment race**: the `SELECT … FOR UPDATE` guard locks nothing when no payment row exists yet, and `payments` has no unique constraint on `order_id`. Two concurrent `POST /payments` both insert. The only thing preventing a double *charge* is the PSP's idempotency key — the invariant is enforced one company away. | `payment-service/src/index.ts:75-81`, `payment-service/schema.sql` | Money. One `CREATE UNIQUE INDEX` fixes it. |
| 2 | **Declined payments are a silent black hole**: the terminal `fail()` path writes outside any transaction, emits no event, and logs with bare `console.log` — no `trace_id`. The order stays `pending` forever; the UI never learns. 0.5% of payments take this path *by design* (psp-mock decline rate). | `payment-service/src/index.ts:147-150` | A guaranteed, recurring, invisible customer-facing failure. |
| 3 | **Zero alerting, zero SLOs** — no Prometheus rules, no Alertmanager, no burn rates, despite the perfect SLI (`payment_settlement_duration_milliseconds`) already existing. DLQs are declared but nothing consumes *or alerts on* them. | whole repo (verified exhaustively) | The stack can explain any incident and detect none. |
| 4 | **ArgoCD is pinned to a stale feature branch with `selfHeal` + `prune`** — it continuously reverts any manual fix within ~3 minutes and prunes anything not in that branch. The pin (a stale ancestor, one merge behind `main`) has already been re-pointed by hand twice. | `argocd/application-app.yaml:12` | Turns every incident remediation into a fight with the robot. |
| 5 | **No graceful shutdown anywhere** (zero `SIGTERM` handlers, zero `preStop`, zero PDBs, zero liveness probes) while HPA scale-in (min 2 / max 5) makes pod termination the *normal* operating mode, not the exception. | all services; `k8s/app/` | Every scale-down and deploy drops in-flight requests and kills workers mid-charge. |

## Read the details

| Doc | Contents |
|---|---|
| [01-architecture-review.md](01-architecture-review.md) | Full findings, ranked P0–P3, with citations |
| [02-hld.md](02-hld.md) | High-level design: current state and target state, with diagrams |
| [03-lld-reliability.md](03-lld-reliability.md) | Low-level designs for the correctness & reliability fixes |
| [04-lld-observability.md](04-lld-observability.md) | Alerting/SLO pack, sampling migration, pipeline hardening |
| [05-roadmap.md](05-roadmap.md) | Phased plan with acceptance criteria per phase |
| [06-load-testing.md](06-load-testing.md) | Workload model matched to the HPA + infra; the new k6 suite |

The runnable half of this review lives in [`blackbox/load/`](../../blackbox/load/README.md):
four new k6 scenarios (spike aligned to the HPA behavior windows, soak that
crosses the psp-mock idempotency-flush cliff, stress-to-knee, websocket
fan-out) plus an automated post-run DB-invariant audit.

## What is genuinely good (keep, and hold the line)

- End-to-end trace continuity across every async hop — including outbox jobs
  and Redis pub/sub — with domain attributes (`order.id`, `user.id`) that make
  TraceQL useful. The nginx edge recovering `trace_id` from the browser's own
  `traceparent` is the single cleverest wiring in the repo.
- The **settlement-latency SLI** and the reasoning behind it ("an HTTP p95 of
  8ms and a settlement p95 of 22s have both been true of this system at once").
- Charge-before-mark-paid ordering with idempotency on both downstream calls.
- Per-job failure settlement in the outbox worker, justified by a measured
  incident (29 wrongly dead-lettered jobs) documented in code.
- The DLQ and order-traceability dashboards encode an *investigation
  workflow*, not a metric wall.
- Database-per-service held strictly; k6 thresholds asserting on the business
  outcome (settlement), not just RPS.
