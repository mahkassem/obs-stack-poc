# High-level design — current state and target state

## 1. Current state (as deployed)

Two kind clusters on a shared docker network; all telemetry crosses as
pushes. Full wiring detail lives in
[docs/architecture.md](../architecture.md); this view adds the *risk
annotations* the original diagram doesn't carry.

```mermaid
flowchart LR
    subgraph APP["cluster: blackbox-app"]
        direction TB
        N[nginx edge<br/>frontend + proxy]
        GW[api-gateway<br/>⚠ no proxyTimeout]
        AU[auth-service]
        PR[product-service<br/>⚠ POST unauthenticated]
        OR[order-service<br/>outbox + inbox]
        PA[payment-service<br/>outbox<br/>⚠ dup-payment race<br/>⚠ silent fail path]
        PSP[psp-mock<br/>⚠ replicas 2→1 by patch<br/>⚠ per-process idempotency]
        RT[realtime-service<br/>⚠ affinity no-op<br/>⚠ at-most-once fanout]
        RD[(Redis pub/sub<br/>⚠ Deployment rollout<br/>splits subscribers)]
        DBS[("4× Postgres<br/>⚠ BestEffort QoS<br/>⚠ no backups<br/>+ pg-boss queues and DLQs")]
        EDGE[telemetry edge:<br/>otel-collector · prom-agent · promtail<br/>⚠ no probes, pipeline = batch only]
        N --> GW --> AU & PR & OR & PA
        OR -->|"price snapshot ⚠ no timeout"| PR
        PA -->|charge, idempotency-key| PSP
        PA -->|"PATCH paid (x-event-id)"| OR
        OR & PA -->|outbox jobs| DBS
        OR & PA -->|publish| RD --> RT
    end
    subgraph OBS["cluster: blackbox-obs"]
        direction TB
        TEMPO[Tempo 48h] & LOKI[Loki ⚠ no retention] & PROM[Prometheus] & PYRO[Pyroscope]
        GRAF[Grafana<br/>⚠ anonymous Admin<br/>⚠ live SQL into app DBs]
        CD[ArgoCD<br/>⚠ stale branch pin<br/>+ selfHeal + prune]
        NOALERT(["⚠ NO ALERTING — nothing pages"]):::bad
    end
    EDGE -->|"plaintext NodePorts ⚠"| TEMPO & LOKI & PROM
    APP -->|profiles| PYRO
    GRAF -->|"SQL/Redis NodePorts ⚠"| DBS
    CD -->|deploys| APP
    classDef bad fill:#fee,stroke:#c00,color:#c00
```

**Autoscaling today:** 7 HPAs (all stateless services + frontend), min 2 /
max 5, CPU 70% of a uniform 100m request, no `behavior:` blocks (defaults:
scale-up stabilization 0s, scale-down 300s). psp-mock, Redis and the entire
telemetry edge have no HPA and no headroom plan. Capacity at full scale-out ≈
4.6 vCPU of requests on a single kind node.

### Where the design is right (unchanged in the target)

- **Database-per-service**, strictly held; events via transactional outbox in
  the owner's own DB (pg-boss) — no extra broker to operate at this scale.
- **Charge before mark-paid**, idempotent on both downstream calls; a crash
  at any point retries safely.
- **Trace context carried inside job/event payloads** so one trace spans
  browser → gateway → worker → Redis → websocket.
- **Push-only telemetry** across the cluster boundary — the obs cluster needs
  no scrape access into the app cluster.

## 2. Target state

The target keeps the shape — same services, same outbox thesis, same
two-cluster split — and fixes the four structural deficits: **no detection**,
**no safe termination**, **no durable state story**, **no delivery guarantee
on the last hop**. Nothing here is a rewrite; every box maps to a bounded
change with an LLD.

```mermaid
flowchart LR
    subgraph APP["app cluster (target)"]
        direction TB
        N2["nginx edge + TLS"]
        GW2["api-gateway<br/>+ proxyTimeout + rate limits"]
        SVC2["services<br/>+ graceful shutdown lib<br/>+ real readiness /readyz<br/>+ liveness probes<br/>+ timeouts on all egress"]
        PA2["payment-service<br/>+ unique index on order_id<br/>+ payment.failed event<br/>+ PSP circuit breaker"]
        PSP2["psp-mock replicas: 2 restored<br/>idempotency store shared across pods"]
        RT2["realtime-service<br/>+ cookie affinity at ingress<br/>+ socket.io Redis adapter<br/>+ event replay on reconnect"]
        RD2[("Redis StatefulSet<br/>Recreate strategy + auth")]
        DBS2[("4× Postgres<br/>Guaranteed QoS + limits<br/>+ nightly pg_dump CronJob<br/>+ PDBs")]
        KEDA["KEDA: outbox_queue_depth<br/>scales workers<br/>HPA behavior: tuned"]
        EDGE2["collector: memory_limiter<br/>+ sending_queue + probes<br/>+ cardinality allowlist"]
        N2 --> GW2 --> SVC2
        SVC2 --- PA2
        PA2 -->|"charge (breaker + bulkhead)"| PSP2
        SVC2 --> DBS2
        PA2 --> DBS2
        SVC2 -->|publish| RD2 --> RT2
        N2 -->|"/socket.io (cookie affinity)"| RT2
        KEDA -.->|"scales on queue depth"| SVC2
        SVC2 -->|OTLP| EDGE2
    end
    subgraph OBS2["obs cluster (target)"]
        direction TB
        ALERT["Alertmanager + rule pack:<br/>SLO burn-rate on settlement SLI<br/>DLQ depth &gt; 0 · target down<br/>edge connections saturation"]:::good
        LGTM["Tempo · Loki · Prometheus · Pyroscope<br/>PVCs + retention configured"]
        GRAF2["Grafana: auth on, Viewer default<br/>SQL datasources removed"]
        CD2["ArgoCD: targetRevision=main enforced by CI<br/>image digests via image-updater"]
        LGTM --> ALERT
        GRAF2 -->|reads| LGTM
    end
    CI["CI: typecheck · unit tests<br/>k6 smoke · kustomize build diff<br/>image build + digest push"]:::good
    CI --> CD2
    CD2 -->|deploys| APP
    EDGE2 -->|"authenticated push"| LGTM
    ALERT -->|pages| ONCALL(["on-call"])
    classDef good fill:#efe,stroke:#080,color:#060
```

