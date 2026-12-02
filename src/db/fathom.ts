import { stmt } from "./query";

/*
 * Fathom numbers (docs/plan-phase-4.md, section 3, "Fathom", Q119, Q120, Q129): `fathom_daily`
 * and the `fathom_state` setting of a domain. Every statement filters by `domain_id`.
 *
 * What is stored. A visitor can open the domain's site with any `utm_campaign` and
 * `utm_source` in the address, so Fathom's rows are text that anyone can make:
 *
 * - Only campaigns that a link of the domain has in `utm_campaign` (an `IN` sub-select on
 *   `links`).
 * - For a campaign, only the sources that a link of the domain has together with that campaign
 *   (review findings 7 and 8), and the empty source. Every other source of a campaign and day
 *   goes into one row with the source `(other)`.
 * - Campaign and source are lowercase and at most 100 characters (src/fathom/pull.ts), before
 *   the match. Links store their UTM values in lowercase.
 * - So a day has at most (campaigns of links) × (their sources + 2) rows, whatever a visitor
 *   sends.
 *
 * The write of a domain is one batch: a gate statement that counts the rows that the batch
 * will write, with the same sub-selects, and fails the batch when they are more than the rows
 * that the run may still write; the delete of the days that were read again; the insert; and
 * the state. So the budget test uses the real number of rows, in the same transaction.
 */

/** The rows that the `fathom_state` setting writes: the row and its primary key index. */
export const FATHOM_STATE_ROWS = 2;

/**
 * The rows of a new Fathom site besides the deleted Fathom rows (Q121): the domain row, the
 * audit row, and the delete of `fathom_state` (2), with room to spare.
 */
export const FATHOM_SITE_CHANGE_ROWS = 6;

/** A domain of the pull: its site, its event, and the stored `fathom_state` (JSON) or null. */
export interface FathomDomainRow {
  id: number;
  site_id: string | null;
  event: string | null;
  state: string | null;
}

/** The domains with a Fathom site, with their `fathom_state`, for the start of the checks run. */
export function fathomDomainsStatement(db: D1Database): D1PreparedStatement {
  return stmt(
    db,
    `SELECT d.id AS id, d.fathom_site_id AS site_id, d.fathom_event AS event, s.value AS state
     FROM domains d
     LEFT JOIN settings s ON s.domain_id = d.id AND s.key = 'fathom_state'
     WHERE d.fathom_site_id IS NOT NULL
     ORDER BY d.id`,
  );
}

/**
 * The rows to store from the JSON parameter: `?1` the domain, `?2` and `?3` the first and the
 * last day, `?4` the JSON list of `[day, campaign, source, visits, conversions]`. Only
 * campaigns that links of the domain use, and the sources of those links (else `(other)`).
 */
const ROWS_SQL = `SELECT r.day AS day, r.campaign AS campaign,
         CASE WHEN r.source = '' OR (r.campaign, r.source) IN (
                SELECT ls.utm_campaign, ls.utm_source FROM links ls
                WHERE ls.domain_id = ?1 AND ls.utm_campaign IS NOT NULL
                  AND ls.utm_source IS NOT NULL)
              THEN r.source ELSE '(other)' END AS source,
         r.visits AS visits, r.conversions AS conversions
       FROM (SELECT CAST(json_extract(j.value, '$[0]') AS INTEGER) AS day,
                    CAST(json_extract(j.value, '$[1]') AS TEXT) AS campaign,
                    CAST(json_extract(j.value, '$[2]') AS TEXT) AS source,
                    CAST(json_extract(j.value, '$[3]') AS INTEGER) AS visits,
                    CAST(json_extract(j.value, '$[4]') AS INTEGER) AS conversions
             FROM json_each(?4) j) r
       WHERE r.day BETWEEN ?2 AND ?3
         AND r.campaign IN (SELECT lc.utm_campaign FROM links lc
                            WHERE lc.domain_id = ?1 AND lc.utm_campaign IS NOT NULL)`;

/** The count of rows that the write of a domain makes: the days deleted, then the new rows. */
const COUNT_SQL = `(SELECT COUNT(*) FROM fathom_daily fd
         WHERE fd.domain_id = ?1 AND fd.day BETWEEN ?2 AND ?3)
       + (SELECT COUNT(*) FROM (SELECT 1 FROM (${ROWS_SQL}) g
                                GROUP BY g.day, g.campaign, g.source))`;

/** The values of the write of one domain and a range of days. */
export interface FathomWrite {
  domainId: number;
  /** The first and the last day that are stored. Rows of these days are replaced. */
  from: number;
  to: number;
  /** JSON: a list of `[day, campaign, source, visits, conversions]`. */
  rowsJson: string;
  /** The new `fathom_state` (JSON). */
  stateJson: string;
  /**
   * The site and the event that the numbers were read for. The write changes nothing when the
   * domain has another site or event by then (Phase 4 review, K4).
   */
  siteId: string | null;
  event: string | null;
  /** Today (UTC), for the gate. */
  today: number;
  /** The rows that the run may still write. `Infinity` without a budget. */
  rowsLeft: number;
}

/**
 * True (SQL) while the domain `?1` still has the site `?{site}` and the event `?{event}`. The
 * owner can change them while a run reads from Fathom: numbers of the old site must never land
 * after the change deleted them, and the state of the old site must not come back (K4).
 */
