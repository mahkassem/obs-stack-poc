// k6 load test: the full purchase flow against the gateway.
// Measures what a plain RPS test can't — how the transactional outbox/inbox
// (the async unit of work) behaves under sustained traffic: every iteration
// creates an order, pays (202 + pending), then polls until the outbox worker
// settles the order to `paid`, recording the end-to-end settlement latency.
//
//   k6 run blackbox/load/order-flow.js                    # k8s ingress (default)
//   BASE_URL=http://localhost:8080/api k6 run ...         # docker compose
//
// Watch alongside: `kubectl -n blackbox get hpa -w` and the Grafana
// "Outbox health" + "Infra health & scaling" dashboards.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const BASE = __ENV.BASE_URL || "http://localhost/api";
const VUS = Number(__ENV.VUS || 20);
// RATE=<n> switches to open-model load: n purchase flows started per second
// regardless of how slow responses get (each flow is ~5-7 HTTP requests:
// order + payment + settlement polls). RATE=20 ≈ 100+ req/s.
const RATE = Number(__ENV.RATE || 0);
// Sustain time for the open model (load/run.sh passes this through).
// NOT named K6_DURATION: k6 treats every K6_* env var as a CLI option, and
// K6_DURATION silently switches k6 to simple 1-VU mode, ignoring scenarios.
const DURATION = __ENV.FLOW_DURATION || "3m";

const settlement = new Trend("order_settlement_ms", true);
const settled = new Counter("orders_settled");
const unsettled = new Counter("orders_unsettled");
const settlementFailure = new Rate("settlement_failure");

export const options = {
  scenarios: {
    purchase: RATE
      ? {
          executor: "constant-arrival-rate",
          rate: RATE,
          timeUnit: "1s",
          duration: DURATION,
          preAllocatedVUs: RATE * 10, // flows overlap while settlement polls
          maxVUs: RATE * 20,
        }
      : {
          executor: "ramping-vus",
          startVUs: 0,
          stages: [
            { duration: "1m", target: VUS }, // ramp — HPAs start reacting
            { duration: "3m", target: VUS }, // sustain — scale-out settles
            { duration: "30s", target: 0 }, // drain
          ],
        },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    order_settlement_ms: ["p(95)<5000"], // outbox job picked up + PATCH + inbox commit
    settlement_failure: ["rate<0.01"], // orders still pending after 15s
  },
};

const jsonHeaders = (token) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${token}`,
});

// One user per VU, registered up front — bcrypt stays out of the hot loop.
export function setup() {
  const users = [];
  for (let i = 0; i < VUS; i++) {
    const res = http.post(
      `${BASE}/auth/register`,
      JSON.stringify({ email: `load-${Date.now()}-${i}@test.dev`, password: "pw123456" }),
      { headers: { "Content-Type": "application/json" } }
    );
    if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.body}`);
    users.push(res.json("token"));
  }
  const products = http
    .get(`${BASE}/products`, { headers: { Authorization: `Bearer ${users[0]}` } })
    .json("products");
  return { users, productId: products[0].id };
}

export default function (data) {
  const token = data.users[(__VU - 1) % data.users.length];
  const headers = jsonHeaders(token);

  const order = http.post(`${BASE}/orders`, JSON.stringify({ productId: data.productId, qty: 1 }), {
    headers,
    tags: { name: "POST /orders" },
  });
  if (!check(order, { "order created (201)": (r) => r.status === 201 })) {
    sleep(1);
    return;
  }
  const orderId = order.json("id");

  const pay = http.post(`${BASE}/payments`, JSON.stringify({ orderId }), {
    headers,
    tags: { name: "POST /payments" },
  });
  check(pay, { "payment accepted (202)": (r) => r.status === 202 });

  // The async unit of work: poll until the outbox worker flips the order.
  const t0 = Date.now();
  let paid = false;
  while (Date.now() - t0 < 15000) {
    const orders =
      http
        .get(`${BASE}/orders`, { headers, tags: { name: "GET /orders (poll)" } })
        .json("orders") || [];
    const mine = orders.find((o) => o.id === orderId);
    if (mine && mine.status === "paid") {
      paid = true;
      break;
    }
    sleep(0.25);
  }
  if (paid) {
    settlement.add(Date.now() - t0);
    settled.add(1);
    settlementFailure.add(false);
  } else {
    unsettled.add(1);
    settlementFailure.add(true);
  }
  sleep(Math.random()); // think time
}
