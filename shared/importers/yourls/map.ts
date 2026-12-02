import { buildDestination } from "../../build-url.ts";
import {
  checkDestination,
  DESTINATION_MAX,
  fitText,
  LinkRuleError,
  TITLE_MAX,
} from "../../link-rules.ts";
import { normalizeUtmValue, UTM_FIELDS, UTM_VALUE_MAX, type Utm } from "../../utm.ts";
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

export type DestinationReason = "empty" | "too_long" | "not_url" | "not_http" | "no_host";

export type MappedDestination =
  | { ok: true; destination: string; utm: Utm }
  | { ok: false; reason: DestinationReason; message: string };

const NO_UTM: Utm = {
  source: null,
  medium: null,
  campaign: null,
  term: null,
  content: null,
  extra: {},
};

export function emptyUtm(): Utm {
  return { ...NO_UTM, extra: {} };
}

/** The pairs of a query, as written. */
function rawPairs(search: string): { key: string; raw: string; value: string }[] {
  const text = search.startsWith("?") ? search.slice(1) : search;
  if (!text) return [];
  return text
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const eq = raw.indexOf("=");
      return eq === -1
        ? { key: raw, raw, value: "" }
        : { key: raw.slice(0, eq), raw, value: raw.slice(eq + 1) };
    });
}

/**
 * The UTM values of a destination move to the UTM fields only when the redirect then sends
 * the visitor to exactly the same URL: each of the five `utm_*` names once, a value that is
 * already lowercase, trimmed, and at most 200 characters, written the way CLCK writes it,
 * and in the place where CLCK adds it (at the end, in the order source, medium, campaign,
 * term, content). Else every pair stays in the destination, so the link does not change.
 */
function moveUtm(href: string): { destination: string; utm: Utm } {
  const url = new URL(href);
  const pairs = rawPairs(url.search);
  const utm = emptyUtm();
  const moved = new Set<string>();
  for (const field of UTM_FIELDS) {
    const name = `utm_${field}`;
    const found = pairs.filter((p) => p.key === name);
    if (found.length !== 1) continue;
    const raw = (found[0] as { value: string }).value;
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      continue;
    }
    if (normalizeUtmValue(value) !== value || value.length > UTM_VALUE_MAX) continue;
    if (encodeURIComponent(value) !== raw) continue;
    utm[field] = value;
    moved.add(name);
  }
  if (moved.size === 0) return { destination: href, utm };
  const rest = pairs.filter((p) => !moved.has(p.key)).map((p) => p.raw);
  url.search = rest.length > 0 ? `?${rest.join("&")}` : "";
  const destination = url.href;
  if (buildDestination(destination, "drop", utm, "") !== href) {
    return { destination: href, utm: emptyUtm() };
  }
  return { destination, utm };
}

/** The destination of a YOURLS `url`, with the checks of shared/link-rules.ts. */
export function mapDestination(url: string | null): MappedDestination {
  const text = (url ?? "").trim();
  if (text === "") return { ok: false, reason: "empty", message: "The URL is empty." };
  let href: string;
  try {
    href = checkDestination(text);
  } catch (e) {
    if (!(e instanceof LinkRuleError)) throw e;
    let reason: DestinationReason = "not_url";
    if (text.length > DESTINATION_MAX) reason = "too_long";
    else {
      try {
        const parsed = new URL(text);
        reason =
          parsed.protocol === "http:" || parsed.protocol === "https:" ? "no_host" : "not_http";
      } catch {
        reason = "not_url";
      }
    }
    return { ok: false, reason, message: e.message };
  }
  return { ok: true, ...moveUtm(href) };
}

/** The title, trimmed and cut to 200 characters. `shortened` when it was longer. */
export function mapTitle(title: string | null): { title: string | null; shortened: boolean } {
  const text = (title ?? "").trim();
  if (text === "") return { title: null, shortened: false };
  const fitted = fitText(text, TITLE_MAX).trim();
  return { title: fitted || null, shortened: fitted.length < text.length };
}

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
