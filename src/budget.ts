import type { Config } from "./config";

/**
 * The write budget of the install (docs/plan-phase-2.md, "Write budget", Q38).
 *
 * Cloudflare counts the daily D1 limits for the whole account, and at a limit no query
 * runs, so every redirect fails until 00:00 UTC. The app stays under the limit by itself:
 *
 * - `write_usage` has one row for each UTC day. Used today is
 *   `click_rows + import_rows + cron_rows + api_rows`. `click_rows` is an estimate: 1 click
 *   in `CLICK_USAGE_SAMPLE` adds `CLICK_USAGE_SAMPLE`.
 * - `ADMIN_RESERVE_ROWS` of the budget are kept for the admin and the APIs. A small write in
 *   the admin (one link, a change, a sign-in) is not counted and is never refused by the
 *   budget.
 * - A write with a token (the REST API, `shorturl`, and the write tools of the MCP endpoint,
 *   with an API token or an OAuth token) keeps the room of the largest write of one request in
 *   `api_rows` before it writes, in one statement with the check against the full
 *   `D1_WRITE_BUDGET`, and puts the rows that D1 really wrote in its place after
 *   (`withWriteRoom()` in src/links/write-room.ts, and the limit statement of an app call in
 *   src/db/oauth-usage.ts; Phase 6 review, C2). It may use the reserve.
 * - An API write of many rows (a main link with channel links, "Add channel", Q79) counts
 *   its rows before the write and adds them to `api_rows` in the same batch. It may use the
 *   reserve, and a gate statement refuses it at the full `D1_WRITE_BUDGET`
 *   (`apiBudgetGate()` in src/db/write-usage.ts).
 * - Bulk create (`POST /links/bulk`, Q78) counts its rows in `api_rows` too, but it has the
 *   budget of an import: the gate keeps the reserve, the clicks that can still come today,
 *   and the daily job (`importAllowance()` in shared/importers/sql.ts).
 * - Clicks stop when `click_rows` reaches the click limit of the day, or when the used rows
 *   reach `D1_WRITE_BUDGET` minus the reserve. Redirects go on. `0` means no limit.
 * - Visitor password checks (Phase 4, src/auth/link-password.ts) have their own share of each
 *   day (`attemptRowsPerDay()`, Phase 4 review S1): 2,125 rows with the Free plan values. They
 *   count their rows in `api_rows` and in `attempt_rows`, and stop at the share. The click
 *   limit of a day (`maxClicksInBudget()`), the daily job (`jobRowsLeft()`), and imports
 *   (`importAllowance()` in shared/importers/sql.ts) leave the share free, so the checks never
 *   take the rows of clicks or of the daily job.
 * - With a budget, the click limit of the day is never above `maxClicksInBudget()`: one
 *   recorded click costs up to `ROWS_PER_CLICK` rows in all (its own row, its rollup, and
 *   its delete), so a day of clicks can always be rolled up inside one day's budget. A
 *   budget with no room for one click (`clicksOff()`) records no click at all.
 * - The daily job checks the budget before each domain-day of the rollup (with its
 *   click-threshold events), before pruning, before the storage guard deletes, before its
 *   webhook sends and expiries, and before it deletes ended app grants and old webhook deliveries (src/cron/). It also keeps the rows that today's
 *   clicks can still need (`jobRowsLeft()`), as the import gate does
 *   (shared/importers/sql.ts), so the job never takes a click's row. What does not fit
 *   waits for the next day.
 *
 * The click rule runs inside the click statements (src/db/clicks.ts and
 * src/db/write-usage.ts), with the numbers of `clickLimits()`, so the check and the write
 * are one step. The counter of a limited link (src/db/links.ts) has the same rule, and its
 * rows are paid for by the weight of the click (`clickWeight()`, Q110). The redirect of a
 * limited link runs the same rule in JavaScript (`clicksStopped()`) on the usage that its
 * lookup reads, and fails closed (Q127).
 */

export const ADMIN_RESERVE_ROWS = 5_000;

/** 1 click in this many adds this many to `write_usage.click_rows`. */
export const CLICK_USAGE_SAMPLE = 16;

/**
 * The rows that the rollup of one raw click without a targeting variant can write, in the
 * worst case (each click on another link, measured on the local D1): 1 link row, 5 breakdown
 * rows, 1 `link_totals` row and 1 row of its index on `sort_clicks` (Q52, changed by the
 * owner), and 1 for the hash clear (Q70).
 */
export const ROLLUP_ROWS_PER_CLICK = 9;

