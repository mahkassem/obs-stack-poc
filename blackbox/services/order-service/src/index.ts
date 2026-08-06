import "../../_shared/profiling"; // must run before anything CPU-heavy
import express, { type Request, type Response } from "express";
import Redis from "ioredis";
import { authedUser, requireAuth, requireInternal } from "../../_shared/auth";
import { eventContext, observability, recordError, tagOrder } from "../../_shared/otel";
import { RETRIES, startOutbox, withOutboxTx, workOutbox, type Boss } from "../../_shared/outbox";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4003);
const PRODUCT_URL = process.env.PRODUCT_URL || "http://localhost:4002";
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
    // Outbox: order row + order.created event commit or roll back together.
    const order = await withOutboxTx(pool, boss, async (client, enqueue) => {
      const { rows } = await client.query(
        `INSERT INTO orders (user_id, product_id, qty, amount_cents)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [user.id, productId, quantity, amountCents]
      );
      await enqueue("publish-event", {
        type: "order.created",
        userId: user.id,
        data: { order: rows[0], productName: product.name },
        otel: eventContext(),
      });
      return rows[0];
    });
    tagOrder(res, order.id as number);
    return res.status(201).json(order);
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

// Service-to-service only: payment-service reads the order to learn what to
// charge, *before* it calls the payment gateway. Separate from GET /orders
// because that one is scoped to a user's own JWT; this is internal-token only.
app.get(
  "/orders/:id",
  requireInternal,
  wrap(async (req, res) => {
    const userId = Number(req.query.userId);
    if (!userId) return res.status(400).json({ error: "userId required" });
    tagOrder(res, req.params.id as string);
    const { rows } = await pool.query(
      "SELECT * FROM orders WHERE id = $1 AND user_id = $2",
      [req.params.id, userId]
    );
    if (!rows[0]) return res.status(404).json({ error: "order not found for user" });
    return res.json(rows[0]);
  })
);

// Service-to-service only: payment-service flips an order to paid.
// Inbox: the x-event-id header (payment's job id, stable across retries)
// dedupes redeliveries — a replay returns 200 without a second update/event.
const notFound = Symbol("notFound");
app.patch(
  "/orders/:id/status",
  requireInternal,
  wrap(async (req, res) => {
    const { status, userId } = (req.body ?? {}) as { status?: string; userId?: number };
    if (status !== "paid" || !userId) {
      return res.status(400).json({ error: "status='paid' and userId required" });
    }
    tagOrder(res, req.params.id as string);
    const eventId = req.header("x-event-id");
    try {
      const order = await withOutboxTx(pool, boss, async (client, enqueue) => {
        if (eventId) {
          const dup = await client.query(
            "INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING",
            [eventId]
          );
          if (dup.rowCount === 0) {
            // Already processed: no-op, return the current row.
            const { rows } = await client.query(
              "SELECT * FROM orders WHERE id = $1 AND user_id = $2",
              [req.params.id, userId]
            );
            if (!rows[0]) throw notFound;
            return rows[0];
          }
        }
        const { rows } = await client.query(
          "UPDATE orders SET status = $1 WHERE id = $2 AND user_id = $3 RETURNING *",
          [status, req.params.id, userId]
        );
        if (!rows[0]) throw notFound; // rolls back the inbox insert too
        await enqueue("publish-event", {
          type: "order.updated",
          userId,
          data: { order: rows[0] },
          otel: eventContext(),
        });
        return rows[0];
      });
      return res.json(order);
    } catch (err) {
      if (err === notFound) return res.status(404).json({ error: "order not found for user" });
      throw err;
    }
  })
);

initDb().then(async () => {
  boss = await startOutbox({
    "publish-event-dlq": {},
    "publish-event": { ...RETRIES, deadLetter: "publish-event-dlq" },
  });
  workOutbox(boss, "publish-event", async (job) => {
    await redis.publish("events", JSON.stringify({ ...job.data, at: new Date().toISOString() }));
  });
  app.listen(PORT, () => console.log(`order-service listening on :${PORT}`));
});
