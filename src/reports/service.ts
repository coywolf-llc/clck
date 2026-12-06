import { toCsv } from "../../shared/csv";
import { formatDay, parseDay } from "../../shared/day";
import { parseTargeting, parseVariant, variantInfo, variantTexts } from "../../shared/targeting";
import {
  CHECK_CODES,
  CHECK_STEPS,
  type CheckCode,
  type CheckStep,
  type ChecksCounts,
  emptyCounts,
} from "../cron/status";
import {
  type DailyRow,
  type DayClicksRow,
  type DimRow,
  destinationHistory,
  domainDailyRows,
  domainLinkTotals,
  domainRawRows,
  type FathomCampaignRow,
  type FathomDayRow,
  fathomCampaignRows,
  fathomDomainDays,
  fathomStateRow,
  type GroupClicksRow,
  type GroupLinkRow,
  groupDailyRows,
  groupDayDailyRows,
  groupDayRawRows,
  groupDeletedChannels,
  groupHourRows,
  groupLinkRows,
  groupRawRows,
  type HistoryRow,
  type HourRow,
  jobSettings,
  type LinkAllTimeRow,
  type LinkRawDayRow,
  type LinkTotalRow,
  linkAllTimeRow,
  linkDailyDims,
  linkDailyRows,
  linkHourDims,
  linkHourRows,
  linkHourVariants,
  linkRawDayRows,
  linkRawDims,
  linkRawRows,
  linkRawVariants,
  linksDailyRows,
  linkTotalRows,
  type RawDayRow,
  type StatsFilter,
  type StatsLinkRow,
  statsLinks,
  usageToday,
} from "../db/reports";
import { OTHER_HOSTS, TOP_REFERRER_HOSTS } from "../db/stats";
import type { DomainRow, LinkRow, StatsDim } from "../db/types";
import { type FathomStateCode, parseFathomState } from "../fathom/state";
import {
  type DayRange,
  daysOfHours,
  HOUR_MS,
  HOURS_IN_RANGE,
  type HourRange,
  LIST_SERIES_DAYS,
  previousHours,
  previousRange,
  rangeDays,
  rangeView,
} from "./range";

/**
 * One service for every report (docs/plan-phase-2.md, Task 5): the admin, the REST API,
 * the CSV files, and the YOURLS actions. Days up to the domain's `rollup_day` come from the
 * daily tables, later days from the raw clicks (src/db/reports.ts). So a number is the same
 * before and after the daily job.
 *
 * Every statement of one report runs in one `db.batch()`, so the report sees one state of
 * the database. Every statement filters by `domain_id`.
 *
 * Numbers:
 * - `clicks` has no bot clicks, unless the caller asks for them (`bots`). Then `clicks`
 *   includes `bots`, and `imported` includes `imported_bots`.
 * - `estimated_uniques` is the sum of the unique visitors of each link and day. A visitor
 *   on two links or two days counts more than once, so it is an estimate.
 * - `imported` is the clicks of an import (YOURLS), which have no uniques.
 * - Breakdowns never count bot clicks: the daily breakdowns do not keep them. Nor do the
 *   `variants` of a link (Phase 4): the clicks of each targeting rule and A/B variant.
 */

/** A breakdown of the reports: the five of `daily_dim_stats` without `variant`. */
export type BreakdownDim = Exclude<StatsDim, "variant">;

/** The five breakdowns, in the order of the admin screen. */
export const DIMS: readonly BreakdownDim[] = [
  "referrer_host",
  "country",
  "device",
  "browser",
  "os",
];

