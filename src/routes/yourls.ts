import { normalizeSlug } from "../../shared/slug";
import { checkToken, type Scope } from "../auth/api-tokens";
import { first } from "../db/query";
import type { StatsFilter } from "../db/reports";
import type { DomainRow, LinkRow } from "../db/types";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { checkDestination, createLink, ServiceError } from "../links/service";
import { withWriteRoom } from "../links/write-room";
import {
  allTimeClicksPart,
  type DomainLinkTotals,
  domainLinkTotalsPart,
  runParts,
  statsLinksPart,
} from "../reports/service";
import { requestSafety } from "../safety/service";
import { deliverAfterResponse } from "../webhooks/deliver";

/**
 * YOURLS-compatible API (spec section 11): `shorturl`, `expand`, `url-stats`, `stats`, and
 * `db-stats`, with `format=json|xml|simple` (default xml, as in YOURLS). Auth:
 * `signature=<api token>`, the plain form only. The keys, their order, and the messages
 * follow the YOURLS 1.9.2 source (`includes/functions-api.php`, `functions.php`,
 * `functions-shorturls.php`). Differences from YOURLS 1.9: no `ip` key, no `jsonp`, the
 * title is not fetched from the destination, and (Q51) `clicks` has no bot clicks and
 * `limit` of `stats` is at most 100.
 *
 * `clicks` of a link is the same number in every answer: the YOURLS offset of an imported
 * link, plus its live and imported clicks without bots (src/reports/service.ts).
 */

type Output = Record<string, unknown> & { simple?: string };

const UNKNOWN_ACTION: Output = {
  errorCode: 400,
  message: 'Unknown or missing "action" parameter',
  simple: 'Unknown or missing "action" parameter',
};

/** YOURLS dates: `Y-m-d H:i:s`, UTC here. */
function yourlsDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function xmlEscape(text: string): string {
  return text.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The `simple` answer of the stats actions, as in YOURLS. */
const NEED_FORMAT = "Need either XML or JSON format for stats";

/** The most links that one `stats` call returns (Q51). YOURLS has no limit. */
export const STATS_MAX_LIMIT = 100;

function xmlValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        const tag = /^[A-Za-z_][\w.-]*$/.test(k) ? k : "item";
        return `<${tag}>${xmlValue(v)}</${tag}>`;
      })
      .join("");
  }
  return xmlEscape(String(value));
}

