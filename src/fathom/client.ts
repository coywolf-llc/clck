import { formatDay } from "../../shared/day";
import { fathomEventProblem, isFathomSiteId } from "../../shared/schemas";
import type { AppEnv } from "../env";
import { type OutboundRuntime, sendOutbound } from "../outbound/fetch";

/**
 * The Fathom API client (docs/plan-phase-4.md, section 3, "Fathom", Q118 to Q121): base
 * `https://api.usefathom.com/v1`, three paths, and one function that sends a request.
 *
 * - Only these paths: `/sites` (the sites of the token, for the owner's site list),
 *   `/sites/{site_id}/events` (the event names of a site), and `/aggregations` (the numbers of
 *   the checks run). `fathomUrl()` builds a URL only from them.
 * - `fathomGet()` is the one function that sends a request. It goes through `sendOutbound()`
 *   of src/outbound/fetch.ts, which sends the read method only, with its fixed headers (the
 *   only address in them is the constant Workers address), and a time limit. This file names
 *   no other method (a test reads the source). The token is read-only too: docs/setup.md asks
 *   for one with "Read some sites".
 * - The token goes only in `Authorization: Bearer <token>`. It is never in a URL, never logged,
 *   never returned, and never in an error: a failure is a fixed code.
 * - A request has the site ID, the event name, the dates, and the grouping fields. Never a
 *   slug, a click value, an IP address, or anything else of a visitor. CLCK never sends click
 *   data to Fathom (spec section 9).
 * - A site ID must match `^[A-Za-z0-9]{1,32}$` (shared/schemas.ts), here again before each
 *   call, and goes into a path with `encodeURIComponent()` and into a query with
 *   `URLSearchParams`. An event name is at most 100 characters and goes into the query the
 *   same way.
 */

export const FATHOM_API = "https://api.usefathom.com/v1";

/** The time limit of one Fathom request. */
export const FATHOM_TIMEOUT_MS = 10_000;

/**
 * The most bytes of an aggregation answer that are read. 1,000 rows with a campaign and a
 * source of 100 characters each are about 270 KB. A longer answer is the code `large`.
 */
export const FATHOM_ANSWER_MAX_BYTES = 512 * 1024;

/** The most bytes of a list of sites or events (100 sites, or 1,000 event names). */
export const FATHOM_LIST_MAX_BYTES = 256 * 1024;

/**
 * The rows of one aggregation answer (`limit`). Fathom has no pages for this endpoint: an
 * answer with this many rows may be cut (src/fathom/pull.ts).
 */
export const FATHOM_ROWS_MAX = 1000;

/** The sites of one list call (Fathom allows 1 to 100). */
export const FATHOM_SITES_MAX = 100;

/**
 * Why a call has no answer:
 * - `auth`: Fathom refused the token (`401`), or the token cannot be sent.
 * - `forbidden`: the token may not read this (`403`). A "Read some sites" token cannot list
 *   the sites of the account.
 * - `site`: the site or the event was not found, or the token cannot read it (`404`). Also a
 *   site ID or an event name that is not valid: then nothing is sent.
 * - `refused`: Fathom understood the request and refused it (`400` or `422`), for example a
 *   grouping that the entity does not take.
 * - `rate`: Fathom's rate limit (`429`).
 * - `limit`: the invocation has no requests to other hosts left.
 * - `large`: the answer was longer than the bytes allowed.
 * - `error`: no answer (DNS, connection, the time limit), another status, or a body that is
 *   not JSON.
 */
export type FathomFailure =
  | "auth"
  | "forbidden"
  | "site"
  | "refused"
  | "rate"
  | "limit"
  | "large"
  | "error";

export type FathomResult<T> = { ok: true; value: T } | { ok: false; code: FathomFailure };

/** `FATHOM_API_TOKEN`, trimmed, or null when it is not set. Never logged or returned. */
export function fathomToken(env: Pick<AppEnv, "FATHOM_API_TOKEN">): string | null {
  const token = typeof env.FATHOM_API_TOKEN === "string" ? env.FATHOM_API_TOKEN.trim() : "";
  return token === "" ? null : token;
}

/** The paths of the client. No other path can be built. */
export type FathomPath =
  | { path: "sites" }
  | { path: "events"; siteId: string }
  | { path: "aggregations" };

/** The URL of a path and its query, or null when the site ID of the path is not valid. */
export function fathomUrl(target: FathomPath, query: Record<string, string>): string | null {
  let path: string;
  if (target.path === "sites") path = "/sites";
  else if (target.path === "events") {
    if (!isFathomSiteId(target.siteId)) return null;
    path = `/sites/${encodeURIComponent(target.siteId)}/events`;
  } else path = "/aggregations";
  const search = new URLSearchParams(query).toString();
  return `${FATHOM_API}${path}${search ? `?${search}` : ""}`;
}

/** What one call needs besides its path: the token, the `fetch`, and the limits. */
export interface FathomCall {
  token: string;
  runtime: OutboundRuntime;
  /** The time limit of the request. Default `FATHOM_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** The most bytes of the answer that are read. */
  maxBytes: number;
}

/** The answer of one call: its JSON, and the bytes that were read for it. */
export interface FathomAnswer {
  data: unknown;
  bytes: number;
}

/**
 * The one function that sends a Fathom request, with the read method only (`sendOutbound()`).
 * Never throws, never logs. Every failure is a fixed code (`FathomFailure`).
 */
