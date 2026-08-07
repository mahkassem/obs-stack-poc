// Soak test: hold a moderate, steady load long enough for slow failure
// modes to surface — the ones a 3-minute run structurally cannot see:
//
//   - memory growth in the Node services (OTel SDK + pg-boss workers)
//   - Postgres bloat: orders/payments/processed_events/pgboss.job grow
//     unboundedly (nothing archives them); watch query latency drift
//   - psp-mock's idempotency Map: it hard-flushes at 50,000 entries
//     (charges.clear() — a full wipe, not an LRU). At the default 10 flows/s
//     the flush lands at ~83 minutes — ASSUMING one psp-mock process, which
//     is true today only by accident (the blanket kustomize patch demotes
//     its declared replicas: 2 to 1). If LLD-R5 restores 2 replicas, the
//     per-process flush moves to ~166min: double SOAK_DURATION to match.
//     Caveat: a post-flush double-capture leaves NO trace in the payment DB
//     (same payment row, same amount) — observing it needs a charge-count
//     endpoint on psp-mock (see 06-load-testing.md). Until then this run
//     exercises the cliff; it cannot assert on it.
//   - settlement-latency drift: compare the first and last 15 minutes in
//     the "Outbox health" dashboard; a rising p95 at constant load is the
//     finding. Confound to keep in mind: GET /orders has no LIMIT, so each
//     account's poll payload grows linearly over the run (~1,200 orders/user
//     by the end at defaults) — separate "poll responses got heavier" (an
//     API-design finding in its own right) from genuine settlement drift by
//     reading the server-side settlement histogram, not the k6 trend.
//
// 10 flows/s is ~40% of the documented laptop knee (RATE=26) — soak load
// should be comfortable by design; anything that degrades at comfortable
// load is a leak, not a capacity limit.
//
//   SOAK_DURATION=100m k6 run blackbox/load/soak.js
//
// Run ./load/audit.sh afterwards — the DB invariants are the real pass/fail.
import { purchaseFlow, setupUsers } from "./lib.js";

const RATE = Number(__ENV.SOAK_RATE || 10);
const DURATION = __ENV.SOAK_DURATION || "100m";

export const options = {
  setupTimeout: "300s",
  scenarios: {
    soak: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: RATE * 10,
      maxVUs: RATE * 20,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    order_stuck: ["rate<0.01"],
    // Wide but real: at comfortable load the p95 should hold end to end.
    order_settlement_ms: ["p(95)<5000"],
    http_req_duration: ["p(95)<1000"],
  },
};

export function setup() {
  return setupUsers(Number(__ENV.USER_POOL || 50));
}

export default function (data) {
  purchaseFlow(data);
}