/** Like yourls_api_output(): the status code comes from statusCode or errorCode. */
function output(format: string, out: Output): Response {
  const { simple, ...rest } = out;
  const code = Number(rest.statusCode || rest.errorCode || 200) || 200;
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (format === "json") {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify(rest), { status: code, headers });
  }
  if (format === "xml") {
    headers.set("Content-Type", "application/xml; charset=utf-8");
    // YOURLS 1.9 encodes with spatie/array-to-xml, whose root element is `root`.
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<root>${xmlValue(rest)}</root>\n`;
    return new Response(body, { status: code, headers });
  }
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response(simple ?? "", { status: code, headers });
}

/** The largest POST body that is read. The parameters of this API are short. */
const MAX_BODY_BYTES = 16 * 1024;

/** Reads a body of at most MAX_BODY_BYTES. Returns null, and stops reading, when it is larger. */
async function readSmallBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * The parameters of the request, or null when the POST body is too large. This runs
 * before the token check, so a large body is refused before it is read or parsed.
 */
async function params(request: Request): Promise<URLSearchParams | null> {
  const all = new URLSearchParams(new URL(request.url).search);
  if (request.method !== "POST" || request.body === null) return all;
  const length = request.headers.get("Content-Length");
  if (length !== null && !(Number(length) <= MAX_BODY_BYTES)) return null;
  const type = request.headers.get("Content-Type") ?? "";
  const lower = type.toLowerCase();
  if (
    !lower.startsWith("application/x-www-form-urlencoded") &&
    !lower.startsWith("multipart/form-data")
  ) {
    return all;
  }
  // Content-Length can be missing or wrong: count the bytes too.
  const bytes = await readSmallBody(request.body);
  if (bytes === null) return null;
  try {
    const form = await new Response(bytes, { headers: { "Content-Type": type } }).formData();
    for (const [k, v] of form) if (typeof v === "string") all.set(k, v);
  } catch {
    // an unreadable body has no parameters
  }
  return all;
}

/** A link of the domain with this destination and no UTM values (YOURLS "unique URLs"). */
function existingForDestination(
  db: D1Database,
  domainId: number,
  destination: string,
): Promise<LinkRow | null> {
  return first<LinkRow>(
    db,
    `SELECT * FROM links
     WHERE domain_id = ? AND destination = ? AND deleted_at IS NULL
       AND utm_source IS NULL AND utm_medium IS NULL AND utm_campaign IS NULL
       AND utm_term IS NULL AND utm_content IS NULL AND utm_extra IS NULL
     ORDER BY id LIMIT 1`,
    domainId,
    destination,
  );
}

const fail = (code: string, message: string, extra: Output = {}): Output => ({
  status: "fail",
  code,
  message,
  errorCode: "400",
  statusCode: "400",
  ...extra,
});

async function shorturl(
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
  ctx: ExecutionContext,
): Promise<Output> {
  let url = (p.get("url") ?? "").trim();
  // Like YOURLS: a URL without a scheme gets http://.
  if (url !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `http://${url}`;
  const keyword = (p.get("keyword") ?? "").trim();
  const title = (p.get("title") ?? "").trim();
  let destination: string;
  try {
    destination = checkDestination(url);
  } catch {
    return fail("error:nourl", "Missing or malformed URL");
  }
  if (new URL(destination).hostname === domain.hostname) {
    return fail("error:noloop", "URL is a short URL");
  }
  const existing = await existingForDestination(env.DB, domain.id, destination);
  if (existing) {
    const clicks = await allTimeClicks(env.DB, domain.id, existing.id);
    return {
      ...fail(
        "error:url",
        `${destination} already exists in database (short URL: ${domain.hostname}/${existing.slug})`,
      ),
      url: {
        keyword: existing.slug,
        url: destination,
        title: existing.title ?? "",
        date: yourlsDate(existing.created_at),
        clicks,
      },
      title: existing.title ?? "",
      shorturl: `${base}/${existing.slug}`,
      simple: `${base}/${existing.slug}`,
    };
  }
  try {
    // Safe Browsing (Q115), as every create of one link: a match is refused.
    // The write keeps its room in today's write budget, as a write of the REST API (Phase 6
    // review, C2): at the budget the answer is the error of this action, and nothing is written.
    const { link, outbox } = await withWriteRoom(env, ctx, Date.now(), (db) =>
      createLink(
        db,
        domain,
        { destination, slug: keyword || null, title: title || null },
        { userId: null, source: "api" },
        undefined,
        requestSafety(env),
      ),
    );
    // The `links.created` event of the link goes out after the response.
    deliverAfterResponse(ctx, env, domain.id, outbox);
    return {
      url: {
        keyword: link.slug,
        url: link.destination,
        title: link.title ?? "",
        date: yourlsDate(link.created_at),
      },
      status: "success",
      message: `${link.destination} added to database`,
      title: link.title ?? "",
      shorturl: `${base}/${link.slug}`,
      statusCode: 200,
      simple: `${base}/${link.slug}`,
    };
  } catch (e) {
    if (e instanceof ServiceError && e.field === "slug") {
      const shown = normalizeSlug(keyword, domain.case_sensitive === 1);
      return fail("error:keyword", `Short URL ${shown} already exists in database or is reserved`);
    }
    if (e instanceof ServiceError && e.status < 500) return fail("error:nourl", e.message);
    throw e;
  }
}

/** The all-time clicks of one link without bots (Q51), the number of every answer. */
async function allTimeClicks(db: D1Database, domainId: number, linkId: number): Promise<number> {
  const [clicks] = await runParts(db, [allTimeClicksPart(db, domainId, [linkId])] as const);
  return clicks.get(linkId) ?? 0;
}

/**
 * The link of the `shorturl` parameter: a slug, or a full short URL of this domain. Like
 * YOURLS, the site prefix is removed first. Deleted links are not found.
 */
async function linkOfShorturl(
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
): Promise<{ slug: string; link: LinkRow | null }> {
  let keyword = (p.get("shorturl") ?? "").trim();
  // Accept either https://<domain>/abc or abc.
  for (const prefix of [`${base}/`, `https://${domain.hostname}/`, `http://${domain.hostname}/`]) {
    if (keyword.startsWith(prefix)) keyword = keyword.slice(prefix.length);
  }
  const slug = normalizeSlug(keyword, domain.case_sensitive === 1);
  const link = slug
    ? await first<LinkRow>(
        env.DB,
        "SELECT * FROM links WHERE domain_id = ? AND slug = ? AND deleted_at IS NULL",
        domain.id,
        slug,
      )
    : null;
  return { slug, link };
}

async function expand(
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
): Promise<Output> {
  const { slug, link } = await linkOfShorturl(env, domain, p, base);
  if (!link) {
    return {
      keyword: slug,
      simple: "not found",
      message: "Error: short URL not found",
      errorCode: 404,
    };
  }
  return {
    keyword: link.slug,
    shorturl: `${base}/${link.slug}`,
    longurl: link.destination,
    title: link.title ?? "",
    simple: link.destination,
    message: "success",
    statusCode: 200,
  };
}

/** A link as YOURLS lists it in `url-stats` and `stats`, without the `ip` key. */
function statsLink(
  base: string,
  link: Pick<LinkRow, "slug" | "destination" | "title" | "created_at">,
  clicks: number,
) {
  return {
    shorturl: `${base}/${link.slug}`,
    url: link.destination,
    title: link.title ?? "",
    timestamp: yourlsDate(link.created_at),
    clicks,
  };
}