/**
 * The one more row that the rollup writes for a click with a targeting rule or an A/B
 * variant: its row of the `variant` breakdown (Phase 4, Q110). Such a click weighs 2
 * (`clickWeight()`), so its rows are paid for in `click_rows`.
 */
export const VARIANT_ROLLUP_ROWS = 1;

/**
 * The rows that the daily job plans for each raw click before it rolls up a domain-day
 * (`rollupEstimate()`), and that the import gate keeps for each click of yesterday
 * (`CRON_ROWS_PER_CLICK` in shared/importers/sql.ts): the worst case of a click with a variant.
 * When the estimate does not fit, the job counts the rows of the day (`exactRollupRows()` in
 * src/db/stats.ts), which has the variant rows too.
 */
export const ROLLUP_ESTIMATE_PER_CLICK = ROLLUP_ROWS_PER_CLICK + VARIANT_ROLLUP_ROWS;

/**
 * The rows of one domain-day that do not depend on the clicks: 1 domain row, and 2 for
 * `rollup_day` (the `settings` table has an index on its primary key, measured locally).
 */
export const ROLLUP_ROWS_PER_DAY = 3;

/**
 * The rows that one recorded click of weight 1 can cost over its life, in the worst case: its
 * own row, the rows of its rollup, and 1 for the delete of the raw click. A click on a limited
 * link or with a variant weighs 2 (`clickWeight()`), so it has twice this.
 */
export const ROWS_PER_CLICK = 1 + ROLLUP_ROWS_PER_CLICK + 1;

type LimitVars = Pick<Config, "maxClicksPerDay" | "d1WriteBudget">;

/**
 * The share of visitor password checks (Phase 4 review, S1): 1 row in this many of the budget
 * after the reserve. With the Free plan values that is 85,000 / 40 = 2,125 rows (about 2.4% of
 * the budget, 708 checks). The 7,500 clicks of the Free values (82,500 rows over their life)
 * and the share leave 375 rows for the 3 rows of each domain-day of the rollup
 * (`ROLLUP_ROWS_PER_DAY`), so a full day of clicks is still rolled up and pruned in one day.
 * (1/34, 2,500 rows, filled the 85,000 rows exactly and left no room for those.)
 * shared/importers/sql.ts and scripts/lib/limits.mjs repeat this number (a test compares them).
 */
export const ATTEMPT_SHARE_DIVISOR = 40;

/**
 * The rows that visitor password checks may write in one UTC day (`write_usage.attempt_rows`):
 * `D1_WRITE_BUDGET` minus the reserve, divided by `ATTEMPT_SHARE_DIVISOR`. 2,125 with the Free
 * plan values, 708 checks of 3 rows. `Infinity` when there is no budget (the Workers Paid
 * plan values): then the checks have no share. A check is refused at the share, and also where
 * clicks stop (`D1_WRITE_BUDGET` minus the reserve), as before.
 */
export function attemptRowsPerDay(config: Pick<Config, "d1WriteBudget">): number {
  if (config.d1WriteBudget === 0) return Number.POSITIVE_INFINITY;
  return Math.max(
    0,
    Math.floor((config.d1WriteBudget - ADMIN_RESERVE_ROWS) / ATTEMPT_SHARE_DIVISOR),
  );
}

/**
 * The rows of the share of password checks that today's checks have not used yet: the room that
 * the daily job and imports keep for them. 0 when there is no budget.
 */
export function attemptRoom(
  config: Pick<Config, "d1WriteBudget">,
  usage: Pick<UsageNumbers, "attempt_rows"> | null | undefined,
): number {
  if (config.d1WriteBudget === 0) return 0;
  return Math.max(0, attemptRowsPerDay(config) - (usage?.attempt_rows ?? 0));
}

/**
 * The most clicks of one day that a budget can pay for: the budget minus the reserve and minus
 * the share of password checks (`attemptRowsPerDay()`), divided by `ROWS_PER_CLICK`. `Infinity`
 * when there is no budget.
 */
export function maxClicksInBudget(config: Pick<Config, "d1WriteBudget">): number {
  if (config.d1WriteBudget === 0) return Number.POSITIVE_INFINITY;
  const forClicks = config.d1WriteBudget - ADMIN_RESERVE_ROWS - attemptRowsPerDay(config);
  return Math.max(0, Math.floor(forClicks / ROWS_PER_CLICK));
}

/**
 * True when the budget has no room for one click: `D1_WRITE_BUDGET` is set and is not more
 * than the reserve plus `ROWS_PER_CLICK`. No click is recorded then. Redirects go on.
 */
export function clicksOff(config: Pick<Config, "d1WriteBudget">): boolean {
  return maxClicksInBudget(config) < 1;
}

