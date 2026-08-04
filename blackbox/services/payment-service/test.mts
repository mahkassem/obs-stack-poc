// Smoke check for the payment -> order status flip, end to end through the gateway.
// Run the stack first, then: npx tsx test.mts   (or: node test.mts on Node >= 22.18)
import assert from "node:assert/strict";

const BASE = process.env.BASE_URL || "http://localhost:8080/api";
const email = `pay-smoke-${Date.now()}@test.dev`;

async function call(path: string, init?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, init);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const reg = await call("/auth/register", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, password: "pw123456" }),
});
assert.equal(reg.status, 201);
const token = reg.body.token as string;
const authed = (extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  ...extra,
});
const post = (body: unknown) => ({
  method: "POST",
  headers: authed({ "content-type": "application/json" }),
  body: JSON.stringify(body),
});

const products = await call("/products", { headers: authed() });
assert.equal(products.status, 200);
const product = products.body.products[0];
assert.ok(product, "at least one seeded product exists");

const order = await call("/orders", post({ productId: product.id, qty: 3 }));
assert.equal(order.status, 201, "order created");
assert.equal(order.body.status, "pending", "new order is pending");
assert.equal(
  order.body.amount_cents,
  product.price_cents * 3,
  "amount snapshots product price x qty"
);

// Payments are async now: poll until the outbox worker settles the state.
async function until<T>(fn: () => Promise<T | undefined>, what: string, ms = 15000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result !== undefined) return result;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const paymentById = async (id: number) => {
  const { body } = await call("/payments", { headers: authed() });
  return body.payments.find((p: { id: number }) => p.id === id);
};

const missing = await call("/payments", post({ orderId: 999999 }));
assert.equal(missing.status, 202, "payment accepted before order validation");
await until(
  async () => ((await paymentById(missing.body.id))?.status === "failed" ? true : undefined),
  "payment for nonexistent order to fail"
);

const payment = await call("/payments", post({ orderId: order.body.id }));
assert.equal(payment.status, 202, "payment accepted");
assert.equal(payment.body.status, "pending", "payment starts pending");

const paid = await until(async () => {
  const { body } = await call("/orders", { headers: authed() });
  const o = body.orders.find((o: { id: number; status: string }) => o.id === order.body.id);
  return o?.status === "paid" ? o : undefined;
}, "order to flip to paid");
assert.equal(paid.status, "paid", "payment flipped the order to paid");

const settled = await until(
  async () => {
    const p = await paymentById(payment.body.id);
    return p?.status === "succeeded" ? p : undefined;
  },
  "payment to succeed"
);
assert.equal(settled.amount_cents, order.body.amount_cents, "amount copied from the order");

console.log("payment smoke: all checks passed");
