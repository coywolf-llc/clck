import type { Config } from "./config";

/**
 * The write budget of the install (docs/plan-phase-2.md, "Write budget", Q38).
 *
 * Cloudflare counts the daily D1 limits for the whole account, and at a limit no query
 * runs, so every redirect fails until 00:00 UTC. The app stays under the limit by itself:
 *
 * - `write_usage` has one row for each UTC day. Used today is
 *   `click_rows + import_rows + cron_rows`. `click_rows` is an estimate: 1 click in
 *   `CLICK_USAGE_SAMPLE` adds `CLICK_USAGE_SAMPLE`.
 * - `ADMIN_RESERVE_ROWS` of the budget are kept for the admin and the APIs. Their writes are
 *   small, are not counted, and are never refused by the budget.
 * - Clicks stop when `click_rows` reaches `MAX_CLICKS_PER_DAY`, or when the used rows reach
 *   `D1_WRITE_BUDGET` minus the reserve. Redirects go on. `0` means no limit.
 * - The daily job checks the budget before each domain-day of the rollup, before pruning,
 *   and before the storage guard deletes (src/cron/). What does not fit waits for the next
 *   day.
 *
 * The click rule runs inside the click statements (src/db/clicks.ts and
 * src/db/write-usage.ts), with the numbers of `clickLimits()`, so the check and the write
 * are one step.
 */

export const ADMIN_RESERVE_ROWS = 5_000;

/** 1 click in this many adds this many to `write_usage.click_rows`. */
export const CLICK_USAGE_SAMPLE = 16;

/**
 * The rows that the rollup of one raw click can write, in the worst case (each click on
 * another link, measured on the local D1): 1 link row, 5 breakdown rows, 1 `link_totals`
 * row and 1 row of its index on `sort_clicks` (Q52, changed by the owner), and 1 for the
 * hash clear (Q70).
 */
export const ROLLUP_ROWS_PER_CLICK = 9;

/**
 * The rows of one domain-day that do not depend on the clicks: 1 domain row, and 2 for
 * `rollup_day` (the `settings` table has an index on its primary key, measured locally).
 */
export const ROLLUP_ROWS_PER_DAY = 3;

/** The numbers that the click statements bind. `0` means no limit. */
export interface ClickLimits {
  /** `MAX_CLICKS_PER_DAY`. */
  maxClicks: number;
  /** `D1_WRITE_BUDGET`. */
  budget: number;
  /** The rows kept for the admin and the APIs. */
  reserve: number;
}

export function clickLimits(
  config: Pick<Config, "maxClicksPerDay" | "d1WriteBudget">,
): ClickLimits {
  return {
    maxClicks: config.maxClicksPerDay,
    budget: config.d1WriteBudget,
    reserve: ADMIN_RESERVE_ROWS,
  };
}

/** Today's `write_usage` numbers. A day with no row counts as 0. */
export interface UsageNumbers {
  click_rows: number;
  import_rows: number;
  cron_rows: number;
}

/** The rows that the large writers used today. */
export function usedRows(usage: UsageNumbers | null | undefined): number {
  if (!usage) return 0;
  return usage.click_rows + usage.import_rows + usage.cron_rows;
}

/**
 * The rows that a large writer may still write today: the budget minus the reserve minus
 * the rows used. Never below 0. `Infinity` when there is no budget (`D1_WRITE_BUDGET=0`).
 */
export function rowsLeft(config: Pick<Config, "d1WriteBudget">, used: number): number {
  if (config.d1WriteBudget === 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, config.d1WriteBudget - ADMIN_RESERVE_ROWS - used);
}

/** The rows that the rollup of one domain-day may write, from its number of raw clicks. */
export function rollupEstimate(rawClicks: number): number {
  return ROLLUP_ROWS_PER_CLICK * rawClicks + ROLLUP_ROWS_PER_DAY;
}
