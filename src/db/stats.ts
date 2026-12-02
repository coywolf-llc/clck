import { OTHER_HOSTS, TOP_REFERRER_HOSTS } from "../../shared/referrer";
import { THRESHOLD_EVENTS_MAX } from "../budget";
import { clickThresholdStatement, thresholdsCutStatement } from "../webhooks/events";
import { stmt } from "./query";
import type { StatsDim } from "./types";
import { dueRowsSql } from "./webhook-deliveries";
import { hasEventSql } from "./webhooks";

/*
 * The statements of the daily job (src/cron/, docs/plan-phase-2.md, Task 4). The job only
 * builds them. The grouping runs in D1, so the Worker stays inside its CPU time.
 *
 * Settings keys of the job:
 * - `rollup_day` (for each domain): the last day that is rolled up. Its totals are in the
 *   daily tables, and its raw clicks may be pruned.
 * - `cron_status` and `storage_warning` (domain_id 0, the whole install).
 *
 * D1 binds a JavaScript number as REAL. Comparisons do not care, but a number that becomes
 * text (a setting, a JSON value) is cast to INTEGER first, so it reads `20423`, not
 * `20423.0`.
 */

/** The `rollup_day` of the domain `?1`, or NULL. */
const ROLLUP_DAY = `(SELECT CAST(r.value AS INTEGER) FROM settings r
    WHERE r.domain_id = ?1 AND r.key = 'rollup_day')`;

/**
 * The guard of every rollup statement, for the domain `?1` and the day `?2`: the day is after
 * `rollup_day`, and the domain has no raw clicks between `rollup_day` and the day. A domain
 * with no `rollup_day` reads it as -1, so its first day is its earliest raw click.
 *
 * The last statement of a domain-day writes `rollup_day`, so a second rollup of the same
 * day matches no row and changes nothing.
 */
const GUARD = `?2 > COALESCE(${ROLLUP_DAY}, -1)
    AND NOT EXISTS (SELECT 1 FROM clicks p
      WHERE p.domain_id = ?1 AND p.day < ?2 AND p.day > COALESCE(${ROLLUP_DAY}, -1))`;

/** The four breakdowns that are one row for each value. Fixed names, never user input. */
const PLAIN_DIMS: readonly Exclude<StatsDim, "referrer_host" | "variant">[] = [
  "country",
  "device",
  "browser",
  "os",
];

/** The Q69 numbers are in shared/referrer.ts, so the importers use the same ones. */
export { OTHER_HOSTS, TOP_REFERRER_HOSTS };

/**
 * The statements that roll up one domain-day, in order (docs/plan-phase-2.md, Task 4).
 * They run in one transaction (one `db.batch()`), and each one has the guard, so a day is
 * marked as done only together with its totals. They write only `clicks`, `uniques`, and
 * `bots`, never an `imported` column.
 *
 * 1. `daily_link_stats`: clicks without bots, uniques (distinct hashes), bots.
 * 2. `daily_dim_stats`: country, device, browser, OS. Bot clicks are not counted. A click
 *    with no value counts as ''.
 * 3. `daily_dim_stats` for `referrer_host`: the 20 hosts with the most clicks for each link,
 *    and one `(other)` row for the rest (Q69). '' (no referrer) is not a host: it always
 *    keeps its own row.
 * 4. `daily_dim_stats` for `variant` (Phase 4, Q110): one row for each targeting rule
 *    (`r:<id>`) and A/B variant (`s:<id>`) of each link, only for clicks with a variant. Bot
 *    clicks are not counted. A day without such clicks writes no row.
 * 5. `daily_domain_stats`: the sums over the links. Uniques are the sum of the link uniques.
 * 6. `link_totals`: adds the day to the all-time totals and to `sort_clicks`, the column of
 *    the index for the order "Clicks, all time" (Q52). So this row also writes an index row.
 * 7. Only with `thresholdsAt` (the domain has a webhook that is on and has
 *    `link.click_threshold`): the click-threshold events of the day, with this time
 *    (`clickThresholdStatement()` in src/webhooks/events.ts, at most `THRESHOLD_EVENTS_MAX`
 *    rows), and a read that says whether events were cut (`thresholdsCutStatement()`).
 * 8. Sets `visitor_hash` to NULL on the raw clicks of the day, after the uniques are
 *    counted (Q70).
 * 9. `rollup_day`.
 */
