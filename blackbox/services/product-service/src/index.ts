import "../../_shared/profiling"; // must run before anything CPU-heavy
import express, { type Request, type Response } from "express";
import { observability } from "../../_shared/otel";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4002);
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

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "product" }));

app.get(
  "/products",
  wrap(async (_req, res) => {
    const { rows } = await pool.query("SELECT * FROM products ORDER BY id");
    return res.json({ products: rows });
  })
);

app.get(
  "/products/:id",
  wrap(async (req, res) => {
    const { rows } = await pool.query("SELECT * FROM products WHERE id = $1", [
      req.params.id,
    ]);
    if (!rows[0]) return res.status(404).json({ error: "product not found" });
    return res.json(rows[0]);
  })
);

app.post(
  "/products",
  wrap(async (req, res) => {
    const { name, priceCents, stock } = (req.body ?? {}) as {
      name?: string;
      priceCents?: number;
      stock?: number;
    };
    if (!name || !Number.isInteger(priceCents)) {
      return res.status(400).json({ error: "name and integer priceCents required" });
    }
    const { rows } = await pool.query(
      "INSERT INTO products (name, price_cents, stock) VALUES ($1, $2, $3) RETURNING *",
      [name, priceCents, stock ?? 0]
    );
    return res.status(201).json(rows[0]);
  })
);

async function seed(): Promise<void> {
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM products");
  if (rows[0].n > 0) return;
  const demo: Array<[string, number, number]> = [
    ["Mechanical keyboard", 8900, 25],
    ["4K webcam", 12900, 40],
    ["USB-C dock", 6500, 60],
  ];
  for (const [name, price, stock] of demo) {
    await pool.query(
      "INSERT INTO products (name, price_cents, stock) VALUES ($1, $2, $3)",
      [name, price, stock]
    );
  }
  console.log("seeded demo products");
}

initDb()
  .then(seed)
  .then(() => {
    app.listen(PORT, () => console.log(`product-service listening on :${PORT}`));
  });
