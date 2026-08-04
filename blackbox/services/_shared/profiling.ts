// Continuous profiling via Grafana Pyroscope. Imported first thing by every
// service's index.ts; a plain side-effect import so it needs no per-service
// code. No-op unless PYROSCOPE_SERVER_ADDRESS is set (local `npm run dev`
// outside compose stays profiler-free).
//
// Two things make Grafana's traces → profiles work:
//  1. The app name doubles as the `service_name` label on every profile — the
//     same value as the span's `service.name` resource attribute
//     (OTEL_SERVICE_NAME), which the Tempo datasource's tracesToProfiles tag
//     mapping joins on.
//  2. A minimal span processor tags every *local root* span with
//     `pyroscope.profile.id` and labels the profile samples collected during
//     it with `span_id` — the join key behind the "Profiles for this span"
//     button. Grafana ships this for Go/Java/Python/Ruby but not Node, so the
//     ~20 lines mirroring grafana/otel-profiling-go live here.
//     ponytail: labels are process-global (pprof context), so overlapping
//     requests can cross-attribute samples — fine for a POC; per-async-context
//     label propagation is what an official SDK integration would add.
//
// _shared compiles without adjacent node_modules (same constraint as otel.ts),
// so runtime deps are resolved with require() and typed structurally.
interface SpanLike {
  name: string;
  spanContext(): { traceId: string; spanId: string };
  setAttribute(key: string, value: string): unknown;
}
const server = process.env.PYROSCOPE_SERVER_ADDRESS;
if (server) {
  // setLabels only exists on the default export; init/start on both.
  const mod = require("@pyroscope/nodejs") as { default?: unknown };
  const Pyroscope = (mod.default ?? mod) as {
    init(cfg: {
      serverAddress: string;
      appName: string;
      wall: { collectCpuTime: boolean };
    }): void;
    start(): void;
    setLabels(labels: Record<string, string | number>): void;
  };
  Pyroscope.init({
    serverAddress: server,
    appName: process.env.OTEL_SERVICE_NAME || "unknown-service",
    wall: { collectCpuTime: true }, // wall *and* CPU time from one profiler
  });
  Pyroscope.start();

  // The zero-code OTel register (NODE_OPTIONS, runs before this file) has
  // already installed the global tracer provider — reach in and append the
  // span processor. Guarded so an SDK bump that removes addSpanProcessor
  // degrades to service-level profile linking instead of crashing.
  const { trace } = require("@opentelemetry/api") as {
    trace: {
      getTracerProvider(): { getDelegate?(): unknown };
      getSpanContext(ctx: unknown): { isRemote?: boolean } | undefined;
    };
  };
  const proxy = trace.getTracerProvider();
  const provider = (proxy.getDelegate ? proxy.getDelegate() : proxy) as {
    addSpanProcessor?(p: unknown): void;
  };
  let rootSpanId: string | undefined; // ponytail: tracks the latest root only
  provider.addSpanProcessor?.({
    // A throw in onStart propagates into every instrumented call (span
    // creation happens inside them) — never let profiling break the app.
    onStart(span: SpanLike, parentContext: unknown) {
      try {
        const parent = trace.getSpanContext(parentContext);
        if (parent && !parent.isRemote) return; // not a local root span
        const { spanId } = span.spanContext();
        span.setAttribute("pyroscope.profile.id", spanId);
        rootSpanId = spanId;
        Pyroscope.setLabels({ span_id: spanId, span_name: span.name });
      } catch {
        /* profiling must never break tracing */
      }
    },
    onEnd(span: SpanLike) {
      try {
        if (span.spanContext().spanId === rootSpanId) {
          rootSpanId = undefined;
          Pyroscope.setLabels({});
        }
      } catch {
        /* ditto */
      }
    },
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  });
}
