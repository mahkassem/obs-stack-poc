# Load testing — workload model and suite design

The suite lives in [`blackbox/load/`](../../blackbox/load/README.md). This
doc records *why* each test is shaped the way it is, so the numbers don't
fossilize into cargo cult.

## The workload model

Every scenario is derived from measured facts about **this** system, not
generic guidance:

| Fact | Value | Consequence for the suite |
|---|---|---|
| HPA config | min 2 / max 5, CPU 70% of 100m, no `behavior:` | Spike step must be big enough to force 2→5 (≥3x), and the recovery phase must exceed the 300s default scale-down stabilization to observe flap-or-clean-descent |
| Scale-up latency | ~15–60s (stabilization 0s + metrics-server scrape) | The interesting spike window is the first 90s; errors there = scaling failed |
| Verified capacity | RATE=25 clean; RATE=26 = laptop knee | Spike peak is 20/s (breach means *scaling* failed, not the laptop); stress ramp 5→40/s brackets the knee |
| PSP failure injection | 0.5% permanent 402, 1% blackhole, 2% 503, 4% stall | Flows must be classified settled/**declined**/unsettled — a decline is the system working. The old `settlement_failure < 1%` threshold was written before psp-mock existed and now has a built-in floor of **≥1.5%** (0.5% declines never settle, and a 1% blackholed attempt costs 10s timeout + 2s backoff — busting the old 15s deadline on its own); it is very likely failing today and nobody would know |
| PSP timeout math | 10s call timeout, 5 retries, 2s→4→8→16→32s backoff | One blackholed attempt ≈ 12s; two consecutive ≈ 26s; the full retry chain worst-case ≈ 120s. The poll deadline moved from 15s to 45s (`SETTLE_DEADLINE_MS`): it absorbs up to two consecutive transient failures (p ≈ 1e-4), and deliberately counts the deeper retry tail as stuck — a 2-minute purchase is a defect from the customer's chair even if it eventually lands |
| psp-mock idempotency store | in-memory Map, **full flush at 50k charges** | Soak at 10 flows/s crosses 50k at ~83min (assuming today's accidental single replica) → default soak duration 100m crosses the cliff. Caveat: a post-flush double-capture leaves no trace in the payment DB — *observing* it needs a charge-count endpoint on psp-mock (roadmap 0.5); until then the soak exercises the cliff but cannot assert on it |
| Realtime tier | connection-bound, CPU-based HPA, last hop at-most-once | A dedicated websocket test measures delivery latency and **lost events** (settled per HTTP, never announced on the socket) — the metric no HTTP test can see |
| User pool | old setup registered `VUS` (20) users even at RATE=25 (250–500 VUs) | `setupUsers(count)` sizes the pool to *expected* concurrency (50–150 accounts, a 3–8x improvement) — registration is sequential and bcrypt-bound, so matching worst-case `maxVUs` (hundreds) isn't practical; at extreme VU counts accounts are still shared and contention still understated |

## Scenario map

```mermaid
flowchart TD
    subgraph continuous["every run"]
        AUD["audit.sh — DB invariants<br/>paid = succeeded · no dup live payments<br/>no zero-amount · DLQ empty · none stuck"]
    end
    SMOKE["order-flow.js RATE=2<br/>FLOW_DURATION=1m — CI gate"] --> SPIKE["spike-hpa.js<br/>4→20→4 flows/s, 15m<br/>validates: HPA reaction, scale-down<br/>stability, graceful scale-in"]
    SPIKE --> SOAK[soak.js<br/>10 flows/s × 100m<br/>validates: leaks, bloat,<br/>idempotency-flush cliff]
    SOAK --> STRESS["stress-knee.js<br/>ramp 5→40 flows/s<br/>maps: the ceiling + which<br/>subsystem breaks first"]
    WS["ws-fanout.js<br/>100 VUs cycling sockets × 8m<br/>validates: event delivery,<br/>connection-vs-CPU scaling gap"]
    SPIKE -.->|after each| AUD
    SOAK -.->|after each| AUD
    STRESS -.->|after each| AUD
```

## How to read each test

**spike-hpa.js** — three tagged phases with per-phase thresholds. Baseline
p95 and recover p95 must match (<500ms); the spike phase tolerates degraded
latency but not errors (`http_req_failed{phase:spike} < 2%`). Watch
`kubectl get hpa -w`: expect 2→5 within ~90s of the step and **no scale-down
before ~300s** into recovery. A second scale-*up* during recovery = flapping
= the missing `behavior:` block matters.

**soak.js** — the pass/fail is mostly *outside* k6: compare first-vs-last
15 minutes of **server-side** settlement p95 (the histogram, not the k6
trend — the k6 numbers are confounded by `GET /orders` having no LIMIT, so
poll payloads grow all run) and container RSS in Grafana; then `audit.sh`.
The run crosses psp-mock's 50k idempotency flush at ~83min; a retry spanning
the flush double-captures at the PSP, but that leaves **no evidence in the
payment DB** (same rows, same amounts) — until psp-mock grows a charge-count
endpoint (roadmap 0.5), the soak exercises the cliff without being able to
assert on it. Treat that endpoint as part of this test's definition of done.

**stress-knee.js** — exploratory, `abortOnFail` at 25% stuck so it stops once
the system is unambiguously past the knee. The deliverable is a sentence:
*"knee at N flows/s; first failure was X"* where X ∈ {request path, outbox
throughput, node saturation} — the header comment shows how to tell them
apart. Re-run after every capacity-relevant change; the knee number is the
regression currency.

**ws-fanout.js** — `ws_events_lost` must be 0 under plain load; any loss
without chaos is a defect in the fan-out path today (and after LLD-R7 lands,
the same test gates rollout-restart chaos too). Also the demonstration that
connection load doesn't move a CPU HPA — expected: sockets climb to 100,
realtime replicas stay at 2. That's finding P1-9 made visible.

## Threshold philosophy

1. **Gate on outcomes, not transport.** `order_stuck` (no terminal state) is
   the defect signal; HTTP error rate is a supporting signal. A declined
   payment is a *successful* test of the failure path.
2. **Per-phase thresholds** on the spike test, because "errors during
   scale-up" and "errors at steady state" are different defects.
3. **The DB invariants are the real assertions.** k6 sees what the API
   claims; `audit.sh` sees what the ledger says. They must agree.
4. **No pass/fail threshold on the stress test** — only an abort guard
   (stop past 25% stuck) so a run past the knee doesn't melt the host. A
   capacity probe with a verdict teaches you nothing; a knee curve teaches
   you where the money goes.

## CI integration (Phase 2.1/2.8 of the roadmap)

- PR gate: `order-flow.js` at RATE=2 for 1m against compose-in-CI (smoke).
- Nightly: soak (100m) on a dedicated runner; weekly: spike + stress.
- All runs: `--out experimental-prometheus-rw` into the existing Prometheus
  so k6 client metrics share a timeline with server-side dashboards, plus
  the summary log archived as a build artifact (results are currently
  gitignored — trend detection needs retention).
- Every scheduled run ends with `audit.sh`; a red invariant fails the build
  and pages via the Phase-0 alert pack.
