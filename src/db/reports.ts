import { stmt } from "./query";

/*
 * The read statements of the reports (src/reports/service.ts, docs/plan-phase-2.md,
 * Task 5). They only read.
 *
 * Where a number comes from:
 * - Live clicks of a day up to the domain's `rollup_day` come from the daily tables. Live
 *   clicks of a later day (today, and yesterday before the daily job) come from the raw
 *   clicks. So a number is the same before and after the rollup of its day. A domain with
 *   no `rollup_day` reads it as -1: every day comes from the raw clicks.
 * - Imported clicks are only in the `imported` columns of the daily tables, for any day.
 *   The raw clicks never have them.
 * - The `rollup_day` is read inside each statement, and the statements of one report run
 *   in one `db.batch()` (one transaction), so a rollup cannot land between two of them.
 *
 * The primary key of `clicks` is (domain_id, day, link_id, id). A statement that reads the
 * raw clicks of one link goes over the days with a small recursive list, so each day is one
 * seek, not a read of every click of the domain on that day.
 *
 * D1 binds a JavaScript number as REAL. Comparisons do not care. Arithmetic on a bound
 * number is cast to INTEGER first.
 */

/** The `rollup_day` of the domain `?1`, or -1. */
const ROLLUP = `COALESCE((SELECT CAST(r.value AS INTEGER) FROM settings r
    WHERE r.domain_id = ?1 AND r.key = 'rollup_day'), -1)`;

/**
 * The days from `lo` to `hi` that are after `rollup_day`, as a recursive list `days (day)`.
 * `lo` and `hi` are SQL expressions.
 */
function rawDays(lo: string, hi: string): string {
  return `days (day) AS (
      SELECT CAST(MAX(${lo}, ${ROLLUP} + 1) AS INTEGER)
      WHERE MAX(${lo}, ${ROLLUP} + 1) <= ${hi}
      UNION ALL
      SELECT day + 1 FROM days WHERE day + 1 <= ${hi}
    )`;
}

/** A row of a daily series. The live numbers are 0 for days after `rollup_day`. */
export interface DailyRow {
  day: number;
  clicks: number;
  uniques: number;
  bots: number;
  imported: number;
  imported_bots: number;
}

/** A row of the raw clicks of one day. */
export interface RawDayRow {
  day: number;
  clicks: number;
  uniques: number;
  bots: number;
}

/** The rows of `daily_domain_stats` from `?2` to `?3`. */
export function domainDailyRows(
  db: D1Database,
  domainId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.day,
       CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END AS clicks,
       CASE WHEN s.day <= ${ROLLUP} THEN s.uniques ELSE 0 END AS uniques,
       CASE WHEN s.day <= ${ROLLUP} THEN s.bots ELSE 0 END AS bots,
       s.imported, s.imported_bots
     FROM daily_domain_stats s
     WHERE s.domain_id = ?1 AND s.day BETWEEN ?2 AND ?3`,
    domainId,
    from,
    to,
  );
}

/**
 * The raw clicks of the domain on each day from `?2` to `?3` that is after `rollup_day`.
 * Uniques are counted for each link and day and then added up, as the rollup does.
 */
export function domainRawRows(
  db: D1Database,
  domainId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT g.day, SUM(g.clicks) AS clicks, SUM(g.uniques) AS uniques, SUM(g.bots) AS bots
     FROM (
       SELECT c.day, c.link_id, SUM(c.is_bot = 0) AS clicks,
         COUNT(DISTINCT c.visitor_hash) AS uniques, SUM(c.is_bot) AS bots
       FROM clicks c
       WHERE c.domain_id = ?1 AND c.day >= MAX(?2, ${ROLLUP} + 1) AND c.day <= ?3
       GROUP BY c.day, c.link_id
     ) g
     GROUP BY g.day`,
    domainId,
    from,
    to,
  );
}

