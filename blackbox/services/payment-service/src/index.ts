import express, { type Request, type Response } from "express";
import Redis from "ioredis";
import { authedUser, requireAuth } from "../../_shared/auth";
import { eventContext, observability, tagOrder } from "../../_shared/otel";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4004);
const ORDER_URL = process.env.ORDER_URL || "http://localhost:4003";
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || "dev-internal-token";
const redis = new Redis(process.env.REDIS_URL || "redis://localhost:6379");

const app = express();
app.use(express.json());
app.use(observability);

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) =>
    fn(req, res).catch((err) => {
      console.error(err);
      res.status(500).json({ error: "internal error" });
    });

function publish(type: string, userId: number, data: Record<string, unknown>): void {
  redis
    .publish("events", JSON.stringify({ type, userId, data, at: new Date().toISOString(), otel: eventContext() }))
    .catch((err) => console.error("redis publish failed", err));
}

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "payment" }));

// ponytail: fake payment, always succeeds — no real PSP.
app.post(
  "/payments",
  requireAuth,
  wrap(async (req, res) => {
    const user = authedUser(req);
    const { orderId } = (req.body ?? {}) as { orderId?: number };
    if (!orderId) return res.status(400).json({ error: "orderId required" });
    tagOrder(res, orderId);

    // Flip the order to paid via order-service's internal endpoint.
    const orderRes = await fetch(`${ORDER_URL}/orders/${orderId}/status`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-internal-token": INTERNAL_TOKEN,
      },
      body: JSON.stringify({ status: "paid", userId: user.id }),
    });
    if (orderRes.status === 404) {
      return res.status(404).json({ error: "order not found for user" });
    }
    if (!orderRes.ok) {
      return res.status(502).json({ error: "order-service unavailable" });
    }
    const order = (await orderRes.json()) as { id: number; amount_cents: number };

    const { rows } = await pool.query(
      `INSERT INTO payments (order_id, user_id, amount_cents)
       VALUES ($1, $2, $3) RETURNING *`,
      [order.id, user.id, order.amount_cents]
    );
    publish("payment.succeeded", user.id, { payment: rows[0], orderId: order.id });
    return res.status(201).json(rows[0]);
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

initDb().then(() => {
  app.listen(PORT, () => console.log(`payment-service listening on :${PORT}`));
});
