import type { ClickLimits } from "../budget";
import { stmt } from "./query";
import type { Device } from "./types";

/** A click to write. No IP address and no user agent. */
export interface NewClick {
  domainId: number;
  /** The UTC day of `ts` (shared/day.ts). */
  day: number;
  linkId: number;
  /** A random 53-bit number. */
  id: number;
  ts: number;
  referrer: string | null;
  referrerHost: string | null;
  country: string | null;
  device: Device | null;
  browser: string | null;
  os: string | null;
  isBot: boolean;
  /** The first 8 bytes of the uniques hash, or null. */
  visitorHash: Uint8Array | null;
}

/**
 * The click insert. It writes no row when today's clicks are stopped (src/budget.ts): the
 * click limit and the write budget are inside the statement, so the check and the write
 * are one step. `meta.changes` is 0 then. One written row: the table has no other index.
 * With `limits.off` (a budget with no room for a click) it never writes, also on a day that
 * has no `write_usage` row yet.
 */
export function insertClick(db: D1Database, c: NewClick, limits: ClickLimits): D1PreparedStatement {
  return stmt(
    db,
    `INSERT OR IGNORE INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host,
       country, device, browser, os, is_bot, visitor_hash)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
     WHERE ?17 = 0 AND NOT EXISTS (
       SELECT 1 FROM write_usage
       WHERE day = ?2
         AND ((?14 > 0 AND click_rows >= ?14)
           OR (?15 > 0 AND click_rows + import_rows + cron_rows + api_rows >= ?15 - ?16))
     )`,
    c.domainId,
    c.day,
    c.linkId,
    c.id,
    c.ts,
    c.referrer,
    c.referrerHost,
    c.country,
    c.device,
    c.browser,
    c.os,
    c.isBot ? 1 : 0,
    c.visitorHash,
    limits.maxClicks,
    limits.budget,
    limits.reserve,
    limits.off ? 1 : 0,
  );
}
