// Stress test: ramp the arrival rate past the known capacity ceiling and
// record where — and more importantly HOW — the system breaks.
//
// This test is exploratory: no pass/fail thresholds — only a single abort
// guard that stops the run once it's unambiguously past the knee. Its
// output is a knee curve, not a verdict. What to read afterwards:
//
//   - the rate at which order_stuck first rises above ~1%  -> the knee
//   - whether http errors or settlement lag breaks first   -> the bottleneck:
//       HTTP p95 rising, settlement flat  = request path (gateway/services)
//       HTTP flat, settlement rising      = outbox workers (pg-boss throughput)
//       both at once                      = node saturation (check cAdvisor)
//   - HPA state at the knee (kubectl -n blackbox get hpa): all 7 pinned at
//     max 5 replicas means the ceiling is the *cluster*, not the autoscaler;
//     replicas < 5 at the knee means scale-up itself lagged.
//
// History for calibration: RATE=25 passed cleanly, RATE=26 fell over on a
// single-laptop kind setup (docs/running.md) — so the default ramp
// 5 -> 40 flows/s brackets the documented knee with room on both sides.
//
//   k6 run blackbox/load/stress-knee.js
import { purchaseFlow, setupUsers } from "./lib.js";

const MAX_RATE = Number(__ENV.MAX_RATE || 40);

export const options = {
  setupTimeout: "300s",
  scenarios: {
    ramp: {
      executor: "ramping-arrival-rate",
      startRate: 5,
      timeUnit: "1s",
      preAllocatedVUs: 200,
      maxVUs: MAX_RATE * 20,
      stages: [
        { duration: "2m", target: 10 },
        { duration: "2m", target: 15 },
        { duration: "2m", target: 20 },
        { duration: "2m", target: 25 },
        { duration: "2m", target: 30 },
        { duration: "2m", target: MAX_RATE },
        { duration: "1m", target: 0 },
      ],
    },
  },
  // Abort rather than melt the host once the system is unambiguously past
  // the knee — data after that point is noise.
  thresholds: {
    order_stuck: [{ threshold: "rate<0.25", abortOnFail: true, delayAbortEval: "2m" }],
  },
};

export function setup() {
  return setupUsers(Number(__ENV.USER_POOL || 150));
}

export default function (data) {
  // Shorter deadline: under deliberate overload, waiting the full 45s per
  // stuck flow just piles up VUs. 20s is enough to classify.
  purchaseFlow(data, { deadlineMs: 20000 });
}
