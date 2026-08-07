# Load testing

How to run a load test against this stack, what each test is for, and a record
of every test run so far — what broke, why, and what fixed it.

## Running one

```sh
cd blackbox
./load/run.sh 60          # 60 purchase flows/second for 3 minutes
./load/run.sh 120 2m      # 120 flows/second for 2 minutes
```

A **flow** is a whole purchase — register, create an order, pay, then poll until
the order reads `paid`. One flow is 4–20+ HTTP requests depending on how slow
settlement gets, so **requests/second is an output of the test, never an input**.
Asking for 60 flows/s on a healthy system produces ~250 req/s; on a sick one it
can produce 900, because every stalled purchase keeps polling.

Results land in `load/results/` with a timestamp. Watch *Outbox health* and
*Infra health & scaling* in Grafana while it runs.

## The two numbers that matter

| | What it means |
|---|---|
| `http_req_failed` | Did the request get a response? Front-door health. |
| `order_settlement_ms` | Did the purchase actually complete? Business health. |

They disagree more often than you would expect, and **the disagreement is the
finding**. A run with 0% HTTP failures and 99% settlement failures is a system
that accepts every order and fulfils none of them. Every dashboard looks green.

### k6's settlement numbers are censored

`order-flow.js` stops polling after 15 seconds and counts anything slower as
`orders_unsettled`, excluding it from the latency figure. **k6's settlement p95
can never exceed 15s**, however bad things are. When 99% of flows fail to settle,
its "p95 = 11.9s" describes the surviving 1%.

The `payment_settlement_duration_milliseconds` histogram (emitted by
payment-service, shown on *Outbox health*) has no such limit. Trust it over k6.

---

# Test log

Every run below is real, against the two-cluster kind setup on a 10-CPU / 21 GB
Docker VM. App cluster: 4 Postgres + Redis + 7 services + telemetry edge.
Obs cluster: Grafana, Prometheus, Loki, Tempo, Pyroscope.

## Run 1 — 60 flows/s

| | |
|---|---|
| Requests | 75,417 at **360/s** |
| HTTP failures | **0.00%** |
| Settlement failures | **99.19%** (9,169 of 9,243) |
| Verdict | **Failed.** Front door perfect, nothing completed. |

**What happened.** Orders were accepted instantly and never finished. `order-db`
peaked at **3,581m — 3.6 CPU cores**, more than every application service
combined. The database was the bottleneck, not the services and not the gateway.

**The issue.** `GET /orders WHERE user_id = ? ORDER BY id DESC` had no index, so
every call scanned the entire table. The UI polls that endpoint while waiting for
a purchase to settle, so the cost was paid several times per purchase:

```
Seq Scan on orders   Rows Removed by Filter: 187,415
Execution Time: 35.109 ms
```

This had been true since day one and was harmless while the table was small —
0.199ms at 2,734 rows. At 187k rows it is 35ms, a **176× degradation**, and it
crossed the threshold where the polling loop saturates the database. **Nothing
alerted on it. It got worse gradually and then it was fatal.**

**The fix.** An index on `(user_id, id DESC)`, matching the query's filter and
sort. Now in `services/order-service/schema.sql`, with the equivalents in
`payment-service/schema.sql`.

```
before: Seq Scan   35.109 ms
after:  Index Scan  0.049 ms      716× faster
```

## Run 2 — 120 flows/s

| | |
|---|---|
| Requests | 24,775 at **117/s** |
| HTTP failures | **13.61%** |
| Settlement failures | **96.47%** |
| HTTP p90 / p95 | **60s / 60s** (the client timeout ceiling) |
| Verdict | **Failed.** Now the front door broke too. |

**What happened.** Same root cause, further along. With the database saturated,
requests queued until they hit the 60-second client timeout — p90 and p95 both
pinned exactly at 60s, which is the signature of a timeout rather than slowness.

**Throughput went down, not up.** 117 req/s at 120 flows/s versus 360 req/s at
60 flows/s. Past the saturation point a system does less work, because
everything is queuing. k6 also had to drop 13,616 flows it could not start.

**The issue.** Same missing index. No separate fix.

## Run 3 — 250 flows/s

| | |
|---|---|
| Requests | 48,044 at **317/s** |
| HTTP failures | **2.12%** |
| Settlement failures | **99.24%** |
| Verdict | **Failed**, and stopped being informative. |

**What happened.** Nothing new. Once a system is past its limit, pushing harder
tells you very little — k6 dropped 18,570 flows, so the offered load never
reached 250/s anyway. **The useful information is at the point where it breaks,
not far beyond it.**

