import "../../_shared/profiling"; // must run before anything CPU-heavy
import express, { type Request, type Response } from "express";
import Redis from "ioredis";
import { authedUser, requireAuth } from "../../_shared/auth";
import { eventContext, observability, recordError, tagOrder } from "../../_shared/otel";
import { RETRIES, startOutbox, withOutboxTx, workOutbox, type Boss } from "../../_shared/outbox";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4004);
const ORDER_URL = process.env.ORDER_URL || "http://localhost:4003";
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "dev-internal-token";
const redis = new Redis(process.env.REDIS_URL || "redis://localhost:6379");

let boss: Boss;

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

  workOutbox(boss, "order-mark-paid", async (job) => {
    const { paymentId, orderId, userId } = job.data as {
      paymentId: number;
      orderId: number;
      userId: number;
    };
    const r = await fetch(`${ORDER_URL}/orders/${orderId}/status`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-internal-token": INTERNAL_TOKEN,
        "x-event-id": job.id, // stable across retries → order-service inbox dedup key
      },
      body: JSON.stringify({ status: "paid", userId }),
    });
    if (r.status === 404) {
      // Permanent failure: no such order for this user — don't retry.
      await pool.query("UPDATE payments SET status = 'failed' WHERE id = $1", [paymentId]);
      return;
    }
    if (!r.ok) throw new Error(`order-service returned ${r.status}`); // → retry → DLQ
    const order = (await r.json()) as { amount_cents: number };
    // Outbox again: payment result + payment.succeeded event, all-or-nothing.
    await withOutboxTx(pool, boss, async (client, enqueue) => {
      await client.query(
        "UPDATE payments SET status = 'succeeded', amount_cents = $1 WHERE id = $2",
        [order.amount_cents, paymentId]
      );
      await enqueue("publish-event", {
        type: "payment.succeeded",
        userId,
        data: { paymentId, orderId, amount_cents: order.amount_cents },
        otel: eventContext(),
      });
    });
  });

  app.listen(PORT, () => console.log(`payment-service listening on :${PORT}`));
});