/** The rows of `daily_link_stats` of one link from `?3` to `?4`. */
export function linkDailyRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.day,
       CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END AS clicks,
       CASE WHEN s.day <= ${ROLLUP} THEN s.uniques ELSE 0 END AS uniques,
       CASE WHEN s.day <= ${ROLLUP} THEN s.bots ELSE 0 END AS bots,
       s.imported, s.imported_bots
     FROM daily_link_stats s
     WHERE s.domain_id = ?1 AND s.link_id = ?2 AND s.day BETWEEN ?3 AND ?4`,
    domainId,
    linkId,
    from,
    to,
  );
}

/** The raw clicks of one link on each day from `?3` to `?4` that is after `rollup_day`. */
export function linkRawRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays("?3", "?4")}
     SELECT c.day, SUM(c.is_bot = 0) AS clicks, COUNT(DISTINCT c.visitor_hash) AS uniques,
       SUM(c.is_bot) AS bots
     FROM days d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = ?2
     GROUP BY c.day`,
    domainId,
    linkId,
    from,
    to,
  );
}

/*
 * The numbers of a destination group (docs/plan-phase-3.md, Task 5, Q93): each link of the
 * group of the link `?2`, with its own clicks. The group is read inside each statement from
 * the link row, and only links of the domain `?1` that are not deleted are in it. The links
 * of a group are found by the index `links_group_channel`.
 */
/**
 * `FROM … WHERE …` of the links of the group of the link `?2` (as `l`), with more joins
 * after them. Each join string has its own `domain_id` condition.
 */
function groupFrom(joins: string): string {
  return `FROM links m
     CROSS JOIN links l
       ON l.domain_id = ?1 AND l.group_id = m.group_id AND l.deleted_at IS NULL
     ${joins}
     WHERE m.domain_id = ?1 AND m.id = ?2`;
}

const JOIN_CHANNEL = "LEFT JOIN channels c ON c.domain_id = ?1 AND c.key = l.channel";
const JOIN_DAILY = `CROSS JOIN daily_link_stats s
       ON s.domain_id = ?1 AND s.link_id = l.id AND s.day BETWEEN ?3 AND ?4`;
const JOIN_RAW_DAYS = `CROSS JOIN days d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = l.id`;
const JOIN_RAW_HOURS = `CROSS JOIN json_each(?5) d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.value AND c.link_id = l.id
       AND c.ts >= ?3 AND c.ts < ?4`;

/** Live clicks without bots of a day (the funnel of a group's main link, Q120). */
export interface DayClicksRow {
  day: number;
  clicks: number;
}

/**
 * The live clicks without bots of all links of the group of the link `?2`, for each day of
 * `daily_link_stats` from `?3` to `?4` up to `rollup_day` (the Fathom funnel of a main link).
 */
export function groupDayDailyRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.day, SUM(CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END) AS clicks
     ${groupFrom(JOIN_DAILY)}
     GROUP BY s.day`,
    domainId,
    linkId,
    from,
    to,
  );
}

/**
 * The raw clicks without bots of all links of the group of the link `?2`, for each day from
 * `?3` to `?4` that is after `rollup_day`. Each day and link is one seek.
 */
export function groupDayRawRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays("?3", "?4")}
     SELECT c.day, SUM(c.is_bot = 0) AS clicks
     ${groupFrom(JOIN_RAW_DAYS)}
     GROUP BY c.day`,
    domainId,
    linkId,
    from,
    to,
  );
}

/** A link of a group, with the name of its channel (null when the channel was deleted). */
export interface GroupLinkRow {
  group_id: number;
  id: number;
  slug: string;
  channel: string | null;
  channel_name: string | null;
  utm_source: string | null;
  utm_medium: string | null;
}

