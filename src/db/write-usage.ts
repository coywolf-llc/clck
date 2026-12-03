import { type BudgetNumbers, importAllowance } from "../../shared/importers/sql";
import type { WebhookEvent } from "../../shared/webhook-events";
import type { ClickLimits } from "../budget";
import { run, stmt } from "./query";
import { outboxRowsSql } from "./webhooks";

/*
 * write_usage: what this app wrote to D1 on one UTC day (src/budget.ts). Not a domain
 * table: one row for the whole install and day.
 *
 * Both click statements here have the same stop test as the click insert in
 * src/db/clicks.ts and the counter of a limited link in src/db/links.ts (`clicksGoOnSql()`).
 * Neither the click insert nor the counter changes write_usage, so in one batch the
 * statements give the same answer.
 */

/** The parameter numbers (`?n`) of the stop test in one statement. */
export interface StopParams {
  /** The UTC day. */
  day: number;
  /** `ClickLimits.maxClicks`. */
  maxClicks: number;
  /** `ClickLimits.budget`. */
  budget: number;
  /** `ClickLimits.reserve`. */
  reserve: number;
  /** 1 when `ClickLimits.off`, else 0. */
  off: number;
}

/**
 * SQL: true while today's clicks are not stopped. The one stop test of every statement that
 * a click writes: the click insert, the counter of a limited link, and the usage row. False
 * when the budget has no room for a click (`off`), when `click_rows` reached the click limit
 * of the day, or when the used rows reached `D1_WRITE_BUDGET` minus the reserve. `0` means no
 * limit. `clicksStopped()` in src/budget.ts is the same test in JavaScript.
 */
export function clicksGoOnSql(p: StopParams): string {
  return `?${p.off} = 0 AND NOT EXISTS (
       SELECT 1 FROM write_usage
       WHERE day = ?${p.day}
         AND ((?${p.maxClicks} > 0 AND click_rows >= ?${p.maxClicks})
           OR (?${p.budget} > 0
               AND click_rows + import_rows + cron_rows + api_rows >= ?${p.budget} - ?${p.reserve}))
     )`;
}

/**
 * Adds `rows` to today's `click_rows`, only while clicks are not stopped. So clicks that
 * were not written do not count, and a flood of requests after the limit cannot use up
 * the budget of the daily job. A click on a limited link adds twice as much
 * (`clickWeight()` in src/budget.ts).
 */
export function addClickRows(
  db: D1Database,
  day: number,
  rows: number,
  limits: ClickLimits,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, click_rows)
     SELECT ?1, ?2
     WHERE ${clicksGoOnSql({ day: 1, maxClicks: 3, budget: 4, reserve: 5, off: 6 })}
     ON CONFLICT (day) DO UPDATE SET click_rows = click_rows + excluded.click_rows`,
    day,
    rows,
    limits.maxClicks,
    limits.budget,
    limits.reserve,
    limits.off ? 1 : 0,
  );
}

/**
 * Sets `clicks_stopped` when a limit is reached. Called after a click insert that wrote no
 * row. One write for each day: later calls change nothing. A click that was not written
 * for another reason (an ID that is taken) does not set it. With `limits.off`, every click
 * is stopped, so the first one of a day sets it.
 */
export async function markClicksStopped(
  db: D1Database,
  day: number,
  limits: ClickLimits,
): Promise<void> {
  if (limits.off) {
    // The budget has no room for a click. The day may have no row yet, so make one.
    await run(
      db,
      `INSERT INTO write_usage (day, clicks_stopped) VALUES (?1, 1)
       ON CONFLICT (day) DO UPDATE SET clicks_stopped = 1 WHERE clicks_stopped = 0`,
      day,
    );
    return;
  }
  await run(
    db,
    `UPDATE write_usage SET clicks_stopped = 1
     WHERE day = ?1 AND clicks_stopped = 0
       AND ((?2 > 0 AND click_rows >= ?2)
         OR (?3 > 0 AND click_rows + import_rows + cron_rows + api_rows >= ?3 - ?4))`,
    day,
    limits.maxClicks,
    limits.budget,
    limits.reserve,
  );
}

/**
 * Today's numbers, for the budget of the daily job. No row means nothing was written.
 * `attempt_rows` is in `api_rows` too (migrations/0016_password_caps.sql).
 */
export function readUsage(db: D1Database, day: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT click_rows, import_rows, cron_rows, api_rows, attempt_rows
     FROM write_usage WHERE day = ?1`,
    day,
  );
}

