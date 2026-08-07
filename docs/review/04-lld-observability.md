# Low-level designs — observability: from explanation to detection

The stack already answers "why did it break?" better than most production
systems. These LLDs make it answer "is it breaking *right now*?" — and keep
it standing at scale.

## LLD-O1 · The alert pack (highest-leverage change in the whole review)

Prometheus rule files, provisioned as code (`observability/rules/*.yaml`,
mirrored into the k8s ConfigMap like every other config), plus one
Alertmanager instance on the obs cluster. Grafana stays a read surface.

### SLOs (start with two, resist the urge to write twenty)

| SLO | SLI source | Objective |
|---|---|---|
| **Settlement**: purchases reach a terminal state fast | `payment_settlement_duration_milliseconds` (exists today) + failed-outcome counter (LLD-R2) | 99% < 5s over 30d |
| **Edge availability**: requests answered without 5xx | `traces_spanmetrics_calls_total{status_code}` or the nginx edge logs | 99.5% over 30d |

### Rules (the initial pack, ~12 rules)

```yaml
groups:
- name: slo-settlement
  rules:
  # Multi-window burn-rate pair (page + ticket), Google SRE workbook shape
  - alert: SettlementSLOFastBurn        # 14.4x budget burn: page
    expr: |
      (1 - (sum(rate(payment_settlement_duration_milliseconds_bucket{le="5000"}[5m]))
          / sum(rate(payment_settlement_duration_milliseconds_count[5m])))) > 14.4 * 0.01
      and
      (1 - (sum(rate(payment_settlement_duration_milliseconds_bucket{le="5000"}[1h]))
          / sum(rate(payment_settlement_duration_milliseconds_count[1h])))) > 14.4 * 0.01
    for: 2m
    labels: { severity: page }
  - alert: SettlementSLOSlowBurn        # 3x over 6h/24h: ticket
    labels: { severity: ticket }
    # ... same shape, 3x factor, 6h and 24h windows
- name: pipeline-health
  rules:
  - alert: DeadLettersPresent
    expr: sum by (queue) (outbox_queue_depth{queue=~".+-dlq", state="created"}) > 0
    for: 1m
    labels: { severity: page }          # a dead letter IS an incident here
  - alert: OutboxBacklogGrowing
    expr: sum by (queue) (outbox_queue_depth{state="created"}) > 100
    for: 5m                             # the metric that predicted the settlement incident
  - alert: TargetDown
    expr: up == 0
    for: 2m
  - alert: EdgeConnectionsSaturating    # the measured leading indicator
    expr: nginx_connections_active > 300 or nginx_connections_waiting > 300
    for: 2m                             # idle ~2; observed 616/601 during real port exhaustion
  - alert: TelemetryPipelineDropping    # the pipeline monitoring itself
    expr: rate(otelcol_exporter_send_failed_spans_total[5m]) > 0
          or rate(otelcol_processor_dropped_spans_total[5m]) > 0
    for: 5m
  - alert: NoOrdersSettling             # absence-of-signal: API green, business dead
    expr: sum(rate(payment_settlement_duration_milliseconds_count[10m])) == 0
          and sum(rate(traces_spanmetrics_calls_total{span_name="POST /payments"}[10m])) > 0
    for: 10m
    labels: { severity: page }
```

Also: fix the three stale config comments claiming `accepted vs handled`
catches port exhaustion (`docker-compose.yml:300`, `k8s/app/exporters.yaml:160`,
`frontend/nginx.conf:78`) — the repo's own measurement disproved it.

**Acceptance:** `promtool check rules` in CI; a chaos drill
(`docker compose stop order-service` under load) pages within 3 minutes via
`DeadLettersPresent`; killing psp-mock entirely pages via `NoOrdersSettling`.

## LLD-O2 · Sampling — and the migration order that keeps RED honest

**Do not add sampling first.** RED metrics come from Tempo's
metrics-generator today (post-ingest): sampling would silently undercount
every rate and corrupt every latency histogram.

```mermaid
flowchart TD
    A[Step 1: generate span-metrics in the COLLECTOR<br/>spanmetrics connector, pre-sampling] --> B[Step 2: verify parity<br/>collector-generated RED == Tempo-generated RED<br/>run both for a week, diff in Grafana]
    B --> C[Step 3: turn off Tempo metrics-generator<br/>keep service-graph if still wanted, or move it too]
    C --> D[Step 4: NOW add tail sampling in the collector<br/>keep: all error traces, all traces > 2s,<br/>all traces w/ order.id ∧ settlement path, 10% baseline]
    D --> E[Metrics stay complete forever;<br/>trace storage drops ~85-90%]
```

