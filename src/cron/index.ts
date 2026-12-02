import { dayOf } from "../../shared/day";
import { readConfig } from "../config";
import type { AppEnv } from "../env";
import { housekeeping } from "./housekeeping";
import { CallLimitReached, Job, type StepCode } from "./job";
import { prune } from "./prune";
import { rollup } from "./rollup";
import { deleteSalts } from "./salts";
import { type StepCodes, writeEnd, writeStart } from "./status";
import { storageGuard } from "./storage";

/**
 * The daily job (spec section 13, docs/plan-phase-2.md, Task 4). The Cron Trigger runs it
 * at 06:17 UTC. The steps run in this order:
 *
 * 1. `cron_status` gets the start time, so a run that dies is visible.
 * 2. Salts of days before today are deleted.
 * 3. and 4. Rollup of past days into the daily tables, within the write budget.
 * 5. Pruning of raw clicks older than `RAW_CLICK_RETENTION_DAYS`, within the budget.
 * 6. The storage guard.
 * 7. Housekeeping.
 * 8. Every D1 call adds the rows that earlier calls wrote to `write_usage.cron_rows`.
 * 9. `cron_status` gets the end time, the lag, and one code for each step.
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

  try {
    await writeStart(job, startedAt);
  } catch {
    // The end status is written anyway.
  }

  const salts = await step(() => deleteSalts(job));
  const rolledUp = await step(() => rollup(job));
  const pruned = await step(() => prune(job));
  const storage = await storageGuard(job);
  const cleaned = await step(() => housekeeping(job, now()));

  const steps: StepCodes = {
    salts,
    rollup: rolledUp,
    prune: pruned,
    storage: storage.code,
    housekeeping: cleaned,
  };
  try {
    await writeEnd(job, { startedAt, endedAt: now(), steps, warning: storage.warning });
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
 * The `scheduled` handler. The run starts at the scheduled time and its clock moves with
 * real time, so `createScheduledController({ scheduledTime })` sets the day in tests.
 */
export async function runScheduled(
  controller: ScheduledController,
  env: AppEnv,
  _ctx: ExecutionContext,
): Promise<void> {
  await runDailyJob(env, runClock(controller.scheduledTime));
}