/** The numbers of the gate of a visitor password check (`attemptBudgetGate()`). */
export interface AttemptLimits {
  /** `D1_WRITE_BUDGET`. `0` means no limit. */
  budget: number;
  /** The reserve of the admin (`ADMIN_RESERVE_ROWS`). */
  reserve: number;
  /** The share of password checks of a day (`attemptRowsPerDay()`). Not used without a budget. */
  share: number;
}

/**
 * The first statement of a visitor password check (Phase 4 review, S1). It writes nothing
 * while `rows` fit. Else it tries to write `clicks_stopped = 2`, which the CHECK of that column
 * refuses, so D1 rolls back the whole batch and nothing of the check is written. `rows` do not
 * fit when:
 *
 * - today's `attempt_rows` plus `rows` are more than the share of password checks, or
 * - the used rows of the day plus `rows` are more than `D1_WRITE_BUDGET` minus the reserve,
 *   where clicks stop.
 *
 * With `D1_WRITE_BUDGET=0` (the Workers Paid plan values) there is no limit.
 */
export function attemptBudgetGate(
  db: D1Database,
  day: number,
  limits: AttemptLimits,
  rows: number,
): D1PreparedStatement {
  const share = Number.isFinite(limits.share) ? limits.share : 0;
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?1, 2
     WHERE ?2 > 0
       AND (COALESCE((SELECT u.attempt_rows FROM write_usage u WHERE u.day = ?1), 0) + ?3 > ?5
         OR COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                      FROM write_usage u WHERE u.day = ?1), 0) + ?3 > ?2 - ?4)`,
    day,
    limits.budget,
    rows,
    limits.reserve,
    share,
  );
}

/** Adds rows that the daily job wrote (`meta.rows_written`) to the day's `cron_rows`. */
export function addCronRows(db: D1Database, day: number, rows: number): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, cron_rows) VALUES (?1, ?2)
     ON CONFLICT (day) DO UPDATE SET cron_rows = cron_rows + excluded.cron_rows`,
    day,
    rows,
  );
}

/** Deletes the rows of days before `beforeDay`. */
export function deleteOldUsage(db: D1Database, beforeDay: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM write_usage WHERE day < ?1", beforeDay);
}

/**
 * The rows of an API write that counts (Q79): a fixed number, and the tags that are copied
 * inside SQL. A new channel link of a main link that exists gets the tags that the main link
 * has when the batch runs, so each such tag counts `rows` rows (3 for each new channel link
 * of that main link). The count is an upper bound: exact or a little high, never low.
 */
export interface ApiRows {
  rows: number;
  /** The main links that exist and get new channel links: their slugs, and the rows for each tag. */
  copies: { slug: string; rows: number }[];
  domainId: number;
  /**
   * The rows of the outbox for each webhook of the domain that is on and has the event (3 for
   * each event, Q84). The statements count the webhooks inside SQL.
   */
  outbox?: number;
  /** The event of `outbox`. Default `links.created`; a bulk delete sends `links.deleted`. */
  event?: WebhookEvent;
}

/**
 * SQL: the rows of the copied tags of `ApiRows.copies`. `d` and `c` are the numbers of the
 * parameters of the domain and of the JSON list.
 */
function copiedRows(d: number, c: number): string {
  return `COALESCE((SELECT SUM(json_extract(j.value, '$.rows')
                           * (SELECT COUNT(*) FROM link_tags t
                              WHERE +t.domain_id = ?${d}
                                AND t.link_id = (SELECT m.id FROM links m
                                                 WHERE m.domain_id = ?${d}
                                                   AND m.slug = json_extract(j.value, '$.slug'))))
                    FROM json_each(?${c}) j), 0)`;
}

/**
 * The budget of a counted API write (Q79):
 *
 * - `full`: a request with channel links and "Add channel". It may use the reserve, and it
 *   is refused only at the full `D1_WRITE_BUDGET`.
 * - `import`: bulk create. It has the budget of an import (docs/plan-phase-2.md, "Write
 *   budget"): `D1_WRITE_BUDGET` minus the reserve, minus the rows used today, minus the
 *   clicks that can still come today, and minus the daily job when it has not run today.
 *   The same SQL as the import gate (`importAllowance()` in shared/importers/sql.ts).
 *
 * `0` means no limit in both.
 */