### Target-state decisions and their trade-offs

| Decision | Alternative rejected | Why |
|---|---|---|
| Keep pg-boss outbox (no Kafka/NATS) | Dedicated broker | The outbox-in-owner-DB design is the repo's thesis and it *works*; a broker adds an ops surface no current requirement needs. Revisit at >1k jobs/s or multi-consumer fan-out. |
| KEDA on `outbox_queue_depth` for worker scaling | CPU HPA only | The documented settlement incident was queue-depth-shaped; CPU never saw it. The metric already exists. |
| socket.io Redis adapter + client replay (`since` cursor) | Exactly-once fan-out | Exactly-once to a browser is a mirage; adapter + reconnect replay upgrades the last hop from at-most-once to effectively-once for the UI's purposes. |
| Postgres CronJob `pg_dump` now, CNPG/RDS later | Jump straight to operators | Backups are a day-1 need; an operator migration is a phase-3 platform decision (see roadmap). |
| Alerting via Prometheus rules + Alertmanager (not Grafana alerting) | Grafana unified alerting | Rules-as-code in the repo, testable with `promtool`, no clickops; Grafana stays a read surface. |
| Tail sampling deferred until span-metrics moves to the collector | Sample now | RED metrics are generated in Tempo post-ingest today; sampling first would corrupt every RED dashboard. Order matters (LLD-O2). |
| Single-source obs configs rendered to compose + k8s | Keep hand-synced copies | `infra-health.json` has already forked; drift is a when, not an if. |

### Non-goals (explicitly out of scope for the target)

- Service mesh / mTLS everywhere — NetworkPolicies + TLS at ingress and
  cluster boundary first; mesh only if cross-cluster auth needs outgrow it.
- Multi-region, event sourcing, CQRS — no requirement in sight.
- Replacing the SPA polling-refresh pattern — it's a reasonable belt under
  the improved websocket delivery.

## 3. Load & capacity model (drives the test suite)

| Parameter | Value | Source |
|---|---|---|
| Verified clean throughput | 25 flows/s (~100 req/s) | `docs/running.md` RATE=25 run |
| Laptop knee | 26 flows/s | `docs/running.md` |
| Settlement p95 (tuned, 100 req/s) | ~700ms | same |
| HPA range | 2→5 replicas, 7 services | `k8s/app/hpa.yaml` |
| Scale-up reaction | ~15–60s (stabilization 0s + scrape interval) | k8s defaults |
| Scale-down reaction | ≥300s | k8s defaults |
| PSP failure injection | 0.5% decline, 1% blackhole, 2% 503, 4% stall | `psp-mock/src/index.ts` |
| psp-mock idempotency cliff | 50k charges → full flush | `psp-mock/src/index.ts:126` |

The test suite in [`blackbox/load/`](../../blackbox/load/README.md) is derived
from exactly this table — see [06-load-testing.md](06-load-testing.md).

## 4. Network flow table

Every legitimate flow in the system. This doubles as the NetworkPolicy spec
(LLD roadmap 3.5): default-deny both namespaces, then allow exactly these.

| # | Source | Destination | Port/proto | Purpose |
|---|---|---|---|---|
| 1 | browser | nginx edge (frontend) | 80/443 | SPA, `/api/*`, `/socket.io`, `/otlp` |
| 2 | nginx edge | api-gateway | 4000 | REST proxy |
| 3 | nginx edge | realtime-service | 4005 | websocket upgrade |
| 4 | nginx edge | otel-collector | 4318 | browser trace spans |
| 5 | api-gateway | auth/product/order/payment | 4001–4004 | routed REST |
| 6 | order-service | product-service | 4002 | price snapshot |
| 7 | payment-service | order-service | 4003 | mark-paid PATCH (internal token) |
| 8 | payment-service | psp-mock | 4006 | charge (idempotency key) |
| 9 | auth/product/order/payment | own Postgres only | 5432 | database-per-service |
| 10 | order/payment services | Redis | 6379 | event publish |
| 11 | realtime-service | Redis | 6379 | event subscribe (+ adapter) |
| 12 | all services | otel-collector | 4317/4318 | OTLP traces/metrics |
| 13 | all services | Pyroscope (obs cluster) | 4040/30440 | profile push |
| 14 | otel-collector | Tempo (obs cluster) | 4318/30318 | trace forward |
| 15 | prom-agent | Prometheus (obs cluster) | 9090/30990 | remote-write |
| 16 | promtail | Loki (obs cluster) | 3100/30310 | log push |
| 17 | prom-agent | exporters, KSM, kubelet | various | local scrape |
| 18 | ArgoCD (obs cluster) | app cluster API server | 6443 | GitOps deploy |
| 19 | Grafana | obs backends only (target) | 3200/3100/9090/4040 | dashboards — the direct SQL/Redis flows into the app cluster are **removed** in the target state |

Anything not in this table — in particular obs-cluster → app-cluster
database access (today's rows for Grafana's SQL datasources) and any
cross-service database access — is denied.
