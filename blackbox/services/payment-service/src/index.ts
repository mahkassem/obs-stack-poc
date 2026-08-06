import "../../_shared/profiling"; // must run before anything CPU-heavy
import express, { type Request, type Response } from "express";
import Redis from "ioredis";
import { authedUser, requireAuth } from "../../_shared/auth";
import { eventContext, observability, recordError, tagOrder, tagSpan } from "../../_shared/otel";
import {
  RETRIES,
  SETTLEMENT_BUCKETS_MS,
  createHistogram,
  startOutbox,
  withOutboxTx,
  workOutbox,
  type Boss,
} from "../../_shared/outbox";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4004);
const ORDER_URL = process.env.ORDER_URL || "http://localhost:4003";
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "dev-internal-token";
// The third-party payment gateway (psp-mock stands in for Tap/Stripe/etc).
const PSP_URL = process.env.PSP_URL || "http://localhost:4006";
const PSP_CURRENCY = process.env.PSP_CURRENCY || "SAR";
// Every outbound call gets a deadline. Without one a silent vendor holds a
// worker slot open forever and the job neither completes nor fails.
const PSP_TIMEOUT_MS = Number(process.env.PSP_TIMEOUT_MS || 10000);
const ORDER_TIMEOUT_MS = Number(process.env.ORDER_TIMEOUT_MS || 5000);
const redis = new Redis(process.env.REDIS_URL || "redis://localhost:6379");

let boss: Boss;

// The purchase's end-to-end latency: POST /payments accepted -> order `paid`.
// This is the business outcome, not a transport measurement — an HTTP p95 of
// 8ms and a settlement p95 of 22s have both been true of this system at once.
const settlementMs = createHistogram(
  "payment.settlement.duration",
  "Time from payment accepted (202) to the order reaching paid",
  "ms",
  SETTLEMENT_BUCKETS_MS
);

const app = express();
app.use(express.json());
app.use(observability);

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) =>
    fn(req, res).catch((err) => {
      recordError(err);
      res.status(500).json({ error: "internal error" });
    });

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "payment" }));

// ponytail: fake payment, always succeeds — no real PSP.
// Async now: 202 + pending payment; the order-mark-paid job (committed in the
// same tx as the payment row) flips the order with retries and finishes the
// payment. The UI hears about it via the order.updated / payment.succeeded events.
app.post(
  "/payments",
  requireAuth,
  wrap(async (req, res) => {
    const user = authedUser(req);
    const { orderId } = (req.body ?? {}) as { orderId?: number };
    if (!orderId) return res.status(400).json({ error: "orderId required" });
    tagOrder(res, orderId);

    // ponytail: no upfront order validation — the worker discovers 404s.
    const payment = await withOutboxTx(pool, boss, async (client, enqueue) => {
      // Refuse a second payment for an order already being (or already) paid.
      // Without this, a double-clicked Pay button is two payment rows, two
      // jobs, and two captures at the gateway. Observed in a real run: order
      // 142644 charged 8900 twice, seven seconds apart.
      // FOR UPDATE so two concurrent requests cannot both pass the check.
      const existing = await client.query(
        `SELECT id, status FROM payments
         WHERE order_id = $1 AND user_id = $2 AND status <> 'failed'
         ORDER BY id LIMIT 1 FOR UPDATE`,
        [orderId, user.id]
      );
      if (existing.rows[0]) return { conflict: existing.rows[0] };

      const { rows } = await client.query(
        `INSERT INTO payments (order_id, user_id, amount_cents, status)
         VALUES ($1, $2, 0, 'pending') RETURNING *`,
        [orderId, user.id]
      );
      await enqueue("order-mark-paid", {
        paymentId: rows[0].id,
        orderId,
        userId: user.id,
        otel: eventContext(),
      });
      return rows[0];
    });
    // 409 rather than a silent second 202: the caller asked us to pay an order
    // that is already being paid, and should be told so instead of assuming a
    // second charge is on its way.
    if ((payment as { conflict?: unknown }).conflict) {
      const c = (payment as { conflict: { id: number; status: string } }).conflict;
      return res.status(409).json({ error: "payment already exists for this order", payment: c });
    }
    return res.status(202).json(payment);
  })
);

app.get(
  "/payments",
  requireAuth,
  wrap(async (req, res) => {
    const user = authedUser(req);
    const { rows } = await pool.query(
      "SELECT * FROM payments WHERE user_id = $1 ORDER BY id DESC",
      [user.id]
    );
    return res.json({ payments: rows });
  })
);

