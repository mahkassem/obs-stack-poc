# Workload suite

k6 tests sized against the infrastructure that actually exists — the HPA
config in [k8s/app/hpa.yaml](../k8s/app/hpa.yaml) (7 services, min 2 / max 5,
70% CPU, default behavior windows: scale-up stabilization 0s, scale-down
300s) and the documented single-laptop capacity knee of ~26 flows/s
([docs/running.md](../../docs/running.md)). Full rationale:
[docs/review/06-load-testing.md](../../docs/review/06-load-testing.md).

| Script | Question it answers | Shape | Runtime |
|---|---|---|---|
| [order-flow.js](order-flow.js) | does the purchase flow hold at rate X? (the original test) | constant arrival | ~4m |
| [spike-hpa.js](spike-hpa.js) | does the HPA absorb a 4x step? does scale-down flap? | 4/s → 20/s → 4/s | 15m |
| [soak.js](soak.js) | what degrades when nothing changes? (leaks, bloat, the psp-mock 50k idempotency flush at ~83min) | 10/s steady | 100m |
| [stress-knee.js](stress-knee.js) | where is the ceiling and what breaks first? (exploratory — no pass/fail) | ramp 5→40/s | ~13m |
| [ws-fanout.js](ws-fanout.js) | does the realtime tier lose events? does connection load scale a CPU-based HPA? (it won't — that's the finding) | 100 VUs cycling short-lived sockets | 8m |
| [audit.sh](audit.sh) | did the run corrupt anything? (DB invariants, automated pass/fail) | post-run | seconds |

Shared plumbing lives in [lib.js](lib.js). The important convention: flows
are classified **settled / declined / unsettled**, because psp-mock injects
0.5% permanent declines by design — a declined payment is the system
*working*. Thresholds gate on `order_stuck` (no terminal state by the
deadline), never on declines.

```bash
# k8s (default; app cluster ingress on localhost:80)
k6 run blackbox/load/spike-hpa.js

# compose
BASE_URL=http://localhost:8080/api k6 run blackbox/load/spike-hpa.js
WS_URL=ws://localhost:8080 BASE_URL=http://localhost:8080/api k6 run blackbox/load/ws-fanout.js

# always finish with the invariant audit
./blackbox/load/audit.sh          # TARGET=compose for compose
```

Knobs (env): `BASE_URL`, `SETTLE_DEADLINE_MS`, `USER_POOL`,
`BASELINE_RATE`/`SPIKE_RATE` (spike), `SOAK_RATE`/`SOAK_DURATION` (soak),
`MAX_RATE` (stress), `WS_URL`/`SOCKETS` (fanout).

Notes:

- `run.sh` predates this suite and drives only `order-flow.js`; its default
  `RATE=60` is ~2.4x past the laptop knee — pass an explicit rate (`./run.sh 20`).
- The settlement deadline default is 45s here vs the old 15s: psp-mock's
  black-holed calls burn a 10s timeout per attempt before retrying, so a
  flow can legitimately settle at 25–40s. 15s misclassified "slow but
  correct" as failure.
- On a laptop, don't run spike/stress with the full obs stack cold — warm it
  first, and watch `Outbox health` + `Infra health & scaling` in Grafana
  while the test runs.
