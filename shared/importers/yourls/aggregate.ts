import { OTHER_HOSTS, REFERRER_MAX, referrerHostOf, TOP_REFERRER_HOSTS } from "../../referrer.ts";
import { isBotUserAgent, parseUserAgent } from "../../user-agent.ts";
import type { DayTotal, DimTotal, ImportDim } from "../types.ts";

/**
 * The YOURLS click log as totals for each link and UTC day (Q40). No raw click rows.
 *
 * - `imported` counts clicks without bots, `imported_bots` the bot clicks. A bot is what
 *   the live click calls a bot from the user agent alone (shared/user-agent.ts): no user
 *   agent, an empty one, or one on the `isbot` list.
 * - Breakdowns count clicks without bots, as the daily rollup does: referrer host and
 *   country always, device, browser, and OS when the owner asks for them.
 * - `referrer = 'direct'` (and an empty referrer) means no referrer: the value ''.
 *   Referrer hosts follow the rule of live clicks (shared/referrer.ts): host names only, at
 *   most 253 characters, the 20 hosts with the most clicks for each link and day, and
 *   `(other)` for the rest (Q69). The full referrer is not kept.
 * - The user agent is read here and nowhere else, and it is not kept.
 */

export const BASIC_DIMS: readonly ImportDim[] = ["referrer_host", "country"];
export const ALL_DIMS: readonly ImportDim[] = [
  "referrer_host",
  "country",
  "device",
  "browser",
  "os",
];

/** One click of the log, as the aggregator needs it. */
export interface LogClick {
  referrer: string | null;
  userAgent: string | null;
  country: string | null;
}

/**
 * The counters of one keyword. Flat maps keep the memory small with many link-days:
 * a click count and a bot count for each day, and one count for each day, breakdown, and
 * value, with the key `<day> SEP <breakdown index><value>`.
 */
interface LinkCounts {
  rows: number;
  first: number;
  clicks: Map<number, number>;
  bots: Map<number, number>;
  dims: Map<string, number>;
}

const SEP = "\u0001";

/** The referrer host of a YOURLS referrer, or '' for no referrer and for a value that is not a host. */
export function importedReferrerHost(referrer: string | null): string {
  const text = (referrer ?? "").trim();
  if (text === "" || text.toLowerCase() === "direct") return "";
  return referrerHostOf(text.slice(0, REFERRER_MAX)) ?? "";
}

/** A country code: two letters or digits, as Cloudflare gives them. Else ''. */
export function importedCountry(country: string | null): string {
  const code = (country ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{2}$/.test(code) ? code : "";
}

export class ClickAggregator {
  private readonly links = new Map<string, LinkCounts>();
  private readonly dims: readonly ImportDim[];
  private entries = 0;
  /** The number of counters held. The caller stops when it passes its limit. */
  get size(): number {
    return this.entries;
  }

  constructor(allDims: boolean) {
    this.dims = allDims ? ALL_DIMS : BASIC_DIMS;
  }

  /** Adds one click of the log. `ms` is its UTC time, `day` its UTC day. */
  add(keyword: string, ms: number, day: number, click: LogClick): void {
    let link = this.links.get(keyword);
    if (!link) {
      link = { rows: 0, first: ms, clicks: new Map(), bots: new Map(), dims: new Map() };
      this.links.set(keyword, link);
      this.entries += 1;
    }
    link.rows += 1;
    if (ms < link.first) link.first = ms;
    if (!link.clicks.has(day)) {
      link.clicks.set(day, 0);
      this.entries += 1;
    }
    if (isBotUserAgent(click.userAgent)) {
      link.bots.set(day, (link.bots.get(day) ?? 0) + 1);
      return;
    }
    link.clicks.set(day, (link.clicks.get(day) ?? 0) + 1);
    const ua = this.dims.length > 2 ? parseUserAgent(click.userAgent) : null;
    this.dims.forEach((dim, index) => {
      let value: string;
      if (dim === "referrer_host") value = importedReferrerHost(click.referrer);
      else if (dim === "country") value = importedCountry(click.country);
      else value = (ua?.[dim] as string | null | undefined) ?? "";
      const key = `${day}${SEP}${index}${value}`;
      const before = link.dims.get(key);
      if (before === undefined) this.entries += 1;
      link.dims.set(key, (before ?? 0) + 1);
    });
  }

  /** Every keyword of the log, in the order of its first row. */
  keywords(): IterableIterator<string> {
    return this.links.keys();
  }

  /** The log rows of a keyword (bots too). */
  rowsOf(keyword: string): number {
    return this.links.get(keyword)?.rows ?? 0;
  }

  /** The UTC time of the first click of a keyword, or null. */
  firstClick(keyword: string): number | null {
    return this.links.get(keyword)?.first ?? null;
  }

  /** The days of a keyword, oldest first. */
  days(keyword: string): number[] {
    return [...(this.links.get(keyword)?.clicks.keys() ?? [])].sort((a, b) => a - b);
  }

  /**
   * The total rows of a keyword: one row for each day, and the breakdown rows of each day,
   * with the top-20 rule for referrer hosts. Oldest day first. `link` is what the rows point
   * to (a slug before the link exists, its ID after).
   */
  totals<L>(keyword: string, link: L): { days: DayTotal<L>[]; dims: DimTotal<L>[] } {
    const out = { days: [] as DayTotal<L>[], dims: [] as DimTotal<L>[] };
    const counts = this.links.get(keyword);
    if (!counts) return out;
    // The breakdowns of this one keyword, by day and breakdown.
    const byDay = new Map<number, Map<number, Map<string, number>>>();
    for (const [key, n] of counts.dims) {
      const sep = key.indexOf(SEP);
      const day = Number(key.slice(0, sep));
      const index = Number(key[sep + 1]);
      const value = key.slice(sep + 2);
      let dims = byDay.get(day);
      if (!dims) {
        dims = new Map();
        byDay.set(day, dims);
      }
      let values = dims.get(index);
      if (!values) {
        values = new Map();
        dims.set(index, values);
      }
      values.set(value, n);
    }
    for (const day of this.days(keyword)) {
      out.days.push({
        link,
        day,
        imported: counts.clicks.get(day) ?? 0,
        imported_bots: counts.bots.get(day) ?? 0,
      });
      const dims = byDay.get(day);
      if (!dims) continue;
      this.dims.forEach((dim, index) => {
        const values = dims.get(index);
        if (!values) return;
        for (const [value, imported] of dim === "referrer_host"
          ? topHosts(values)
          : sorted(values)) {
          out.dims.push({ link, day, dim, value, imported });
        }
      });
    }
    return out;
  }
}

function sorted(values: Map<string, number>): [string, number][] {
  return [...values].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The rule of the daily rollup (src/db/stats.ts, Q69): the 20 hosts with the most clicks,
 * ties by host name; the rest in one `(other)` row. '' (no referrer) is not a host: it
 * always keeps its own row.
 */
export function topHosts(values: Map<string, number>): [string, number][] {
  const hosts = [...values]
    .filter(([host]) => host !== "")
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  const out: [string, number][] = hosts.slice(0, TOP_REFERRER_HOSTS);
  const other = hosts.slice(TOP_REFERRER_HOSTS).reduce((sum, [, n]) => sum + n, 0);
  if (other > 0) out.push([OTHER_HOSTS, other]);
  const direct = values.get("");
  if (direct) out.push(["", direct]);
  return out;
}
