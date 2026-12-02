import { formatWallTime, parseDateTime, type TimeZone, type ZonedResult } from "../timezone.ts";

/**
 * One row of `yourls_url` to the values of a CLCK link (spec section 15). No database.
 *
 * | YOURLS      | CLCK                                                             |
 * |-------------|------------------------------------------------------------------|
 * | `keyword`   | `slug` (exact; lowercase when the domain is not case-sensitive)  |
 * | `url`       | `destination`, `http` and `https` only. `utm_*` values move to   |
 * |             | the UTM fields when the link stays the same (see below).         |
 * | `title`     | `title`, cut to 200 characters                                   |
 * | `timestamp` | `created_at` (two time zones, Q67)                               |
 * | `clicks`    | `imported_click_offset` = counter minus the imported log rows     |
 * | `ip`        | Not read                                                         |
 */

// The destination and the title moved to shared/importers/map.ts (Phase 5), with no change
// in behavior. They are named here too, so the YOURLS code and its tests keep their imports.
export {
  type DestinationReason,
  emptyUtm,
  type MappedDestination,
  mapDestination,
  mapTitle,
} from "../map.ts";

/** The YOURLS click counter, or null when it is not a whole number. */
export function parseCounter(value: string | null): number | null {
  const text = (value ?? "").trim();
  if (!/^\d{1,15}$/.test(text)) return null;
  return Number(text);
}

/** The offset that keeps the all-time clicks of YOURLS: the counter minus the imported log rows. */
export function clickOffset(counter: number, logRows: number): number {
  return Math.max(0, counter - logRows);
}

/** A time of the dump, read. */
export interface ReadTime {
  /** UTC milliseconds. */
  ms: number;
  /** The wall-clock time in the PHP time zone, as YOURLS wrote it. */
  asRead: string;
  /** The time is at a clock change, so it cannot be turned back with certainty. */
  uncertain: boolean;
}

function atClockChange(r: ZonedResult): boolean {
  return r.ambiguous || r.skipped;
}

/**
 * `yourls_log.click_time` (DATETIME). YOURLS writes the text of PHP `date()`, in the PHP
 * time zone (UTC unless a plugin changed it). MySQL stores a DATETIME as it is. So the
 * text is read in the PHP time zone. Null when it is not a real time.
 */
export function readClickTime(text: string | null, php: TimeZone): ReadTime | null {
  const wall = parseDateTime(text ?? "");
  if (!wall) return null;
  const r = php.toUtc(wall);
  return { ms: r.ms, asRead: formatWallTime(wall), uncertain: atClockChange(r) };
}

/**
 * `yourls_url.timestamp` (TIMESTAMP). MySQL read the PHP text as a time in its own session
 * zone (the MySQL time zone), and `mysqldump` writes it in the zone of `SET TIME_ZONE`
 * (`+00:00` by default). So the value is turned back into the MySQL time zone, and that
 * wall-clock time is read in the PHP time zone. A dump without `SET TIME_ZONE` has the text
 * as stored, which is read in the PHP time zone.
 *
 * `"mysql_time_zone"` when the dump needs the MySQL time zone and it is not set. Null when
 * the value is not a real time.
 */
export function readUrlTimestamp(
  text: string | null,
  dumpZone: TimeZone | null,
  mysql: TimeZone | null,
  php: TimeZone,
): ReadTime | "mysql_time_zone" | null {
  const wall = parseDateTime(text ?? "");
  if (!wall) return null;
  if (!dumpZone) {
    const r = php.toUtc(wall);
    return { ms: r.ms, asRead: formatWallTime(wall), uncertain: atClockChange(r) };
  }
  if (!mysql) return "mysql_time_zone";
  const stored = dumpZone.toUtc(wall).ms;
  const mysqlWall = mysql.wallTime(stored);
  const r = php.toUtc(mysqlWall);
  return {
    ms: r.ms,
    asRead: formatWallTime(mysqlWall),
    // In the hour that the MySQL clock repeats, or at the end of the hour that it skips
    // (MySQL moves a time of that hour there), or at a clock change of the PHP zone.
    uncertain:
      mysql.toUtc(mysqlWall).ambiguous || mysql.isForwardChange(stored) || atClockChange(r),
  };
}
