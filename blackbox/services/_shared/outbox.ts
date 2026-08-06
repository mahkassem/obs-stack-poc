// Transactional outbox on pg-boss: jobs are enqueued on the SAME pg client as
// the business write, so they commit or roll back together (all-or-nothing).
// pg-boss owns retries/backoff/dead-lettering and keeps its `pgboss` schema
// inside the service's own database — no extra infrastructure.
//
// _shared compiles without adjacent node_modules (same constraint as otel.ts),
// so pg-boss — a real runtime dependency of order/payment — is resolved with
// require() and typed structurally.
import { continueEventAsync, recordError } from "./otel";

interface Job {
  id: string;
  data: Record<string, unknown>;
}

// ---- Outbox metrics — the first custom app metrics in the repo ----
// The zero-code SDK (NODE_OPTIONS --require) only sets up TRACES; it never
// registers a MeterProvider, so we register one here, exporting OTLP to the
// same collector. Prometheus names (after collector conversion):
// outbox_jobs_total{queue,result}, outbox_queue_depth{queue,state}.
const { metrics } = require("@opentelemetry/api") as {
  metrics: {
    setGlobalMeterProvider(provider: unknown): boolean;
    getMeter(name: string): {
      createCounter(name: string): { add(value: number, attrs?: Record<string, string>): void };
      createObservableGauge(name: string): {
        addCallback(cb: (r: { observe(value: number, attrs?: Record<string, string>): void }) => void): void;
      };
      createHistogram(
        name: string,
        options?: { description?: string; unit?: string; advice?: { explicitBucketBoundaries: number[] } }
      ): { record(value: number, attrs?: Record<string, string>): void };
    };
  };
};
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const { MeterProvider, PeriodicExportingMetricReader } = require("@opentelemetry/sdk-metrics");
  const { OTLPMetricExporter } = require("@opentelemetry/exporter-metrics-otlp-http");
  const { Resource } = require("@opentelemetry/resources");
  metrics.setGlobalMeterProvider(
    new MeterProvider({
      resource: new Resource({ "service.name": process.env.OTEL_SERVICE_NAME || "unknown" }),
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter(), // honors OTEL_EXPORTER_OTLP_ENDPOINT
          exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL || 15000),
        }),
      ],
    })
  );
}
const meter = metrics.getMeter("blackbox");
const jobsProcessed = meter.createCounter("outbox.jobs");
let queueStates: Record<string, Record<string, number>> = {};
meter.createObservableGauge("outbox.queue.depth").addCallback((r) => {
  for (const [queue, states] of Object.entries(queueStates)) {
    for (const state of ["created", "retry", "active", "failed"]) {
      r.observe(states[state] ?? 0, { queue, state });
    }
  }
});
// Business metrics live here rather than in otel.ts for one unglamorous reason:
// the global MeterProvider is registered above, and a meter obtained before that
// registration is a no-op forever. Services import otel.ts before outbox.ts, so
// anything created there would silently record nothing.
export function createHistogram(
  name: string,
  description: string,
  unit: string,
  buckets: number[]
): { record(value: number, attrs?: Record<string, string>): void } {
  return meter.createHistogram(name, {
    description,
    unit,
    advice: { explicitBucketBoundaries: buckets },
  });
}

// Buckets for a latency that is normally sub-second but degrades to tens of
// seconds under load. The OTel defaults stop at 10s, which is exactly where
// this metric gets interesting — measured settlement has ranged 250ms to 22s.
export const SETTLEMENT_BUCKETS_MS = [
  50, 100, 250, 500, 1000, 2500, 5000, 10000, 15000, 30000, 60000,
];

export interface Boss {
  start(): Promise<unknown>;
  createQueue(name: string, options?: object): Promise<void>;
  send(name: string, data: object, options: { db: { executeSql(text: string, values: unknown[]): Promise<unknown> } }): Promise<string | null>;
  work(name: string, options: object, handler: (jobs: Job[]) => Promise<void>): Promise<string>;
  fail(name: string, id: string, data?: object): Promise<void>;
  on(event: string, handler: (arg: never) => void): unknown;
}
const PgBoss = require("pg-boss") as new (options: object) => Boss;

