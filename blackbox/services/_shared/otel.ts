// Shared observability helpers. The OTel SDK itself is loaded per-service via
// NODE_OPTIONS="--require @opentelemetry/auto-instrumentations-node/register"
// (see docker-compose.yml) — this file only tags spans with domain ids and
// emits one JSON access-log line per request with trace correlation fields:
// trace_id, span_id, user_id (optional), order_id (optional).
//
// _shared compiles without adjacent node_modules (same constraint as auth.ts),
// so @opentelemetry/api — a real runtime dependency of every service — is
// resolved with require() and typed structurally.
interface Span {
  spanContext(): { traceId: string; spanId: string };
  setAttribute(key: string, value: string | number): unknown;
}
const { trace } = require("@opentelemetry/api") as {
  trace: { getActiveSpan(): Span | undefined };
};

// Structural subsets of Express types, same trick as auth.ts.
interface ObsReq {
  method: string;
  originalUrl?: string;
  url?: string;
  body?: unknown;
}
interface ObsRes {
  statusCode: number;
  locals: Record<string, unknown>;
  on(event: "finish", cb: () => void): unknown;
}

// Called from requireAuth — tags the active span with the authed user.
export function tagUser(userId: number): void {
  trace.getActiveSpan()?.setAttribute("user.id", userId);
}

// Call where the order id becomes known — tags the active span immediately
// (while it is still recording) and stashes the id for the access log.
export function tagOrder(res: { locals: Record<string, unknown> }, orderId: number | string): void {
  const id = Number(orderId);
  res.locals.order_id = id;
  trace.getActiveSpan()?.setAttribute("order.id", id);
}

export function observability(req: ObsReq, res: ObsRes, next: () => void): void {
  const span = trace.getActiveSpan();
  const start = Date.now();
  res.on("finish", () => {
    const sc = span?.spanContext();
    const body = (req.body ?? {}) as { orderId?: number };
    console.log(
      JSON.stringify({
        msg: "http_request",
        method: req.method,
        path: req.originalUrl ?? req.url,
        status: res.statusCode,
        duration_ms: Date.now() - start,
        trace_id: sc?.traceId,
        span_id: sc?.spanId,
        user_id: (req as { user?: { id: number } }).user?.id,
        order_id: (res.locals.order_id as number | undefined) ?? body.orderId,
      })
    );
  });
  next();
}
