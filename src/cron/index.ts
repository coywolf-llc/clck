import { CHECKS_CRON, MAIN_CRON } from "../../shared/crons.mjs";
import { dayOf } from "../../shared/day";
import { readConfig } from "../config";
import type { AppEnv } from "../env";
import { checksRuntime, runChecks } from "./checks";
import { type EndedGrants, endedGrantsRead, housekeeping, NO_ENDED_GRANTS } from "./housekeeping";
import { CallLimitReached, Job, type StepCode } from "./job";
import { prune } from "./prune";
import { rollup } from "./rollup";
import { deleteSalts } from "./salts";
import { type RunCounts, type StepCodes, writeEnd, writeStart } from "./status";
import { storageGuard } from "./storage";
import { sendWebhooks } from "./webhooks";

/**
 * The daily job (spec section 13, docs/plan-phase-2.md, Task 4). The Cron Trigger runs it
 * at 06:17 UTC. The steps run in this order:
 *
 * 1. `cron_status` gets the start time, so a run that dies is visible. The same call reads the
 *    domains with app grants that ended a day ago or more, for step 8.
 * 2. Salts of days before today are deleted.
 * 3. and 4. Rollup of past days into the daily tables, within the write budget. A domain
 *    with a webhook for click thresholds also gets its `link.click_threshold` events.
 * 5. Pruning of raw clicks older than `RAW_CLICK_RETENTION_DAYS`, within the budget.
 * 6. The storage guard.
 * 7. Webhooks: due deliveries are sent, and old ones expire (docs/plan-phase-3.md, Task 10).
 * 8. Housekeeping, also of ended app grants and of finished webhook deliveries.
 * 9. Every D1 call adds the rows that earlier calls wrote to `write_usage.cron_rows`.
 * 10. `cron_status` gets the end time, the lag, one code for each step, and the webhook
 *    numbers.
 *
 * Each step has its own `try`. A failed step gets `d1_error`, and the next step runs.
 * Pruning and the storage guard check `rollup_day` in their delete statements, so they never
 * delete a day that is not rolled up, also after a failed rollup. Nothing is logged: an
 * error message can hold data. The Worker code only builds statements; the grouping runs
 * in D1.
 */

export interface JobResult {
  steps: StepCodes;
  /** D1 calls of the run. */
  calls: number;
  /** Rows written (`meta.rows_written`). */
  written: number;
}

async function step(run: () => Promise<StepCode>): Promise<StepCode> {
  try {
    return await run();
  } catch (error) {
    return error instanceof CallLimitReached ? "calls" : "d1_error";
  }
}

/** Runs the job. `now` is the clock of the run in milliseconds. */
export async function runDailyJob(env: AppEnv, now: () => number): Promise<JobResult> {
  const startedAt = now();
  const job = new Job(env.DB, readConfig(env), dayOf(startedAt));

  const grantsRead = endedGrantsRead(job, startedAt);
  let grants: EndedGrants = NO_ENDED_GRANTS;
  try {
    const [turn] = await writeStart(job, startedAt, [grantsRead.statement]);
    grants = grantsRead.take(turn);
  } catch {
    // The end status is written anyway. Ended grants wait for the next run.
  }

  // The webhook claims of the run, and the click-threshold events, use one time: the start.
  const counts: RunCounts = { webhooksFailed: 0, thresholdsCapped: 0 };
  const salts = await step(() => deleteSalts(job));
  const rolledUp = await step(() => rollup(job, startedAt, counts));
  const pruned = await step(() => prune(job));
  const storage = await storageGuard(job);
  const hooks = await step(() => sendWebhooks(job, env, startedAt, now, counts));
  const cleaned = await step(() => housekeeping(job, now(), grants));

  const steps: StepCodes = {
    salts,
    rollup: rolledUp,
    prune: pruned,
    storage: storage.code,
    webhooks: hooks,
    housekeeping: cleaned,
  };
  try {
    await writeEnd(job, {
      startedAt,
      endedAt: now(),
      steps,
      warning: storage.warning,
      webhooksAt: startedAt,
      counts,
    });
  } catch {
    // Nothing else can record it. The next run writes the status again.
  }
  return { steps, calls: job.calls, written: job.written };
}

/**
 * The clock of a run. Its first reading is exactly `scheduledTime`. Later readings add the
 * real time that passed since the first reading. (A clock that read the real time once
 * before its first reading made the start of a run 1 ms late now and then.)
 */
export function runClock(scheduledTime: number, realNow: () => number = Date.now): () => number {
  let start: number | null = null;
  return () => {
    const t = realNow();
    start ??= t;
    return scheduledTime + Math.max(0, t - start);
  };
}

/**
 * The `scheduled` handler. Two Cron Triggers (docs/plan-phase-4.md, Q99): `controller.cron` is
 * compared with the two expressions of `wrangler.jsonc` exactly (shared/crons.mjs). `17 6 * * *`
 * starts the main run (`runDailyJob()`), `47 6 * * *` starts the checks run (`runChecks()`, the
 * requests to other hosts). Any other text, an empty one, or one with other spaces starts
 * nothing and writes nothing. The admin warns when a status is missing or old, so a trigger
 * that never fires is seen.
 *
 * A run starts at the scheduled time and its clock moves with real time, so
 * `createScheduledController({ scheduledTime, cron })` sets the day and the run in tests.
 */
export async function runScheduled(
  controller: ScheduledController,
  env: AppEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  if (controller.cron === MAIN_CRON) {
    await runDailyJob(env, runClock(controller.scheduledTime));
  } else if (controller.cron === CHECKS_CRON) {
    await runChecks(env, checksRuntime(runClock(controller.scheduledTime)));
  }
}
