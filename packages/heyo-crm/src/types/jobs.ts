import type { JsonObject } from "./json";

/**
 * The background work the engine owes.
 *
 * Sweeps rather than queues: a job asks the database what is due and acts on
 * it, so nothing has to be enqueued and a deadline written by a seed script
 * is honoured exactly like one written through the API. Cloudflare Queues
 * are used for one thing only — processing an import in batches — and that
 * is a different mechanism (`crmQueue`), not a job.
 *
 * `file-retention` is registered when imports are configured, so
 * `crm.inspect().jobs` lists what will actually run; `webhook-retry` is
 * always there, because a subscription is a row and not configuration.
 */
export type JobName = "file-retention" | "webhook-retry" | (string & {});

export interface JobRunArgs {
  /** The moment the sweep runs as. Injectable so a test need not wait. */
  now?: Date;
  /** Items examined per job in one call. Defaults to 100. */
  limit?: number;
  /** Runs only these jobs. Defaults to all registered ones. */
  only?: JobName[];
}

export interface JobResult {
  job: string;
  /** Items this run actually completed. */
  processed: number;
  /** Items that threw. Each one is recorded in `jobs` and emits `job.failed`. */
  failed: number;
  /**
   * Whether more work was waiting than `limit` allowed.
   *
   * A caller running the sweep from a cron can loop on it instead of
   * discovering a backlog by watching a number fail to fall.
   */
  more: boolean;
}

export interface JobRunReport {
  ranAt: string;
  processed: number;
  failed: number;
  results: JobResult[];
}

/** A recorded failure, with the payload the job was handed. */
export interface JobFailure {
  id: string;
  type: string;
  payload: JsonObject | null;
  error: string | null;
  attempts: number;
  createdAt: string | null;
}

export interface JobFailureArgs {
  limit?: number;
  type?: string;
}

/**
 * `crm.jobs`.
 *
 * Deliberately not a daemon: the Worker's cron owns the clock on Cloudflare,
 * and a `setInterval` inside the package would either do nothing there or
 * keep an invocation alive and bill for it. The engine exposes the sweep and
 * `crmScheduled` / `startJobRunner` decide what calls it.
 */
export interface CrmJobs {
  /** Registered job names, in the order they run. */
  list(): string[];
  run(args?: JobRunArgs): Promise<JobRunReport>;
  failures(args?: JobFailureArgs): Promise<JobFailure[]>;
}
