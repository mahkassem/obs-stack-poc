// Browser-side OpenTelemetry: every fetch gets a span (service "frontend") and
// a traceparent header, so traces start in the browser and continue through
// api-gateway -> services -> db/redis -> realtime. Spans are exported over the
// same-origin /otlp proxy (nginx location in compose, dedicated ingress in k8s)
// so there's no CORS to configure.
import { WebTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-web";
import { ZoneContextManager } from "@opentelemetry/context-zone";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { Resource } from "@opentelemetry/resources";

const provider = new WebTracerProvider({
  resource: new Resource({ "service.name": "frontend" }),
});
provider.addSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter({ url: "/otlp/v1/traces" })));
provider.register({ contextManager: new ZoneContextManager() });

registerInstrumentations({ instrumentations: [new FetchInstrumentation()] });
