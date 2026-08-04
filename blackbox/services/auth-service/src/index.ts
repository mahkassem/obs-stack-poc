import "../../_shared/profiling"; // must run before anything CPU-heavy
import express, { type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { authedUser, requireAuth, signToken } from "../../_shared/auth";
import { observability } from "../../_shared/otel";
import { initDb, pool } from "./db";

const PORT = Number(process.env.PORT || 4001);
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

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "auth" }));

app.post(
  "/register",
  wrap(async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ error: "email and password required" });
    }
    const hash = await bcrypt.hash(password, 10);
    try {
      const { rows } = await pool.query(
        "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
        [email, hash]
      );
      const user = { id: rows[0].id as number, email: rows[0].email as string };
      return res.status(201).json({ token: signToken(user), user });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        return res.status(409).json({ error: "email already registered" });
      }
      throw err;
    }
  })
);

app.post(
  "/login",
  wrap(async (req, res) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ error: "email and password required" });
    }
    const { rows } = await pool.query(
      "SELECT id, email, password_hash FROM users WHERE email = $1",
      [email]
    );
    if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: "invalid credentials" });
    }
    const user = { id: rows[0].id as number, email: rows[0].email as string };
    return res.json({ token: signToken(user), user });
  })
);

app.get("/me", requireAuth, (req, res) => res.json({ user: authedUser(req) }));

initDb().then(() => {
  app.listen(PORT, () => console.log(`auth-service listening on :${PORT}`));
});