function sameSiteSql(site: number, event: number): string {
  return `EXISTS (SELECT 1 FROM domains fd0 WHERE fd0.id = ?1
            AND fd0.fathom_site_id IS ?${site} AND fd0.fathom_event IS ?${event})`;
}

/**
 * The batch of one domain: the gate, the delete of the days that were read, the insert, and
 * the state. The delete, the insert, and the state change nothing when the domain has another
 * site or event than the one that was read (`sameSiteSql()`): the state statement then has 0
 * changes. The gate fails the batch (it tries to write `clicks_stopped = 2`, which the CHECK
 * of that column refuses) when the rows of the batch are more than `rowsLeft`, so nothing is
 * written then. The caller classifies a failure with `fathomCountStatement()`.
 */
export function fathomWriteStatements(db: D1Database, w: FathomWrite): D1PreparedStatement[] {
  const left = Number.isFinite(w.rowsLeft) ? Math.max(0, Math.floor(w.rowsLeft)) : -1;
  return [
    stmt(
      db,
      `INSERT INTO write_usage (day, clicks_stopped)
       SELECT ?5, 2
       WHERE ?6 >= 0 AND ${COUNT_SQL} + ?7 > ?6`,
      w.domainId,
      w.from,
      w.to,
      w.rowsJson,
      w.today,
      left,
      FATHOM_STATE_ROWS,
    ),
    stmt(
      db,
      `DELETE FROM fathom_daily WHERE domain_id = ?1 AND day BETWEEN ?2 AND ?3
         AND ${sameSiteSql(4, 5)}`,
      w.domainId,
      w.from,
      w.to,
      w.siteId,
      w.event,
    ),
    stmt(
      db,
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       SELECT ?1, f.day, f.campaign, f.source, SUM(f.visits), SUM(f.conversions)
       FROM (${ROWS_SQL}) f
       WHERE ${sameSiteSql(5, 6)}
       GROUP BY f.day, f.campaign, f.source`,
      w.domainId,
      w.from,
      w.to,
      w.rowsJson,
      w.siteId,
      w.event,
    ),
    fathomStateStatement(db, w.domainId, w.stateJson, w),
  ];
}

/** The rows that `fathomWriteStatements()` would write, the state included (`n`). */
export function fathomCountStatement(
  db: D1Database,
  w: Pick<FathomWrite, "domainId" | "from" | "to" | "rowsJson">,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT ${COUNT_SQL} + ?5 AS n`,
    w.domainId,
    w.from,
    w.to,
    w.rowsJson,
    FATHOM_STATE_ROWS,
  );
}

/**
 * Sets the `fathom_state` of a domain (JSON with only days, a time, and a fixed code), while
 * the domain still has the site and the event of `read` (K4). 0 changes when it does not.
 */
export function fathomStateStatement(
  db: D1Database,
  domainId: number,
  stateJson: string,
  read: Pick<FathomWrite, "siteId" | "event">,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO settings (domain_id, key, value)
     SELECT ?1, 'fathom_state', ?2 WHERE ${sameSiteSql(3, 4)}
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
    domainId,
    stateJson,
    read.siteId,
    read.event,
  );
}

/**
 * Deletes at most `limit` rows of `fathom_daily` older than `beforeDay`, the oldest first, for
 * every domain (Q129). Reads only the old rows: the primary key starts with the domain and
 * the day.
 */
export function pruneFathomStatement(
  db: D1Database,
  beforeDay: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `DELETE FROM fathom_daily
     WHERE domain_id IN (SELECT id FROM domains)
       AND (domain_id, day, campaign, source) IN (
         SELECT o.domain_id, o.day, o.campaign, o.source FROM fathom_daily o
         WHERE o.domain_id IN (SELECT id FROM domains) AND o.day < ?1
         ORDER BY o.day LIMIT CAST(?2 AS INTEGER))`,
    beforeDay,
    limit,
  );
}

/** The number of `fathom_daily` rows of a domain (`n`), for the budget of a new site. */
export function fathomRowCountStatement(db: D1Database, domainId: number): D1PreparedStatement {
  return stmt(db, "SELECT COUNT(*) AS n FROM fathom_daily WHERE domain_id = ?", domainId);
}

/**
 * Deletes the Fathom numbers of a domain and its `fathom_state` (a new site, Q121). The
 * caller puts them after the audit row, in one batch with the gate of the write budget.
 */
export function deleteFathomStatements(db: D1Database, domainId: number): D1PreparedStatement[] {
  return [
    stmt(db, "DELETE FROM fathom_daily WHERE domain_id = ?", domainId),
    stmt(db, "DELETE FROM settings WHERE domain_id = ? AND key = 'fathom_state'", domainId),
  ];
}

/**
 * The audit row of a new Fathom site of a domain (`fathom_site_changed`). The target is the
 * hostname, never the site ID or the token. It goes before the delete in the same batch.
 */
export function fathomSiteAuditStatement(
  db: D1Database,
  a: { userId: number | null; now: number; ua: string | null; hostname: string },
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
     VALUES (?, 'fathom_site_changed', ?, ?, ?)`,
    a.userId,
    a.now,
    a.ua,
    a.hostname.slice(0, 200),
  );
}

/** Deletes the `fathom_state` of a domain, so the next run reads its days again. */
export function resetFathomStateStatement(db: D1Database, domainId: number): D1PreparedStatement {
  return stmt(db, "DELETE FROM settings WHERE domain_id = ? AND key = 'fathom_state'", domainId);
}