/**
 * The click limit of one day: `MAX_CLICKS_PER_DAY`, and with a budget never more than
 * `maxClicksInBudget()`. So the rollup of one day of clicks always fits in the budget of
 * one day, also with a low `D1_WRITE_BUDGET` and every click on another link. `0` means
 * no limit (only without a budget), and also when clicks are off (see `clicksOff()`).
 */
export function effectiveMaxClicks(config: LimitVars): number {
  const fit = maxClicksInBudget(config);
  if (fit === Number.POSITIVE_INFINITY) return config.maxClicksPerDay;
  return config.maxClicksPerDay === 0 ? fit : Math.min(config.maxClicksPerDay, fit);
}

/** The numbers that the click statements and the import gate bind. `0` means no limit. */
export interface ClickLimits {
  /** The click limit of the day (`effectiveMaxClicks()`). */
  maxClicks: number;
  /** `D1_WRITE_BUDGET`. */
  budget: number;
  /** The rows kept for the admin and the APIs. */
  reserve: number;
  /** True when no click is recorded (`clicksOff()`). */
  off: boolean;
}

export function clickLimits(config: LimitVars): ClickLimits {
  return {
    maxClicks: effectiveMaxClicks(config),
    budget: config.d1WriteBudget,
    reserve: ADMIN_RESERVE_ROWS,
    off: clicksOff(config),
  };
}

/**
 * Today's `write_usage` numbers that the stop test reads. The redirect lookup of a limited
 * link reads them in its one query (src/routes/redirect.ts, Q127). Null when the day has no
 * row yet.
 */
export interface DayUsage {
  /** `click_rows`. */
  clickRows: number;
  /** `click_rows + import_rows + cron_rows + api_rows`. */
  usedRows: number;
  /** `clicks_stopped` is 1: the admin already shows that clicks are stopped. */
  marked: boolean;
}

/**
 * True when today's clicks are stopped: the click limit of the day is reached, the used rows
 * reached `D1_WRITE_BUDGET` minus the reserve, or the budget has no room for a click
 * (`clicksOff()`). This is the stop test of the click statements (`clicksGoOnSql()` in
 * src/db/write-usage.ts) in JavaScript, with the same numbers. A limited link gets the
 * not-found behavior while it is true (Q127, it fails closed), because its counter cannot
 * count. `0` means no limit.
 */
export function clicksStopped(limits: ClickLimits, usage: DayUsage | null): boolean {
  if (limits.off) return true;
  if (!usage) return false;
  if (limits.maxClicks > 0 && usage.clickRows >= limits.maxClicks) return true;
  return limits.budget > 0 && usage.usedRows >= limits.budget - limits.reserve;
}

/**
 * True when clicks can stop at all, so the lookup of a limited link must read today's usage.
 * False with the Workers Paid plan values (`D1_WRITE_BUDGET=0` and `MAX_CLICKS_PER_DAY=0`):
 * clicks never stop, and the lookup reads one row less.
 */
export function clicksCanStop(limits: ClickLimits): boolean {
  return limits.off || limits.maxClicks > 0 || limits.budget > 0;
}

/**
 * What a click on a link with a click limit (Phase 4, Q110), or with a targeting variant (a
 * rule or a variant of the A/B split sent it), counts toward `MAX_CLICKS_PER_DAY`: 2, not 1.
 * Such a click can cost 13 rows over its life: the 11 of `ROWS_PER_CLICK`, 1 for the counter
 * of a limited link, and 1 for the variant row of the rollup (`VARIANT_ROLLUP_ROWS`). Two
 * clicks pay for 22, so these rows are inside `click_rows` and the write budget holds for
 * them. Other clicks keep the weight 1, so installs that do not use these rules lose nothing.
 */
export const RULE_CLICK_WEIGHT = 2;

/**
 * The weight of one click toward `MAX_CLICKS_PER_DAY` (see `RULE_CLICK_WEIGHT`). A bot click
 * with a variant weighs 2 too: it costs no variant row, and the weight stays on the safe side.
 */
export function clickWeight(click: { limited: boolean; variant?: string | null }): number {
  return click.limited || (click.variant ?? null) !== null ? RULE_CLICK_WEIGHT : 1;
}

/** Today's `write_usage` numbers. A day with no row counts as 0. */
export interface UsageNumbers {
  click_rows: number;
  import_rows: number;
  cron_rows: number;
  /** Rows of the API writers that count (Q79, migrations/0008_api_rows.sql). */
  api_rows: number;
  /**
   * The rows of visitor password checks (migrations/0016_password_caps.sql). They are in
   * `api_rows` too, so `usedRows()` does not add them again.
   */
  attempt_rows?: number;
}