## Cluster cost — app vs obs

Whole-container CPU and memory for each kind node, peak during each run. The VM
has 10 cores, so 1000% is the ceiling.

| Test | App cluster CPU | App memory | Obs cluster CPU | Obs memory |
|---|---|---|---|---|
| 60 flows/s | **923%** | 7.12 GB | 185% | 5.00 GB |
| 120 flows/s | **886%** | 7.22 GB | 259% | 5.36 GB |
| 250 flows/s | **889%** | 8.26 GB | 248% | 4.59 GB |
| *idle* | *~40%* | *4.36 GB* | *~13%* | *4.16 GB* |

**The app cluster was pinned at ~9 of 10 cores in all three tests.** That number
barely moves between 60 and 250 flows/s because it cannot — the machine is full.
That flatness is itself the diagnosis: more load produced no more work.

**Observability costs roughly a quarter of what the application costs** —
~2.5 cores against ~9. Within that, Tempo is almost all of it; Loki, Prometheus,
Grafana and Pyroscope together are close to rounding error. If the telemetry bill
ever needs cutting, it is a tracing conversation, and the lever is sampling.

## Run 4 — 60 flows/s, with the index

| | Run 1 | Run 4 |
|---|---|---|
| Requests/s | 360 | **893** |
| HTTP p95 | 7.26s | **2.49s** |
| HTTP failures | 0% | 0% |
| Settlements | 74 | **0** |

**HTTP throughput went up 2.5×.** The read path is fixed and the application
accepts orders far faster.

**And settlement went to zero.** Fixing one bottleneck exposed the next one.
Every job now failed at the payment gateway:

```
Error: psp returned 503
TimeoutError: The operation was aborted due to timeout
```

**The issue.** `psp-mock` was running **one replica** while its manifest declares
two. The kustomize patch strips `spec.replicas` from every Deployment so the HPAs
can own scaling — but `psp-mock` deliberately has no HPA (you do not autoscale
somebody else's payment gateway). With the field stripped and no HPA to set it,
Kubernetes applied its default of **1**. Silently: the manifest says 2,
`kubectl get deploy` says 1, and nothing warns you.

It went unnoticed through three tests because the database was the constraint.
The moment that was fixed, the single gateway replica became the limit.

**The fix.** Scope the replica-stripping patch to the seven Deployments that
actually have an HPA, instead of applying it to all of them.

**The lesson worth keeping:** *fixing a bottleneck does not make a system fast,
it makes the next bottleneck visible.* Re-measure after every fix, and expect the
failure to move rather than disappear.

---

## Issues found, and their fixes

| # | Issue | Impact | Fix | Status |
|---|---|---|---|---|
| 1 | No index on `orders.user_id` | 35ms per poll at 187k rows; DB saturated at 3.6 cores; **99% of purchases never completed** | Index on `(user_id, id DESC)` | **Fixed** in schema.sql |
| 2 | No index on `payments.user_id` / `order_id` | Same pattern on the payments read path and the duplicate-charge guard | Two indexes | **Fixed** in schema.sql |
| 3 | `psp-mock` silently ran 1 replica | Became the bottleneck the moment the DB stopped being one | Scope the replica patch to HPA-managed Deployments | **Fixed** in kustomization.yaml |
| 4 | `GET /orders` has no pagination | Returns a user's entire history every poll; 127 bytes per order, unbounded | Add `LIMIT`/cursor | **Open** |
| 5 | Polling amplifies failure | Slower settlement → more polls → more load → slower settlement | Push updates over the existing websocket instead of polling | **Open** |
| 6 | No alerts exist | Every failure above was found by looking, not by being told | Alert on settlement p95, queue depth climbing, HPA at ceiling | **Open** |

## How to read a run

1. **Check HTTP failures and settlement failures together.** The combination
   tells you which half broke. Both green is healthy; HTTP green with settlement
   red is the dangerous case, because dashboards look fine.
2. **Find the biggest CPU consumer.** One glance usually names the layer —
   in Run 1 it was `order-db` at 3.6 cores while every service sat under 1.
3. **Check whether throughput rose with load.** If it fell, you are past the
   limit and the numbers stop meaning much.
4. **Audit consistency afterwards** (`load/audit.sh`): paid orders should equal
   succeeded payments, with no duplicates. Latency degrading is survivable;
   losing money is not. Across every run above, that invariant held.
