import "../../_shared/profiling"; // must run before anything CPU-heavy
import express from "express";
import { createProxyMiddleware } from "http-proxy-middleware";
import { observability } from "../../_shared/otel";

const PORT = Number(process.env.PORT || 4000);

const routes: Array<{ context: string; target: string; rewrite: Record<string, string> }> = [
  {
    context: "/api/auth",
    target: process.env.AUTH_URL || "http://localhost:4001",
    rewrite: { "^/api/auth": "" },
  },
  {
    context: "/api/products",
    target: process.env.PRODUCT_URL || "http://localhost:4002",
    rewrite: { "^/api": "" },
  },
  {
    context: "/api/orders",
    target: process.env.ORDER_URL || "http://localhost:4003",
    rewrite: { "^/api": "" },
  },
  {
    context: "/api/payments",
    target: process.env.PAYMENT_URL || "http://localhost:4004",
    rewrite: { "^/api": "" },
  },
];

const app = express();
// No body parsing here — the gateway streams requests through untouched.
app.use(observability);

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "gateway" }));

for (const { context, target, rewrite } of routes) {
  app.use(
    createProxyMiddleware(context, {
      target,
      changeOrigin: true,
      pathRewrite: rewrite,
      logLevel: "warn",
    })
  );
}

app.listen(PORT, () => console.log(`api-gateway listening on :${PORT}`));