/** The rows that the large writers used today. */
export function usedRows(usage: UsageNumbers | null | undefined): number {
  if (!usage) return 0;
  return usage.click_rows + usage.import_rows + usage.cron_rows + (usage.api_rows ?? 0);
}

/**
 * True when an API write of `rows` rows fits in today's budget (Q79): the used rows plus
 * `rows` are at most the full `D1_WRITE_BUDGET`, so it may use the reserve. Always true
 * without a budget. The gate statement of the write makes the same test inside the batch.
 */
export function apiRowsFit(
  config: Pick<Config, "d1WriteBudget">,
  usage: UsageNumbers | null | undefined,
  rows: number,
): boolean {
  if (config.d1WriteBudget === 0) return true;
  return usedRows(usage) + rows <= config.d1WriteBudget;
}

/**
 * The rows that a large writer may still write today: the budget minus the reserve minus
 * the rows used. Never below 0. `Infinity` when there is no budget (`D1_WRITE_BUDGET=0`).
 */
export function rowsLeft(config: Pick<Config, "d1WriteBudget">, used: number): number {
  if (config.d1WriteBudget === 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, config.d1WriteBudget - ADMIN_RESERVE_ROWS - used);
}

/**
 * The rows that the daily job may still write today: `rowsLeft()` minus the rows that
 * today's clicks can still need (the click limit minus the clicks counted so far), and minus
 * the rows that today's password checks can still need (`attemptRoom()`). The click insert
 * stops at the same line as the job, so without this room every row that the job takes is a
 * click that is lost later that day.
 */
export function jobRowsLeft(
  config: LimitVars,
  usage: UsageNumbers | null | undefined,
  more = 0,
): number {
  if (config.d1WriteBudget === 0) return Number.POSITIVE_INFINITY;
  const room = Math.max(0, effectiveMaxClicks(config) - (usage?.click_rows ?? 0));
  return Math.max(0, rowsLeft(config, usedRows(usage) + more) - room - attemptRoom(config, usage));
}

/**
 * The rows that the rollup of one domain-day may write, from its number of raw clicks:
 * `ROLLUP_ESTIMATE_PER_CLICK` for each, as if each click had a variant. With `thresholds` (the
 * domain has a webhook that is on and has `link.click_threshold`), also the outbox rows of the
 * click thresholds (`THRESHOLD_ROWS`).
 */
export function rollupEstimate(rawClicks: number, thresholds = false): number {
  return (
    ROLLUP_ESTIMATE_PER_CLICK * rawClicks + ROLLUP_ROWS_PER_DAY + (thresholds ? THRESHOLD_ROWS : 0)
  );
}

/**
 * The most `link.click_threshold` outbox rows (link, threshold, and webhook) of one domain-day
 * of the daily job (docs/plan-phase-3.md, section 3, "Delivery", step 10, R46). A cut is
 * counted in `thresholds_capped` of `cron_status`. (This file imports no values, so the import
 * command line can load it in Node.js.)
 */
export const THRESHOLD_EVENTS_MAX = 100;

/** The rows that the click thresholds of one domain-day may write: each row has two index rows. */
export const THRESHOLD_ROWS = 3 * THRESHOLD_EVENTS_MAX;

/**
 * Webhook sends in one round of the daily job without a write budget (`D1_WRITE_BUDGET=0`, the
 * Workers Paid plan values of docs/setup.md). The job sends in rounds of 3 D1 calls (claim,
 * read, results), with at most this many sends in each (Q83, R38).
 */
export const JOB_WEBHOOK_SENDS = 40;

/**
 * Webhook sends of the daily job with a write budget (the Workers Free plan values). The Free
 * plan gives a Cron Trigger 10 ms of CPU time, and a run that passes it stops before it writes
 * its status. Each send costs CPU time in the Worker: two AES-GCM decrypts (the URL and the
 * secret of its webhook), the body (up to 25 links), and the HMAC signature. Measured in
 * Node.js on 2026-12-01 (docs/plan-phase-3.md, "Phase 3 report"): the job's own JavaScript,
 * with 60 domains of clicks and full-size bodies (about 64 KB, each send to another webhook),
 * took 0.4 ms with no send, 1.7 ms with 4 sends, and 9.9 ms with 40. Cloudflare's servers can
 * be 2 to 3 times slower, so the job stays under about 2 ms here. The Free plan also allows
 * 50 requests to other hosts in one run. The requests of Phase 4 (link health, Safe Browsing,
 * Fathom) do not run in this job: they have a Cron Trigger of their own, the checks run, with
 * its own CPU time, requests, and D1 calls (docs/plan-phase-4.md, Q99). So this share stays,
 * and a slow check can never stop the rollup (R38 is closed). The step code `late` and
 * `webhooks_due` in `cron_status` show when this share is too small.
 */
