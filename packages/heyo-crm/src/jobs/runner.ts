import { parseDuration } from "../duration";
import type { Duration } from "../types/config";
import type { CrmInstance } from "../types/instance";
import type { JobRunArgs, JobRunReport } from "../types/jobs";

/**
 * Something has to call `crm.jobs.run()` and `crm.drainEvents()`.
 *
 * The package deliberately starts no timer of its own: it has to load in a
 * Worker, where a `setInterval` either does nothing or keeps an invocation
 * alive and bills for it. So the sweeps are a function, and this file is
 * the three ways a deployment calls it — a cron handler for the Worker, a
 * queue handler for the import pipeline, and a timer for a process that
 * has one (tests, a local Node server).
 *
 * `runDueJobs` does two things in a fixed order: run what is due, then
 * drain the outbox. The second part is not optional on serverless, where
 * the process freezes the moment the handler returns and anything still in
 * the outbox waits for the next cron.
 */
export interface RunDueOptions extends JobRunArgs {
  /** Delivers the events the sweep produced before returning. Default true. */
  drainEvents?: boolean;
}

export async function runDueJobs(
  crm: CrmInstance,
  options: RunDueOptions = {},
): Promise<JobRunReport> {
  const { drainEvents = true, ...args } = options;
  const report = await crm.jobs.run(args);
  if (drainEvents) await crm.drainEvents();
  return report;
}

export interface JobRunnerOptions extends RunDueOptions {
  crm: CrmInstance;
  /** How often to sweep. Defaults to one minute. */
  interval?: Duration | number;
  /** Runs one sweep immediately instead of waiting for the first tick. */
  immediate?: boolean;
  onReport?: (report: JobRunReport) => void;
  /**
   * Called when a sweep throws. A sweep that throws is a database that is
   * unreachable, not a job that failed — individual failures are recorded
   * and counted inside the report. Default: `console.error`.
   */
  onError?: (error: unknown) => void;
  /** Stops the loop. The same signal a server shutdown already has. */
  signal?: AbortSignal;
}

export interface JobRunnerHandle {
  /** Runs one sweep now, outside the schedule. */
  runNow(): Promise<JobRunReport>;
  /** Stops the loop and waits for a sweep in flight. */
  stop(): Promise<void>;
  readonly running: boolean;
}

/**
 * The Node and Bun answer: a timer that never overlaps itself.
 *
 * A sweep that takes longer than the interval would otherwise start a
 * second pass over the same rows; every job claims its row before acting
 * precisely because that must stay harmless, and not starting the second
 * pass is cheaper than relying on it.
 */
export function startJobRunner(options: JobRunnerOptions): JobRunnerHandle {
  const { crm, interval = 60_000, immediate = true, onReport, onError, signal, ...rest } = options;

  const every = typeof interval === "number" ? interval : parseDuration(interval);
  let stopped = false;
  let inFlight: Promise<JobRunReport> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const sweep = async (): Promise<JobRunReport> => {
    const run = runDueJobs(crm, rest);
    inFlight = run;
    try {
      const report = await run;
      onReport?.(report);
      return report;
    } finally {
      inFlight = null;
    }
  };

  const fail = (error: unknown): void => {
    if (onError) onError(error);
    else console.error("[heyo-crm] job sweep failed:", error);
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void sweep().catch(fail).finally(schedule);
    }, every);
    // The loop must not be the reason a CLI refuses to exit.
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  const handle: JobRunnerHandle = {
    runNow: () => sweep(),
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      await inFlight?.catch(() => undefined);
    },
    get running() {
      return !stopped;
    },
  };

  signal?.addEventListener("abort", () => void handle.stop(), { once: true });

  if (immediate) void sweep().catch(fail).finally(schedule);
  else schedule();

  return handle;
}

/** What a Worker's `scheduled` export receives, typed structurally. */
export interface ScheduledEventLike {
  cron?: string;
  scheduledTime?: number;
}

export interface ExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface ScheduledOptions extends RunDueOptions {
  /**
   * Options per cron expression, for a `wrangler.json` that declares more
   * than one trigger. The template declares `* * * * *` (outbox and the
   * minute-level sweeps) and `0 3 * * *` (file retention); a trigger not
   * listed here runs with the defaults. Every job is a sweep that finds
   * nothing when nothing is due, so running all of them on every trigger is
   * correct — this is an optimisation, not a correctness switch.
   */
  crons?: Record<string, RunDueOptions>;
}

/**
 * The Workers answer: the platform owns the clock.
 *
 * ```ts
 * export default {
 *   fetch: …,
 *   scheduled: crmScheduled(crm),
 *   queue: crmQueue(crm),
 * };
 * ```
 *
 * `waitUntil` is used when the platform provides it, so the outbox drain is
 * allowed to outlive the handler rather than being killed halfway through
 * a webhook.
 */
export function crmScheduled(
  crm: CrmInstance,
  options: ScheduledOptions = {},
): (event: ScheduledEventLike, env?: unknown, context?: ExecutionContextLike) => Promise<void> {
  const { crons, ...defaults } = options;
  return async (event, _env, context) => {
    const forCron = event?.cron ? crons?.[event.cron] : undefined;
    const work = runDueJobs(crm, forCron ?? defaults);
    context?.waitUntil?.(work);
    await work;
  };
}

/** One message of a Cloudflare Queue batch, typed structurally. */
export interface QueueMessageLike {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike {
  queue: string;
  messages: QueueMessageLike[];
}

/**
 * The queue consumer export.
 *
 * Each message is handed to `crm.queue.consume()`, which dispatches on the
 * `type` inside the body to whatever registered for it (the import
 * pipeline). A message nobody can handle is
 * retried rather than acknowledged, so after `max_retries` it reaches the
 * dead letter queue instead of vanishing — losing an import batch silently
 * is the one failure this file must not allow. Events the consumer queued
 * are drained before the handler returns, for the same reason as the cron.
 */
export function crmQueue(
  crm: CrmInstance,
): (batch: QueueBatchLike, env?: unknown, context?: ExecutionContextLike) => Promise<void> {
  return async (batch, _env, context) => {
    for (const message of batch.messages) {
      try {
        const handled = await crm.queue.consume(message.body);
        if (handled) message.ack();
        else {
          console.warn(`[heyo-crm] no consumer for a message on queue "${batch.queue}"; retrying`);
          message.retry();
        }
      } catch (error) {
        console.error("[heyo-crm] queue message failed:", error);
        message.retry();
      }
    }
    const drain = crm.drainEvents().catch(() => 0);
    context?.waitUntil?.(drain);
    await drain;
  };
}