// Structural subset of pg.Pool / pg.PoolClient, same trick as the rest of _shared.
interface PoolClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  release(): void;
}
interface Pool {
  connect(): Promise<PoolClient>;
}

// ~2+4+8+16+32s of backoff, then the dead-letter queue. Fast enough to demo.
export const RETRIES = { retryLimit: 5, retryDelay: 2, retryBackoff: true };

// One boss per service. Queue-level retry/deadLetter options apply as defaults
// to every send on that queue, so sends only pass the transaction client.
export async function startOutbox(queues: Record<string, object>): Promise<Boss> {
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL,
    monitorStateIntervalSeconds: 10,
  });
  boss.on("error", (err: unknown) => recordError(err, { msg: "pgboss_error" }));
  boss.on("monitor-states", (s: { queues: Record<string, Record<string, number>> }) => {
    queueStates = s.queues;
  });
  await boss.start();
  // DLQs first: a queue's deadLetter is a foreign key to an existing queue.
  const ordered = Object.entries(queues).sort(
    ([, a], [, b]) => Number("deadLetter" in a) - Number("deadLetter" in b)
  );
  for (const [name, options] of ordered) await boss.createQueue(name, options);
  return boss;
}

// BEGIN → fn(client, enqueue) → COMMIT. enqueue() rides the same client, so
// jobs commit or roll back with the business write — the whole outbox trick.
export async function withOutboxTx<T>(
  pool: Pool,
  boss: Boss,
  fn: (client: PoolClient, enqueue: (queue: string, data: object) => Promise<string | null>) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const db = { executeSql: (text: string, values: unknown[]) => client.query(text, values) };
    const result = await fn(client, (queue, data) => boss.send(queue, data, { db }));
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// work() wrapper: resumes the producer's trace and counts completed/failed.
// Batch + sub-second polling: the defaults (batchSize 1, ~2s poll) cap each
// worker at ~0.5 jobs/s, which a 20-VU load test overwhelmed.
//
// Failures are settled PER JOB, never by throwing. Throwing out of a batch
// handler makes pg-boss fail every job it fetched (manager.js: `catch` →
// `this.fail(name, jobIds, err)`), so one bad job burns a retry for the 24
// beside it. That is not merely wasteful — it dead-letters work that
// succeeded. Measured with a 2% dependency error rate and batchSize 25:
// 1-(0.98^25) = 40% of batches failed, and 29 jobs reached the dead-letter
// queue whose payments had all completed successfully. A dead letter has to
// mean "this job failed", or the DLQ is noise nobody can act on.
//
// Settling individually is safe because pg-boss's blanket completion is
// scoped to still-active jobs (`completeJobs`: `AND state = 'active'`), so a
// job we already failed here is skipped by the complete() that follows.
export function workOutbox(boss: Boss, queue: string, handler: (job: Job) => Promise<void>): void {
  void boss.work(queue, { batchSize: 25, pollingIntervalSeconds: 0.5 }, async (jobs) => {
    await Promise.all(
      jobs.map((job) =>
        continueEventAsync(queue, (job.data.otel as Record<string, unknown>) ?? {}, async () => {
          try {
            await handler(job);
            jobsProcessed.add(1, { queue, result: "completed" });
          } catch (err) {
            jobsProcessed.add(1, { queue, result: "failed" });
            recordError(err, { msg: "job_failed", queue, job_id: job.id }); // inside the span → trace_id on the line
            // Fail just this job: pg-boss applies its retry/backoff/dead-letter
            // policy to it alone, and its batch-mates still complete.
            await boss.fail(queue, job.id, err as object).catch((failErr) =>
              recordError(failErr, { msg: "job_fail_settle_failed", queue, job_id: job.id })
            );
          }
        })
      )
    );
  });
}
