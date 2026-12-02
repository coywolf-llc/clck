import { buildDestination, type QueryMode } from "../../shared/build-url";
import { channelSlug, channelSlugProblem, checkDestination } from "../../shared/link-rules";
import { normalizeSlug, SLUG_PROBLEM_TEXT, slugProblem } from "../../shared/slug";
import type { Targeting } from "../../shared/targeting";
import { applyChannel, applyTemplate } from "../../shared/templates";
import { normalizeUtm, type Utm, type UtmInput } from "../../shared/utm";
import { ApiError } from "./api/client";
import { formatNumber, longDate } from "./reports";
import type { Me } from "./state";
import type { ChannelItem } from "./templates";

/** A link as the admin API returns it. */
export interface LinkItem {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  title: string | null;
  status_code: 301 | 302 | 307 | 308;
  query_mode: "pass" | "drop";
  utm: {
    source: string | null;
    medium: string | null;
    campaign: string | null;
    term: string | null;
    content: string | null;
    extra: Record<string, string>;
  };
  tags: string[];
  note: string | null;
  source: string;
  external_key: string | null;
  /** The group of a main link and its channel links (Q72), or null. */
  group_id: number | null;
  /** The channel key of a channel link, or null. */
  channel: string | null;
  /** Only in the list of one domain: the number of channel links of a main link (Q92). */
  channel_links?: number;
  created_at: string;
  updated_at: string;
  /** Only in the "All domains" list. */
  domain?: string;
  /** Only in a list with `stats=1`: the click numbers of the link, without bots. */
  stats?: LinkStats | null;
  /* The redirect rules (Phase 4). Never the password, its hash, or the lock. */
  /** The expiry (ISO 8601, UTC), or null. */
  expires_at: string | null;
  /** The click limit, or null. */
  max_clicks: number | null;
  /** The clicks that count toward `max_clicks`: since the limit was set, without bots. */
  counted_clicks: number;
  has_password: boolean;
  preview: boolean;
  path_passthrough: boolean;
  /** Country and device rules and the A/B split (shared/targeting.ts), or null. */
  targeting: Targeting | null;
  /** False when the link no longer redirects: `inactive_reason` says why. */
  active: boolean;
  inactive_reason: InactiveReason | null;
}

/** Why a link no longer redirects. */
export type InactiveReason = "expired" | "limit_reached";

/**
 * The lock of a link password (Q103), in the admin answers of one link and of its report:
 * `locked_until` while the password form is locked, and `fails`, the wrong passwords in a
 * row. Null for a link without a password.
 */
export interface PasswordLock {
  locked_until: string | null;
  fails: number;
}

/** One note about the rules of a link, for the links list and link analytics. */
export interface RuleNote {
  text: string;
  /** True for a link that no longer redirects. The text says it too, never the color alone. */
  warn: boolean;
}

type RuleFields = Pick<
  LinkItem,
  | "expires_at"
  | "max_clicks"
  | "counted_clicks"
  | "has_password"
  | "preview"
  | "path_passthrough"
  | "targeting"
  | "inactive_reason"
>;

/**
 * The notes of Main.dc.html for the rules of a link: "Expired", "Click limit reached",
 * "Expires Jan 31, 2027", "37 of 100 clicks", "Password protected", "Targeting", "A/B test",
 * "Preview page", and "Path passthrough". Dates are UTC, as on every report screen. A link of
 * an older answer without these fields gets no note.
 */
export function ruleNotes(link: Partial<RuleFields>): RuleNote[] {
  const notes: RuleNote[] = [];
  if (link.inactive_reason === "expired") notes.push({ text: "Expired", warn: true });
  if (link.inactive_reason === "limit_reached") {
    notes.push({ text: "Click limit reached", warn: true });
  }
  if (link.expires_at && link.inactive_reason !== "expired") {
    notes.push({ text: `Expires ${longDate(link.expires_at.slice(0, 10))}`, warn: false });
  }
  if (typeof link.max_clicks === "number" && link.inactive_reason !== "limit_reached") {
    notes.push({
      text: `${formatNumber(link.counted_clicks ?? 0)} of ${formatNumber(link.max_clicks)} clicks`,
      warn: false,
    });
  }
  if (link.has_password) notes.push({ text: "Password protected", warn: false });
  if (link.targeting && link.targeting.rules.length > 0) {
    notes.push({ text: "Targeting", warn: false });
  }
  if (link.targeting && link.targeting.split.length > 0) {
    notes.push({ text: "A/B test", warn: false });
  }
  if (link.preview) notes.push({ text: "Preview page", warn: false });
  if (link.path_passthrough) notes.push({ text: "Path passthrough", warn: false });
  return notes;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * The value of `<input type="datetime-local">` for an ISO time, in the time zone of the
 * browser: `2027-01-31T23:59`. Seconds are dropped.
 */
export function localInputValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * The UTC time (ISO 8601 with `Z`) of a `datetime-local` value, read in the time zone of the
 * browser, or null when the value is not a date and time that exists (February 30).
 */
export function utcFromLocalInput(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/.exec(
    value.trim(),
  );
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x))) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return null;
  const date = new Date(y, mo - 1, d, h, mi, sec);
  // The Date constructor moves February 30 to March 2: such a day does not exist.
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date.toISOString();
}