export function rollupStatements(
  db: D1Database,
  domainId: number,
  day: number,
  thresholdsAt?: number,
): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];

  out.push(
    stmt(
      db,
      `INSERT INTO daily_link_stats (domain_id, link_id, day, clicks, uniques, bots)
       SELECT ?1, c.link_id, ?2, SUM(c.is_bot = 0), COUNT(DISTINCT c.visitor_hash), SUM(c.is_bot)
       FROM clicks c
       WHERE c.domain_id = ?1 AND c.day = ?2 AND ${GUARD}
       GROUP BY c.link_id
       ON CONFLICT (domain_id, link_id, day) DO UPDATE SET
         clicks = excluded.clicks, uniques = excluded.uniques, bots = excluded.bots`,
      domainId,
      day,
    ),
  );

  for (const dim of PLAIN_DIMS) {
    out.push(
      stmt(
        db,
        `INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, clicks)
         SELECT ?1, c.link_id, ?2, ?3, COALESCE(c.${dim}, ''), COUNT(*)
         FROM clicks c
         WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0 AND ${GUARD}
         GROUP BY c.link_id, COALESCE(c.${dim}, '')
         ON CONFLICT (domain_id, link_id, day, dim, value) DO UPDATE SET clicks = excluded.clicks`,
        domainId,
        day,
        dim,
      ),
    );
  }

  out.push(
    stmt(
      db,
      `INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, clicks)
       SELECT ?1, h.link_id, ?2, 'referrer_host', h.value, SUM(h.n)
       FROM (
         SELECT g.link_id, g.n,
           CASE WHEN g.host = '' OR ROW_NUMBER() OVER (
                  PARTITION BY g.link_id, g.host = '' ORDER BY g.n DESC, g.host) <= ?3
                THEN g.host ELSE ?4 END AS value
         FROM (
           SELECT c.link_id, COALESCE(c.referrer_host, '') AS host, COUNT(*) AS n
           FROM clicks c
           WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0 AND ${GUARD}
           GROUP BY c.link_id, COALESCE(c.referrer_host, '')
         ) g
       ) h
       WHERE true
       GROUP BY h.link_id, h.value
       ON CONFLICT (domain_id, link_id, day, dim, value) DO UPDATE SET clicks = excluded.clicks`,
      domainId,
      day,
      TOP_REFERRER_HOSTS,
      OTHER_HOSTS,
    ),
  );

  out.push(
    stmt(
      db,
      `INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, clicks)
       SELECT ?1, c.link_id, ?2, 'variant', c.variant, COUNT(*)
       FROM clicks c
       WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0 AND c.variant IS NOT NULL
         AND ${GUARD}
       GROUP BY c.link_id, c.variant
       ON CONFLICT (domain_id, link_id, day, dim, value) DO UPDATE SET clicks = excluded.clicks`,
      domainId,
      day,
    ),
  );

  out.push(
    stmt(
      db,
      `INSERT INTO daily_domain_stats (domain_id, day, clicks, uniques, bots)
       SELECT ?1, ?2, t.clicks, t.uniques, t.bots
       FROM (
         SELECT COUNT(*) AS links, SUM(l.clicks) AS clicks, SUM(l.uniques) AS uniques,
           SUM(l.bots) AS bots
         FROM (
           SELECT SUM(c.is_bot = 0) AS clicks, COUNT(DISTINCT c.visitor_hash) AS uniques,
             SUM(c.is_bot) AS bots
           FROM clicks c
           WHERE c.domain_id = ?1 AND c.day = ?2 AND ${GUARD}
           GROUP BY c.link_id
         ) l
       ) t
       WHERE t.links > 0
       ON CONFLICT (domain_id, day) DO UPDATE SET
         clicks = excluded.clicks, uniques = excluded.uniques, bots = excluded.bots`,
      domainId,
      day,
    ),
  );

  // Every link has a `link_totals` row (made with the link), so this is an update, and
  // `sort_clicks` gets the day's clicks too. The insert is for a link without a row: its
  // `sort_clicks` starts at the YOURLS offset of the link.
  out.push(
    stmt(
      db,
      `INSERT INTO link_totals (domain_id, link_id, clicks, bots, sort_clicks)
       SELECT ?1, c.link_id, SUM(c.is_bot = 0), SUM(c.is_bot),
         SUM(c.is_bot = 0) + COALESCE((SELECT l.imported_click_offset FROM links l
                                       WHERE l.domain_id = ?1 AND l.id = c.link_id), 0)
       FROM clicks c
       WHERE c.domain_id = ?1 AND c.day = ?2 AND ${GUARD}
       GROUP BY c.link_id
       ON CONFLICT (domain_id, link_id) DO UPDATE SET
         clicks = clicks + excluded.clicks, bots = bots + excluded.bots,
         sort_clicks = sort_clicks + excluded.clicks`,
      domainId,
      day,
    ),
  );

  if (thresholdsAt !== undefined) {
    out.push(
      clickThresholdStatement(db, domainId, day, thresholdsAt, GUARD, THRESHOLD_EVENTS_MAX),
      thresholdsCutStatement(db, domainId, day, thresholdsAt, GUARD, THRESHOLD_EVENTS_MAX),
    );
  }

  out.push(
    stmt(
      db,
      `UPDATE clicks SET visitor_hash = NULL
       WHERE domain_id = ?1 AND day = ?2 AND visitor_hash IS NOT NULL AND ${GUARD}`,
      domainId,
      day,
    ),
  );

  out.push(
    stmt(
      db,
      `INSERT INTO settings (domain_id, key, value)
       SELECT ?1, 'rollup_day', CAST(CAST(?2 AS INTEGER) AS TEXT) WHERE ${GUARD}
       ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
      domainId,
      day,
    ),
  );

  return out;
}

/** One domain-day that has raw clicks and is not rolled up. */
export interface PendingDayRow {
  domain_id: number;
  day: number;
  raw_clicks: number;
  /** 1 when the domain has a webhook that is on and has `link.click_threshold`. */
  threshold_hooks: number;
}

/**
 * The work list of the rollup: for each domain, up to `perDomain` days before `today` that
 * have raw clicks and are after `rollup_day`, oldest first, with their number of raw
 * clicks, and whether the domain has a webhook for click thresholds. Each next day is a seek
 * on the primary key of `clicks`.
 */
export function pendingDays(db: D1Database, today: number, perDomain: number): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE pending (domain_id, day, n) AS (
       SELECT d.id,
         (SELECT MIN(c.day) FROM clicks c
           WHERE c.domain_id = d.id AND c.day < ?1
             AND c.day > COALESCE((SELECT CAST(r.value AS INTEGER) FROM settings r
                                   WHERE r.domain_id = d.id AND r.key = 'rollup_day'), -1)),
         1
       FROM domains d
       UNION ALL
       SELECT p.domain_id,
         (SELECT MIN(c.day) FROM clicks c
           WHERE c.domain_id = p.domain_id AND c.day < ?1 AND c.day > p.day),
         p.n + 1
       FROM pending p
       WHERE p.day IS NOT NULL AND p.n < ?2
     )
     SELECT p.domain_id, p.day,
       (SELECT COUNT(*) FROM clicks c WHERE c.domain_id = p.domain_id AND c.day = p.day)
         AS raw_clicks,
       EXISTS (SELECT 1 FROM webhooks w
               WHERE w.domain_id = p.domain_id AND w.active = 1
                 AND ${hasEventSql("w", "'link.click_threshold'")}) AS threshold_hooks
     FROM pending p
     WHERE p.day IS NOT NULL
     ORDER BY p.day, p.domain_id`,
    today,
    perDomain,
  );
}