export interface Totals {
  clicks: number;
  /** Null for `range=24h`: the hashes of a day are cleared when it is rolled up (Q70). */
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

export interface BreakdownRow {
  /** '' when the click had no value (for example no referrer). `(other)` for hosts after the top 20. */
  value: string;
  clicks: number;
  imported: number;
}

export type Breakdowns = Record<BreakdownDim, BreakdownRow[]>;

/**
 * The clicks of one targeting rule or A/B variant of a link in the range (Phase 4, Q108,
 * Q110), from the `variant` value of the clicks. Bot clicks are not counted, as in the
 * breakdowns, and imported clicks have no variant.
 */
export interface VariantNumbers {
  /** As the clicks store it: `r:<id>` for a rule, `s:<id>` for a variant of the split. */
  variant: string;
  kind: "rule" | "split";
  id: string;
  /**
   * The name in the link's targeting as it is now: `Rule de: DE, AT; mobile`, or
   * `Variant b: 50%` (its share of the weights). Null when the link no longer has it: then the
   * ID alone names it.
   */
  name: string | null;
  /**
   * The destination of the rule or the variant now. Null for the link's own destination, and
   * for one that was removed.
   */
  destination: string | null;
  /** True when the link no longer has this rule or variant. */
  removed: boolean;
  clicks: number;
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

export interface LinkDayReport extends DayReport {
  breakdowns: Breakdowns;
  variants: VariantNumbers[];
}

/**
 * The all-time clicks of a link without bots, by where they come from (link analytics and its
 * report view, docs/plan-phase-5.md, Task 12). `total` is the number of "Clicks, all time" in
 * the links list.
 */
export interface AllTime {
  /** Clicks counted by CLCK since the link was made. */
  clicks: number;
  /** Clicks of the YOURLS click log (the daily totals of the import). */
  imported: number;
  /** Clicks from before the import that have no day (`links.imported_click_offset`). */
  offset: number;
  total: number;
}

export interface HourReport {
  range: "24h";
  from: string;
  to: string;
  hours: number;
  bots_included: boolean;
  totals: Totals;
  series: SeriesHour[];
  previous: { from: string; to: string; hours: number; totals: Totals; series: SeriesHour[] };
  breakdowns: Breakdowns;
  variants: VariantNumbers[];
}

/**
 * Statements and the function that reads their results. Parts of several reports run in
 * one `db.batch()` with `runParts()`.
 */
export interface Part<T> {
  statements: D1PreparedStatement[];
  read(results: D1Result[]): T;
}

type PartResults<T extends readonly Part<unknown>[]> = {
  [K in keyof T]: T[K] extends Part<infer R> ? R : never;
};

/** Runs every part in one `db.batch()` (one transaction) and reads the results of each. */
export async function runParts<T extends readonly Part<unknown>[]>(
  db: D1Database,
  parts: T,
): Promise<PartResults<T>> {
  const all = parts.flatMap((p) => p.statements);
  const results = all.length > 0 ? await db.batch(all) : [];
  let at = 0;
  return parts.map((p) => {
    const mine = results.slice(at, at + p.statements.length);
    at += p.statements.length;
    return p.read(mine);
  }) as PartResults<T>;
}

function rowsOf<T>(result: D1Result | undefined): T[] {
  return (result?.results ?? []) as T[];
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function emptyTotals(): Totals {
  return { clicks: 0, estimated_uniques: 0, bots: 0, imported: 0, imported_bots: 0 };
}

/** Adds a row of the daily tables or of the raw clicks (they name the uniques `uniques`). */
function addTotals(
  into: Totals,
  from: {
    clicks?: unknown;
    uniques?: unknown;
    bots?: unknown;
    imported?: unknown;
    imported_bots?: unknown;
  },
): void {
  into.clicks += num(from.clicks);
  if (into.estimated_uniques !== null) into.estimated_uniques += num(from.uniques);
  into.bots += num(from.bots);
  into.imported += num(from.imported);
  into.imported_bots += num(from.imported_bots);
}

/** With bots: `clicks` includes the bot clicks, and `imported` the imported bot clicks. */
function withBots<T extends Totals>(t: T, bots: boolean): T {
  if (!bots) return t;
  return { ...t, clicks: t.clicks + t.bots, imported: t.imported + t.imported_bots };
}

function sumTotals(items: Totals[]): Totals {
  const out = emptyTotals();
  for (const t of items) {
    out.clicks += t.clicks;
    if (out.estimated_uniques !== null) {
      out.estimated_uniques =
        t.estimated_uniques === null ? null : out.estimated_uniques + t.estimated_uniques;
    }
    out.bots += t.bots;
    out.imported += t.imported;
    out.imported_bots += t.imported_bots;
  }
  return out;
}

/** The daily series of `range` and of the period before it, from daily rows and raw rows. */
function buildDays(
  range: DayRange,
  daily: DailyRow[],
  raw: RawDayRow[],
  bots: boolean,
): Pick<DayReport, "from" | "to" | "days" | "bots_included" | "totals" | "series" | "previous"> {
  const prev = previousRange(range);
  const byDay = new Map<number, Totals>();
  const at = (day: number): Totals => {
    let t = byDay.get(day);
    if (!t) {
      t = emptyTotals();
      byDay.set(day, t);
    }
    return t;
  };
  for (const r of daily) addTotals(at(r.day), r);
  for (const r of raw) addTotals(at(r.day), r);

  const series = (r: DayRange): SeriesDay[] => {
    const out: SeriesDay[] = [];
    for (let day = r.from; day <= r.to; day++) {
      const t = byDay.get(day) ?? emptyTotals();
      out.push({ date: formatDay(day), ...withBots(t, bots) });
    }
    return out;
  };
  const current = series(range);
  const before = series(prev);
  return {
    ...rangeView(range),
    bots_included: bots,
    totals: sumTotals(current),
    series: current,
    previous: { ...rangeView(prev), totals: sumTotals(before), series: before },
  };
}

function emptyBreakdowns(): Breakdowns {
  return { referrer_host: [], country: [], device: [], browser: [], os: [] };
}

/** Adds up breakdown rows by dimension and value, and sorts each list, most clicks first. */
function buildBreakdowns(rows: DimRow[]): Breakdowns {
  const maps = new Map<string, Map<string, BreakdownRow>>();
  for (const r of rows) {
    if (!(DIMS as readonly string[]).includes(r.dim)) continue;
    let m = maps.get(r.dim);
    if (!m) {
      m = new Map();
      maps.set(r.dim, m);
    }
    const value = typeof r.value === "string" ? r.value : "";
    const row = m.get(value) ?? { value, clicks: 0, imported: 0 };
    row.clicks += num(r.clicks);
    row.imported += num(r.imported);
    m.set(value, row);
  }
  const out = emptyBreakdowns();
  for (const dim of DIMS) {
    out[dim] = [...(maps.get(dim)?.values() ?? [])]
      .filter((r) => r.clicks + r.imported > 0)
      .sort(
        (a, b) =>
          b.clicks + b.imported - (a.clicks + a.imported) ||
          (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
      );
  }
  return out;
}

/** Dashboard totals of a domain: the series of `range` and of the period before it. */
export function domainReportPart(
  db: D1Database,
  domainId: number,
  range: DayRange,
  bots: boolean,
): Part<DayReport> {
  const from = previousRange(range).from;
  return {
    statements: [
      domainDailyRows(db, domainId, from, range.to),
      domainRawRows(db, domainId, from, range.to),
    ],
    read: ([daily, raw]) => buildDays(range, rowsOf<DailyRow>(daily), rowsOf<RawDayRow>(raw), bots),
  };
}

/**
 * The `variants` of a link: every rule and variant of its targeting now, in order, with its
 * clicks (also 0), then each rule or variant that clicks name and the link no longer has (the
 * ID alone), most clicks first. Rows of other dimensions are left out. A value that is not a
 * variant text is left out.
 */
function buildVariants(rows: DimRow[], targetingJson: string | null): VariantNumbers[] {
  const targeting = parseTargeting(targetingJson);
  const clicks = new Map<string, number>();
  for (const r of rows) {
    if (r.dim !== "variant" || parseVariant(r.value) === null) continue;
    clicks.set(r.value, (clicks.get(r.value) ?? 0) + num(r.clicks));
  }
  const entry = (text: string): VariantNumbers => {
    const v = parseVariant(text) as { kind: "rule" | "split"; id: string };
    const info = variantInfo(targeting, text);
    return {
      variant: text,
      kind: v.kind,
      id: v.id,
      name: info?.name ?? null,
      destination: info?.destination ?? null,
      removed: info === null,
      clicks: clicks.get(text) ?? 0,
    };
  };
  const current = variantTexts(targeting);
  const removed = [...clicks.keys()]
    .filter((t) => !current.includes(t) && (clicks.get(t) ?? 0) > 0)
    .sort((a, b) => (clicks.get(b) ?? 0) - (clicks.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  return [...current, ...removed].map(entry);
}

/** The link of a report: its ID, and its targeting now, which names the variants. */
export interface ReportLink {
  id: number;
  targeting: string | null;
}

/**
 * Link analytics: the series of `range` and of the period before it, and the five
 * breakdowns and the variants of `range`. Call it only for a link of this domain (the routes
 * check it).
 */
export function linkReportPart(
  db: D1Database,
  domainId: number,
  link: ReportLink,
  range: DayRange,
  bots: boolean,
): Part<LinkDayReport>;
/**
 * The same, with `all_time` (the admin's link analytics): `offset` is the link's
 * `imported_click_offset`. One more statement, which reads the `link_totals` row of the link
 * and only the raw clicks that the report does not read itself (`linkAllTimeRow`).
 */
export function linkReportPart(
  db: D1Database,
  domainId: number,
  link: ReportLink,
  range: DayRange,
  bots: boolean,
  allTime: { offset: number },
): Part<LinkDayReport & { all_time: AllTime }>;
export function linkReportPart(
  db: D1Database,
  domainId: number,
  link: ReportLink,
  range: DayRange,
  bots: boolean,
  allTime?: { offset: number },
): Part<LinkDayReport & { all_time?: AllTime }> {
  const from = previousRange(range).from;
  const linkId = link.id;
  return {
    statements: [
      linkDailyRows(db, domainId, linkId, from, range.to),
      linkRawRows(db, domainId, linkId, from, range.to),
      linkDailyDims(db, domainId, linkId, range.from, range.to),
      linkRawDims(db, domainId, linkId, range.from, range.to, TOP_REFERRER_HOSTS, OTHER_HOSTS),
      linkRawVariants(db, domainId, linkId, range.from, range.to),
      ...(allTime ? [linkAllTimeRow(db, domainId, linkId, from, range.to)] : []),
    ],
    read: ([daily, raw, dailyDims, rawDims, rawVariants, total]) => {
      const dims = [...rowsOf<DimRow>(dailyDims), ...rowsOf<DimRow>(rawDims)];
      const rawRows = rowsOf<RawDayRow>(raw);
      const report = {
        ...buildDays(range, rowsOf<DailyRow>(daily), rawRows, bots),
        breakdowns: buildBreakdowns(dims),
        variants: buildVariants([...dims, ...rowsOf<DimRow>(rawVariants)], link.targeting),
      };
      if (!allTime) return report;
      const t = rowsOf<LinkAllTimeRow>(total)[0];
      // The raw clicks of the days that the report read (`linkRawRows` counts clicks
      // without bots in `clicks`), and those of the other days after `rollup_day`.
      const live =
        num(t?.clicks) + num(t?.raw) + rawRows.reduce((sum, row) => sum + num(row.clicks), 0);
      const imported = num(t?.imported);
      const offset = num(allTime.offset);
      return {
        ...report,
        all_time: { clicks: live, imported, offset, total: live + imported + offset },
      };
    },
  };
}

/**
 * Link analytics for the last 24 hours (`range=24h`, Q53), by hour, from the raw clicks.
 * Raw clicks of the last 3 days are always kept (retention is at least 2 days), so this
 * does not change when a day is rolled up. Uniques are null: the rollup clears the hashes
 * of yesterday (Q70). Imported clicks have no hours.
 */
export function linkHourPart(
  db: D1Database,
  domainId: number,
  link: ReportLink,
  range: HourRange,
  bots: boolean,
): Part<HourReport> {
  const linkId = link.id;
  const prev = previousHours(range);
  const both: HourRange = { start: prev.start, end: range.end };
  return {
    statements: [
      linkHourRows(db, domainId, linkId, both.start, both.end, daysOfHours(both)),
      linkHourDims(
        db,
        domainId,
        linkId,
        range.start,
        range.end,
        daysOfHours(range),
        TOP_REFERRER_HOSTS,
        OTHER_HOSTS,
      ),
      linkHourVariants(db, domainId, linkId, range.start, range.end, daysOfHours(range)),
    ],
    read: ([hours, dims, variants]) => {
      const byHour = new Map<number, HourRow>();
      for (const r of rowsOf<HourRow>(hours)) byHour.set(num(r.hour), r);
      const series = (offset: number): SeriesHour[] => {
        const out: SeriesHour[] = [];
        for (let i = 0; i < HOURS_IN_RANGE; i++) {
          const r = byHour.get(offset + i);
          const t: Totals = {
            clicks: num(r?.clicks),
            estimated_uniques: null,
            bots: num(r?.bots),
            imported: 0,
            imported_bots: 0,
          };
          const start = both.start + (offset + i) * HOUR_MS;
          out.push({ hour: new Date(start).toISOString(), ...withBots(t, bots) });
        }
        return out;
      };
      const before = series(0);
      const current = series(HOURS_IN_RANGE);
      const view = (r: HourRange) => ({
        from: new Date(r.start).toISOString(),
        to: new Date(r.end).toISOString(),
        hours: HOURS_IN_RANGE,
      });
      return {
        range: "24h",
        ...view(range),
        bots_included: bots,
        totals: sumTotals(current),
        series: current,
        previous: { ...view(prev), totals: sumTotals(before), series: before },
        breakdowns: buildBreakdowns(rowsOf<DimRow>(dims)),
        variants: buildVariants(rowsOf<DimRow>(variants), link.targeting),
      };
    },
  };
}

/** A link of a group in the report of a link (Task 5, Q93). */
export interface GroupLinkNumbers {
  id: number;
  slug: string;
  short_url: string;
  /** The channel key of a channel link, or null for the main link. */
  channel: string | null;
  /** The name of the channel, or null for the main link and for a deleted channel. */
  channel_name: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  /**
   * The clicks of this link in the range, as `totals.clicks` of its own report: without bot
   * clicks (with them for `bots=1`), and without imported clicks.
   */
  clicks: number;
}

/**
 * The group part of the report of a link in a group: every link of the group that is not
 * deleted, the main link first, each with its own clicks. The report of a main link does
 * not add the clicks of its channel links (Q93): the sum is `total_clicks`.
 */
export interface GroupNumbers {
  id: number;
  links: GroupLinkNumbers[];
  total_clicks: number;
  /**
   * The keys of the channels whose link in this group is deleted. A deleted channel link is
   * never made again (Q76), so the admin does not offer these channels in "Add channel".
   */
  deleted_channels: string[];
}

/**
 * The group part of the report of a link (`group`), for the days of `range` or for the
 * hours of `range=24h`. Days up to `rollup_day` come from `daily_link_stats`, later days
 * from the raw clicks, as in every report, so the numbers are the same before and after a
 * rollup. Hours come from the raw clicks. Every statement reads the group from the link
 * row and filters by `domain_id`, so a group of another domain is never read. Null for a
 * link without a group: then no statement runs.
 */
export function groupPart(
  db: D1Database,
  domainId: number,
  link: { id: number; group_id: number | null },
  range: DayRange | HourRange,
  bots: boolean,
  baseUrl: string,
): Part<GroupNumbers | null> {
  if (link.group_id === null) return { statements: [], read: () => null };
  const linkId = link.id;
  const statements =
    "start" in range
      ? [
          groupLinkRows(db, domainId, linkId),
          groupDeletedChannels(db, domainId, linkId),
          groupHourRows(db, domainId, linkId, range.start, range.end, daysOfHours(range)),
        ]
      : [
          groupLinkRows(db, domainId, linkId),
          groupDeletedChannels(db, domainId, linkId),
          groupDailyRows(db, domainId, linkId, range.from, range.to),
          groupRawRows(db, domainId, linkId, range.from, range.to),
        ];
  return {
    statements,
    read: ([links, deleted, ...counts]) => {
      const rows = rowsOf<GroupLinkRow>(links);
      if (rows.length === 0) return null;
      const clicks = new Map<number, number>();
      for (const r of counts.flatMap((c) => rowsOf<GroupClicksRow>(c))) {
        const n = num(r.clicks) + (bots ? num(r.bots) : 0);
        clicks.set(r.link_id, (clicks.get(r.link_id) ?? 0) + n);
      }
      const out = rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        short_url: `${baseUrl}/${r.slug}`,
        channel: r.channel,
        channel_name: r.channel === null ? null : r.channel_name,
        utm_source: r.utm_source,
        utm_medium: r.utm_medium,
        clicks: clicks.get(r.id) ?? 0,
      }));
      return {
        id: num(rows[0]?.group_id),
        links: out,
        total_clicks: out.reduce((n, l) => n + l.clicks, 0),
        deleted_channels: rowsOf<{ channel: string }>(deleted).map((r) => r.channel),
      };
    },
  };
}

/*
 * Fathom numbers (docs/plan-phase-4.md, section 3, "Fathom", "The reports", Q118, Q120). Only
 * for a domain with a Fathom site: without one, a report has `fathom: null`, and the admin shows
 * no Fathom card.
 *
 * - **Days.** Clicks, visits, and conversions use the same days: the days of the range that are
 *   in the stored range of the domain (`fathom_state`: from `from` to `day`). So a range that
 *   ends today counts the clicks only up to the newest day that Fathom was read for.
 * - **Clicks** are live clicks without bots, whatever `bots=1` says: a bot click is never a
 *   visit, and imported clicks have no campaign.
 * - **Matching** (Q120). A link with `utm_campaign` matches the rows of that campaign. When the
 *   link also has `utm_source`, only the rows of that source. A link without a source gets every
 *   row of the campaign, the `(other)` row too. A link without `utm_campaign` has no numbers.
 * - **The main link of a group** uses the clicks of the whole group, because its channel links
 *   share the campaign. So it matches the whole campaign, every source, also when the main link
 *   has a source of its own: the funnel of a main link is the funnel of the group.
 * - The numbers are estimated: a visitor can block the Fathom script, a bot click is not a
 *   visit, and other links or other sites can use the same campaign.
 */

/** The Fathom part of a report: the days that it covers, the state, and the event. */
interface FathomBase {
  /** The conversion event of the domain (Q118), or null: then conversions are 0. */
  event: string | null;
  /** The newest day that Fathom was read for, or null before the first read. */
  through: string | null;
  /** The code of the last call for the domain (`docs/setup.md`, "Fathom"), or null. */
  code: FathomStateCode | null;
  /** The days of the numbers: the days of the range that are stored. Null when none is. */
  from: string | null;
  to: string | null;
  days: number;
  /** Live clicks without bots, Fathom visits, and conversions, on those days. */
  clicks: number;
  visits: number;
  conversions: number;
}

/** `fathom` of the report of a link. */
export interface FathomLinkReport extends FathomBase {
  /** The campaign that is matched (the link's `utm_campaign`), or null: no numbers. */
  campaign: string | null;
  /** The source that is matched, or null: every source of the campaign. */
  source: string | null;
  /** True for the main link of a group: the clicks are those of the group. */
  group: boolean;
  /**
   * For a link in a group: the visits and conversions of each source of the campaign on the
   * same days, for the "Conversions" column of the channel links card. Empty otherwise.
   */
  by_source: { source: string; visits: number; conversions: number }[];
}

/** `fathom` of the domain totals. Only campaigns that links of the domain use are stored. */
export type FathomDomainReport = FathomBase;

/** What a Fathom part read: the state, and the rows of its days. */
interface FathomRead<R> {
  state: ReturnType<typeof parseFathomState>;
  rows: R[];
}

/** The days of `range` that are stored for the domain, or null when none is. */
function storedDays(range: DayRange, state: ReturnType<typeof parseFathomState>): DayRange | null {
  if (!state || state.day === null || state.from === null) return null;
  const from = Math.max(range.from, state.from);
  const to = Math.min(range.to, state.day);
  return from <= to ? { from, to } : null;
}

function fathomBase(
  domain: Pick<DomainRow, "fathom_event">,
  state: ReturnType<typeof parseFathomState>,
  days: DayRange | null,
): FathomBase {
  return {
    event: domain.fathom_event,
    through: state?.day !== null && state?.day !== undefined ? formatDay(state.day) : null,
    code: state?.code ?? null,
    from: days ? formatDay(days.from) : null,
    to: days ? formatDay(days.to) : null,
    days: days ? rangeDays(days) : 0,
    clicks: 0,
    visits: 0,
    conversions: 0,
  };
}

/** Live clicks without bots of the days of a series that are in `days`. */
function seriesClicks(series: SeriesDay[], botsIncluded: boolean, days: DayRange): number {
  let n = 0;
  for (const d of series) {
    const day = parseDay(d.date);
    if (day !== null && day >= days.from && day <= days.to) {
      n += d.clicks - (botsIncluded ? d.bots : 0);
    }
  }
  return n;
}

/** The link of a Fathom report: its campaign, its source, and its group. */
export type FathomLink = Pick<
  LinkRow,
  "id" | "utm_campaign" | "utm_source" | "group_id" | "channel"
>;

/** True for the main link of a group: its funnel uses the clicks of the group. */
function isMainLink(link: FathomLink): boolean {
  return link.group_id !== null && link.channel === null;
}

/** The raw part of the Fathom numbers of a link. The clicks of a group come with it. */
export interface FathomLinkRead extends FathomRead<FathomCampaignRow> {
  groupClicks: DayClicksRow[] | null;
}

/**
 * The statements of the Fathom part of a link report for the days of `range`. Null (no
 * statement) for a domain without a Fathom site.
 */
export function fathomLinkPart(
  db: D1Database,
  domain: Pick<DomainRow, "id" | "fathom_site_id">,
  link: FathomLink,
  range: DayRange,
): Part<FathomLinkRead | null> {
  if (domain.fathom_site_id === null) return { statements: [], read: () => null };
  const campaign = link.utm_campaign;
  const statements = [fathomStateRow(db, domain.id)];
  if (campaign !== null) {
    statements.push(fathomCampaignRows(db, domain.id, campaign, range.from, range.to));
    if (isMainLink(link)) {
      statements.push(groupDayDailyRows(db, domain.id, link.id, range.from, range.to));
      statements.push(groupDayRawRows(db, domain.id, link.id, range.from, range.to));
    }
  }
  return {
    statements,
    read: ([state, rows, daily, raw]) => ({
      state: parseFathomState(rowsOf<{ value: string }>(state)[0]?.value),
      rows: rowsOf<FathomCampaignRow>(rows),
      groupClicks:
        daily || raw ? [...rowsOf<DayClicksRow>(daily), ...rowsOf<DayClicksRow>(raw)] : null,
    }),
  };
}

/**
 * The `fathom` of a link report, from its Fathom part and the daily series of its own report
 * (`series`, with `botsIncluded` as the report has it). Also the rows for the CSV file: day,
 * source, visits, conversions, of the matched rows on the same days.
 */
export function linkFathom(
  read: FathomLinkRead | null,
  domain: Pick<DomainRow, "fathom_event">,
  link: FathomLink,
  range: DayRange,
  series: SeriesDay[],
  botsIncluded: boolean,
): { report: FathomLinkReport; csvRows: FathomCampaignRow[] } | null {
  if (!read) return null;
  const main = isMainLink(link);
  const days = link.utm_campaign === null ? null : storedDays(range, read.state);
  const source = main ? null : link.utm_source;
  const report: FathomLinkReport = {
    ...fathomBase(domain, read.state, days),
    campaign: link.utm_campaign,
    source,
    group: main,
    by_source: [],
  };
  if (!days) return { report, csvRows: [] };
  const inDays = read.rows.filter((r) => r.day >= days.from && r.day <= days.to);
  const matched = inDays.filter((r) => source === null || r.source === source);
  for (const r of matched) {
    report.visits += num(r.visits);
    report.conversions += num(r.conversions);
  }
  if (main && read.groupClicks) {
    for (const r of read.groupClicks) {
      if (r.day >= days.from && r.day <= days.to) report.clicks += num(r.clicks);
    }
  } else {
    report.clicks = seriesClicks(series, botsIncluded, days);
  }
  if (link.group_id !== null) {
    const bySource = new Map<string, { source: string; visits: number; conversions: number }>();
    for (const r of inDays) {
      const row = bySource.get(r.source) ?? { source: r.source, visits: 0, conversions: 0 };
      row.visits += num(r.visits);
      row.conversions += num(r.conversions);
      bySource.set(r.source, row);
    }
    report.by_source = [...bySource.values()].sort((a, b) =>
      a.source < b.source ? -1 : a.source > b.source ? 1 : 0,
    );
  }
  const csvRows = [...matched].sort(
    (a, b) => a.day - b.day || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0),
  );
  return { report, csvRows };
}

/**
 * The statements of the Fathom part of the domain totals for the days of `range`. Null (no
 * statement) for a domain without a Fathom site.
 */
export function fathomDomainPart(
  db: D1Database,
  domain: Pick<DomainRow, "id" | "fathom_site_id">,
  range: DayRange,
): Part<FathomRead<FathomDayRow> | null> {
  if (domain.fathom_site_id === null) return { statements: [], read: () => null };
  return {
    statements: [
      fathomStateRow(db, domain.id),
      fathomDomainDays(db, domain.id, range.from, range.to),
    ],
    read: ([state, rows]) => ({
      state: parseFathomState(rowsOf<{ value: string }>(state)[0]?.value),
      rows: rowsOf<FathomDayRow>(rows),
    }),
  };
}

/** The `fathom` of the domain totals, with the clicks of the domain report on the same days. */
export function domainFathom(
  read: FathomRead<FathomDayRow> | null,
  domain: Pick<DomainRow, "fathom_event">,
  range: DayRange,
  report: Pick<DayReport, "series" | "bots_included">,
): FathomDomainReport | null {
  if (!read) return null;
  const days = storedDays(range, read.state);
  const out = fathomBase(domain, read.state, days);
  if (!days) return out;
  for (const r of read.rows) {
    if (r.day < days.from || r.day > days.to) continue;
    out.visits += num(r.visits);
    out.conversions += num(r.conversions);
  }
  out.clicks = seriesClicks(report.series, report.bots_included, days);
  return out;
}

export interface ListStats {
  /** The days of `last_14_days`. */
  from: string;
  to: string;
  /** For each link: all-time clicks (Q51) and the clicks of each of the last 14 days. */
  links: Map<number, { all_time: number; last_14_days: number[] }>;
}

/**
 * The numbers of the links list (Task 5): for each link of the page, its all-time clicks
 * without bots (`link_totals`, the raw clicks after `rollup_day`, the imported clicks, and
 * the YOURLS offset), and its clicks of the last 14 days with the imported clicks. One
 * range read for each link, not the link's history.
 */
export function listStatsPart(
  db: D1Database,
  domainId: number,
  ids: number[],
  today: number,
): Part<ListStats> {
  const from = today - (LIST_SERIES_DAYS - 1);
  const view = { from: formatDay(from), to: formatDay(today) };
  if (ids.length === 0) {
    return { statements: [], read: () => ({ ...view, links: new Map() }) };
  }
  return {
    statements: [
      linkTotalRows(db, domainId, ids),
      linksDailyRows(db, domainId, ids, from, today),
      linkRawDayRows(db, domainId, ids),
    ],
    read: ([totals, daily, raw]) => {
      const links = new Map<number, { all_time: number; last_14_days: number[] }>();
      const entry = (id: number) => {
        let e = links.get(id);
        if (!e) {
          e = { all_time: 0, last_14_days: new Array<number>(LIST_SERIES_DAYS).fill(0) };
          links.set(id, e);
        }
        return e;
      };
      const addDay = (id: number, day: number, n: number) => {
        const i = day - from;
        if (i >= 0 && i < LIST_SERIES_DAYS) {
          const e = entry(id);
          e.last_14_days[i] = (e.last_14_days[i] ?? 0) + n;
        }
      };
      for (const r of rowsOf<LinkTotalRow>(totals)) entry(r.link_id).all_time += num(r.clicks);
      for (const r of rowsOf<{ link_id: number; day: number; clicks: number; imported: number }>(
        daily,
      )) {
        addDay(r.link_id, r.day, num(r.clicks) + num(r.imported));
      }
      for (const r of rowsOf<LinkRawDayRow>(raw)) {
        entry(r.link_id).all_time += num(r.clicks);
        addDay(r.link_id, r.day, num(r.clicks));
      }
      for (const id of ids) entry(id);
      return { ...view, links };
    },
  };
}

/** The all-time clicks without bots of some links (Q51), for the YOURLS answers. */
export function allTimeClicksPart(
  db: D1Database,
  domainId: number,
  ids: number[],
): Part<Map<number, number>> {
  if (ids.length === 0) return { statements: [], read: () => new Map() };
  return {
    statements: [linkTotalRows(db, domainId, ids), linkRawDayRows(db, domainId, ids)],
    read: ([totals, raw]) => {
      const out = new Map<number, number>();
      for (const id of ids) out.set(id, 0);
      for (const r of rowsOf<LinkTotalRow>(totals)) {
        out.set(r.link_id, (out.get(r.link_id) ?? 0) + num(r.clicks));
      }
      for (const r of rowsOf<LinkRawDayRow>(raw)) {
        out.set(r.link_id, (out.get(r.link_id) ?? 0) + num(r.clicks));
      }
      return out;
    },
  };
}

export interface DomainLinkTotals {
  total_links: number;
  total_clicks: number;
}

/** YOURLS `db-stats`: the links that are not deleted and their all-time clicks without bots. */
export function domainLinkTotalsPart(db: D1Database, domainId: number): Part<DomainLinkTotals> {
  return {
    statements: [domainLinkTotals(db, domainId)],
    read: ([r]) => {
      const row = rowsOf<DomainLinkTotals>(r)[0];
      return { total_links: num(row?.total_links), total_clicks: num(row?.total_clicks) };
    },
  };
}

/** YOURLS `stats`: a page of links in the order of the filter, with their all-time clicks. */
export function statsLinksPart(
  db: D1Database,
  domainId: number,
  filter: StatsFilter,
  limit: number,
  start: number,
): Part<StatsLinkRow[]> {
  return {
    statements: [statsLinks(db, domainId, filter, limit, start)],
    read: ([r]) => rowsOf<StatsLinkRow>(r),
  };
}

export interface HistoryItem {
  /** The destination that the link had before the change. */
  destination: string;
  /** Who changed it: `admin`, `api`, or `emdash`. */
  source: string;
  /** When it changed, ISO 8601. */
  changed_at: string;
}

/**
 * The last 50 destination changes of a link, newest first (Q53). The admin's "Restore" sends an
 * old destination as a change of the link (`PATCH`): this read has no part in it.
 */
export function historyPart(db: D1Database, domainId: number, linkId: number): Part<HistoryItem[]> {
  return {
    statements: [destinationHistory(db, domainId, linkId, 50)],
    read: ([r]) =>
      rowsOf<HistoryRow>(r).map((h) => ({
        destination: h.destination,
        source: h.source,
        changed_at: new Date(h.changed_at).toISOString(),
      })),
  };
}

/** The steps of the daily job, as `src/cron/status.ts` writes them. */
const STEP_NAMES = ["salts", "rollup", "prune", "storage", "webhooks", "housekeeping"] as const;
const STEP_CODES = ["ok", "budget", "calls", "late", "d1_error"] as const;

/** A checks run that started this long ago and has no end is not running any more. */
const CHECKS_RUN_MAX_MS = 15 * 60_000;

/** The owner is warned when the last checks run started longer ago than this. */
export const CHECKS_LATE_MS = 36 * 60 * 60_000;

/** Codes of a step of the checks run that the owner must look at (a key, a service, D1). */
const CHECK_FAILED_CODES: readonly CheckCode[] = [
  "auth",
  "error",
  "d1_error",
  "share",
  "too_large",
];

/**
 * Why the checks run needs the owner's attention (docs/plan-phase-4.md, section 3, "The checks
 * run"). Fixed codes; the admin has the words:
 * - `never_ran`: `checks_status` was never written, and a step of the run is on (the second
 *   Cron Trigger may be missing from `wrangler.jsonc`).
 * - `no_end`: the last run has a start and no end, and started more than 15 minutes ago (the
 *   wall time of a scheduled Worker), so Cloudflare ended it.
 * - `late`: the last run started more than 36 hours ago.
 * - `step_failed`: a step of the last run has the code `auth`, `error`, `d1_error`, `share`
 *   (work waits and the run had no room for any of it), or `too_large` (a link that Safe
 *   Browsing can never check).
 * - `fathom_failed`: a Fathom step of the last run did not read every domain that was due,
 *   for another reason than its share: `budget`, `calls`, `late`, `limit`, or `rate` (Task 11).
 *   `auth`, `error`, and `d1_error` are `step_failed`. The domains that are left wait for the
 *   next run, so a warning that stays means Fathom numbers that fall behind.
 */
export type ChecksWarning = "never_ran" | "no_end" | "late" | "step_failed" | "fathom_failed";

/** Codes of a Fathom step that are a warning besides `CHECK_FAILED_CODES`. */
const FATHOM_WARNING_CODES: readonly CheckCode[] = ["budget", "calls", "late", "limit", "rate"];

/**
 * The usage notes for the owner (Tasks 4 and 7): raw facts, no thresholds. Only known
 * fields of known types are passed on, so a stored value cannot add other data.
 */
export interface UsageNotes {
  /** Today the click limit or the write budget was reached, so clicks are not recorded. */
  clicks_stopped: boolean;
  /** The storage warning of the daily job, or null. */
  storage_warning: { at: string; size_bytes: number; guard_mb: number } | null;
  /** The status of the last run of the daily job, or null before the first run. */
  cron_status: {
    started_at: string | null;
    ended_at: string | null;
    last_ok_at: string | null;
    lag_days: number | null;
    steps: Partial<Record<(typeof STEP_NAMES)[number], (typeof STEP_CODES)[number]>>;
    /** Webhook deliveries that were still due after the run (null before Phase 3). */
    webhooks_due: number | null;
    /** Webhook deliveries that expired or failed for the last time in the run. */
    webhooks_failed: number | null;
    /** Domain-days whose click-threshold events were cut at 100. */
    thresholds_capped: number | null;
  } | null;
  /** The last day of this domain whose totals are in the daily tables, or null. */
  rollup_day: string | null;
  /** The status of the last checks run (Phase 4, Q99), or null before the first run. */
  checks_status: {
    started_at: string | null;
    ended_at: string | null;
    last_ok_at: string | null;
    steps: Partial<Record<CheckStep, CheckCode>>;
    /** The health share (requests) and the safety share (hashes) of the last run. */
    health_share: number | null;
    safety_share: number | null;
    /** The numbers of the last run. */
    counts: Partial<Record<keyof ChecksCounts, number>>;
  } | null;
  /** Why the checks run needs the owner's attention. Empty when it does not. */
  checks_warnings: ChecksWarning[];
}

/** What `usagePart()` needs to know of the install for the checks warnings. */
export interface ChecksNoteInput {
  /** The time of the request. */
  now: number;
  /** A step of the checks run is on: `LINK_HEALTH`, a Safe Browsing key, or a Fathom token. */
  checksOn: boolean;
}

/** The warnings of the checks run (see `ChecksWarning`). */
export function checksWarnings(
  status: UsageNotes["checks_status"],
  input: ChecksNoteInput,
): ChecksWarning[] {
  if (!status) return input.checksOn ? ["never_ran"] : [];
  const out: ChecksWarning[] = [];
  const started = status.started_at ? Date.parse(status.started_at) : null;
  const ended = status.ended_at ? Date.parse(status.ended_at) : null;
  if (started !== null && (ended === null || ended < started)) {
    if (input.now - started > CHECKS_RUN_MAX_MS) out.push("no_end");
  }
  if (started === null || input.now - started > CHECKS_LATE_MS) out.push("late");
  if (Object.values(status.steps).some((code) => CHECK_FAILED_CODES.includes(code))) {
    out.push("step_failed");
  }
  const fathom = [status.steps.fathom, status.steps.fathom_old];
  if (fathom.some((code) => code !== undefined && FATHOM_WARNING_CODES.includes(code))) {
    out.push("fathom_failed");
  }
  return out;
}

function parseJson(text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string") return null;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isoOrNull(v: unknown): string | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? new Date(v).toISOString()
    : null;
}

function intOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) ? v : null;
}

