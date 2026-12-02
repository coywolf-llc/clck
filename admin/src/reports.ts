/**
 * Report answers of the admin API (src/reports/service.ts) and the text helpers of the
 * report screens. Days are UTC days (Q62), so every date here is formatted in UTC.
 */

export interface Totals {
  clicks: number;
  /** Null for the 24-hour range: hashes are cleared when a day is rolled up (Q70). */
  estimated_uniques: number | null;
  bots: number;
  imported: number;
  imported_bots: number;
}

export interface SeriesDay extends Totals {
  /** `YYYY-MM-DD` (UTC). */
  date: string;
}

export interface SeriesHour extends Totals {
  /** The start of the hour, ISO 8601 (UTC). */
  hour: string;
}

export interface DayReport {
  from: string;
  to: string;
  days: number;
  bots_included: boolean;
  totals: Totals;
  series: SeriesDay[];
  previous: { from: string; to: string; days: number; totals: Totals; series: SeriesDay[] };
}

/** A link of a group in the report of a link (Task 5, Q93). */
export interface GroupLinkNumbers {
  id: number;
  slug: string;
  short_url: string;
  /** The channel key, or null for the main link. */
  channel: string | null;
  /** The channel name, or null for the main link and for a deleted channel. */
  channel_name: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  /** The clicks of this link in the range, as its own report counts them. */
  clicks: number;
}

/**
 * `group` of a link report: every link of the group that is not deleted, the main link
 * first, each with its own clicks. The main link does not add the clicks of its channel
 * links (Q93): their sum is `total_clicks`.
 */
export interface GroupNumbers {
  id: number;
  links: GroupLinkNumbers[];
  total_clicks: number;
  /**
   * The keys of the channels whose link in this group is deleted. The server never makes a
   * deleted channel link again, so "Add channel" does not offer them.
   */
  deleted_channels: string[];
}

export type StepName = "salts" | "rollup" | "prune" | "storage" | "webhooks" | "housekeeping";
export type StepCode = "ok" | "budget" | "calls" | "late" | "d1_error";

/** The notes for the owner in `GET /domains/:domainId/stats`. */
export interface UsageNotes {
  clicks_stopped: boolean;
  storage_warning: { at: string; size_bytes: number; guard_mb: number } | null;
  cron_status: {
    started_at: string | null;
    ended_at: string | null;
    last_ok_at: string | null;
    lag_days: number | null;
    steps: Partial<Record<StepName, StepCode>>;
    /** Webhook events that were still due after the last run. */
    webhooks_due?: number | null;
    /** Webhook events that expired or failed for the last time in the last run. */
    webhooks_failed?: number | null;
    /** Domain-days whose click-threshold events were cut at 100 in the last run. */
    thresholds_capped?: number | null;
  } | null;
  rollup_day: string | null;
}

/** `GET /domains/:domainId/stats`. `usage` is for the owner only. */
export interface DomainStats extends DayReport {
  today: string;
  usage?: UsageNotes;
}

const numberFormat = new Intl.NumberFormat("en-US");

export function formatNumber(n: number): string {
  return numberFormat.format(n);
}

const dayFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const dayYearFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const timeFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

/** `2026-11-28` as "Nov 28" (UTC). */
export function shortDate(date: string): string {
  return dayFormat.format(new Date(`${date}T00:00:00Z`));
}

/** `2026-11-28` as "Nov 28, 2026" (UTC). */
export function longDate(date: string): string {
  return dayYearFormat.format(new Date(`${date}T00:00:00Z`));
}

/** An ISO time as "Nov 28, 14:05 UTC". */
export function dateTime(iso: string): string {
  return `${timeFormat.format(new Date(iso))} UTC`;
}

/**
 * The change from the previous period, for a card: "+12% vs previous 30 days". With no
 * clicks in the previous period, a percentage means nothing, so the text says so.
 */
export function changeText(current: number, previous: number, period: string): string {
  if (previous === 0) {
    return current === 0
      ? `No clicks in the previous ${period} either`
      : `No clicks in the previous ${period}`;
  }
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return `Same as the previous ${period}`;
  return `${pct > 0 ? "+" : "−"}${formatNumber(Math.abs(pct))}% vs previous ${period}`;
}

/** The note on every report screen (Q62). */
export const UTC_NOTE = "Days are in UTC. Totals for past days update each day at 06:17 UTC.";