/**
 * The rows that the rollup of one domain-day writes, counted from its raw clicks, without
 * the rows of every day (`ROLLUP_ROWS_PER_DAY`: the domain row and `rollup_day`). The job
 * asks for it only when the estimate (`ROLLUP_ESTIMATE_PER_CLICK` rows for each click) does
 * not fit in the budget. Each upsert writes one row, and the `link_totals` upsert writes one
 * more for the index on `sort_clicks` (also when the day adds 0 to it), so each link of the
 * day counts 3: its link row, its `link_totals` row, and the index row. The `variant` rows
 * (Phase 4) count one for each rule and variant of each link. This is the number that
 * `meta.rows_written` shows.
 */
export function exactRollupRows(
  db: D1Database,
  domainId: number,
  day: number,
): D1PreparedStatement {
  const dimRows = PLAIN_DIMS.map(
    (dim) => `(SELECT COUNT(*) FROM (SELECT 1 FROM clicks c
        WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0
        GROUP BY c.link_id, COALESCE(c.${dim}, '')))`,
  ).join(" + ");
  return stmt(
    db,
    `SELECT
       3 * (SELECT COUNT(*) FROM (SELECT 1 FROM clicks c
              WHERE c.domain_id = ?1 AND c.day = ?2 GROUP BY c.link_id))
       + ${dimRows}
       + (SELECT COALESCE(SUM(MIN(h.hosts, ?3) + (h.hosts > ?3) + h.direct), 0) FROM (
            SELECT g.link_id, SUM(g.host <> '') AS hosts, MAX(g.host = '') AS direct
            FROM (SELECT c.link_id, COALESCE(c.referrer_host, '') AS host FROM clicks c
                  WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0
                  GROUP BY c.link_id, COALESCE(c.referrer_host, '')) g
            GROUP BY g.link_id) h)
       + (SELECT COUNT(*) FROM (SELECT 1 FROM clicks c
              WHERE c.domain_id = ?1 AND c.day = ?2 AND c.is_bot = 0 AND c.variant IS NOT NULL
              GROUP BY c.link_id, c.variant))
       + (SELECT COUNT(*) FROM clicks c
           WHERE c.domain_id = ?1 AND c.day = ?2 AND c.visitor_hash IS NOT NULL)
       AS row_count`,
    domainId,
    day,
    TOP_REFERRER_HOSTS,
  );
}

