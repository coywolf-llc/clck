import type { UsageNumbers } from "../budget";
import {
  deleteDimDay,
  deleteRawClicks,
  type OldestDimDayRow,
  type OldestRawDayRow,
  oldestDimDays,
  oldestRawDays,
} from "../db/stats";
import { readUsage } from "../db/write-usage";
import { CallLimitReached, type Job, type StepCode } from "./job";

/**
 * The storage guard (docs/plan-phase-2.md, Task 4, step 6, Q48). At 500 MB every write of
 * the Free plan fails, also new links.
 *
 * The size is `meta.size_after` of the last D1 call. When it is above `STORAGE_GUARD_MB`:
 * 1. The admin gets a warning (`storage_warning`, written with the status at the end).
 * 2. For each domain, the oldest day of raw clicks is deleted, only when it is rolled up
 *    and older than the last `GUARD_KEEP_DAYS` days, and only while it fits in the budget.
 * 3. When no domain has raw clicks older than that, and the size is still above the guard,
 *    the oldest day of breakdown rows (`daily_dim_stats`) of each domain is deleted, with
 *    the same rules.
 * Link and domain totals are never deleted. `STORAGE_GUARD_MB=0` turns the guard off.
 */

/** The guard never deletes the raw clicks or breakdowns of today and the 7 days before. */
export const GUARD_KEEP_DAYS = 7;

/** Bytes in one MB of `STORAGE_GUARD_MB`. Decimal, so the guard acts a little early. */
export const MB = 1_000_000;

/** The calls that the steps after the storage guard need: webhooks 3, housekeeping 1, status 1. */
export const CALLS_AFTER_STORAGE = 5;

/** What to do with `storage_warning`: store this size, delete it, or keep the stored one. */
export type StorageWarning = { sizeBytes: number } | "clear" | "keep";

export interface StorageResult {
  code: StepCode;
  warning: StorageWarning;
}

export async function storageGuard(job: Job): Promise<StorageResult> {
  const guardMb = job.config.storageGuardMb;
  if (guardMb === 0) return { code: "ok", warning: "clear" };
  // Every D1 result has the size. Without one, the guard cannot decide.
  if (job.size === null) return { code: "d1_error", warning: "keep" };
  const limit = guardMb * MB;
  if (job.size <= limit) return { code: "ok", warning: "clear" };

  const warning = { sizeBytes: job.size };
  try {
    return { code: await deleteOldData(job, limit), warning };
  } catch (error) {
    return { code: error instanceof CallLimitReached ? "calls" : "d1_error", warning };
  }
}

async function deleteOldData(job: Job, limit: number): Promise<StepCode> {
  const { db, today } = job;
  const beforeDay = today - GUARD_KEEP_DAYS;

  if (!job.canCall(1, CALLS_AFTER_STORAGE + 1)) return "calls";
  const [raw, usage] = await job.batch([oldestRawDays(db, beforeDay), readUsage(db, today)]);
  job.setUsage(usage?.results[0] as UsageNumbers | undefined);
  const rawDays = (raw?.results ?? []) as OldestRawDayRow[];

  if (rawDays.length > 0) {
    // Raw clicks older than the last 7 days exist. Delete the oldest day of each domain
    // that is rolled up. A day that is not rolled up stays (the delete checks it too).
    const deletes: D1PreparedStatement[] = [];
    let rows = 0;
    let code: StepCode = "ok";
    for (const day of rawDays) {
      if (day.rollup_day === null || day.day > day.rollup_day) continue;
      if (rows + day.raw_clicks > job.rowsLeft()) {
        code = "budget";
        break;
      }
      rows += day.raw_clicks;
      deletes.push(deleteRawClicks(db, day.domain_id, day.day, beforeDay));
    }
    if (deletes.length > 0) {
      if (!job.canCall(1, CALLS_AFTER_STORAGE)) return "calls";
      await job.batch(deletes);
    }
    return code;
  }

  // Raw clicks are down to the last 7 days. Delete breakdown rows only when that was not
  // enough.
  if (job.size !== null && job.size <= limit) return "ok";
  if (!job.canCall(2, CALLS_AFTER_STORAGE)) return "calls";
  const [dims, usage2] = await job.batch([oldestDimDays(db, beforeDay), readUsage(db, today)]);
  job.setUsage(usage2?.results[0] as UsageNumbers | undefined);
  const deletes: D1PreparedStatement[] = [];
  let rows = 0;
  let code: StepCode = "ok";
  for (const day of (dims?.results ?? []) as OldestDimDayRow[]) {
    if (rows + day.dim_rows > job.rowsLeft()) {
      code = "budget";
      break;
    }
    rows += day.dim_rows;
    deletes.push(deleteDimDay(db, day.domain_id, day.day, beforeDay));
  }
  if (deletes.length > 0) await job.batch(deletes);
  return code;
}
