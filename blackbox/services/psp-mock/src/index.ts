import "../../_shared/profiling"; // must run before anything CPU-heavy
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { observability, recordError } from "../../_shared/otel";

// A stand-in for a real payment gateway (Tap, Stripe, Checkout.com...). It exists
// to make the *third party* visible: it is a separate service, so it gets its own
// node in the service graph and its own span in every purchase trace, and its
// latency lands in `order_settlement_ms` exactly like a real PSP's would.
//
// ponytail: no real money, no card data, no auth. The only thing modelled
// faithfully is the failure surface — latency distribution and error mix.

const PORT = Number(process.env.PORT || 4006);

// ---- Behaviour knobs -------------------------------------------------------
// Latency is log-normal, not uniform: real network+vendor latency has a fast
// body and a long right tail, and a uniform random would misrepresent both the
// median and the p99 you have to engineer for.
const MEDIAN_MS = Number(process.env.PSP_LATENCY_MEDIAN_MS || 180);
const SIGMA = Number(process.env.PSP_LATENCY_SIGMA || 0.9);
const MAX_MS = Number(process.env.PSP_LATENCY_MAX_MS || 12000);
// Pathological stalls on top of the distribution — the "vendor had a moment"
// case that a log-normal alone under-represents.
const STALL_PCT = Number(process.env.PSP_STALL_PCT || 4);
const STALL_MIN_MS = Number(process.env.PSP_STALL_MIN_MS || 3000);
const STALL_MAX_MS = Number(process.env.PSP_STALL_MAX_MS || 9000);
// Failure mix.
const ERROR_PCT = Number(process.env.PSP_ERROR_PCT || 2); // 503 — retryable
const TIMEOUT_PCT = Number(process.env.PSP_TIMEOUT_PCT || 1); // never responds
const DECLINE_PCT = Number(process.env.PSP_DECLINE_PCT || 0.5); // 402 — permanent

// Every draw is independent and unseeded, so behaviour is genuinely
// unpredictable — no repeating cycle a load test could accidentally sync with.
const rand = () => crypto.randomInt(0, 1_000_000) / 1_000_000;
const pct = (p: number) => rand() * 100 < p;
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);

// Box-Muller: uniform -> standard normal -> log-normal.
function logNormalMs(): number {
  const u1 = Math.max(rand(), 1e-9);
  const u2 = rand();
  const normal = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.min(MEDIAN_MS * Math.exp(SIGMA * normal), MAX_MS);
}

function nextLatencyMs(): number {
  return pct(STALL_PCT) ? between(STALL_MIN_MS, STALL_MAX_MS) : logNormalMs();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- Idempotency -----------------------------------------------------------
// Real gateways dedupe on an Idempotency-Key so a retried charge does not take
// the money twice. payment-service sends its pg-boss job id, which is stable
// across retries — the same property that makes order-service's inbox work.
// ponytail: in-memory and unbounded-ish; a real PSP persists these for 24h+.
interface Charge {
  id: string;
  amount_cents: number;
  currency: string;
  status: "captured" | "declined";
  created_at: string;
}
const charges = new Map<string, Charge>();
const IDEMPOTENCY_MAX = Number(process.env.PSP_IDEMPOTENCY_MAX || 50000);

const app = express();
app.use(express.json());
app.use(observability);

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "psp-mock" }));

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) =>
    fn(req, res).catch((err) => {
      recordError(err);
      res.status(500).json({ error: "internal error" });
    });

app.post(
  "/v1/charges",
  wrap(async (req, res) => {
    const { amount_cents, currency } = (req.body ?? {}) as {
      amount_cents?: number;
      currency?: string;
    };
    if (!Number.isInteger(amount_cents) || (amount_cents as number) < 0) {
      return res.status(400).json({ error: "amount_cents must be a non-negative integer" });
    }
    const key = req.header("idempotency-key");

    // Replay: return the original charge without taking the money again, and
    // without re-rolling latency or failure — a replay must be cheap and stable.
    if (key) {
      const existing = charges.get(key);
      if (existing) {
        res.setHeader("idempotent-replay", "true");
        return res.status(existing.status === "declined" ? 402 : 201).json(existing);
      }
    }

    await sleep(nextLatencyMs());

    // Hang forever: the caller's timeout is what ends this request. Models a
    // vendor that accepts the connection and then goes silent — the failure
    // mode that punishes clients with no timeout configured.
    if (pct(TIMEOUT_PCT)) return;

    // Transient vendor failure. Retryable, and deliberately NOT recorded against
    // the idempotency key so a retry can still succeed.
    if (pct(ERROR_PCT)) {
      return res.status(503).json({ error: "gateway temporarily unavailable" });
    }

    const declined = pct(DECLINE_PCT);
    const charge: Charge = {
      id: `ch_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
      amount_cents: amount_cents as number,
      currency: currency || "SAR",
      status: declined ? "declined" : "captured",
      created_at: new Date().toISOString(),
    };
    if (key) {
      if (charges.size >= IDEMPOTENCY_MAX) charges.clear(); // ponytail: crude eviction
      charges.set(key, charge);
    }
    // A decline is a *permanent* answer, not an error — the caller must not retry it.
    return res.status(declined ? 402 : 201).json(charge);
  })
);

app.listen(PORT, () =>
  console.log(
    `psp-mock listening on :${PORT} (median ${MEDIAN_MS}ms sigma ${SIGMA}, ` +
      `stall ${STALL_PCT}% err ${ERROR_PCT}% timeout ${TIMEOUT_PCT}% decline ${DECLINE_PCT}%)`
  )
);