export function usagePart(
  db: D1Database,
  domainId: number,
  today: number,
  checks: ChecksNoteInput,
): Part<UsageNotes> {
  return {
    statements: [usageToday(db, today), jobSettings(db, domainId)],
    read: ([usage, settings]) => {
      const notes: UsageNotes = {
        clicks_stopped: num(rowsOf<{ clicks_stopped: number }>(usage)[0]?.clicks_stopped) === 1,
        storage_warning: null,
        cron_status: null,
        rollup_day: null,
        checks_status: null,
        checks_warnings: [],
      };
      for (const s of rowsOf<{ domain_id: number; key: string; value: string }>(settings)) {
        if (s.domain_id === 0 && s.key === "storage_warning") {
          const v = parseJson(s.value);
          const at = isoOrNull(v?.at);
          const size = intOrNull(v?.size_bytes);
          const guard = intOrNull(v?.guard_mb);
          if (at !== null && size !== null && guard !== null) {
            notes.storage_warning = { at, size_bytes: size, guard_mb: guard };
          }
        } else if (s.domain_id === 0 && s.key === "cron_status") {
          const v = parseJson(s.value);
          if (!v) continue;
          const steps: NonNullable<UsageNotes["cron_status"]>["steps"] = {};
          const raw = v.steps;
          if (typeof raw === "object" && raw !== null) {
            for (const name of STEP_NAMES) {
              const code = (raw as Record<string, unknown>)[name];
              if ((STEP_CODES as readonly unknown[]).includes(code)) {
                steps[name] = code as (typeof STEP_CODES)[number];
              }
            }
          }
          notes.cron_status = {
            started_at: isoOrNull(v.started_at),
            ended_at: isoOrNull(v.ended_at),
            last_ok_at: isoOrNull(v.last_ok_at),
            lag_days: intOrNull(v.lag_days),
            steps,
            webhooks_due: intOrNull(v.webhooks_due),
            webhooks_failed: intOrNull(v.webhooks_failed),
            thresholds_capped: intOrNull(v.thresholds_capped),
          };
        } else if (s.domain_id === 0 && s.key === "checks_status") {
          const v = parseJson(s.value);
          if (!v) continue;
          const steps: NonNullable<UsageNotes["checks_status"]>["steps"] = {};
          const raw = v.steps;
          if (typeof raw === "object" && raw !== null) {
            for (const name of CHECK_STEPS) {
              const code = (raw as Record<string, unknown>)[name];
              if ((CHECK_CODES as readonly unknown[]).includes(code))
                steps[name] = code as CheckCode;
            }
          }
          const counts: NonNullable<UsageNotes["checks_status"]>["counts"] = {};
          const rawCounts = v.counts;
          if (typeof rawCounts === "object" && rawCounts !== null) {
            for (const name of Object.keys(emptyCounts()) as (keyof ChecksCounts)[]) {
              const n = intOrNull((rawCounts as Record<string, unknown>)[name]);
              if (n !== null) counts[name] = n;
            }
          }
          notes.checks_status = {
            started_at: isoOrNull(v.started_at),
            ended_at: isoOrNull(v.ended_at),
            last_ok_at: isoOrNull(v.last_ok_at),
            steps,
            health_share: intOrNull(v.health_share),
            safety_share: intOrNull(v.safety_share),
            counts,
          };
        } else if (s.domain_id === domainId && s.key === "rollup_day") {
          const day = Number(s.value);
          notes.rollup_day = Number.isSafeInteger(day) ? formatDay(day) : null;
        }
      }
      notes.checks_warnings = checksWarnings(notes.checks_status, checks);
      return notes;
    },
  };
}

