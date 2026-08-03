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

const missing = await call("/payments", post({ orderId: 999999 }));
assert.equal(missing.status, 404, "paying a nonexistent order returns 404");

const payment = await call("/payments", post({ orderId: order.body.id }));
assert.equal(payment.status, 201, "payment created");
assert.equal(payment.body.status, "succeeded", "fake PSP always succeeds");
assert.equal(payment.body.amount_cents, order.body.amount_cents);

const after = await call("/orders", { headers: authed() });
const paid = after.body.orders.find(
  (o: { id: number }) => o.id === order.body.id
);
assert.equal(paid.status, "paid", "payment flipped the order to paid");

console.log("payment smoke: all checks passed");