async function fathomGet(
  target: FathomPath,
  query: Record<string, string>,
  call: FathomCall,
): Promise<FathomResult<FathomAnswer>> {
  const url = fathomUrl(target, query);
  if (url === null) return { ok: false, code: "site" };
  const answer = await sendOutbound(
    {
      kind: "fathom",
      url,
      timeoutMs: call.timeoutMs ?? FATHOM_TIMEOUT_MS,
      maxBodyBytes: call.maxBytes,
      key: call.token,
    },
    call.runtime,
  );
  if (!answer.ok) {
    if (answer.code === "limit") return { ok: false, code: "limit" };
    if (answer.code === "too_large") return { ok: false, code: "large" };
    // A token that is not visible ASCII is never sent (`blocked`): it is not valid.
    if (answer.code === "blocked") return { ok: false, code: "auth" };
    return { ok: false, code: "error" };
  }
  if (answer.status === 401) return { ok: false, code: "auth" };
  if (answer.status === 403) return { ok: false, code: "forbidden" };
  if (answer.status === 404) return { ok: false, code: "site" };
  if (answer.status === 400 || answer.status === 422) return { ok: false, code: "refused" };
  if (answer.status === 429) return { ok: false, code: "rate" };
  if (answer.status !== 200 || answer.body === null) return { ok: false, code: "error" };
  try {
    const data: unknown = JSON.parse(new TextDecoder().decode(answer.body));
    return { ok: true, value: { data, bytes: answer.body.byteLength } };
  } catch {
    return { ok: false, code: "error" };
  }
}

/** A site of the owner's list. */
export interface FathomSite {
  id: string;
  name: string;
}

/** The `data` list of a list answer, or null when the answer is not a list object. */
function listData(data: unknown): { items: unknown[]; more: boolean } | null {
  if (typeof data !== "object" || data === null) return null;
  const o = data as { data?: unknown; has_more?: unknown };
  if (!Array.isArray(o.data)) return null;
  return { items: o.data, more: o.has_more === true };
}

/** Text of an answer for the admin: at most `max` characters, without control characters. */
function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are removed.
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return text === "" ? null : [...text].slice(0, max).join("");
}

/**
 * The first 100 sites that the token can list (`GET /sites`). A "Read some sites" token gets
 * `forbidden` or an empty list (Fathom's docs: listing sites needs "Read all sites" or full
 * access): the owner then types the site ID. Only sites with a valid ID are listed.
 */
export async function listSites(
  call: Omit<FathomCall, "maxBytes">,
): Promise<FathomResult<{ sites: FathomSite[]; more: boolean }>> {
  const answer = await fathomGet(
    { path: "sites" },
    { limit: String(FATHOM_SITES_MAX) },
    { ...call, maxBytes: FATHOM_LIST_MAX_BYTES },
  );
  if (!answer.ok) return answer;
  const list = listData(answer.value.data);
  if (!list) return { ok: false, code: "error" };
  const sites: FathomSite[] = [];
  for (const item of list.items) {
    if (typeof item !== "object" || item === null) continue;
    const { id, name } = item as { id?: unknown; name?: unknown };
    if (!isFathomSiteId(id)) continue;
    sites.push({ id, name: cleanText(name, 200) ?? id });
  }
  return { ok: true, value: { sites, more: list.more } };
}

/**
 * The event names of a site (`GET /sites/{site_id}/events`), sorted by Fathom, up to 1,000.
 * Only names that can be stored as the conversion event are listed.
 */
export async function listEvents(
  siteId: string,
  call: Omit<FathomCall, "maxBytes">,
): Promise<FathomResult<{ events: string[]; more: boolean }>> {
  if (!isFathomSiteId(siteId)) return { ok: false, code: "site" };
  const answer = await fathomGet(
    { path: "events", siteId },
    {},
    { ...call, maxBytes: FATHOM_LIST_MAX_BYTES },
  );
  if (!answer.ok) return answer;
  const list = listData(answer.value.data);
  if (!list) return { ok: false, code: "error" };
  const events: string[] = [];
  for (const item of list.items) {
    if (typeof item !== "object" || item === null) continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const trimmed = name.trim();
    if (fathomEventProblem(trimmed) === null && !events.includes(trimmed)) events.push(trimmed);
  }
  return { ok: true, value: { events, more: list.more } };
}

/** One aggregation of the pull: the visits of a site, or the conversions of one event. */
export type AggregationQuery =
  | { entity: "pageview"; siteId: string; from: number; to: number }
  | { entity: "event"; siteId: string; event: string; from: number; to: number };

/**
 * The query of one aggregation (Q119): the UTC days `from` to `to`, grouped by day, campaign,
 * and source, the newest day first, at most `FATHOM_ROWS_MAX` rows. Null when the site ID or
 * the event name is not valid: then nothing is sent.
 */
export function aggregationQuery(q: AggregationQuery): Record<string, string> | null {
  if (!isFathomSiteId(q.siteId)) return null;
  const common = {
    date_grouping: "day",
    field_grouping: "utm_campaign,utm_source",
    date_from: `${formatDay(q.from)} 00:00:00`,
    date_to: `${formatDay(q.to)} 23:59:59`,
    timezone: "UTC",
    sort_by: "timestamp:desc",
    limit: String(FATHOM_ROWS_MAX),
  };
  if (q.entity === "pageview") {
    return { entity: "pageview", entity_id: q.siteId, aggregates: "visits", ...common };
  }
  if (fathomEventProblem(q.event) !== null) return null;
  return {
    entity: "event",
    site_id: q.siteId,
    entity_name: q.event,
    aggregates: "conversions",
    ...common,
  };
}

/**
 * One aggregation (`GET /aggregations`). The answer is a list of objects with text values;
 * src/fathom/pull.ts reads it. `site` when the site ID or the event name is not valid (nothing
 * is sent then).
 */
export async function aggregate(
  q: AggregationQuery,
  call: FathomCall,
): Promise<FathomResult<FathomAnswer>> {
  const query = aggregationQuery(q);
  if (query === null) return { ok: false, code: "site" };
  return fathomGet({ path: "aggregations" }, query, call);
}
