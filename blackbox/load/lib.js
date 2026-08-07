// Shared helpers for the k6 workload suite.
//
// The one thing every scenario needs is the *classified* purchase flow:
// since psp-mock injects failures by design (0.5% permanent 402 declines,
// 1% black-holed requests, 2% retryable 503s), "order not paid yet" is not
// one outcome but three, and a threshold that lumps them together can never
// be both strict and honest:
//
//   settled   — order flipped to `paid` within the deadline (the happy path)
//   declined  — payment row is `failed`: the PSP said no; the *system* worked
//   unsettled — no terminal state within the deadline: the real defect signal
//
// Thresholds belong on `unsettled`, never on `declined`.
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

export const BASE = __ENV.BASE_URL || "http://localhost/api";

// Poll deadline for settlement. The old 15s deadline predates psp-mock:
// one black-holed PSP call alone costs its 10s timeout + 2s backoff = ~12s,
// so 15s misclassified single transient failures. 45s covers up to two
// consecutive blackholed attempts (10+2+10+4 = 26s + settle) — beyond that
// needs >=3 consecutive transient failures (p ~ 1e-5 at psp-mock's default
// rates), rare enough to call the flow stuck. The true worst case of the
// retry chain (5 retries, exp backoff) is ~120s; flows in that tail are
// deliberately counted as stuck — a purchase taking 2 minutes IS a defect
// from the customer's chair, even if it eventually lands.
export const SETTLE_DEADLINE_MS = Number(__ENV.SETTLE_DEADLINE_MS || 45000);

export const settlement = new Trend("order_settlement_ms", true);
export const settled = new Counter("orders_settled");
export const declined = new Counter("orders_declined");
export const unsettled = new Counter("orders_unsettled");
// Rate of flows with no successful terminal outcome — the defect signal.
// Includes flows that errored before reaching settlement (a failed POST
// /orders is not a settled order), so it can't fall as the system degrades.
export const stuckRate = new Rate("order_stuck");

export const jsonHeaders = (token) => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${token}`,
});

// Register a pool of users up front (bcrypt stays out of the hot loop) and
// grab a product id. Registration is sequential and bcrypt-bound, so the
// pool can't realistically match worst-case maxVUs (hundreds) — scenarios
// size it to *expected* concurrency instead. That's a 3-8x improvement on
// the old fixed 20-account pool, not a full fix: at extreme VU counts
// accounts are still shared and row contention is still understated.
export function setupUsers(count) {
  const users = [];
  const stamp = Date.now();
  for (let i = 0; i < count; i++) {
    const res = http.post(
      `${BASE}/auth/register`,
      JSON.stringify({ email: `load-${stamp}-${i}@test.dev`, password: "pw123456" }),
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

export function tokenForVu(data) {
  return data.users[(__VU - 1) % data.users.length];
}

// One full purchase flow: order -> pay (202) -> poll to a terminal state.
// Returns "settled" | "declined" | "unsettled" | "error".
export function purchaseFlow(data, { deadlineMs = SETTLE_DEADLINE_MS } = {}) {
  const headers = jsonHeaders(tokenForVu(data));

  const order = http.post(
    `${BASE}/orders`,
    JSON.stringify({ productId: data.productId, qty: 1 }),
    { headers, tags: { name: "POST /orders" } }
  );
  if (!check(order, { "order created (201)": (r) => r.status === 201 })) {
    stuckRate.add(true); // an errored flow is a failed flow, not a skipped one
    return "error";
  }
  const orderId = order.json("id");

  const pay = http.post(`${BASE}/payments`, JSON.stringify({ orderId }), {
    headers,
    tags: { name: "POST /payments" },
  });
  if (!check(pay, { "payment accepted (202)": (r) => r.status === 202 })) {
    stuckRate.add(true);
    return "error";
  }

  const t0 = Date.now();
  while (Date.now() - t0 < deadlineMs) {
    // Guard the parse: past the knee the ingress answers with HTML 502s and
    // Response.json() THROWS — which would abort the iteration and hide
    // exactly the degradation the stress test exists to measure.
    const r = http.get(`${BASE}/orders`, { headers, tags: { name: "GET /orders (poll)" } });
    const orders = (r.status === 200 && r.json("orders")) || [];
    const mine = orders.find((o) => o.id === orderId);
    if (mine && mine.status === "paid") {
      settlement.add(Date.now() - t0);
      settled.add(1);
      stuckRate.add(false);
      return "settled";
    }
    // A declined payment never flips the order (known gap: no event, no
    // order status change — see review). Detect it from the payment row so
    // the flow doesn't sit out the whole deadline on an expected outcome.
    if (Date.now() - t0 > 2000) {
      const pr = http.get(`${BASE}/payments`, { headers, tags: { name: "GET /payments (poll)" } });
      const payments = (pr.status === 200 && pr.json("payments")) || [];
      const p = payments.find((x) => x.order_id === orderId);
      if (p && p.status === "failed") {
        declined.add(1);
        stuckRate.add(false);
        return "declined";
      }
    }
    sleep(0.5);
  }
  unsettled.add(1);
  stuckRate.add(true);
  return "unsettled";
}
