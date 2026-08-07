// Spike test: does the autoscaling actually absorb a step change in load?
//
// Sized against the deployed HPA config (k8s/app/hpa.yaml): min 2 / max 5 /
// target 70% CPU, and — because there is no `behavior:` block — the k8s
// defaults: scale-UP stabilization 0s (reacts within one metrics-server
// scrape, ~15-30s), scale-DOWN stabilization 300s.
//
// Shape (open model, flows/s — arrival rate doesn't slow down when the
// system does, which is what makes a spike a spike):
//
//   BASELINE (4/s) 3m   — 2 replicas cruise; establishes the before-picture
//   SPIKE   (20/s) 5m   — ~4x step; expect 2->5 replicas in <90s; the
//                          interesting window is the first minute, where the
//                          old capacity serves the new load
//   RECOVER  (4/s) 7m   — expect NO scale-down before 300s (stabilization),
//                          then a clean 5->2 with no flapping
//
// 20 flows/s is deliberately just under the documented single-laptop knee
// (RATE=26, docs/running.md) so a threshold breach means "scaling failed",
// not "the laptop ran out". On real infra raise SPIKE_RATE.
//
//   k6 run blackbox/load/spike-hpa.js
//
// Watch alongside: kubectl -n blackbox get hpa -w
import { purchaseFlow, setupUsers } from "./lib.js";

const BASELINE_RATE = Number(__ENV.BASELINE_RATE || 4);
const SPIKE_RATE = Number(__ENV.SPIKE_RATE || 20);

export const options = {
  // Registration is sequential and bcrypt-bound; 60s default is too tight.
  setupTimeout: "300s",
  scenarios: {
    baseline: {
      executor: "constant-arrival-rate",
      rate: BASELINE_RATE,
      timeUnit: "1s",
      duration: "3m",
      preAllocatedVUs: BASELINE_RATE * 10,
      maxVUs: BASELINE_RATE * 20,
      exec: "flow",
      tags: { phase: "baseline" },
    },
    spike: {
      executor: "constant-arrival-rate",
      rate: SPIKE_RATE,
      timeUnit: "1s",
      startTime: "3m",
      duration: "5m",
      preAllocatedVUs: SPIKE_RATE * 10,
      maxVUs: SPIKE_RATE * 20,
      exec: "flow",
      tags: { phase: "spike" },
    },
    recover: {
      executor: "constant-arrival-rate",
      rate: BASELINE_RATE,
      timeUnit: "1s",
      startTime: "8m",
      duration: "7m",
      preAllocatedVUs: BASELINE_RATE * 10,
      maxVUs: BASELINE_RATE * 20,
      exec: "flow",
      tags: { phase: "recover" },
    },
  },
  thresholds: {
    // Global gates.
    http_req_failed: ["rate<0.01"],
    order_stuck: ["rate<0.01"],
    // Per-phase gates: the spike phase is allowed a worse p95 (scale-up lag
    // is real) but errors must stay flat — capacity catching up is fine,
    // requests failing is not.
    "http_req_failed{phase:spike}": ["rate<0.02"],
    "http_req_duration{phase:baseline}": ["p(95)<500"],
    "http_req_duration{phase:recover}": ["p(95)<500"],
    "order_settlement_ms{phase:recover}": ["p(95)<5000"], // fully recovered
  },
};

export function setup() {
  // Pool sized for the spike's worst case so hundreds of VUs don't share a
  // handful of accounts.
  return setupUsers(Number(__ENV.USER_POOL || 100));
}

export function flow(data) {
  purchaseFlow(data);
}
