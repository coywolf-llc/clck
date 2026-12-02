import { buildDestination } from "../../shared/build-url";
import { first } from "../db/query";
import type { DomainRow, QueryMode, StatusCode } from "../db/types";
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
}

export type RedirectLookup =
  | { kind: "unknown_host" }
  | { kind: "not_found"; domain: DomainRow }
  | { kind: "link"; domain: DomainRow; linkId: number; response: Response };

/**
 * The hot path (spec section 8). One D1 query finds the domain by host and the link by
 * slug, with both unique indexes. On a domain that is not case-sensitive, the slug is
 * lowercased in SQL. This is the only query that the response needs. The click is
 * recorded later, in `ctx.waitUntil()` (src/app.ts), with the link ID of the result.
 */
export async function lookupRedirect(
  db: D1Database,
  hostname: string,
  slug: string,
  incomingSearch: string,
): Promise<RedirectLookup> {
  const row = await first<RedirectRow>(
    db,
    `SELECT d.id AS d_id, d.hostname AS d_hostname, d.is_primary AS d_is_primary,
       d.case_sensitive AS d_case_sensitive, d.root_mode AS d_root_mode, d.root_url AS d_root_url,
       d.root_status AS d_root_status, d.not_found_mode AS d_not_found_mode,
       d.default_status AS d_default_status, d.fathom_site_id AS d_fathom_site_id,
       d.fathom_event AS d_fathom_event, d.created_at AS d_created_at,
       l.id, l.destination, l.status_code, l.query_mode, l.utm_source, l.utm_medium,
       l.utm_campaign, l.utm_term, l.utm_content, l.utm_extra, l.deleted_at
     FROM domains d
     LEFT JOIN links l
       ON l.domain_id = d.id
      AND l.slug = CASE WHEN d.case_sensitive = 1 THEN ?1 ELSE lower(?1) END
     WHERE d.hostname = ?2`,
    slug,
    hostname,
  );
  if (!row) return { kind: "unknown_host" };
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
  if (row.id === null || row.destination === null || row.deleted_at !== null) {
    return { kind: "not_found", domain };
  }
  const location = buildDestination(
    row.destination,
    row.query_mode ?? "pass",
    utmOf({
      utm_source: row.utm_source,
      utm_medium: row.utm_medium,
      utm_campaign: row.utm_campaign,
      utm_term: row.utm_term,
      utm_content: row.utm_content,
      utm_extra: row.utm_extra,
    }),
    incomingSearch,
  );
  return {
    kind: "link",
    domain,
    linkId: row.id,
    response: redirectResponse(location, row.status_code ?? 301),
  };
}

/**
 * The redirect response. 301 and 308 get `Cache-Control: private, max-age=90`, so that
 * browsers do not keep the redirect for long and clicks are still counted. No
 * Referrer-Policy header (spec section 8).
 */
export function redirectResponse(location: string, status: StatusCode): Response {
  const headers = new Headers({ Location: location });
  if (status === 301 || status === 308) headers.set("Cache-Control", "private, max-age=90");
  return new Response(null, { status, headers });
}
