import type { DayUsage } from "../budget";
import { findDomainByHostname, findDomainByHostnameStatement } from "../db/domains";
import { stmt } from "../db/query";
import { fromPrimary, type Reader } from "../db/replica";
import type { DomainRow, QueryMode, StatusCode } from "../db/types";
import { type ResolveLink, uncacheable } from "../links/resolve";
import { utmOf } from "../links/service";

/** Domain columns, prefixed with d_, and the link columns that a redirect needs. */
interface RedirectRow {
  d_id: number;
  d_hostname: string;
  d_is_primary: 0 | 1;
  d_case_sensitive: 0 | 1;
  d_root_mode: DomainRow["root_mode"];
  d_root_url: string | null;
  d_root_status: 301 | 302;
  d_not_found_mode: DomainRow["not_found_mode"];
  d_default_status: StatusCode;
  d_fathom_site_id: string | null;
  d_fathom_event: string | null;
  d_created_at: number;
  id: number | null;
  destination: string | null;
  status_code: StatusCode | null;
  query_mode: QueryMode | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  utm_extra: string | null;
  deleted_at: number | null;
  path_passthrough: 0 | 1 | null;
  password_hash: string | null;
  preview: 0 | 1 | null;
  expires_at: number | null;
  max_clicks: number | null;
  counted_clicks: number | null;
  targeting: string | null;
  safety_status: string | null;
  safety_checked_at: number | null;
  safety_threat: string | null;
  safety_valid_until: number | null;
  /**
   * Today's `write_usage` numbers as JSON `[click_rows, used rows, clicks_stopped]`. Read only
   * for a limited link, and only when clicks can stop. Null otherwise, and when the day has no
   * row yet.
   */
  usage: string | null;
  /**
   * Today's salt as hex, for the A/B bucket (src/clicks/split.ts, Phase 4 review S6). Read only
   * for a link with targeting, and only with `UNIQUE_VISITORS=on`. Null otherwise, and while the
   * day has no salt yet.
   */
  split_salt: string | null;
}

/**
 * What the lookup found. `primary` is true when the primary database answered (`fromPrimary()`
 * of src/db/replica.ts), and false when a read replica did, or when D1 did not say.
 */
export type RedirectLookup =
  | { kind: "unknown_host"; primary: boolean }
  | { kind: "not_found"; domain: DomainRow; primary: boolean }
  | {
      kind: "link";
      domain: DomainRow;
      link: ResolveLink;
      usage: DayUsage | null;
      /** Today's salt as hex, for the A/B bucket, or null (`RedirectRow.split_salt`). */
      salt: string | null;
      primary: boolean;
    };

/** The usage JSON of the lookup, or null. A value that cannot be read counts as no row. */
function parseUsage(json: string | null): DayUsage | null {
  if (json === null) return null;
  try {
    const [clickRows, usedRows, stopped] = JSON.parse(json) as unknown[];
    if (typeof clickRows !== "number" || typeof usedRows !== "number") return null;
    return { clickRows, usedRows, marked: stopped === 1 };
  } catch {
    return null;
  }
}

/**
 * The hot path (spec section 8). One D1 query finds the domain by host and the link by
 * slug, with both unique indexes. On a domain that is not case-sensitive, the slug is
 * lowercased in SQL. This is the only query that the response needs. The click is
 * recorded later, in `ctx.waitUntil()` (src/app.ts), with the link ID of the result.
 *
 * Phase 4 (docs/plan-phase-4.md, section 3, Q127): the same query reads the columns of the
 * link rules, and for a limited link (`max_clicks` is set) today's `write_usage` row, in a
 * sub-select inside `CASE`. So only a limited link reads that row: measured on the local D1,
 * 2 rows read for a link without a limit (also with 16 KB of targeting), 3 for a limited link,
 * and 1 for a slug that is not a link. `readUsageRow` is false when clicks cannot stop (the
 * Workers Paid plan values): then no link reads the row. `day` is the UTC day of the request.
 *
 * Phase 4 review (S6): for a link with targeting, the same query also reads today's salt, in a
 * second sub-select inside `CASE`, for the A/B bucket of a visitor. Only with `readSalt`
 * (`UNIQUE_VISITORS=on`, the only case in which the bucket reads the address). Measured on the
 * local D1: 3 rows read for a link with targeting (D1 counts the search for a salt as 1 row also
 * when the day has no salt yet), 2 with `UNIQUE_VISITORS=off`, and 4
 * for a limited link with targeting. Other links read no more rows than before.
 *
 * `db` is the D1 binding (the primary) or the session reader of a visitor's request
 * (src/db/replica.ts). The query runs with `all()`, not `first()`, so that the result has D1's
 * `meta`: the lookup says whether the primary answered (`primary`).
 */
