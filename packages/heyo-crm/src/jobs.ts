/**
 * `@heyo-sh/heyo-crm/jobs`.
 *
 * `crm.jobs.run()` and `crm.drainEvents()` have to be called by something.
 * This entry point is the three somethings: the Worker's cron
 * (`crmScheduled`), the Worker's queue consumer (`crmQueue`) and a timer for
 * a process that has one (`startJobRunner`).
 */
export {
  crmQueue,
  crmScheduled,
  runDueJobs,
  startJobRunner,
  type ExecutionContextLike,
  type JobRunnerHandle,
  type JobRunnerOptions,
  type QueueBatchLike,
  type QueueMessageLike,
  type RunDueOptions,
  type ScheduledEventLike,
  type ScheduledOptions,
} from "./jobs/runner";
export type { JobDefinition, JobHost } from "./engine/jobs";
export type { CrmJobs, JobFailure, JobResult, JobRunArgs, JobRunReport } from "./types/jobs";