/** The links of the group of a link, the main link first, then by channel key. */
export function groupLinkRows(
  db: D1Database,
  domainId: number,
  linkId: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.group_id, l.id, l.slug, l.channel, c.name AS channel_name, l.utm_source,
       l.utm_medium
     ${groupFrom(JOIN_CHANNEL)}
     ORDER BY ifnull(l.channel, ''), l.id`,
    domainId,
    linkId,
  );
}

/**
 * The channel keys of the deleted channel links of the group of the link `?2`, in key
 * order. The server never makes a deleted channel link again (Q76), so "Add channel" does
 * not offer these channels.
 */
export function groupDeletedChannels(
  db: D1Database,
  domainId: number,
  linkId: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.channel FROM links m
     CROSS JOIN links l
       ON l.domain_id = ?1 AND l.group_id = m.group_id AND l.channel IS NOT NULL
         AND l.deleted_at IS NOT NULL
     WHERE m.domain_id = ?1 AND m.id = ?2
     ORDER BY l.channel`,
    domainId,
    linkId,
  );
}

/** Clicks and bot clicks of one link of a group. */
export interface GroupClicksRow {
  link_id: number;
  clicks: number;
  bots: number;
}

/** For each link of the group of a link: its live clicks in `daily_link_stats`, `?3` to `?4`. */
export function groupDailyRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.link_id,
       SUM(CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END) AS clicks,
       SUM(CASE WHEN s.day <= ${ROLLUP} THEN s.bots ELSE 0 END) AS bots
     ${groupFrom(JOIN_DAILY)}
     GROUP BY s.link_id`,
    domainId,
    linkId,
    from,
    to,
  );
}

/**
 * For each link of the group of a link: its raw clicks on the days from `?3` to `?4` that
 * are after `rollup_day`. Each day and link is one seek.
 */
export function groupRawRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays("?3", "?4")}
     SELECT c.link_id, SUM(c.is_bot = 0) AS clicks, SUM(c.is_bot) AS bots
     ${groupFrom(JOIN_RAW_DAYS)}
     GROUP BY c.link_id`,
    domainId,
    linkId,
    from,
    to,
  );
}

/**
 * For each link of the group of a link: its raw clicks from `start` to `end` (`range=24h`).
 * The hours touch at most three UTC days, given in `days`.
 */
export function groupHourRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  start: number,
  end: number,
  days: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT c.link_id, SUM(c.is_bot = 0) AS clicks, SUM(c.is_bot) AS bots
     ${groupFrom(JOIN_RAW_HOURS)}
     GROUP BY c.link_id`,
    domainId,
    linkId,
    start,
    end,
    JSON.stringify(days),
  );
}

/** A breakdown row: one value of one dimension. */
export interface DimRow {
  dim: string;
  value: string;
  clicks: number;
  imported: number;
}

/**
 * The breakdowns of one link from `daily_dim_stats`, `?3` to `?4`, summed over the days. With
 * the `variant` rows (Phase 4): the clicks of each targeting rule and A/B variant.
 */
export function linkDailyDims(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.dim, s.value,
       SUM(CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END) AS clicks,
       SUM(s.imported) AS imported
     FROM daily_dim_stats s
     WHERE s.domain_id = ?1 AND s.link_id = ?2 AND s.day BETWEEN ?3 AND ?4
     GROUP BY s.dim, s.value`,
    domainId,
    linkId,
    from,
    to,
  );
}

/**
 * The five breakdowns of one link from the raw clicks of the days after `rollup_day`,
 * `?3` to `?4`, in one statement. Bot clicks are not counted, as in `daily_dim_stats`. A
 * click with no value counts as ''. Referrer hosts follow the rule of the rollup (Q69):
 * for each day, the `?5` hosts with the most clicks, and `?6` for the others. So the
 * numbers do not change when the day is rolled up. (D1 allows at most 5 terms in a compound
 * SELECT, so the variants have their own statement: `linkRawVariants()`.)
 */