export type ApiBudget =
  | { kind: "full"; budget: number }
  | { kind: "import"; limits: BudgetNumbers };

/**
 * The first statement of a counted API write. It writes nothing while the rows of the write
 * fit in the budget. Else it tries to write `clicks_stopped = 2`, which the CHECK of that
 * column refuses, so D1 rolls back the whole batch. No insert of the batch has a budget
 * condition of its own, so the batch is written as a whole or not at all.
 */
export function apiBudgetGate(
  db: D1Database,
  day: number,
  budget: ApiBudget,
  count: ApiRows,
): D1PreparedStatement {
  const copies = JSON.stringify(count.copies);
  if (budget.kind === "import") {
    const scope = { domainId: count.domainId, today: day, limits: budget.limits };
    const a = importAllowance(scope, count.rows);
    return stmt(
      db,
      `INSERT INTO write_usage (day, clicks_stopped)
       SELECT ?4, 2
       WHERE ?3 + ${copiedRows(1, 10)} + ${outboxRowsSql(1, count.outbox ?? 0, count.event ?? "links.created")}
         > ${a.allowed}`,
      ...a.params,
      copies,
    );
  }
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?1, 2
     WHERE ?2 > 0
       AND COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                     FROM write_usage u WHERE u.day = ?1), 0)
         + ?3 + ${copiedRows(4, 5)} + ${outboxRowsSql(4, count.outbox ?? 0, count.event ?? "links.created")} > ?2`,
    day,
    budget.budget,
    count.rows,
    count.domainId,
    copies,
  );
}

/** Adds the rows of a counted API write to the day's `api_rows`, in the same batch. */
export function addApiRows(db: D1Database, day: number, count: ApiRows): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, api_rows)
     VALUES (?1, CAST(?2 + ${copiedRows(3, 4)}
                      + ${outboxRowsSql(3, count.outbox ?? 0, count.event ?? "links.created")} AS INTEGER))
     ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows`,
    day,
    count.rows,
    count.domainId,
    JSON.stringify(count.copies),
  );
}

/**
 * Keeps `rows` of today's write budget for a write of an API token (Phase 6 review, C2): adds
 * them to `api_rows`, only while the used rows plus `rows` are at most the full
 * `D1_WRITE_BUDGET`. One statement, so of many requests at the same time only those that fit
 * get the rows. True when the rows are kept; false when they do not fit (nothing is written).
 */
export async function reserveApiRows(
  db: D1Database,
  day: number,
  budget: number,
  rows: number,
): Promise<boolean> {
  const row = await stmt(
    db,
    `INSERT INTO write_usage (day, api_rows)
     SELECT ?1, ?3
     WHERE COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                     FROM write_usage u WHERE u.day = ?1), 0) + ?3 <= ?2
     ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows
     RETURNING day`,
    day,
    budget,
    rows,
  ).first<{ day: number }>();
  return row !== null;
}

/**
 * Changes today's `api_rows` by `rows`, which can be below 0: the rows that a call really
 * wrote, in place of the rows that were kept for it. `api_rows` never goes below 0.
 */
export function changeApiRows(db: D1Database, day: number, rows: number): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, api_rows) VALUES (?1, MAX(0, ?2))
     ON CONFLICT (day) DO UPDATE SET api_rows = MAX(0, api_rows + ?2)`,
    day,
    Math.trunc(rows),
  );
}

/**
 * The constraint that the budget gate fails at: the CHECK of `write_usage.clicks_stopped`
 * (`apiBudgetGate()` tries to write `2`). No other statement writes that value.
 */
const GATE_FAILED = /CHECK constraint failed: clicks_stopped/i;

/** True when a D1 error is the budget gate of its batch: nothing of the batch was written. */
export function isBudgetGateError(error: unknown): boolean {
  return error instanceof Error && GATE_FAILED.test(error.message);
}

/**
 * The budget gate of a write of a fixed number of rows (`apiBudgetGate()`, kind `full`): the
 * first statement of its batch. With `budget` 0 there is no budget, and it never refuses.
 */
export function rowsGate(
  db: D1Database,
  day: number,
  budget: number,
  rows: number,
  domainId: number,
): D1PreparedStatement {
  return apiBudgetGate(db, day, { kind: "full", budget }, { rows, copies: [], domainId });
}
