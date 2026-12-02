import { ROLLUP_ROWS_PER_DAY, rollupEstimate, THRESHOLD_ROWS, type UsageNumbers } from "../budget";
import { exactRollupRows, type PendingDayRow, pendingDays, rollupStatements } from "../db/stats";
import { readUsage } from "../db/write-usage";
import type { Job, StepCode } from "./job";
import type { RunCounts } from "./status";

/**
 * The rollup (docs/plan-phase-2.md, Task 4, step 4): raw clicks of past days into the daily
 * tables, one domain-day at a time.
 *
 * - The work list has, for each domain, up to `DAYS_PER_BATCH` days that have raw clicks
 *   and are not rolled up, oldest first. So the domain that is the most days behind comes
 *   first. Today is never rolled up.
 * - Before each domain-day, the job estimates its rows: 10 for each raw click (9, and 1 for
 *   the `variant` row of a click with a targeting variant, Phase 4), plus 3 (src/budget.ts).
 *   When that does not fit in what is left of the budget, it counts the rows that the day
 *   really writes (one read). When that does not fit either, that domain
 *   is skipped for the rest of the run (its days go in order), the other domains go on, and
 *   the step ends with `budget`. The click limit of a day is capped by the budget
 *   (`effectiveMaxClicks()` in src/budget.ts), so a day that was recorded with the current
 *   settings always fits on a later run.
 * - Up to `DAYS_PER_BATCH` domain-days go into one `db.batch()`, which is one transaction.
 *   The last batch of a pass also reads the work list again, so a second pass takes more
 *   days while calls and budget are left. A run makes at most `MAX_ROLLUP_BATCHES` batches.
 * - A domain with a webhook for click thresholds (in the work list) gets one more statement
 *   in each of its domain-days: the `link.click_threshold` events (docs/plan-phase-3.md,
 *   section 3, "Delivery", step 10), with the time of the run's webhook claims, so the
 *   webhook step of the same run sends them. Its estimate grows by `THRESHOLD_ROWS`. A
 *   domain-day whose events were cut at `THRESHOLD_EVENTS_MAX` rows (an event is left that
 *   got no row) adds 1 to `thresholds_capped`. A day with exactly that many events is not cut.
 */

/** Domain-days in one `db.batch()`. */
export const DAYS_PER_BATCH = 5;

/**
 * Rollup batches in one run: up to 150 domain-days. The calls that the later steps keep
 * (`CALLS_AFTER_ROLLUP`) allow 28 of them (140 domain-days) in a run of 40 calls.
 */
export const MAX_ROLLUP_BATCHES = 30;

/**
 * The calls that the steps after the rollup need: pruning 2, storage guard 2, webhooks 3,
 * housekeeping 1, status 1.
 */
export const CALLS_AFTER_ROLLUP = 9;

/** The work list and today's usage, from the results of `workListStatements()`. */
function takeWorkList(job: Job, results: D1Result[], skipped: Set<number>): PendingDayRow[] {
  const [days, usage] = results;
  job.setUsage(usage?.results[0] as UsageNumbers | undefined);
  const rows = (days?.results ?? []) as PendingDayRow[];
  // A domain that was skipped stays skipped for the run: its days go in order.
  return rows.filter((r) => r.day < job.today && !skipped.has(r.domain_id));
}

function workListStatements(job: Job): D1PreparedStatement[] {
  return [pendingDays(job.db, job.today, DAYS_PER_BATCH), readUsage(job.db, job.today)];
}

/**
 * `webhooksAt` is the time of the run's webhook claims: the click-threshold events are due
 * at that time. `counts` gets the domain-days whose events were cut.
 */
export async function rollup(job: Job, webhooksAt: number, counts: RunCounts): Promise<StepCode> {
  const { db } = job;
  if (!job.canCall(1, CALLS_AFTER_ROLLUP)) return "calls";
  /** Domains with a day that does not fit in what is left of the budget. */
  const skipped = new Set<number>();
  let list = takeWorkList(job, await job.batch(workListStatements(job)), skipped);
  let batches = 0;

  while (list.length > 0) {
    let i = 0;
    /** True when this pass wrote a batch, so the work list has changed. */
    let wrote = false;
    let next: PendingDayRow[] = [];
    while (i < list.length) {
      const group: PendingDayRow[] = [];
      let groupRows = 0;
      while (i < list.length && group.length < DAYS_PER_BATCH) {
        const item = list[i] as PendingDayRow;
        if (skipped.has(item.domain_id)) {
          i += 1;
          continue;
        }
        const thresholds = item.threshold_hooks === 1;
        let rows = rollupEstimate(item.raw_clicks, thresholds);
        if (groupRows + rows > job.rowsLeft()) {
          // Send the days that fit first. Then this day is the first of the next group.
          if (group.length > 0) break;
          // Nothing fits any more: no read for each domain that is left.
          if (job.rowsLeft() <= ROLLUP_ROWS_PER_DAY) return "budget";
          // The worst case does not fit. Count the rows that this day really writes.
          if (!job.canCall(1, CALLS_AFTER_ROLLUP)) return "calls";
          const [exact] = await job.batch([exactRollupRows(db, item.domain_id, item.day)]);
          const count = (exact?.results[0] as { row_count?: unknown } | undefined)?.row_count;
          rows =
            typeof count === "number"
              ? ROLLUP_ROWS_PER_DAY + count + (thresholds ? THRESHOLD_ROWS : 0)
              : Number.POSITIVE_INFINITY;
          if (rows > job.rowsLeft()) {
            // This day waits for the next run, and so do the later days of its domain.
            // The other domains go on: one large day must not hold up every domain.
            skipped.add(item.domain_id);
            i += 1;
            continue;
          }
        }
        group.push(item);
        groupRows += rows;
        i += 1;
      }

      const lastOfPass = i >= list.length;
      if (group.length === 0) {
        // Only skipped days were left. Read the work list again when it has changed.
        if (!lastOfPass || !wrote) break;
        if (!job.canCall(1, CALLS_AFTER_ROLLUP)) return "calls";
        next = takeWorkList(job, await job.batch(workListStatements(job)), skipped);
        break;
      }
      if (batches >= MAX_ROLLUP_BATCHES || !job.canCall(1, CALLS_AFTER_ROLLUP)) return "calls";
      const statements: D1PreparedStatement[] = [];
      /** The place of each read of a cut of the click-threshold events in the batch. */
      const thresholdAt: number[] = [];
      for (const g of group) {
        const day = rollupStatements(
          db,
          g.domain_id,
          g.day,
          g.threshold_hooks === 1 ? webhooksAt : undefined,
        );
        // The threshold statement and the read of its cut come right after the `link_totals`
        // statement: the read is the third statement from the end (rollupStatements()).
        if (g.threshold_hooks === 1) thresholdAt.push(statements.length + day.length - 3);
        statements.push(...day);
      }
      if (lastOfPass) statements.push(...workListStatements(job));
      const results = await job.batch(statements);
      batches += 1;
      wrote = true;
      for (const i of thresholdAt) {
        const cut = (results[i]?.results[0] as { cut?: unknown } | undefined)?.cut;
        if (cut === 1) counts.thresholdsCapped += 1;
      }
      // The next pass starts at the first day of the new work list.
      if (lastOfPass) next = takeWorkList(job, results.slice(-2), skipped);
    }
    list = next;
  }
  return skipped.size > 0 ? "budget" : "ok";
}