export const JOB_WEBHOOK_SENDS_FREE = 4;

/**
 * The most sends to one webhook in one round of the daily job. They go one after the other,
 * and 10 sends of 5 seconds end inside the time in which a round may start a send
 * (`SEND_WINDOW_MS` in src/webhooks/deliver.ts).
 */
export const JOB_SENDS_PER_WEBHOOK = 10;

/**
 * Webhook sends of one round in a request (the first attempt, in `waitUntil()`), without a
 * write budget (`D1_WRITE_BUDGET=0`, the Workers Paid plan values).
 */
export const REQUEST_WEBHOOK_SENDS = 20;

/**
 * Webhook sends of one round in a request with a write budget (the Workers Free plan values).
 * The Free plan gives a request 10 ms of CPU time, and the sends of a round in `waitUntil()`
 * use the CPU time of the request that started them: two AES-GCM decrypts, the body, and the
 * HMAC signature for each send. Measured in Node.js on 2026-12-02 (docs/plan-phase-3.md,
 * "Phase 3 report"): the round's own JavaScript, with full-size bodies (25 links, about 67 KB)
 * and each send to another webhook, took 0.5 ms with 1 send, 1.2 ms with 4, and 4.4 ms with 20
 * (the median of warm runs). The first round of a new process took 2.2 ms with 1 send, 3.5 ms
 * with 4, and 9.0 ms with 20. Cloudflare's servers can be 2 to 3 times slower, so a round
 * stays under about 2 ms here. The events that are left go with the round of a later request
 * or with the daily job.
 */
export const REQUEST_WEBHOOK_SENDS_FREE = 4;

/** The most sends of one round in a request (see the two numbers above). */
export function requestSendLimit(config: Pick<Config, "d1WriteBudget">): number {
  return config.d1WriteBudget === 0 ? REQUEST_WEBHOOK_SENDS : REQUEST_WEBHOOK_SENDS_FREE;
}

/** The most webhook sends in one round of the daily job (see the two numbers above). */
export function jobWebhookSends(config: Pick<Config, "d1WriteBudget">): number {
  return config.d1WriteBudget === 0 ? JOB_WEBHOOK_SENDS : JOB_WEBHOOK_SENDS_FREE;
}

/**
 * Rounds of webhook sends in one run of the daily job: one with a write budget (the Free
 * plan values), and up to 5 without one (`D1_WRITE_BUDGET=0`, the Workers Paid plan values of
 * docs/setup.md, which allow far more requests to other hosts and more CPU time), while D1
 * calls are left.
 */
export function jobWebhookRounds(config: Pick<Config, "d1WriteBudget">): number {
  return config.d1WriteBudget === 0 ? 5 : 1;
}

/*
 * The checks run (docs/plan-phase-4.md, section 3, "The checks run", Q99): a second Cron Trigger
 * at 06:47 UTC for the requests to other hosts. A scheduled invocation on the Workers Free plan
 * has 10 ms of CPU time, 50 requests to other hosts, and 50 D1 calls, apart from the main run.
 *
 * With the Free plan values (`D1_WRITE_BUDGET` is not 0), the run has fixed shares:
 *
 * | | Share | D1 calls |
 * |---|---|---|
 * | Start and end | | 2 |
 * | Fathom calls, bytes | 6, 96 KB (older days: 32 KB) | up to 8 |
 * | Safety: hashes, requests | 40, 1 | 1 |
 * | Health: requests (first requests and hops) | 20 | 2 to 3 |
 * | In all | 27 of 50 requests | at most 14 of 50 |
 *
 * The shares are sized for a cold isolate, the usual case for a run once a day (Task 15,
 * measured on 2026-12-02 in Node.js 26 on a laptop, with the lead's harness: a node:sqlite D1
 * shim, the CPU time inside SQLite taken out, a stand-in `fetch`, Node.js's own Web Crypto
 * loaded before the run because the Workers runtime has it in C++, 5,200 links, 10 domains
 * with a Fathom site and an event). As the first work of a new process, the whole run took
 * about 4.3 ms on a normal day and 5.6 ms when every Fathom answer was as long as the run reads
 * (4.1 ms and 5.2 ms as one esbuild bundle, as Wrangler builds it); with the earlier shares (20
 * Fathom calls, 384 KB, 150 hashes) it took 6.0 ms and 8.4 ms. Warm, it takes about 1 ms. Most
 * of a cold run is the first run of the code of each step, which no share changes: with every
 * share at its smallest (4 health requests, 30 hashes, 2 Fathom calls) it still took 3.5 ms.
 * About 0.35 ms of each cold number is Node.js's first `Date` call (its time zone data).
 * Cloudflare's servers can be 2 to 3 times slower than a laptop, so the shares keep the run
 * near 10 ms there in the worst case.
 *
 * With the Paid plan values (`D1_WRITE_BUDGET=0`), the run is bounded by time: no new chunk of
 * health checks and no new Safe Browsing request starts more than `CHECKS_WINDOW_MS` after the
 * start. The shares are then ceilings under Cloudflare's limits of a Paid invocation (10,000
 * requests to other hosts by default, and 1,000 D1 calls), so a large install is not held back
 * by a small count, and a step never fails in the middle because the invocation has no request
 * left.
 *
 * A run that Cloudflare ended (a `checks_status` with a start and no end) halves the health and
 * the safety share of the next run, down to `CHECKS_HEALTH_MIN` and `CHECKS_SAFETY_MIN`. Each
 * run that ends raises them again by a quarter of the full share (`checksShareStep()`).
 */

