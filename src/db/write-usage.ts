import type { ClickLimits } from "../budget";
import { run, stmt } from "./query";

/*
 * write_usage: what this app wrote to D1 on one UTC day (src/budget.ts). Not a domain
 * table: one row for the whole install and day.
 *
 * Both click statements here have the same stop test as the click insert in
 * src/db/clicks.ts. The click insert does not change write_usage, so in one batch the
 * three statements give the same answer.
 */

/**
 * Adds `rows` to today's `click_rows`, only while clicks are not stopped. So clicks that
 * were not written do not count, and a flood of requests after the limit cannot use up
 * the budget of the daily job.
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
     WHERE ?6 = 0 AND NOT EXISTS (
       SELECT 1 FROM write_usage
       WHERE day = ?1
         AND ((?3 > 0 AND click_rows >= ?3)
           OR (?4 > 0 AND click_rows + import_rows + cron_rows + api_rows >= ?4 - ?5))
     )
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

/** Today's numbers, for the budget of the daily job. No row means nothing was written. */
export function readUsage(db: D1Database, day: number): D1PreparedStatement {
  return stmt(
    db,
    "SELECT click_rows, import_rows, cron_rows, api_rows FROM write_usage WHERE day = ?1",
    day,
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
 * The rows of an API write that counts (Q79): a fixed number, and `perMainTag` rows for each
 * tag that the main link has when the batch runs (a new channel link of a main link that
 * exists copies its tags inside SQL, so the tags are counted there too). The count is an
 * upper bound: exact or a little high, never low.
 */
export interface ApiRows {
  rows: number;
  perMainTag: number;
  domainId: number;
  /** The main link whose tags count, or null. */
  mainSlug: string | null;
}

/**
 * The first statement of a counted API write. It writes nothing while the used rows of the
 * day plus the rows of the write are at most the full `D1_WRITE_BUDGET` (the write may use
 * the reserve). Else it tries to write `clicks_stopped = 2`, which the CHECK of that column
 * refuses, so D1 rolls back the whole batch. No test without a budget (`0`).
 */
export function apiBudgetGate(
  db: D1Database,
  day: number,
  budget: number,
  count: ApiRows,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?1, 2
     WHERE ?2 > 0
       AND COALESCE((SELECT u.click_rows + u.import_rows + u.cron_rows + u.api_rows
                     FROM write_usage u WHERE u.day = ?1), 0)
         + ?3 + ?4 * (SELECT COUNT(*) FROM link_tags t
                      WHERE t.domain_id = ?5
                        AND t.link_id = (SELECT m.id FROM links m
                                         WHERE m.domain_id = ?5 AND m.slug = ?6)) > ?2`,
    day,
    budget,
    count.rows,
    count.perMainTag,
    count.domainId,
    count.mainSlug,
  );
}

/** Adds the rows of a counted API write to the day's `api_rows`, in the same batch. */
export function addApiRows(db: D1Database, day: number, count: ApiRows): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, api_rows)
     VALUES (?1, CAST(?2 + ?3 * (SELECT COUNT(*) FROM link_tags t
                                WHERE t.domain_id = ?4
                                  AND t.link_id = (SELECT m.id FROM links m
                                                   WHERE m.domain_id = ?4 AND m.slug = ?5))
                 AS INTEGER))
     ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows`,
    day,
    count.rows,
    count.perMainTag,
    count.domainId,
    count.mainSlug,
  );
}