/** A rolled-up day with raw clicks that the pruning may delete. */
export interface PruneDayRow {
  domain_id: number;
  day: number;
  /** Clicks plus bots of `daily_domain_stats`: the raw clicks of the day. */
  raw_clicks: number;
}

/**
 * The days that the pruning may delete, oldest first: days before `beforeDay`, from the
 * oldest raw click of the domain up to its `rollup_day`. A domain with no `rollup_day` has
 * no row. The size of a day comes from `daily_domain_stats` (clicks plus bots).
 */
export function pruneDays(db: D1Database, beforeDay: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.domain_id, s.day, s.clicks + s.bots AS raw_clicks
     FROM (
       SELECT d.id AS domain_id,
         (SELECT MIN(c.day) FROM clicks c WHERE c.domain_id = d.id) AS first_day,
         (SELECT CAST(r.value AS INTEGER) FROM settings r
           WHERE r.domain_id = d.id AND r.key = 'rollup_day') AS rollup_day
       FROM domains d
     ) w
     JOIN daily_domain_stats s
       ON s.domain_id = w.domain_id AND s.day >= w.first_day AND s.day <= w.rollup_day
         AND s.day < ?1
     ORDER BY s.day, s.domain_id`,
    beforeDay,
  );
}

/** The oldest day of raw clicks of a domain, for the storage guard. */
export interface OldestRawDayRow {
  domain_id: number;
  day: number;
  rollup_day: number | null;
  raw_clicks: number;
}

/**
 * For each domain whose oldest raw click is before `beforeDay`: that day, the domain's
 * `rollup_day`, and the number of raw clicks of the day. Oldest first.
 */
export function oldestRawDays(db: D1Database, beforeDay: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT w.domain_id, w.first_day AS day, w.rollup_day,
       (SELECT COUNT(*) FROM clicks c WHERE c.domain_id = w.domain_id AND c.day = w.first_day)
         AS raw_clicks
     FROM (
       SELECT d.id AS domain_id,
         (SELECT MIN(c.day) FROM clicks c WHERE c.domain_id = d.id) AS first_day,
         (SELECT CAST(r.value AS INTEGER) FROM settings r
           WHERE r.domain_id = d.id AND r.key = 'rollup_day') AS rollup_day
       FROM domains d
     ) w
     WHERE w.first_day < ?1
     ORDER BY w.first_day, w.domain_id`,
    beforeDay,
  );
}