Tail-sampling policy sketch (collector `tail_sampling` processor): `status_code=ERROR` → keep; `latency > 2s` → keep;
`span.order.id` present on the settlement path → keep (the order-traceability
dashboard depends on those traces existing); probabilistic 10% otherwise.
Decision wait 10s (covers the async settlement span tree).

At POC volume none of this is urgent — but the *order* is architecture, so it
goes in the plan now.

## LLD-O3 · Pipeline survivability (the collector must outlive the incident)

Current pipelines are literally `[batch]`. Target collector config, both
deployments:

```yaml
extensions: [health_check, file_storage]      # health for probes, storage for the queue
processors:
  memory_limiter: { check_interval: 1s, limit_mib: 400, spike_limit_mib: 100 }
  batch: {}
exporters:
  otlphttp/tempo:
    sending_queue: { enabled: true, storage: file_storage, queue_size: 5000 }
    retry_on_failure: { enabled: true, max_elapsed_time: 300s }
service:
  pipelines:
    traces: { processors: [memory_limiter, batch] }   # limiter FIRST
```

Plus: liveness/readiness on the health_check port (part of LLD-R5), and a
"pipeline health" row on the infra dashboard driven by the `otelcol_*`
self-metrics that are already scraped and currently invisible.

## LLD-O4 · Cardinality control (defuse the two bombs)

1. **`resource_to_telemetry_conversion` → off**, replaced by an explicit
   allowlist: keep `service.name`; drop `service.instance.id`, process/host
   attrs (a `transform`/`attributes` processor). Today every pod restart or
   HPA scale-up mints a fresh series *per metric* — under the new spike test,
   that's a series explosion per run.
2. **Span-name hygiene:** express auto-instrumentation emits parameterized
   routes (`/orders/:id`) — verify, and guard with a collector
   `metricstransform`/allowlist so an unparameterized path can never become
   per-order series. Add a CI query-lint: any dashboard query without a rate/
   histogram function over a bounded label set fails review.
3. Loki: enable the compactor + `retention_period: 720h`, add
   `limits_config` (per-stream rate, `max_label_names_per_series`,
   `reject_old_samples`). Prometheus: `--storage.tsdb.retention.time=15d`
   explicit. Pyroscope: mount a config with retention. All four obs backends:
   PVCs instead of `emptyDir` (LLD-R5 covers probes; storage here).

## LLD-O5 · Close the correlation gaps (small diffs, big payoff)

| Gap | Fix |
|---|---|
| auth/product 500s uncorrelated (`console.error`) | route through `recordError` — 2-line diffs |
| `payment_failed` log uncorrelated | covered by LLD-R2 (`recordError`) |
| realtime-service log-invisible | install `observability` middleware on its HTTP server; add a per-fanout debug log with `trace_id` |
| Exemplars on one panel only | `"exemplar": true` on the settlement panels (`outbox-health.json`) and tracing p95 — the two highest-value metric→trace jumps |
| `/healthz?x=1` logs | prefix match, not string equality (`otel.ts:117`) |
| Span-profile cross-attribution under concurrency | label the panel "approximate under concurrency" or gate the feature off; the per-service flame graphs stay trustworthy |

## LLD-O6 · One source of truth for obs config

A tiny render step (`scripts/render-obs-configs.sh`, or kustomize
`configMapGenerator` reading from `observability/` via a build-time copy)
that generates the k8s ConfigMap sources from `blackbox/observability/*`,
with the cross-cluster endpoints as the only substitution. CI fails if the
rendered output differs from what's committed. Dashboards: same treatment;
`infra-health.json` keeps its intentional fork as two explicitly-named
variants (`infra-health.compose.json` / `infra-health.k8s.json`) so the drift
is declared, not accidental.

## Security hardening (obs-adjacent, from P2-3)

Priority order: (1) Grafana anonymous → Viewer + admin login, and **remove
the direct SQL datasources** (replace the order-traceability SQL panels with
queries against a read-only reporting user at minimum — anonymous-Admin +
SQL datasources is an unauthenticated SQL gateway); (2) auth on the
cross-cluster ingest endpoints (basic-auth/bearer at ingress in front of
Tempo/Loki/Prometheus-RW/Pyroscope — kills the metric-poisoning path);
(3) strip secret fallbacks in `_shared/auth.ts` (fail closed on missing env);
(4) NetworkPolicies: default-deny in both namespaces + explicit allows
(the flow table in [02-hld.md](02-hld.md) is the policy spec);
(5) SealedSecrets/SOPS so `selfHeal` stops meaning "unrotatable".