export function linkRawDims(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
  topHosts: number,
  otherHosts: string,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays("?3", "?4")},
     raw AS (
       SELECT c.day, c.referrer_host, c.country, c.device, c.browser, c.os
       FROM days d
       CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = ?2
       WHERE c.is_bot = 0
     )
     SELECT 'referrer_host' AS dim, h.value, SUM(h.n) AS clicks, 0 AS imported
     FROM (
       SELECT g.n,
         CASE WHEN g.host = '' OR ROW_NUMBER() OVER (
                PARTITION BY g.day, g.host = '' ORDER BY g.n DESC, g.host) <= ?5
              THEN g.host ELSE ?6 END AS value
       FROM (SELECT day, COALESCE(referrer_host, '') AS host, COUNT(*) AS n
             FROM raw GROUP BY day, COALESCE(referrer_host, '')) g
     ) h
     GROUP BY h.value
     UNION ALL
     SELECT 'country', COALESCE(country, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(country, '')
     UNION ALL
     SELECT 'device', COALESCE(device, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(device, '')
     UNION ALL
     SELECT 'browser', COALESCE(browser, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(browser, '')
     UNION ALL
     SELECT 'os', COALESCE(os, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(os, '')`,
    domainId,
    linkId,
    from,
    to,
    topHosts,
    otherHosts,
  );
}

/** A row of an hourly series. `hour` is the hour after `?3`, from 0. */
export interface HourRow {
  hour: number;
  clicks: number;
  bots: number;
}

/**
 * The raw clicks of one link in each hour from `start` to `end` (`range=24h`, Q53). The
 * hours touch at most three UTC days, given in `days`, so each day is one seek.
 */
export function linkHourRows(
  db: D1Database,
  domainId: number,
  linkId: number,
  start: number,
  end: number,
  days: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT CAST((c.ts - CAST(?3 AS INTEGER)) / 3600000 AS INTEGER) AS hour,
       SUM(c.is_bot = 0) AS clicks, SUM(c.is_bot) AS bots
     FROM json_each(?5) d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.value AND c.link_id = ?2
     WHERE c.ts >= ?3 AND c.ts < ?4
     GROUP BY 1`,
    domainId,
    linkId,
    start,
    end,
    JSON.stringify(days),
  );
}

/**
 * The five breakdowns of one link from its raw clicks from `start` to `end` (`range=24h`).
 * Bot clicks are not counted. Referrer hosts: the `?6` hosts with the most clicks in these
 * hours, and `?7` for the others. The variants have their own statement:
 * `linkHourVariants()`.
 */
export function linkHourDims(
  db: D1Database,
  domainId: number,
  linkId: number,
  start: number,
  end: number,
  days: number[],
  topHosts: number,
  otherHosts: string,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH raw AS (
       SELECT c.referrer_host, c.country, c.device, c.browser, c.os
       FROM json_each(?5) d
       CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.value AND c.link_id = ?2
       WHERE c.ts >= ?3 AND c.ts < ?4 AND c.is_bot = 0
     )
     SELECT 'referrer_host' AS dim, h.value, SUM(h.n) AS clicks, 0 AS imported
     FROM (
       SELECT g.n,
         CASE WHEN g.host = '' OR ROW_NUMBER() OVER (
                PARTITION BY g.host = '' ORDER BY g.n DESC, g.host) <= ?6
              THEN g.host ELSE ?7 END AS value
       FROM (SELECT COALESCE(referrer_host, '') AS host, COUNT(*) AS n
             FROM raw GROUP BY COALESCE(referrer_host, '')) g
     ) h
     GROUP BY h.value
     UNION ALL
     SELECT 'country', COALESCE(country, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(country, '')
     UNION ALL
     SELECT 'device', COALESCE(device, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(device, '')
     UNION ALL
     SELECT 'browser', COALESCE(browser, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(browser, '')
     UNION ALL
     SELECT 'os', COALESCE(os, ''), COUNT(*), 0 FROM raw GROUP BY COALESCE(os, '')`,
    domainId,
    linkId,
    start,
    end,
    JSON.stringify(days),
    topHosts,
    otherHosts,
  );
}

/**
 * The `variant` rows of one link from the raw clicks of the days after `rollup_day`, `?3` to
 * `?4` (Phase 4): the clicks of each targeting rule (`r:<id>`) and A/B variant (`s:<id>`), as
 * the rollup writes them. Bot clicks and clicks without a variant are not counted. Each day is
 * one seek. With `linkDailyDims()`, which has the rows of the days up to `rollup_day`.
 */
export function linkRawVariants(
  db: D1Database,
  domainId: number,
  linkId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays("?3", "?4")}
     SELECT 'variant' AS dim, c.variant AS value, COUNT(*) AS clicks, 0 AS imported
     FROM days d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = ?2
     WHERE c.is_bot = 0 AND c.variant IS NOT NULL
     GROUP BY c.variant`,
    domainId,
    linkId,
    from,
    to,
  );
}

/** The `variant` rows of one link from its raw clicks from `start` to `end` (`range=24h`). */
export function linkHourVariants(
  db: D1Database,
  domainId: number,
  linkId: number,
  start: number,
  end: number,
  days: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT 'variant' AS dim, c.variant AS value, COUNT(*) AS clicks, 0 AS imported
     FROM json_each(?5) d
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.value AND c.link_id = ?2
     WHERE c.ts >= ?3 AND c.ts < ?4 AND c.is_bot = 0 AND c.variant IS NOT NULL
     GROUP BY c.variant`,
    domainId,
    linkId,
    start,
    end,
    JSON.stringify(days),
  );
}

/** The all-time totals of links up to `rollup_day` (`link_totals`), and the YOURLS offset. */
export interface LinkTotalRow {
  link_id: number;
  /** `links.imported_click_offset` plus `clicks` and `imported` of `link_totals`. */
  clicks: number;
}

/**
 * For the links `?2` (a JSON array of IDs) of the domain: the all-time clicks without bots
 * up to `rollup_day`, with the imported clicks and the YOURLS offset (Q51). A link with no
 * `link_totals` row has its offset only. Links of another domain are not found.
 */
export function linkTotalRows(
  db: D1Database,
  domainId: number,
  ids: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.id AS link_id,
       l.imported_click_offset + COALESCE(t.clicks, 0) + COALESCE(t.imported, 0) AS clicks
     FROM json_each(?2) j
     CROSS JOIN links l ON l.id = j.value AND l.domain_id = ?1
     LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id`,
    domainId,
    JSON.stringify(ids),
  );
}

/** The all-time numbers of one link, for link analytics (`linkAllTimeRow`). */
export interface LinkAllTimeRow {
  /** Live clicks without bots up to `rollup_day` (`link_totals.clicks`). */
  clicks: number;
  /** Imported clicks of the YOURLS click log (`link_totals.imported`). */
  imported: number;
  /** Raw clicks without bots after `rollup_day` on the days that are not `?3` to `?4`. */
  raw: number;
}

/**
 * The all-time numbers of the link `?2` (docs/plan-phase-5.md, Task 12): its `link_totals`
 * row, one row read by its key, and its raw clicks without bots after `rollup_day` on the
 * days that are not from `?3` to `?4`. The link report reads the raw clicks of those days
 * already (`linkRawRows`), so no raw click is read two times, and a report that reaches
 * today reads no raw click here. A link with no `link_totals` row has 0.
 */
export function linkAllTimeRow(
  db: D1Database,
  domainId: number,
  linkId: number,
  coveredFrom: number,
  coveredTo: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays(
      "(SELECT MIN(f.day) FROM clicks f WHERE f.domain_id = ?1)",
      "(SELECT MAX(f.day) FROM clicks f WHERE f.domain_id = ?1)",
    )}
     SELECT COALESCE(t.clicks, 0) AS clicks, COALESCE(t.imported, 0) AS imported,
       (SELECT COUNT(*) FROM days d
        CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = ?2
        WHERE (d.day < ?3 OR d.day > ?4) AND c.is_bot = 0) AS raw
     FROM (SELECT 1) o
     LEFT JOIN link_totals t ON t.domain_id = ?1 AND t.link_id = ?2`,
    domainId,
    linkId,
    coveredFrom,
    coveredTo,
  );
}

/** Live clicks without bots of one link on one raw day. */
export interface LinkRawDayRow {
  link_id: number;
  day: number;
  clicks: number;
}

/**
 * For the links `?2` (a JSON array of IDs): their raw clicks without bots on each day after
 * `rollup_day`, up to the newest raw click of the domain. With `linkTotalRows`, this gives
 * the all-time clicks. Each day and link is one seek.
 */
export function linkRawDayRows(
  db: D1Database,
  domainId: number,
  ids: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `WITH RECURSIVE ${rawDays(
      "(SELECT MIN(f.day) FROM clicks f WHERE f.domain_id = ?1)",
      "(SELECT MAX(f.day) FROM clicks f WHERE f.domain_id = ?1)",
    )}
     SELECT c.link_id, c.day, SUM(c.is_bot = 0) AS clicks
     FROM days d
     CROSS JOIN json_each(?2) j
     CROSS JOIN clicks c ON c.domain_id = ?1 AND c.day = d.day AND c.link_id = j.value
     GROUP BY c.link_id, c.day`,
    domainId,
    JSON.stringify(ids),
  );
}

/**
 * For the links `?2`: the rows of `daily_link_stats` from `?3` to `?4` (the series of the
 * links list). One range read for each link.
 */
export function linksDailyRows(
  db: D1Database,
  domainId: number,
  ids: number[],
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.link_id, s.day,
       CASE WHEN s.day <= ${ROLLUP} THEN s.clicks ELSE 0 END AS clicks,
       s.imported
     FROM json_each(?2) j
     CROSS JOIN daily_link_stats s ON s.domain_id = ?1 AND s.link_id = j.value
       AND s.day BETWEEN ?3 AND ?4`,
    domainId,
    JSON.stringify(ids),
    from,
    to,
  );
}

/** The all-time clicks of every link of a domain that is not deleted, for YOURLS. */
const ALL_TIME = `l.imported_click_offset + COALESCE(t.clicks, 0) + COALESCE(t.imported, 0)
    + COALESCE(r.n, 0)`;

/**
 * The links of the domain that are not deleted, each with its all-time clicks without bots
 * (Q51): `link_totals` (about two rows read for each link) and the raw clicks after
 * `rollup_day`. No raw click of a day up to `rollup_day` is read.
 */
const LINKS_WITH_CLICKS = `raw AS (
      SELECT c.link_id, SUM(c.is_bot = 0) AS n
      FROM clicks c
      WHERE c.domain_id = ?1 AND c.day > ${ROLLUP}
      GROUP BY c.link_id
    )`;
const LINKS_WITH_CLICKS_FROM = `FROM links l
    LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id
    LEFT JOIN raw r ON r.link_id = l.id
    WHERE l.domain_id = ?1 AND l.deleted_at IS NULL`;

/** YOURLS `db-stats`: links that are not deleted, and the sum of their all-time clicks. */
export function domainLinkTotals(db: D1Database, domainId: number): D1PreparedStatement {
  return stmt(
    db,
    `WITH ${LINKS_WITH_CLICKS}
     SELECT COUNT(*) AS total_links, COALESCE(SUM(${ALL_TIME}), 0) AS total_clicks
     ${LINKS_WITH_CLICKS_FROM}`,
    domainId,
  );
}

export type StatsFilter = "top" | "bottom" | "last" | "random";

const STATS_ORDER: Record<StatsFilter, string> = {
  top: "clicks DESC, l.id ASC",
  bottom: "clicks ASC, l.id ASC",
  last: "l.created_at DESC, l.id DESC",
  random: "RANDOM()",
};

export interface StatsLinkRow {
  slug: string;
  destination: string;
  title: string | null;
  created_at: number;
  clicks: number;
}

/** YOURLS `stats`: a page of the links that are not deleted, in the order of the filter. */
export function statsLinks(
  db: D1Database,
  domainId: number,
  filter: StatsFilter,
  limit: number,
  start: number,
): D1PreparedStatement {
  return stmt(
    db,
    `WITH ${LINKS_WITH_CLICKS}
     SELECT l.slug, l.destination, l.title, l.created_at, ${ALL_TIME} AS clicks
     ${LINKS_WITH_CLICKS_FROM}
     ORDER BY ${STATS_ORDER[filter]}
     LIMIT ?2 OFFSET ?3`,
    domainId,
    limit,
    start,
  );
}

/** A destination that a link had before a change at `changed_at`. Newest first. */
export interface HistoryRow {
  destination: string;
  source: string;
  changed_at: number;
}

export function destinationHistory(
  db: D1Database,
  domainId: number,
  linkId: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT destination, source, changed_at FROM destination_history
     WHERE domain_id = ?1 AND link_id = ?2
     ORDER BY changed_at DESC, id DESC LIMIT ?3`,
    domainId,
    linkId,
    limit,
  );
}

/** Today's row of `write_usage` (not a domain table: one row for the install and day). */
export function usageToday(db: D1Database, day: number): D1PreparedStatement {
  return stmt(db, "SELECT clicks_stopped FROM write_usage WHERE day = ?1", day);
}

/**
 * The install settings of the daily job and the checks run (`domain_id` 0), and the domain's
 * `rollup_day`.
 */
export function jobSettings(db: D1Database, domainId: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT domain_id, key, value FROM settings
     WHERE (domain_id = 0 AND key IN ('cron_status', 'storage_warning', 'checks_status'))
        OR (domain_id = ?1 AND key = 'rollup_day')`,
    domainId,
  );
}