export async function lookupRedirect(
  db: Reader,
  hostname: string,
  slug: string,
  day: number,
  readUsageRow: boolean,
  readSalt = false,
): Promise<RedirectLookup> {
  const { results, meta } = await stmt(
    db,
    `SELECT d.id AS d_id, d.hostname AS d_hostname, d.is_primary AS d_is_primary,
       d.case_sensitive AS d_case_sensitive, d.root_mode AS d_root_mode, d.root_url AS d_root_url,
       d.root_status AS d_root_status, d.not_found_mode AS d_not_found_mode,
       d.default_status AS d_default_status, d.fathom_site_id AS d_fathom_site_id,
       d.fathom_event AS d_fathom_event, d.created_at AS d_created_at,
       l.id, l.destination, l.status_code, l.query_mode, l.utm_source, l.utm_medium,
       l.utm_campaign, l.utm_term, l.utm_content, l.utm_extra, l.deleted_at,
       l.path_passthrough, l.password_hash, l.preview, l.expires_at, l.max_clicks,
       l.counted_clicks, l.targeting, l.safety_status, l.safety_checked_at, l.safety_threat,
       l.safety_valid_until,
       CASE WHEN l.max_clicks IS NOT NULL AND ?4 = 1 THEN
         (SELECT json_array(u.click_rows,
                            u.click_rows + u.import_rows + u.cron_rows + u.api_rows,
                            u.clicks_stopped)
          FROM write_usage u WHERE u.day = ?3)
       END AS usage,
       CASE WHEN l.targeting IS NOT NULL AND ?5 = 1 THEN
         (SELECT hex(s.salt) FROM salts s WHERE s.day = ?3)
       END AS split_salt
     FROM domains d
     LEFT JOIN links l
       ON l.domain_id = d.id
      AND l.slug = CASE WHEN d.case_sensitive = 1 THEN ?1 ELSE lower(?1) END
     WHERE d.hostname = ?2`,
    slug,
    hostname,
    day,
    readUsageRow ? 1 : 0,
    readSalt ? 1 : 0,
  ).all<RedirectRow>();
  const primary = fromPrimary(meta);
  const row = results[0];
  if (!row) return { kind: "unknown_host", primary };
  const domain: DomainRow = {
    id: row.d_id,
    hostname: row.d_hostname,
    is_primary: row.d_is_primary,
    case_sensitive: row.d_case_sensitive,
    root_mode: row.d_root_mode,
    root_url: row.d_root_url,
    root_status: row.d_root_status,
    not_found_mode: row.d_not_found_mode,
    default_status: row.d_default_status,
    fathom_site_id: row.d_fathom_site_id,
    fathom_event: row.d_fathom_event,
    created_at: row.d_created_at,
  };
  if (row.id === null || row.destination === null) return { kind: "not_found", domain, primary };
  const link: ResolveLink = {
    id: row.id,
    destination: row.destination,
    status_code: row.status_code ?? 301,
    query_mode: row.query_mode ?? "pass",
    deleted_at: row.deleted_at,
    path_passthrough: row.path_passthrough ?? 0,
    password_hash: row.password_hash,
    preview: row.preview ?? 0,
    expires_at: row.expires_at,
    max_clicks: row.max_clicks,
    counted_clicks: row.counted_clicks ?? 0,
    targeting: row.targeting,
    safety_status: row.safety_status,
    safety_checked_at: row.safety_checked_at,
    safety_threat: row.safety_threat,
    safety_valid_until: row.safety_valid_until,
    utm: utmOf({
      utm_source: row.utm_source,
      utm_medium: row.utm_medium,
      utm_campaign: row.utm_campaign,
      utm_term: row.utm_term,
      utm_content: row.utm_content,
      utm_extra: row.utm_extra,
    }),
  };
  const salt = typeof row.split_salt === "string" && row.split_salt !== "" ? row.split_salt : null;
  return { kind: "link", domain, link, usage: parseUsage(row.usage), salt, primary };
}