/**
 * Deletes the raw clicks of a domain up to `upToDay`, only for days before `beforeDay` and
 * only up to the domain's `rollup_day`. So a day that is not rolled up is never deleted,
 * also when the caller is wrong. A domain with no `rollup_day` loses nothing.
 */
export function deleteRawClicks(
  db: D1Database,
  domainId: number,
  upToDay: number,
  beforeDay: number,
): D1PreparedStatement {
  return stmt(
    db,
    `DELETE FROM clicks
     WHERE domain_id = ?1 AND day <= ?2 AND day < ?3 AND day <= ${ROLLUP_DAY}`,
    domainId,
    upToDay,
    beforeDay,
  );
}

/** The oldest day of breakdown rows of a domain, for the storage guard. */
export interface OldestDimDayRow {
  domain_id: number;
  day: number;
  dim_rows: number;
}

/**
 * For each domain whose oldest breakdown row is before `beforeDay`: that day and its number
 * of rows. The primary key of `daily_dim_stats` starts with the link, so the query seeks
 * once for each link of the domain (deleted links too), not through every row.
 */
export function oldestDimDays(db: D1Database, beforeDay: number): D1PreparedStatement {
  return stmt(
    db,
    `WITH f AS (
       SELECT d.id AS domain_id,
         (SELECT MIN((SELECT MIN(s.day) FROM daily_dim_stats s
                      WHERE s.domain_id = l.domain_id AND s.link_id = l.id))
          FROM links l WHERE l.domain_id = d.id) AS first_day
       FROM domains d
     )
     SELECT f.domain_id, f.first_day AS day,
       (SELECT COUNT(*) FROM links l
          JOIN daily_dim_stats s
            ON s.domain_id = l.domain_id AND s.link_id = l.id AND s.day = f.first_day
        WHERE l.domain_id = f.domain_id) AS dim_rows
     FROM f
     WHERE f.first_day < ?1
     ORDER BY f.first_day, f.domain_id`,
    beforeDay,
  );
}

/** Deletes the breakdown rows of one domain and day, only for a day before `beforeDay`. */
export function deleteDimDay(
  db: D1Database,
  domainId: number,
  day: number,
  beforeDay: number,
): D1PreparedStatement {
  return stmt(
    db,
    `DELETE FROM daily_dim_stats
     WHERE domain_id = ?1 AND day = ?2 AND day < ?3
       AND link_id IN (SELECT l.id FROM links l WHERE l.domain_id = ?1)`,
    domainId,
    day,
    beforeDay,
  );
}

/**
 * Sets `started_at` in `cron_status` and keeps the rest of the last run's status, so a run
 * that dies shows as a start after the last end.
 */