/**
 * Health requests of a checks run with the Free plan values: the first request of each link and
 * each redirect that it follows. It stays at 20, not the 40 of spec section 13 (Q99, R77): 40
 * fits the health step alone (0.3 ms warm, 1.5 ms cold), but the whole cold run with 40 takes
 * 0.1 to 0.3 ms more than with 20, and that time serves Safe Browsing better (Task 15).
 */
export const CHECKS_HEALTH_REQUESTS_FREE = 20;

/**
 * Health requests of a checks run with the Paid plan values: a ceiling. A Paid invocation may
 * send 10,000 requests to other hosts by default, and the Fathom calls and Safe Browsing
 * requests of the run need a few hundred.
 */
export const CHECKS_HEALTH_REQUESTS_PAID = 5_000;

/** The smallest health share, after runs that were ended (R77). */
export const CHECKS_HEALTH_MIN = 4;

/**
 * SHA-256 hashes of Safe Browsing in a checks run with the Free plan values. Each hash took
 * about 0.012 ms in the cold run, and the step itself about 1.4 ms more (the first run of its
 * code). A link with one destination needs 4 to 10 hashes in most cases and 30 at most, so a
 * run checks about 4 to 10 links. The prefixes fit in one request (`PREFIXES_PER_REQUEST` of
 * src/safety/safe-browsing.ts).
 */
export const CHECKS_SAFETY_HASHES_FREE = 40;

/** SHA-256 hashes of Safe Browsing in a checks run with the Paid plan values: a ceiling. */
export const CHECKS_SAFETY_HASHES_PAID = 100_000;

/** The smallest safety share, after runs that were ended: one link in the worst case. */
export const CHECKS_SAFETY_MIN = 30;

/**
 * The most SHA-256 hashes of one link in the Safe Browsing step: 15 destinations (its own, 10
 * targeting rules, 4 A/B variants, shared/targeting.ts) with 30 expressions each
 * (`MAX_EXPRESSIONS` of shared/safe-browsing.ts). The first link of a run is checked also when
 * its hashes do not fit the share of the run, so that it never blocks the links behind it
 * (Phase 4 review, K1): this number bounds that one link. A link with more hashes is never
 * checked (the step code `too_large`); the rules for destinations allow none. At 0.012 ms for
 * each hash, 450 hashes are about 5.4 ms on a laptop, so a run with such a link can be ended by
 * Cloudflare on the Free plan. So only a run with the full share checks a link past the share:
 * after a run that was ended, the share is lower, such a link is left out (the step code
 * `share`), and the links behind it are checked. It is tried again when the share is full
 * again, so at most one run in three can be ended by it. Most links need 4 to 10 hashes.
 */
export const CHECKS_SAFETY_HASHES_PER_LINK = 450;

/**
 * Fathom calls of a checks run: 6 with the Free plan values (yesterday of 3 domains with a
 * conversion event, or 6 without one; each call of a normal day took about 0.05 ms in the cold
 * run), 200 with the Paid plan values, because Fathom allows 600 calls an hour for the whole
 * account. A domain that waits reads its missing days in one call later. Not halved after a run
 * that was ended: each call is small.
 */
export const CHECKS_FATHOM_CALLS_FREE = 6;
export const CHECKS_FATHOM_CALLS_PAID = 200;