initDb().then(async () => {
  boss = await startOutbox({
    "publish-event-dlq": {},
    "order-mark-paid-dlq": {},
    "publish-event": { ...RETRIES, deadLetter: "publish-event-dlq" },
    "order-mark-paid": { ...RETRIES, deadLetter: "order-mark-paid-dlq" },
  });

  workOutbox(boss, "publish-event", async (job) => {
    await redis.publish("events", JSON.stringify({ ...job.data, at: new Date().toISOString() }));
  });

  // Money first, then bookkeeping. The order is only marked paid once the
  // gateway has actually captured — so a gateway failure leaves the order
  // `pending` (truthful) rather than `paid` with no money behind it.
  //
  // Both downstream calls are idempotent, which is what makes retrying safe:
  //   - the PSP dedupes on Idempotency-Key
  //   - order-service dedupes on x-event-id (its inbox)
  // Both keys are `job.id`, which pg-boss keeps stable across retries.
  workOutbox(boss, "order-mark-paid", async (job) => {
    const { paymentId, orderId, userId } = job.data as {
      paymentId: number;
      orderId: number;
      userId: number;
    };
    const internal = { "content-type": "application/json", "x-internal-token": INTERNAL_TOKEN };
    const fail = async (reason: string) => {
      await pool.query("UPDATE payments SET status = 'failed' WHERE id = $1", [paymentId]);
      console.log(JSON.stringify({ msg: "payment_failed", paymentId, orderId, reason }));
    };

    // 1. What are we charging? Read before charging — we cannot take money for
    //    an amount we have not confirmed.
    const orderRes = await fetch(`${ORDER_URL}/orders/${orderId}?userId=${userId}`, {
      headers: internal,
      signal: AbortSignal.timeout(ORDER_TIMEOUT_MS),
    });
    if (orderRes.status === 404) return fail("order not found"); // permanent, no retry
    if (!orderRes.ok) throw new Error(`order-service returned ${orderRes.status}`); // → retry
    const order = (await orderRes.json()) as { amount_cents: number; status: string };

    // 2. Charge the third-party gateway. A timeout here is essential: without
    //    one, a silent vendor holds this worker slot open indefinitely and the
    //    job neither succeeds nor fails — it just stops existing in practice.
    // The idempotency key is scoped to the ORDER, not to this job. A job id
    // only protects against retries of the same job; two separate payment
    // attempts for one order are two jobs with two keys, and the gateway would
    // happily capture twice. Keyed on the order, "pay order N" can only ever
    // produce one charge, however many times anything asks for it.
    const charge = await fetch(`${PSP_URL}/v1/charges`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `order-${orderId}` },
      body: JSON.stringify({ amount_cents: order.amount_cents, currency: PSP_CURRENCY }),
      signal: AbortSignal.timeout(PSP_TIMEOUT_MS),
    });
    if (charge.status === 402) return fail("gateway declined"); // permanent, no retry
    if (!charge.ok) throw new Error(`psp returned ${charge.status}`); // → retry → DLQ
    const captured = (await charge.json()) as { id: string; amount_cents: number };
    // Domain tags on the worker's span: searchable in Tempo as
    // { span.psp.charge.id = "ch_..." } when reconciling against the gateway.
    tagSpan("order.id", orderId);
    tagSpan("psp.charge.id", captured.id);

    // 3. Money is captured — now it is safe to mark the order paid.
    const patch = await fetch(`${ORDER_URL}/orders/${orderId}/status`, {
      method: "PATCH",
      headers: { ...internal, "x-event-id": job.id }, // inbox dedup key
      body: JSON.stringify({ status: "paid", userId }),
      signal: AbortSignal.timeout(ORDER_TIMEOUT_MS),
    });
    // ponytail: the charge already happened, so a 404 now means we captured
    // money for an order that vanished — a real system would refund here.
    if (patch.status === 404) return fail("order disappeared after capture");
    if (!patch.ok) throw new Error(`order-service returned ${patch.status}`); // → retry

    // 4. Outbox again: payment result + payment.succeeded event, all-or-nothing.
    await withOutboxTx(pool, boss, async (client, enqueue) => {
      // RETURNING the elapsed time computes it from `now() - created_at` inside
      // Postgres, so both ends of the measurement come from one clock. Timing it
      // in Node would subtract a timestamp written by the database from a
      // timestamp read in a pod, and measure the skew between them too.
      const settled = await client.query(
        `UPDATE payments SET status = 'succeeded', amount_cents = $1 WHERE id = $2
         RETURNING (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::bigint AS settle_ms`,
        [captured.amount_cents, paymentId]
      );
      // The number a customer actually experiences: from "Pay accepted" to the
      // order reading `paid`. Nothing else in the stack measured this — it
      // existed only inside the k6 load script, so in production the failure
      // mode it detects (API healthy, purchases silently not completing) was
      // invisible. Only settlements that COMPLETE are recorded here; ones that
      // never settle show up as a climbing oldest-pending-order age instead.
      const ms = Number(settled.rows[0]?.settle_ms ?? 0);
      if (ms > 0) settlementMs.record(ms);
      await enqueue("publish-event", {
        type: "payment.succeeded",
        userId,
        data: { paymentId, orderId, amount_cents: captured.amount_cents, chargeId: captured.id },
        otel: eventContext(),
      });
    });
  });

  app.listen(PORT, () => console.log(`payment-service listening on :${PORT}`));
});