export function cronStatusStart(db: D1Database, startedAt: number): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value)
     VALUES (0, 'cron_status', json_object('started_at', CAST(?1 AS INTEGER)))
     ON CONFLICT (domain_id, key) DO UPDATE SET value =
       CASE WHEN json_valid(value)
         THEN CASE WHEN json_type(value) = 'object'
           THEN json_set(value, '$.started_at', CAST(?1 AS INTEGER)) ELSE excluded.value END
         ELSE excluded.value END`,
    startedAt,
  );
}

/**
 * Writes `cron_status` at the end of a run: the start and end times, the last time that
 * every step ended with `ok`, the largest lag in days over all domains, the step codes, and
 * the webhook numbers of the run. `stepsJson` holds only fixed codes, never an error message.
 *
 * The lag of a domain is `today` minus its oldest day that has raw clicks and is not rolled
 * up. 0 when every day before today is rolled up. It is computed here, after the rollup.
 *
 * The webhook numbers (docs/plan-phase-3.md, section 3, "Delivery", steps 9 and 10):
 * - `webhooks_due`: the deliveries that are still due at `webhooksAt`, the time of the job's
 *   claims, over the whole install. Computed here, after the step.
 * - `webhooks_failed`: the deliveries that expired or failed for the last time in the run.
 * - `thresholds_capped`: the domain-days whose click thresholds were cut at
 *   `THRESHOLD_EVENTS_MAX` rows.
 */
export function cronStatusEnd(
  db: D1Database,
  s: {
    startedAt: number;
    endedAt: number;
    allOk: boolean;
    today: number;
    stepsJson: string;
    webhooksAt: number;
    webhooksFailed: number;
    thresholdsCapped: number;
  },
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value)
     SELECT 0, 'cron_status', json_object(
       'started_at', CAST(?1 AS INTEGER),
       'ended_at', CAST(?2 AS INTEGER),
       'last_ok_at', CASE WHEN ?3 = 1 THEN CAST(?2 AS INTEGER) ELSE (
         SELECT CASE WHEN json_valid(o.value) THEN json_extract(o.value, '$.last_ok_at') END
         FROM settings o WHERE o.domain_id = 0 AND o.key = 'cron_status') END,
       'lag_days', (
         SELECT CAST(COALESCE(MAX(?4 - w.next_day), 0) AS INTEGER) FROM (
           SELECT (SELECT MIN(c.day) FROM clicks c
                   WHERE c.domain_id = d.id AND c.day < ?4
                     AND c.day > COALESCE((SELECT CAST(r.value AS INTEGER) FROM settings r
                                           WHERE r.domain_id = d.id AND r.key = 'rollup_day'),
                                          -1)) AS next_day
           FROM domains d) w),
       'steps', json(?5),
       'webhooks_due', (SELECT COUNT(*) ${dueRowsSql("?6", "0")}),
       'webhooks_failed', CAST(?7 AS INTEGER),
       'thresholds_capped', CAST(?8 AS INTEGER))
     WHERE true
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
    s.startedAt,
    s.endedAt,
    s.allOk ? 1 : 0,
    s.today,
    s.stepsJson,
    s.webhooksAt,
    s.webhooksFailed,
    s.thresholdsCapped,
  );
}

/** Stores the storage warning for the admin (Q48). `valueJson` holds only numbers. */
export function setStorageWarning(db: D1Database, valueJson: string): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value) VALUES (0, 'storage_warning', ?1)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
    valueJson,
  );
}

export function clearStorageWarning(db: D1Database): D1PreparedStatement {
  return stmt(db, "DELETE FROM settings WHERE domain_id = 0 AND key = 'storage_warning'");
}

/*
 * `checks_status` (domain_id 0): the status of the checks run (docs/plan-phase-4.md, section 3,
 * "The checks run", src/cron/checks.ts). Only times, numbers, and fixed codes.
 */

/** One share of the checks run in its start statement: the bound numbers of `checksShare()`. */
export interface ShareParams {
  full: number;
  min: number;
  step: number;
}

/**
 * The share of this run, from the status of the last run (`value`, before the change), as
 * `nextShare()` in src/budget.ts computes it: half of the last share, at least `min`, when the
 * last run has a start and no end (Cloudflare ended it); else a quarter of the full share more,
 * at most `full`. A missing share, or one that is not a whole number above 0, is the full
 * share. The numbers are cast, because D1
 * binds a JavaScript number as REAL.
 */
function shareSql(key: string, full: string, min: string, step: string): string {
  const last = `CASE WHEN json_type(value, '$.${key}') = 'integer'
        AND json_extract(value, '$.${key}') > 0
      THEN MIN(CAST(${full} AS INTEGER), json_extract(value, '$.${key}'))
      ELSE CAST(${full} AS INTEGER) END`;
  const ended = `COALESCE(json_type(value, '$.ended_at') = 'integer'
      AND json_type(value, '$.started_at') = 'integer'
      AND json_extract(value, '$.ended_at') >= json_extract(value, '$.started_at'), 0)`;
  return `CAST(CASE WHEN ${ended}
      THEN MIN(CAST(${full} AS INTEGER), ${last} + CAST(${step} AS INTEGER))
      ELSE MAX(CAST(${min} AS INTEGER), (${last}) / 2) END AS INTEGER)`;
}

/**
 * The start of a checks run: `started_at`, and the health and safety shares of this run,
 * computed from the last status in the same statement. The rest of the last status stays, so
 * a run that dies shows as a start after the last end, and the next run halves its shares.
 * The first run gets the full shares.
 */
export function checksStatusStart(
  db: D1Database,
  startedAt: number,
  health: ShareParams,
  safety: ShareParams,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value)
     VALUES (0, 'checks_status', json_object('started_at', CAST(?1 AS INTEGER),
       'health_share', CAST(?2 AS INTEGER), 'safety_share', CAST(?5 AS INTEGER)))
     ON CONFLICT (domain_id, key) DO UPDATE SET value =
       CASE WHEN json_valid(value)
         THEN CASE WHEN json_type(value) = 'object'
           THEN json_set(value,
             '$.started_at', CAST(?1 AS INTEGER),
             '$.health_share', ${shareSql("health_share", "?2", "?3", "?4")},
             '$.safety_share', ${shareSql("safety_share", "?5", "?6", "?7")})
           ELSE excluded.value END
         ELSE excluded.value END`,
    startedAt,
    health.full,
    health.min,
    health.step,
    safety.full,
    safety.min,
    safety.step,
  );
}