/*
 * Fathom numbers (docs/plan-phase-4.md, section 3, "Fathom", "The reports", Q120). The primary
 * key of `fathom_daily` starts with the domain and the day, so a report reads only the rows of
 * its days (measured: 120 rows for 30 days of a domain with 4 campaigns).
 */

/** The `fathom_state` of the domain `?1` (JSON), or no row. */
export function fathomStateRow(db: D1Database, domainId: number): D1PreparedStatement {
  return stmt(
    db,
    "SELECT value FROM settings WHERE domain_id = ?1 AND key = 'fathom_state'",
    domainId,
  );
}

/** A row of `fathom_daily` of one campaign: a day and a source. */
export interface FathomCampaignRow {
  day: number;
  source: string;
  visits: number;
  conversions: number;
}

/** The rows of one campaign of the domain `?1` from `?2` to `?3`, each day and source. */
export function fathomCampaignRows(
  db: D1Database,
  domainId: number,
  campaign: string,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT f.day, f.source, f.visits, f.conversions FROM fathom_daily f
     WHERE f.domain_id = ?1 AND f.day BETWEEN ?2 AND ?3 AND f.campaign = ?4`,
    domainId,
    from,
    to,
    campaign,
  );
}

/** Fathom numbers of a day of the domain, every stored campaign and source. */
export interface FathomDayRow {
  day: number;
  visits: number;
  conversions: number;
}

/** The Fathom numbers of the domain `?1` for each day from `?2` to `?3`. */
export function fathomDomainDays(
  db: D1Database,
  domainId: number,
  from: number,
  to: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT f.day, SUM(f.visits) AS visits, SUM(f.conversions) AS conversions
     FROM fathom_daily f
     WHERE f.domain_id = ?1 AND f.day BETWEEN ?2 AND ?3
     GROUP BY f.day`,
    domainId,
    from,
    to,
  );
}

/** The `fathom_state` of every domain (the owner's list of domains). */
export function fathomStates(db: D1Database): D1PreparedStatement {
  return stmt(
    db,
    `SELECT s.domain_id, s.value FROM settings s
     WHERE s.domain_id IN (SELECT id FROM domains) AND s.key = 'fathom_state'`,
  );
}
