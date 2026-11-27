import { createId } from "../ids";
import { and, eq, orderBy } from "../query";
import type { DatabaseAdapter } from "../types/database";
import type { EventMeta, PendingEvent } from "../types/instance";
import type {
  CrmJobs,
  JobFailure,
  JobFailureArgs,
  JobResult,
  JobRunArgs,
  JobRunReport,
} from "../types/jobs";
import type { JsonObject } from "../types/json";
import type { Row, Tx } from "../types/query";
import { asObject, toIso } from "./rows";

const jobsTable = "jobs";
const defaultLimit = 100;

/**
 * What a sweep needs from the engine.
 *
 * Narrow on purpose: a job may ask which rows are due, act on one, and
 * record a failure. It writes events through the outbox like everything
 * else — a background worker is exactly the kind of caller that would
 * quietly grow a second way to `fetch`.
 */
export interface JobHost {
  database(): Promise<DatabaseAdapter>;
  appendEvents(tx: Tx, events: PendingEvent[], meta: EventMeta): Promise<void>;
}

/**
 * One sweep, split into "what is due" and "act on one of them" so the
 * runner owns the batching, the counting and the failure record, and a job
 * only has to know its own question.
 */
export interface JobDefinition {
  name: string;
  /** Rows this job would act on, oldest obligation first. */
  due(host: JobHost, now: Date, limit: number): Promise<Row[]>;
  run(host: JobHost, row: Row, now: Date): Promise<void>;
  /** What a failure is recorded as in the `jobs` table. */
  failureType: string;
  failurePayload(row: Row): JsonObject;
}

/**
 * `crm.jobs`.
 *
 * A registry rather than hard-coded calls: `file-retention` joins when
 * imports are configured, so `crm.inspect().jobs` prints what will
 * actually run rather than what the package happens to contain. The
 * hygiene sweeps and `webhook-retry` are on every instance — whether a
 * subscription exists is a row, not configuration, and a sweep that
 * finds nothing due costs one indexed read.
 */
export class JobRunner implements CrmJobs {
  private readonly jobs: JobDefinition[] = [];

  constructor(private readonly host: JobHost) {}

  list(): string[] {
    return this.jobs.map((job) => job.name);
  }

  register(job: JobDefinition): void {
    if (this.jobs.some((existing) => existing.name === job.name)) {
      throw new Error(`A job called "${job.name}" is already registered.`);
    }
    this.jobs.push(job);
  }

  /**
   * One pass over everything that is due.
   *
   * A failing item never stops the sweep. Each failure is recorded with its
   * payload and emitted as `job.failed`, from here rather than from
   * whatever threw: a failure recorded in two places is counted twice.
   */
  async run(args: JobRunArgs = {}): Promise<JobRunReport> {
    const now = args.now ?? new Date();
    const limit = args.limit ?? defaultLimit;
    const selected = args.only
      ? this.jobs.filter((job) => args.only?.includes(job.name))
      : this.jobs;

    const results: JobResult[] = [];
    for (const job of selected) {
      const rows = await job.due(this.host, now, limit + 1);
      const batch = rows.slice(0, limit);
      let processed = 0;
      let failed = 0;

      for (const row of batch) {
        try {
          await job.run(this.host, row, now);
          processed += 1;
        } catch (error) {
          failed += 1;
          await this.recordFailure(job.failureType, job.failurePayload(row), error).catch(
            () => undefined,
          );
        }
      }

      results.push({ job: job.name, processed, failed, more: rows.length > limit });
    }

    return {
      ranAt: now.toISOString(),
      processed: results.reduce((total, entry) => total + entry.processed, 0),
      failed: results.reduce((total, entry) => total + entry.failed, 0),
      results,
    };
  }

  async failures(args: JobFailureArgs = {}): Promise<JobFailure[]> {
    const adapter = await this.host.database();
    const rows = await adapter.transaction((tx) =>
      adapter.query(tx, {
        table: jobsTable,
        where:
          args.type === undefined
            ? eq("status", "failed")
            : and(eq("status", "failed"), eq("type", args.type)),
        orderBy: [orderBy("created_at", "desc"), orderBy("id", "desc")],
        limit: args.limit ?? 50,
      }),
    );

    return rows.map((row) => ({
      id: String(row.id),
      type: String(row.type),
      payload: row.payload === null || row.payload === undefined ? null : asObject(row.payload),
      error: row.error === null || row.error === undefined ? null : String(row.error),
      attempts: Number(row.attempts ?? 0),
      createdAt: toIso(row.created_at),
    }));
  }

  private async recordFailure(type: string, payload: JsonObject, error: unknown): Promise<void> {
    const adapter = await this.host.database();
    const message = error instanceof Error ? error.message : String(error);
    await adapter.transaction(async (tx) => {
      await adapter.mutate(tx, {
        kind: "insert",
        table: jobsTable,
        returning: false,
        values: {
          id: createId("job"),
          type,
          payload,
          status: "failed",
          error: message,
          attempts: 1,
          created_at: new Date(),
        },
      });
      await this.host.appendEvents(
        tx,
        [{ type: "job.failed", data: { type, payload, error: message } }],
        { actor: null },
      );
    });
  }
}
