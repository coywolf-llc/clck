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
 *
 * The click rule runs inside the click statements (src/db/clicks.ts and
 * src/db/write-usage.ts), with the numbers of `clickLimits()`, so the check and the write
 * are one step.
 */

export const ADMIN_RESERVE_ROWS = 5_000;

/** 1 click in this many adds this many to `write_usage.click_rows`. */
export const CLICK_USAGE_SAMPLE = 16;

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
