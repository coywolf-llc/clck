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

/**
 * The all-time clicks of a link without bots, by where they come from (link analytics,
 * Phase 5). `total` is "Clicks, all time" of the links list.
 */
export interface AllTime {
  /** Clicks counted by CLCK since the link was made. */
  clicks: number;
  /** Clicks of the YOURLS click log. */
  imported: number;
  /** Clicks from before the import that have no day: the CSV or Bitly count, or the rest of the YOURLS counter. */
  offset: number;
  total: number;
}

/** The parts of an all-time number that are not counted by CLCK, in words, or null. */
export function allTimeParts(a: AllTime): string | null {
  const parts = [
    ...(a.imported > 0 ? [`${formatNumber(a.imported)} from the YOURLS click log`] : []),
    ...(a.offset > 0 ? [`${formatNumber(a.offset)} from before the import`] : []),
  ];
  if (parts.length === 0) return null;
  return `${formatNumber(a.clicks)} counted by CLCK, ${parts.join(", ")}`;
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

/**
 * The clicks of one targeting rule or A/B variant of a link in the range (`variants` of a link
 * report, Phase 4). Bot clicks are not counted.
 */
export interface VariantNumbers {
  /** As the clicks store it: `r:<id>` for a rule, `s:<id>` for a variant of the split. */
  variant: string;
  kind: "rule" | "split";
  id: string;
  /** "Rule r7kq: DE, AT; mobile" or "Variant v2m9: 50%", or null for one that was removed. */
  name: string | null;
  /** The destination now. Null for the link's own destination, and for one that was removed. */
  destination: string | null;
  /** True when the link no longer has this rule or variant. */
  removed: boolean;
  clicks: number;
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
  /** The status of the last checks run (Phase 4), or null before the first run. */
  checks_status?: {
    started_at: string | null;
    ended_at: string | null;
    last_ok_at: string | null;
    steps: Partial<Record<CheckStepName, CheckCode>>;
    health_share: number | null;
    safety_share: number | null;
    counts: Partial<Record<string, number>>;
  } | null;
  /** Why the checks run needs the owner's attention. */
  checks_warnings?: ChecksWarning[];
}

export type CheckStepName = "fathom" | "safety" | "health" | "fathom_old";
export type CheckCode =
  | "ok"
  | "off"
  | "budget"
  | "calls"
  | "late"
  | "limit"
  | "auth"
  | "rate"
  | "error"
  | "d1_error"
  | "share"
  | "too_large";
export type ChecksWarning = "never_ran" | "no_end" | "late" | "step_failed" | "fathom_failed";

/**
 * The codes of a domain's last Fathom call (`fathom_state`, Phase 4), in words. `docs/setup.md`,
 * "Fathom", has the same list.
 */
export const FATHOM_CODE_TEXT: Record<string, string> = {
  ok: "Read",
  capped: "Read. One day had more than 1,000 rows and was stored as Fathom sent it.",
  event_error: "The visits were read, but Fathom refused the event call. Check the event name.",
  auth: "Fathom refused the token, or the token cannot read this site.",
  site: "Fathom has no such site or event, or the token cannot read it.",
  rate: "Fathom's rate limit was reached. The next run tries again.",
  large: "Fathom's answer was larger than the app reads.",
  budget: "The rows did not fit in the write budget of the day. The next run tries again.",
  error: "Fathom did not answer, or sent something else. The next run tries again.",
};

/** The Fathom numbers of a report (Phase 4, Q120): the stored days of the range. */
export interface FathomNumbers {
  /** The conversion event of the domain, or null. */
  event: string | null;
  /** The newest day that Fathom was read for, or null before the first read. */
  through: string | null;
  code: string | null;
  /** The days of the numbers: the days of the range that Fathom numbers are stored for. */
  from: string | null;
  to: string | null;
  days: number;
  /** Live clicks without bots, Fathom visits, and conversions, on those days. */
  clicks: number;
  visits: number;
  conversions: number;
}

/** `fathom` of a link report. */
export interface FathomLinkNumbers extends FathomNumbers {
  /** The campaign that is matched, or null: the link has no utm_campaign. */
  campaign: string | null;
  /** The source that is matched, or null for every source of the campaign. */
  source: string | null;
  /** True for the main link of a group: the clicks are those of the group. */
  group: boolean;
  /** For a link in a group: each source of the campaign on the same days. */
  by_source: { source: string; visits: number; conversions: number }[];
}

/**
 * "Open in Fathom". Fathom's docs give no URL of a site's dashboard (docs/plan-phase-4.md, "Not
 * verified"), so the link goes to the Fathom app, where the owner picks the site. CLCK sends
 * nothing to Fathom from the browser.
 */
export const FATHOM_DASHBOARD_URL = "https://app.usefathom.com/";

/** When the checks run reads Fathom (the second Cron Trigger). */
export const FATHOM_UPDATE_NOTE = "Fathom numbers update daily at 06:47 UTC.";

/** A share as text: "68%", "3.2%", "<0.1%", or "–" without a base. */
export function shareText(part: number, whole: number): string {
  if (whole <= 0) return "–";
  const pct = (part / whole) * 100;
  if (pct === 0) return "0%";
  if (pct < 0.1) return "<0.1%";
  if (pct < 10) return `${(Math.round(pct * 10) / 10).toLocaleString("en-US")}%`;
  return `${formatNumber(Math.round(pct))}%`;
}

/** `GET /domains/:domainId/stats`. `usage` is for the owner only. */
export interface DomainStats extends DayReport {
  today: string;
  /** The Fathom numbers of the domain, or null without a Fathom site (Phase 4). */
  fathom?: FathomNumbers | null;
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

const timeYearFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

/** An ISO time as "Jan 31, 2027, 23:59 UTC": for a time that can be far away (an expiry). */
export function dateTimeYear(iso: string): string {
  return `${timeYearFormat.format(new Date(iso))} UTC`;
}

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

/**
 * The English name of a two-character country code as Cloudflare sends it ("Germany"), or
 * null when the browser has no name for it. `T1` is Tor and `XX` is unknown.
 */
export function countryName(code: string): string | null {
  if (code === "T1") return "Tor";
  if (code === "XX") return null;
  try {
    const name = regionNames?.of(code);
    return name && name !== code && name !== "Unknown Region" ? name : null;
  } catch {
    return null;
  }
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