/**
 * Bytes of Fathom answers in a checks run with the Free plan values, and the most bytes of one
 * answer there. No new Fathom call starts after the run has read this many, and the domains
 * that are left wait for the next run (the one that is the most behind first). An answer is text
 * that visitors can make long (any `utm_campaign` in an address), and reading it costs CPU
 * time: about 0.008 ms for each KB in the cold run, so a run reads at most the share and one
 * answer more (about 1.5 ms). 96 KB holds an answer of 1,000 rows with short campaign and source
 * texts (about 85 KB). A normal day of a domain is a few KB. With the Paid plan values there is
 * no share: each answer still has its own limit (`FATHOM_ANSWER_MAX_BYTES` in
 * src/fathom/client.ts).
 */
export const CHECKS_FATHOM_BYTES_FREE = 96 * 1024;

/**
 * URLs of a link-in-bio page that one save checks with Safe Browsing at most, with the Free plan
 * values (follow-up 2 of the Phase 4 review). Each URL costs up to 30 SHA-256 hashes, and a save
 * of 50 new URL items took about 5 ms of CPU time (up to 10 ms with long hosts and paths) on a
 * laptop, as the first work of a new process: too much for the 10 ms of a request on the Free
 * plan. 20 URLs stay near 2 to 4 ms. A save with more new or changed URLs is refused (`400`),
 * and the owner saves in steps. With the Paid plan values (`D1_WRITE_BUDGET=0`) there is no
 * limit.
 */
export const BIO_URL_CHECKS_FREE = 20;

/** The most URLs that a save of a link-in-bio page checks (see `BIO_URL_CHECKS_FREE`). */
export function bioUrlChecks(config: Pick<Config, "d1WriteBudget">): number {
  return config.d1WriteBudget === 0 ? Number.POSITIVE_INFINITY : BIO_URL_CHECKS_FREE;
}

/**
 * Bytes of Fathom answers that the older-days step of a checks run may read with the Free plan
 * values, and the most bytes of one of its answers (Phase 4 review, K3). The step has a share of
 * its own, so a long answer of the yesterday step can never stop the backfill for good. An
 * answer of older days that is longer is asked again for half of the days, down to one day, so
 * the step reads what fits. The step reads at most this share and one answer more (the
 * conversions of the same days), and the whole run never reads more than twice
 * `CHECKS_FATHOM_BYTES_FREE`, the most that the yesterday step alone could read before: the
 * worst case of the CPU time of a run is the same as before. An answer that is cut off is not
 * parsed, so it costs almost no CPU time; it costs one Fathom call.
 */
export const CHECKS_FATHOM_OLD_BYTES_FREE = 32 * 1024;

/**
 * Answers of older days that may be too long in one checks run: after this many, the older-days
 * step ends for the run, and `fathom_state.span` keeps the smaller number of days for the next
 * run. 2 with the Free plan values: each such answer is a Fathom call of the 6 of a run, and a
 * request with its own small CPU time, so a domain with long answers cannot use the run up.
 * From 30 days, a domain reaches 7 days in the first run, 1 day in the second, and the code
 * `large` in the third at the latest. 10 with the Paid plan values (30 days reach 1 day in 5).
 */
export const CHECKS_FATHOM_SHORTER_FREE = 2;
export const CHECKS_FATHOM_SHORTER_PAID = 10;

/**
 * Days that the Fathom pull reads at most (Q119): yesterday and the 30 days before it. A day is
 * never read before it has ended (UTC), so never today.
 */
export const FATHOM_DAYS_BACK = 31;

/** Fathom numbers are kept for 25 months (Q129, lead's choice): rows of older days are deleted. */
export const FATHOM_KEEP_DAYS = 761;

/**
 * Rows of `fathom_daily` that one checks run deletes at most because they are older than
 * `FATHOM_KEEP_DAYS`. The run is daily, so about one day of rows is due each day; more wait.
 */
export const FATHOM_PRUNE_ROWS = 2_000;

/** D1 calls of a checks run: under the 50 of a Free invocation, and the 1,000 of a Paid one. */
export const CHECKS_CALLS_FREE = 40;
export const CHECKS_CALLS_PAID = 900;

/**
 * Links of one Safe Browsing request of the checks run, whose results are then written with one
 * D1 call before the next request starts. A run that is ended loses at most one request.
 */
export const CHECKS_SAFETY_LINKS_PER_REQUEST = 100;

/**
 * Links whose health results are written with one D1 call: 10 with the Free plan values, 25
 * with the Paid plan values. A run that is ended loses at most one chunk.
 */