/* CSV (shared/csv.ts guards every text cell). */

export const CSV_REPORTS = ["daily", ...DIMS, "variants", "fathom"] as const;
export type CsvReport = (typeof CSV_REPORTS)[number];

/** The daily series as CSV. With bots, the click columns include the bot clicks. */
export function dailyCsv(report: DayReport): string {
  const b = report.bots_included;
  return toCsv(
    [
      "date",
      b ? "clicks_with_bots" : "clicks",
      "estimated_unique_visitors",
      "bot_clicks",
      b ? "imported_clicks_with_bots" : "imported_clicks",
      "imported_bot_clicks",
    ],
    report.series.map((d) => [
      d.date,
      d.clicks,
      d.estimated_uniques,
      d.bots,
      d.imported,
      d.imported_bots,
    ]),
  );
}

/** One breakdown as CSV. Breakdowns never count bot clicks. */
export function breakdownCsv(report: LinkDayReport, dim: BreakdownDim): string {
  return toCsv(
    [dim, "clicks", "imported_clicks"],
    report.breakdowns[dim].map((r) => [r.value, r.clicks, r.imported]),
  );
}

/**
 * The clicks of each targeting rule and A/B variant of a link as CSV (Phase 4). Bot clicks are
 * not counted. A rule or variant that the link no longer has has its ID and no name.
 */
export function variantsCsv(report: LinkDayReport): string {
  return toCsv(
    ["variant", "kind", "id", "name", "destination", "clicks"],
    report.variants.map((v) => [v.variant, v.kind, v.id, v.name, v.destination, v.clicks]),
  );
}

/**
 * The Fathom numbers of a link as CSV (Q120): each day and source of the matched rows, on the
 * days of the report's `fathom`. A source is text that visitors can make, so it goes through the
 * formula guard of shared/csv.ts. `''` is a visit without a source, `(other)` every source that
 * no link uses.
 */
export function fathomCsv(rows: FathomCampaignRow[]): string {
  return toCsv(
    ["date", "source", "visits", "conversions"],
    rows.map((r) => [formatDay(r.day), r.source, num(r.visits), num(r.conversions)]),
  );
}
