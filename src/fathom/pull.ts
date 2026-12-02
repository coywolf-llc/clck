import { parseDay } from "../../shared/day";
import { FATHOM_ROWS_MAX } from "./client";

/**
 * The rows of one domain and a range of days, from the answers of the Fathom API
 * (docs/plan-phase-4.md, section 3, "Fathom", Q119, Q120). Pure code: no database, no request.
 *
 * - An answer is a list of objects with a day, `utm_campaign`, `utm_source`, and a number as
 *   text. Fathom's docs show no answer with `date_grouping=day`: the day is read from `date` or
 *   `timestamp`, from the first 10 characters (`YYYY-MM-DD`). An answer that has a row without
 *   a day, or with a number that is not a whole number, is not used (`null`).
 * - Campaign and source are text that any visitor can make (any `utm_campaign` in an
 *   address). They are trimmed, made lowercase, and cut to 100 characters before anything
 *   else. A row without a campaign is left out: no link can match it.
 * - A cut answer (`FATHOM_ROWS_MAX` rows, the newest day first) has an oldest day that is not
 *   complete. That day is not stored: the stored range starts the day after it, and a later
 *   call reads the rest. When a cut answer has one day only, that day is stored and the result
 *   is `capped` (Fathom has no pages for this endpoint).
 * - The visits and the conversions are joined by day, campaign, and source. The database
 *   statement (src/db/fathom.ts) then keeps only the campaigns and sources that links of the
 *   domain use, and puts every other source of a campaign into one `(other)` row.
 */

/** The most characters of a stored campaign or source. */
export const FATHOM_TEXT_MAX = 100;

/** A campaign or a source as it is matched and stored: trimmed, lowercase, at most 100 characters. */
export function fathomText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim().toLowerCase();
  // Cut by code points, so a character outside the BMP is never cut in half.
  return text.length > FATHOM_TEXT_MAX ? [...text].slice(0, FATHOM_TEXT_MAX).join("") : text;
}

/** A whole number of an answer (Fathom sends numbers as text), 0 for none, or null. */
function countOf(value: unknown): number | null {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d{1,15}$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * The UTC day of a row: `date` or `timestamp`, `YYYY-MM-DD` and anything after it. An answer
 * has a few distinct days, so each text is parsed one time (`seen`): this is most of the CPU
 * time of reading an answer otherwise.
 */
function dayOfRow(row: Record<string, unknown>, seen: Map<string, number | null>): number | null {
  const raw = typeof row.date === "string" ? row.date : row.timestamp;
  if (typeof raw !== "string") return null;
  const text = raw.slice(0, 10);
  let day = seen.get(text);
  if (day === undefined) {
    day = parseDay(text);
    seen.set(text, day);
  }
  return day;
}

/** One row of an answer, read. */
export interface AnswerRow {
  day: number;
  campaign: string;
  source: string;
  count: number;
}

/** An answer, read. */
export interface ReadAnswer {
  /** The rows of the range with a campaign. */
  rows: AnswerRow[];
  /** The answer has `FATHOM_ROWS_MAX` rows, so it may be cut. */
  cut: boolean;
  /** The oldest and the newest day of all rows of the answer, or null without rows. */
  oldest: number | null;
  newest: number | null;
}

/**
 * Reads an aggregation answer for the days `from` to `to`. `field` is the number of the answer
 * (`visits` or `conversions`). Null when the answer is not a list of such rows.
 */
export function readAggregation(
  data: unknown,
  field: "visits" | "conversions",
  from: number,
  to: number,
): ReadAnswer | null {
  if (!Array.isArray(data)) return null;
  const rows: AnswerRow[] = [];
  const seen = new Map<string, number | null>();
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const item of data) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    const day = dayOfRow(row, seen);
    const count = countOf(row[field]);
    if (day === null || count === null) return null;
    oldest = oldest === null ? day : Math.min(oldest, day);
    newest = newest === null ? day : Math.max(newest, day);
    if (day < from || day > to) continue;
    const campaign = fathomText(row.utm_campaign);
    if (campaign === "") continue;
    rows.push({ day, campaign, source: fathomText(row.utm_source), count });
  }
  return { rows, cut: data.length >= FATHOM_ROWS_MAX, oldest, newest };
}

/**
 * The first day of a range that an answer has complete: `from` for an answer that is not cut;
 * the day after the oldest day of a cut answer; or, for a cut answer of one day only, that day
 * (`capped`: stored, though it may miss rows).
 */
export function completeFrom(answer: ReadAnswer, from: number): { from: number; capped: boolean } {
  if (!answer.cut || answer.oldest === null || answer.newest === null) {
    return { from, capped: false };
  }
  if (answer.oldest === answer.newest) return { from: Math.max(from, answer.oldest), capped: true };
  return { from: Math.max(from, answer.oldest + 1), capped: false };
}

/** One row to store: day, campaign, source, visits, conversions. */
export type PullRow = [number, string, string, number, number];

/** The rows of a range to store, and the range they cover. */
export interface PullRows {
  /** The first day that is stored. The range is `from` to the `to` of the call. */
  from: number;
  /** A cut answer of one day was stored as it is. */
  capped: boolean;
  rows: PullRow[];
}

/**
 * Joins the visits and the conversions of the days `from` to `to` by day, campaign, and
 * source, and keeps only the days that both answers have complete. `conversions` is null when
 * the domain has no conversion event, or when its call failed.
 */
export function joinRows(
  visits: ReadAnswer,
  conversions: ReadAnswer | null,
  from: number,
): PullRows {
  const v = completeFrom(visits, from);
  const c = conversions ? completeFrom(conversions, from) : { from, capped: false };
  const start = Math.max(v.from, c.from);
  const joined = new Map<string, PullRow>();
  const add = (row: AnswerRow, at: 3 | 4) => {
    if (row.day < start) return;
    const key = `${row.day}\u0000${row.campaign}\u0000${row.source}`;
    let out = joined.get(key);
    if (!out) {
      out = [row.day, row.campaign, row.source, 0, 0];
      joined.set(key, out);
    }
    out[at] += row.count;
  };
  for (const row of visits.rows) add(row, 3);
  for (const row of conversions?.rows ?? []) add(row, 4);
  return { from: start, capped: v.capped || c.capped, rows: [...joined.values()] };
}