/** The stored `checks_status`, or no row. */
export function readChecksStatus(db: D1Database): D1PreparedStatement {
  return stmt(db, "SELECT value FROM settings WHERE domain_id = 0 AND key = 'checks_status'");
}

/** The last status value of one key of `checks_status`, for the end statement. */
const OLD_CHECKS = (path: string) =>
  `(SELECT CASE WHEN json_valid(o.value) THEN json_extract(o.value, '${path}') END
    FROM settings o WHERE o.domain_id = 0 AND o.key = 'checks_status')`;

/**
 * The end of a checks run: the start and end times, the last end at which every step had the
 * code `ok` or `off`, the shares of the run (the last ones when the start failed and the run
 * does not know its own), one code for each step, and the numbers of the run. `stepsJson` and
 * `countsJson` hold only fixed codes and numbers.
 */
export function checksStatusEnd(
  db: D1Database,
  s: {
    startedAt: number;
    endedAt: number;
    allOk: boolean;
    healthShare: number | null;
    safetyShare: number | null;
    stepsJson: string;
    countsJson: string;
  },
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value)
     SELECT 0, 'checks_status', json_object(
       'started_at', CAST(?1 AS INTEGER),
       'ended_at', CAST(?2 AS INTEGER),
       'last_ok_at', CASE WHEN ?3 = 1 THEN CAST(?2 AS INTEGER) ELSE ${OLD_CHECKS("$.last_ok_at")} END,
       'health_share', COALESCE(CAST(?4 AS INTEGER), ${OLD_CHECKS("$.health_share")}),
       'safety_share', COALESCE(CAST(?5 AS INTEGER), ${OLD_CHECKS("$.safety_share")}),
       'steps', json(?6),
       'counts', json(?7))
     WHERE true
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
    s.startedAt,
    s.endedAt,
    s.allOk ? 1 : 0,
    s.healthShare,
    s.safetyShare,
    s.stepsJson,
    s.countsJson,
  );
}
