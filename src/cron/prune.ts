import type { UsageNumbers } from "../budget";
import { deleteRawClicks, type PruneDayRow, pruneDays } from "../db/stats";
import { readUsage } from "../db/write-usage";
import type { Job, StepCode } from "./job";

/**
 * Pruning (docs/plan-phase-2.md, Task 4, step 5): deletes raw clicks of days before
 * `today - RAW_CLICK_RETENTION_DAYS`, so day `today - 90` stays and day `today - 91` goes.
 *
 * Only days up to the domain's `rollup_day` are deleted. The delete statement checks this
 * itself, so a day that is not rolled up is never deleted, also when the rollup failed.
 * The size of a day comes from `daily_domain_stats` (clicks plus bots). Days are added
 * oldest first, only while they fit in what is left of the budget. All deletes of the run
 * are one `db.batch()`.
 */

/**
 * The calls that the steps after the pruning need: storage guard 2, webhooks 3,
 * housekeeping 1, status 1.
 */
export const CALLS_AFTER_PRUNE = 7;

export async function prune(job: Job): Promise<StepCode> {
  const { db, today } = job;
  const beforeDay = today - job.config.rawClickRetentionDays;
  if (!job.canCall(1, CALLS_AFTER_PRUNE + 1)) return "calls";
  const [days, usage] = await job.batch([pruneDays(db, beforeDay), readUsage(db, today)]);
  job.setUsage(usage?.results[0] as UsageNumbers | undefined);

  // For each domain, the newest day to delete. Days are oldest first.
  const upTo = new Map<number, number>();
  let rows = 0;
  let code: StepCode = "ok";
  for (const day of (days?.results ?? []) as PruneDayRow[]) {
    if (rows + day.raw_clicks > job.rowsLeft()) {
      code = "budget";
      break;
    }
    rows += day.raw_clicks;
    upTo.set(day.domain_id, day.day);
  }
  if (upTo.size === 0) return code;

  if (!job.canCall(1, CALLS_AFTER_PRUNE)) return "calls";
  await job.batch(
    [...upTo].map(([domainId, day]) => deleteRawClicks(db, domainId, day, beforeDay)),
  );
  return code;
}