/**
 * The lookup of a visitor's `GET` or `HEAD` (spec section 8, step 1), with read replicas.
 * `reader` is the session of the request (`replicaReader()` of src/db/replica.ts), and `db` is
 * the D1 binding, which always reads the primary.
 *
 * The lookup runs on the session first, so a replica near the visitor can answer. Its answer
 * is used when the primary gave it, or when it is a link without a rule (`uncacheable()` of
 * src/links/resolve.ts is false: no expiry, no click limit, no password, no targeting, and a
 * Safe Browsing state of `ok` or none). Such a link may redirect the old way for a moment
 * after a change: the same kind of window as `Cache-Control: private, max-age=90` on a 301.
 *
 * Every other answer of a replica is read again on the primary, with the same query:
 * - a miss (`unknown_host` or `not_found`), so a link or a domain made a moment ago works at
 *   once, and a replica that is behind never answers with a 404;
 * - a link with a rule, so the rule is checked on the rows of now: a new password ends the old
 *   grants, a click limit counts on the counter of now, and an expiry, targeting, and a Safe
 *   Browsing state are the ones of now. Today's usage row and salt come from the primary too.
 */
export async function lookupForVisitor(
  db: D1Database,
  reader: Reader,
  hostname: string,
  slug: string,
  day: number,
  readUsageRow: boolean,
  readSalt = false,
): Promise<RedirectLookup> {
  const near = await lookupRedirect(reader, hostname, slug, day, readUsageRow, readSalt);
  if (near.primary || (near.kind === "link" && !uncacheable(near.link))) return near;
  return lookupRedirect(db, hostname, slug, day, readUsageRow, readSalt);
}

/**
 * The domain of a hostname for a visitor's request whose path is never a link (a slug that
 * breaks the rules), for the not-found behavior of the domain. It reads the session first, and
 * reads the primary again only when the session found no domain and the primary did not
 * answer: a domain added a moment ago works at once.
 */
export async function domainForVisitor(
  db: D1Database,
  reader: Reader,
  hostname: string,
): Promise<DomainRow | null> {
  const { results, meta } = await findDomainByHostnameStatement(reader, hostname).all<DomainRow>();
  const domain = results[0] ?? null;
  if (domain || fromPrimary(meta)) return domain;
  return findDomainByHostname(db, hostname);
}

/**
 * The redirect response. 301 and 308 get `Cache-Control: private, max-age=90`, so that
 * browsers do not keep the redirect for long and clicks are still counted. With `noStore` (a
 * link with a rule that a kept redirect would skip, `uncacheable()` in src/links/resolve.ts,
 * Phase 4 review D4), every status gets `Cache-Control: no-store`. No Referrer-Policy header
 * (spec section 8).
 */
export function redirectResponse(location: string, status: StatusCode, noStore = false): Response {
  const headers = new Headers({ Location: location });
  if (noStore) headers.set("Cache-Control", "no-store");
  else if (status === 301 || status === 308) {
    headers.set("Cache-Control", "private, max-age=90");
  }
  return new Response(null, { status, headers });
}
