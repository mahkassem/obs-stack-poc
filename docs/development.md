# Development guide

For running the full stack see the [blackbox README](../blackbox/README.md)
(compose quick start) and [running.md](running.md) (k8s, ArgoCD, observability
usage). This covers the day-to-day dev loop and the conventions you need
before changing code.

## Prerequisites

- Node 20+
- Docker (compose v2)
- For k8s work: kubectl, kind, terraform

## Dev loop

The normal loop is the full stack in compose — it's small enough to rebuild:

```sh
cd blackbox
cp .env.example .env      # first time only
docker compose up --build
```

Iterating on one service? Rebuild just it:

```sh
docker compose up --build auth-service
```

Each service also has watch-mode for running directly on the host
(`tsx watch`), talking to the compose-run databases — but note the compose
Postgres/Redis ports aren't published to the host by default, so this is only
useful if you publish them or run your own:

```sh
cd blackbox/services/auth-service
npm install
npm run dev        # tsx watch src/index.ts
```

Scripts are identical across services: `dev` (tsx watch), `build` (tsc →
`dist/`), `start` (node dist/...), `test` (where a test.mts exists).

There is no root workspace — each service and the frontend have their own
`package.json` and install independently.

## Environment

Only three variables in [.env.example](../blackbox/.env.example):
`JWT_SECRET`, `INTERNAL_TOKEN`, `POSTGRES_PASSWORD`. Everything else
(`DATABASE_URL`, `REDIS_URL`, the `OTEL_*` set) is injected by compose (see
the `x-otel` anchor at the top of
[docker-compose.yml](../blackbox/docker-compose.yml)) or by the
[k8s kustomize patch](../blackbox/k8s/app/kustomization.yaml). Services carry
localhost defaults for every var, so they boot standalone too.

## Tests

No test framework, by design. Two smoke scripts that hit a **running** stack
end to end:

```sh
cd blackbox/services/auth-service    && npx tsx test.mts   # register → login → me
cd blackbox/services/payment-service && npx tsx test.mts   # register → order → pay → status flip
```

If you add non-trivial logic, add the smallest check that fails when it
breaks — same style, no frameworks.

## Conventions

- **TypeScript everywhere**, strict, extending
  [tsconfig.base.json](../blackbox/tsconfig.base.json).
- **`_shared/` has no package.json** and compiles without adjacent
  `node_modules`. That's why [auth.ts](../blackbox/services/_shared/auth.ts)
  declares structural subsets of Express's types instead of importing them, and
  why [otel.ts](../blackbox/services/_shared/otel.ts) loads
  `@opentelemetry/api` with `require()` + a structural type. Keep new shared
  code dependency-free the same way.
- **`ponytail:` comments** mark deliberate POC shortcuts and name the upgrade
  path. Add one when you take a shortcut; don't "fix" existing ones without
  reason.
- **Error handling**: each service uses the small `wrap()` helper so async
  handler failures become a `500 {"error": "internal error"}`, recorded via
  `recordError()` (span exception + JSON error log with `trace_id`).
- **Outbox**: writes that must emit an event or call another service go
  through `withOutboxTx()` from
  [\_shared/outbox.ts](../blackbox/services/_shared/outbox.ts) — the pg-boss
  job commits or rolls back with the business write. Workers use
  `workOutbox()` (trace continuation + metrics + retry/DLQ semantics for
  free). Consumers of internal calls dedupe on `x-event-id` (see
  order-service's `processed_events` inbox table).
- **Every service**: `GET /healthz` (used by compose healthchecks and k8s
  probes; the access-log middleware skips it), one JSON access log per request
  via the shared `observability` middleware, multi-stage Dockerfile.
- Dockerfiles honour an optional `blackbox/extra-ca.crt` (gitignored) for
  TLS-intercepting proxies.

## Adding a new service — checklist

1. Copy an existing service dir (package.json scripts, tsconfig, Dockerfile,
   `src/`, plus `schema.sql` + `db.ts` if it owns data).
2. `app.use(express.json())` + `app.use(observability)`; add `/healthz`.
3. **docker-compose.yml**: add the service with the `<<: *otel-env` anchor and
   its own `OTEL_SERVICE_NAME`; add a Postgres instance + postgres-exporter if
   it owns a DB.
4. **Gateway route** if browser-facing: add an entry to the `routes` table in
   [api-gateway/src/index.ts](../blackbox/services/api-gateway/src/index.ts).
5. **k8s**: add a Deployment/Service manifest and list it in
   [k8s/app/kustomization.yaml](../blackbox/k8s/app/kustomization.yaml) — the existing
   patches auto-inject resource requests and OTel env (service name comes from
   the `app` label, so label it correctly). Add it to
   [hpa.yaml](../blackbox/k8s/app/hpa.yaml) if it should autoscale.
6. If it publishes events or calls other services on commit, use the outbox:
   `startOutbox()` + `withOutboxTx()` + `workOutbox()` from
   [\_shared/outbox.ts](../blackbox/services/_shared/outbox.ts) (add
   `pg-boss` and `@opentelemetry/exporter-metrics-otlp-http` to the service's
   package.json; include `otel: eventContext()` in job data so traces survive
   the hop). pg-boss creates its schema in the service's own DB at boot.

## The one footgun

`blackbox/observability/*` (compose) and the config files under
`blackbox/k8s/observability/` (ConfigMap sources) are **manual-sync
duplicates** — kustomize can't reference files outside its root. Any change to
collector/Tempo/Loki/Prometheus/Grafana config must be made in both places.