/** `url-stats` (yourls_get_keyword_stats): one link and its clicks. */
async function urlStats(
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
): Promise<Output> {
  const { link } = await linkOfShorturl(env, domain, p, base);
  if (!link) {
    return { statusCode: 404, message: "Error: short URL not found", simple: NEED_FORMAT };
  }
  const clicks = await allTimeClicks(env.DB, domain.id, link.id);
  return {
    statusCode: 200,
    message: "success",
    link: statsLink(base, link, clicks),
    simple: NEED_FORMAT,
  };
}

/** PHP `intval()` of a request value: leading digits with a sign, else 0. */
function intval(value: string | null): number {
  const m = /^\s*([+-]?\d+)/.exec(value ?? "");
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : 0;
}

/** The YOURLS filters. Any other value means `top`, as in YOURLS. */
function statsFilter(value: string | null): StatsFilter {
  switch (value) {
    case "bottom":
    case "last":
      return value;
    case "rand":
    case "random":
      return "random";
    default:
      return "top";
  }
}

/**
 * `stats` (yourls_get_stats): with a `limit` above 0, a page of links in the order of the
 * filter, as `link_1`, `link_2`, …; then the totals of the domain. Without a `limit`, or
 * with `limit` 0, or when the page is empty, there is no `links` key, as in YOURLS.
 * `top` and `bottom` read `link_totals` and today's raw clicks, not the click history.
 */
async function stats(
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
): Promise<Output> {
  const limit = Math.min(intval(p.get("limit")), STATS_MAX_LIMIT);
  const start = Math.min(Math.max(intval(p.get("start")), 0), 1_000_000_000);
  const totals = domainLinkTotalsPart(env.DB, domain.id);
  const out: Output = {};
  let totalsResult: DomainLinkTotals;
  if (limit > 0) {
    const page = statsLinksPart(env.DB, domain.id, statsFilter(p.get("filter")), limit, start);
    const [rows, t] = await runParts(env.DB, [page, totals] as const);
    totalsResult = t;
    if (rows.length > 0) {
      out.links = Object.fromEntries(
        rows.map((row, i) => [`link_${i + 1}`, statsLink(base, row, row.clicks)]),
      );
    }
  } else {
    [totalsResult] = await runParts(env.DB, [totals] as const);
  }
  out.stats = totalsResult;
  out.statusCode = 200;
  out.message = "success";
  out.simple = NEED_FORMAT;
  return out;
}

/** `db-stats` (yourls_get_db_stats): the links of the domain and their clicks. */
async function dbStats(env: AppEnv, domain: DomainRow): Promise<Output> {
  const [totals] = await runParts(env.DB, [domainLinkTotalsPart(env.DB, domain.id)] as const);
  return { "db-stats": totals, statusCode: 200, simple: NEED_FORMAT, message: "success" };
}

type Action = (
  env: AppEnv,
  domain: DomainRow,
  p: URLSearchParams,
  base: string,
  ctx: ExecutionContext,
) => Promise<Output>;

/**
 * The actions and their scopes (spec section 11). One scope of the list is enough. The
 * three stats actions need `links:read` or `stats:read`.
 */
const ACTIONS: Record<string, { scopes: readonly Scope[]; run: Action }> = {
  shorturl: { scopes: ["links:write"], run: shorturl },
  expand: { scopes: ["links:read"], run: expand },
  "url-stats": { scopes: ["links:read", "stats:read"], run: urlStats },
  stats: { scopes: ["links:read", "stats:read"], run: stats },
  "db-stats": { scopes: ["links:read", "stats:read"], run: dbStats },
};

export async function yourlsApi(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
  domain: DomainRow,
): Promise<Response> {
  const p = await params(request);
  if (p === null) {
    const message = "The request body is too large";
    return output("json", { errorCode: 413, message, simple: message });
  }
  const format = (p.get("format") ?? "xml").toLowerCase();
  if (format === "jsonp" || p.has("callback") || p.has("jsonp")) {
    return output("json", {
      errorCode: 400,
      message: "JSONP is not supported. Use format=json.",
      simple: "JSONP is not supported. Use format=json.",
    });
  }
  // Like YOURLS: the token is checked before the action.
  const name = p.get("action") ?? "";
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
  const signature = p.get("signature");
  // Q165: never an OAuth token (`clck_at_`, `clck_rt_`, or any other `clck_xx_` form). A token
  // in a URL or a form is in logs and in browser history. No D1 call for it.
  if (signature !== null && /^clck_[A-Za-z0-9]*_/.test(signature)) {
    const message = "Invalid username or password";
    return output(format, { simple: message, message, errorCode: 403 });
  }
  const check = await checkToken(env.DB, signature, domain, action?.scopes ?? null, ctx);
  if (!check.ok) {
    const message = signature ? "Invalid username or password" : "Please log in";
    return output(format, { simple: message, message, errorCode: 403 });
  }
  if (!action) return output(format, UNKNOWN_ACTION);
  const base = domainBaseUrl(env, new URL(request.url), domain);
  return output(format, await action.run(env, domain, p, base, ctx));
}
