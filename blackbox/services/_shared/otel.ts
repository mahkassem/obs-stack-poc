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
  recordException(err: unknown): void;
  setStatus(status: { code: number; message?: string }): void;
  end(): void;
}
const { trace, context, propagation, SpanKind } = require("@opentelemetry/api") as {
  trace: {
    getActiveSpan(): Span | undefined;
    getTracer(name: string): { startSpan(name: string, opts: { kind: number }, ctx: unknown): Span };
    setSpan(ctx: unknown, span: Span): unknown;
  };
  context: { active(): unknown; with<T>(ctx: unknown, fn: () => T): T };
  propagation: {
    inject(ctx: unknown, carrier: Record<string, string>): void;
    extract(ctx: unknown, carrier: Record<string, unknown>): unknown;
  };
  SpanKind: { CONSUMER: number };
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

// Tag the active span with an arbitrary domain attribute. Use where there is no
// res to hang things off — outbox workers, for instance, which have a span but
// no request. Attribute names should read like `psp.charge.id`, so they group
// sensibly in Tempo's attribute browser.
export function tagSpan(key: string, value: string | number): void {
  trace.getActiveSpan()?.setAttribute(key, value);
}

// Serialize the active trace context for embedding in an event payload, so
// the redis pub/sub hop doesn't break the trace.
export function eventContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

// Run fn inside a CONSUMER span that continues the context carried by an event.
export function continueEvent(name: string, carrier: Record<string, unknown>, fn: () => void): void {
  const ctx = propagation.extract(context.active(), carrier);
  const span = trace.getTracer("blackbox").startSpan(name, { kind: SpanKind.CONSUMER }, ctx);
  try {
    context.with(trace.setSpan(ctx, span), fn);
  } finally {
    span.end();
  }
}

// Async sibling of continueEvent — job workers need to await inside the span.
export async function continueEventAsync<T>(
  name: string,
  carrier: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const ctx = propagation.extract(context.active(), carrier);
  const span = trace.getTracer("blackbox").startSpan(name, { kind: SpanKind.CONSUMER }, ctx);
  try {
    return await context.with(trace.setSpan(ctx, span), fn);
  } finally {
    span.end();
  }
}

// Record an error on the active span (visible in Tempo) AND emit one JSON
// stderr line whose trace_id matches the Loki→Tempo derived-field regex.
export function recordError(err: unknown, extra: Record<string, unknown> = {}): void {
  const span = trace.getActiveSpan();
  span?.recordException(err);
  span?.setStatus({ code: 2, message: String((err as Error)?.message ?? err) }); // 2 = ERROR
  const sc = span?.spanContext();
  console.error(
    JSON.stringify({
      msg: "error",
      error: String((err as Error)?.stack ?? err),
      trace_id: sc?.traceId,
      span_id: sc?.spanId,
      ...extra,
    })
  );
}
export function observability(req: ObsReq, res: ObsRes, next: () => void): void {
  if ((req.originalUrl ?? req.url) === "/healthz") return next(); // probes drown out real logs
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