export const CHECKS_CHUNK_FREE = 10;
export const CHECKS_CHUNK_PAID = 25;

/**
 * Links that the run reads for the health step at a time. With the Free plan values, the
 * full share: every link needs one request at least. With the Paid plan values, 1,000, read
 * again while time is left. Each read reads every link of the install.
 */
export const CHECKS_PAGE_PAID = 1_000;

/**
 * No new chunk of health checks and no new Safe Browsing request starts more than this long
 * after the start of the run. A scheduled Worker has 15 minutes. A chunk of health checks takes
 * at most 30 seconds with the Free plan values (10 links, 5 at a time, at most 15 seconds for
 * each link) and 75 seconds with the Paid plan values (25 links), so the last chunk ends well
 * inside the 15 minutes.
 */
export const CHECKS_WINDOW_MS = 10 * 60_000;

/** The limits of one checks run, from the plan values of the install. */
export interface ChecksLimits {
  /** The full health share (requests), the smallest share, and the rise after a run that ended. */
  health: { full: number; min: number; step: number };
  /** The full safety share (hashes), the smallest share, and the rise after a run that ended. */
  safety: { full: number; min: number; step: number };
  /** Fathom calls of the run. */
  fathomCalls: number;
  /** Bytes of Fathom answers that the run may read. `Infinity` with the Paid plan values. */
  fathomBytes: number;
  /** Bytes of Fathom answers of the older-days step. `Infinity` with the Paid plan values. */
  fathomOldBytes: number;
  /** See `CHECKS_FATHOM_SHORTER_FREE`. */
  fathomShorter: number;
  /** D1 calls of the run. */
  calls: number;
  /** Links whose health results are written with one D1 call. */
  chunk: number;
  /** Links read for the health step at a time. */
  page: number;
  /** Links read for the Safe Browsing step at a time. */
  safetyPage: number;
  /** See `CHECKS_SAFETY_HASHES_PER_LINK`. */
  safetyLinkMax: number;
  /** See `CHECKS_WINDOW_MS`. */
  windowMs: number;
}

/** The rise of a share after a run that ended: a quarter of the full share, at least 1. */
export function checksShareStep(full: number): number {
  return Math.max(1, Math.ceil(full / 4));
}

export function checksLimits(config: Pick<Config, "d1WriteBudget">): ChecksLimits {
  const free = config.d1WriteBudget !== 0;
  const health = free ? CHECKS_HEALTH_REQUESTS_FREE : CHECKS_HEALTH_REQUESTS_PAID;
  const safety = free ? CHECKS_SAFETY_HASHES_FREE : CHECKS_SAFETY_HASHES_PAID;
  return {
    health: { full: health, min: CHECKS_HEALTH_MIN, step: checksShareStep(health) },
    safety: { full: safety, min: CHECKS_SAFETY_MIN, step: checksShareStep(safety) },
    fathomCalls: free ? CHECKS_FATHOM_CALLS_FREE : CHECKS_FATHOM_CALLS_PAID,
    fathomBytes: free ? CHECKS_FATHOM_BYTES_FREE : Number.POSITIVE_INFINITY,
    fathomOldBytes: free ? CHECKS_FATHOM_OLD_BYTES_FREE : Number.POSITIVE_INFINITY,
    fathomShorter: free ? CHECKS_FATHOM_SHORTER_FREE : CHECKS_FATHOM_SHORTER_PAID,
    calls: free ? CHECKS_CALLS_FREE : CHECKS_CALLS_PAID,
    chunk: free ? CHECKS_CHUNK_FREE : CHECKS_CHUNK_PAID,
    page: free ? health : CHECKS_PAGE_PAID,
    // With the Free plan values, the full share of hashes: a link needs one hash at least.
    safetyPage: free ? safety : CHECKS_PAGE_PAID,
    safetyLinkMax: CHECKS_SAFETY_HASHES_PER_LINK,
    windowMs: CHECKS_WINDOW_MS,
  };
}

/**
 * The share of the next run (`checks_status` keeps it): half of the last run's share after a run
 * that was ended, at least `min`; a quarter of the full share more after a run that ended, at
 * most `full`. The start statement of the run makes the same computation in SQL
 * (`checksStatusStart()` in src/db/stats.ts); this function is its reference for the tests.
 */
export function nextShare(
  last: number | null,
  ended: boolean,
  share: { full: number; min: number; step: number },
): number {
  const before = last === null ? share.full : Math.min(share.full, last);
  return ended
    ? Math.min(share.full, before + share.step)
    : Math.max(share.min, Math.floor(before / 2));
}