/** The time zone of the browser, for example "America/Chicago", or null. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** The click numbers of a link in the links list (`stats=1`). */
export interface LinkStats {
  /** All-time clicks without bots, with imported clicks and the YOURLS counter. */
  all_time: number;
  /** Clicks of each of the last 14 UTC days, oldest first, today last. */
  last_14_days: number[];
}

/** The base of short links on a domain, as visitors use it. */
export function shortBase(me: Me, hostname: string): string {
  if (me.localMode) {
    return `${location.protocol}//${hostname}${location.port ? `:${location.port}` : ""}`;
  }
  return `https://${hostname}`;
}

export const SOURCE_LABELS: Record<string, string> = {
  admin: "Admin",
  api: "API",
  emdash: "EmDash",
  "yourls-import": "YOURLS import",
  "csv-import": "CSV import",
};

/** The answer of `POST …/links` and of "Add channel": the main link first. */
export interface MadeLinks {
  link: LinkItem;
  links: (LinkItem & { created: boolean })[];
  /** Channels whose link was deleted before. They are not made again (Q76). */
  skipped: { channel: string; id: number; slug: string; reason: string }[];
}

/** "links.example.com/spring-sale" from a short URL: the text that a person reads. */
export function shortText(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

/**
 * The text for a `429 budget_reached` (Q79): links with channels count against the day's
 * write budget, which resets at 00:00 UTC. One link without channels is never refused.
 */
export function budgetText(error: ApiError, now = Date.now()): string {
  const at = error.retryAt ? Date.parse(error.retryAt) : Number.NaN;
  const next = Number.isFinite(at) ? at : (Math.floor(now / 86_400_000) + 1) * 86_400_000;
  const hours = Math.max(1, Math.round((next - now) / 3_600_000));
  return `Today's write limit is reached. Links with channels count against it. It resets at 00:00 UTC, in about ${hours} ${hours === 1 ? "hour" : "hours"}. A link without channels can still be made now.`;
}

/** The message for an error of a request that makes links. */
export function makeLinksMessage(error: unknown, fallback: (e: unknown) => string): string {
  if (error instanceof ApiError && error.code === "budget_reached") return budgetText(error);
  return fallback(error);
}

/** The text that stands for the slug of a link that is not made yet, in a final URL. */
const SLUG_TOKEN = "{slug}";

/** What the new-link form gives `previewLinks()`. */
export interface PreviewInput {
  destination: string;
  /** The slug as typed, or null for a random slug. */
  slug: string | null;
  caseSensitive: boolean;
  queryMode: QueryMode;
  /** The values of the chosen template, as the API returns them. */
  template: Utm | null;
  /** The values typed for the link. They win over the template, field by field (Q75). */
  utm: UtmInput | null;
  channels: Pick<ChannelItem, "key" | "name" | "source" | "medium" | "suffix">[];
}

export interface PreviewLink {
  /** The channel key, or null for the main link. */
  channel: string | null;
  /** The channel name, or null for the main link. */
  name: string | null;
  /** The slug as the server stores it. With a random slug: `{slug}` and the ending. */
  slug: string;
  /** True when the slug is random: it is made when the link is saved. */
  random: boolean;
  /** Where the link sends a visitor without a query string, or null without a valid destination. */
  final: string | null;
  /** Why the server would refuse this link, or null. */
  problem: string | null;
}

/**
 * The links that `POST /links` makes for the form's values (Q73 to Q75): the main link,
 * then one link for each channel. It uses the rules of the Worker (shared/templates.ts,
 * shared/link-rules.ts, shared/slug.ts, shared/build-url.ts), so the list shows what the
 * server makes. test/fixtures/channel-links.ts has the cases that the Worker test runs too.
 */
export function previewLinks(input: PreviewInput): PreviewLink[] {
  const random = input.slug === null || input.slug.trim() === "";
  const typed = random ? "" : (input.slug as string).trim();
  const mainSlug = random ? SLUG_TOKEN : normalizeSlug(typed, input.caseSensitive);
  const mainProblem = random ? null : slugProblem(typed);
  let destination: string | null = null;
  try {
    destination = checkDestination(input.destination.trim());
  } catch {
    destination = null;
  }
  let main: Utm | null = null;
  let utmProblem: string | null = null;
  try {
    main = applyTemplate(input.template, input.utm, mainSlug);
  } catch (e) {
    utmProblem = e instanceof Error ? e.message : "A UTM value is not valid.";
  }
  const final = (utm: Utm | null): string | null => {
    if (destination === null || utm === null) return null;
    const url = buildDestination(destination, input.queryMode, normalizeUtm(utm), "");
    // A random slug is not known yet: show where it goes, as {slug}.
    return random ? url.replaceAll(encodeURIComponent(SLUG_TOKEN), SLUG_TOKEN) : url;
  };
  const links: PreviewLink[] = [
    {
      channel: null,
      name: null,
      slug: mainSlug,
      random,
      final: final(main),
      problem: mainProblem ? SLUG_PROBLEM_TEXT[mainProblem] : utmProblem,
    },
  ];
  for (const c of input.channels) {
    const slug = random
      ? channelSlug(SLUG_TOKEN, c.suffix)
      : normalizeSlug(channelSlug(mainSlug, c.suffix), input.caseSensitive);
    const problem = random || mainProblem ? null : channelSlugProblem(slug, c.key);
    links.push({
      channel: c.key,
      name: c.name,
      slug,
      random,
      final: final(main === null ? null : applyChannel(main, c)),
      problem: problem ? problem.message : utmProblem,
    });
  }
  return links;
}
