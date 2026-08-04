import express, { type Request, type Response } from "express";
import Redis from "ioredis";
import { authedUser, requireAuth, requireInternal } from "../../_shared/auth";
import { eventContext, observability, tagOrder } from "../../_shared/otel";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4003);
const PRODUCT_URL = process.env.PRODUCT_URL || "http://localhost:4002";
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

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "order" }));

app.post(
  "/orders",
  requireAuth,
  wrap(async (req, res) => {
    const user = authedUser(req);
    const { productId, qty } = (req.body ?? {}) as { productId?: number; qty?: number };
    const quantity = qty ?? 1;
    if (!productId || !Number.isInteger(quantity) || quantity < 1) {
      return res.status(400).json({ error: "productId and positive integer qty required" });
    }
    // Snapshot the price via an internal call to product-service.
    const productRes = await fetch(`${PRODUCT_URL}/products/${productId}`);
    if (productRes.status === 404) {
      return res.status(404).json({ error: "product not found" });
    }
    if (!productRes.ok) {
      return res.status(502).json({ error: "product-service unavailable" });
    }
    const product = (await productRes.json()) as { price_cents: number; name: string };
    const amountCents = product.price_cents * quantity;
    const { rows } = await pool.query(
      `INSERT INTO orders (user_id, product_id, qty, amount_cents)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [user.id, productId, quantity, amountCents]
    );
    tagOrder(res, rows[0].id);
    publish("order.created", user.id, { order: rows[0], productName: product.name });
    return res.status(201).json(rows[0]);
  })
);

app.get(
  "/orders",
  requireAuth,
  wrap(async (req, res) => {
    const user = authedUser(req);
    const { rows } = await pool.query(
      "SELECT * FROM orders WHERE user_id = $1 ORDER BY id DESC",
      [user.id]
    );
    return res.json({ orders: rows });
  })
);

// Service-to-service only: payment-service flips an order to paid.
app.patch(
  "/orders/:id/status",
  requireInternal,
  wrap(async (req, res) => {
    const { status, userId } = (req.body ?? {}) as { status?: string; userId?: number };
    if (status !== "paid" || !userId) {
      return res.status(400).json({ error: "status='paid' and userId required" });
    }
    tagOrder(res, req.params.id as string);
    const { rows } = await pool.query(
      "UPDATE orders SET status = $1 WHERE id = $2 AND user_id = $3 RETURNING *",
      [status, req.params.id, userId]
    );
    if (!rows[0]) return res.status(404).json({ error: "order not found for user" });
    publish("order.updated", userId, { order: rows[0] });
    return res.json(rows[0]);
  })
);

initDb().then(() => {
  app.listen(PORT, () => console.log(`order-service listening on :${PORT}`));
});
