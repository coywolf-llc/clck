import { all, type Param, stmt } from "./query";

/**
 * "Your sites" of a domain (migrations/0023_sites.sql, docs/spec.md section 12): the sites of
 * the user, each with the UTM template that "Share to CLCK" offers for its links. A site covers
 * its subdomains. Every statement names one domain, and the template is always read on the
 * domain of the site, so a site never shows or takes a template of another domain.
 */

/** A site as the admin API shows it: with the name of its template, or nulls. */
export interface SiteRow {
  domain_id: number;
  host: string;
  template_id: number | null;
  template_name: string | null;
  created_at: number;
  updated_at: number;
}

const SITE_COLUMNS = `s.domain_id, s.host, t.id AS template_id, t.name AS template_name,
       s.created_at, s.updated_at`;

/** The sites of one domain, by host. */
export function listSites(db: D1Database, domainId: number): Promise<SiteRow[]> {
  return all<SiteRow>(
    db,
    `SELECT ${SITE_COLUMNS}
     FROM sites s
     LEFT JOIN utm_templates t ON t.domain_id = s.domain_id AND t.id = s.template_id
     WHERE s.domain_id = ?1
     ORDER BY s.host`,
    domainId,
  );
}

/**
 * The sites of every domain on which the user can make links, in one read: every domain for
 * the owner, and for any other user the domains of an `editor` row in `user_domains`. The share
 * screen reads them, to find the domain of a shared link.
 */
export function listSitesForEditor(
  db: D1Database,
  user: { id: number; isOwner: boolean },
): Promise<SiteRow[]> {
  const domains = user.isOwner
    ? "SELECT d.id FROM domains d"
    : "SELECT ud.domain_id FROM user_domains ud WHERE ud.user_id = ?1 AND ud.role = 'editor'";
  return all<SiteRow>(
    db,
    `SELECT ${SITE_COLUMNS}
     FROM sites s
     LEFT JOIN utm_templates t ON t.domain_id = s.domain_id AND t.id = s.template_id
     WHERE s.domain_id IN (${domains})
     ORDER BY s.domain_id, s.host`,
    ...(user.isOwner ? [] : [user.id]),
  );
}

/** One site with the name of its template, for a batch. */
function siteStatement(db: D1Database, domainId: number, host: string): D1PreparedStatement {
  return stmt(
    db,
    `SELECT ${SITE_COLUMNS}
     FROM sites s
     LEFT JOIN utm_templates t ON t.domain_id = s.domain_id AND t.id = s.template_id
     WHERE s.domain_id = ?1 AND s.host = ?2`,
    domainId,
    host,
  );
}

/** Why a write of a site wrote nothing, read in the batch of the write. */
interface SiteCheck {
  count: number;
  found: number;
  template_ok: number;
  is_domain: number;
}

/** The checks of a write of a site, read after the write in the same batch. */
function checkStatement(
  db: D1Database,
  domainId: number,
  host: string,
  templateId: number | null,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT (SELECT COUNT(*) FROM sites c WHERE c.domain_id = ?1) AS count,
       EXISTS (SELECT 1 FROM sites f WHERE f.domain_id = ?1 AND f.host = ?2) AS found,
       (?3 IS NULL OR EXISTS (SELECT 1 FROM utm_templates t WHERE t.domain_id = ?1 AND t.id = ?3))
         AS template_ok,
       EXISTS (SELECT 1 FROM domains d WHERE d.hostname = ?2) AS is_domain`,
    domainId,
    host,
    templateId,
  );
}

export type SiteWrite =
  | { ok: true; site: SiteRow }
  | { ok: false; check: { full: boolean; found: boolean; templateOk: boolean; isDomain: boolean } };

async function writeSite(
  db: D1Database,
  domainId: number,
  host: string,
  templateId: number | null,
  write: D1PreparedStatement,
  max: number | null,
): Promise<SiteWrite> {
  const [written, checked, read] = await db.batch<{ host: string } | SiteCheck | SiteRow>([
    write,
    checkStatement(db, domainId, host, templateId),
    siteStatement(db, domainId, host),
  ]);
  const site = read?.results[0] as SiteRow | undefined;
  if ((written?.results.length ?? 0) > 0 && site) return { ok: true, site };
  const c = checked?.results[0] as SiteCheck | undefined;
  return {
    ok: false,
    check: {
      full: max !== null && (c?.count ?? 0) >= max,
      found: (c?.found ?? 0) === 1,
      templateOk: (c?.template_ok ?? 0) === 1,
      isDomain: (c?.is_domain ?? 0) === 1,
    },
  };
}

/**
 * Adds a site, but only while the domain has fewer than `max` sites, the template (when there is
 * one) is a template of the domain, and the host is not a hostname of the install. All three are
 * read inside the statement, so two requests at the same time cannot pass them. When it writes
 * nothing, the checks of the same batch say why. Throws a UNIQUE error when the domain has the
 * site.
 */
export function insertSite(
  db: D1Database,
  domainId: number,
  host: string,
  templateId: number | null,
  max: number,
  now: number,
): Promise<SiteWrite> {
  const params: Param[] = [domainId, host, templateId, now, max];
  const write = stmt(
    db,
    `INSERT INTO sites (domain_id, host, template_id, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?4
     WHERE (SELECT COUNT(*) FROM sites n WHERE n.domain_id = ?1) < ?5
       AND (?3 IS NULL
            OR EXISTS (SELECT 1 FROM utm_templates t WHERE t.domain_id = ?1 AND t.id = ?3))
       AND NOT EXISTS (SELECT 1 FROM domains d WHERE d.hostname = ?2)
     RETURNING host`,
    ...params,
  );
  return writeSite(db, domainId, host, templateId, write, max);
}

/** Sets the template of a site (NULL: none). The host of a site never changes. */
export function updateSiteTemplate(
  db: D1Database,
  domainId: number,
  host: string,
  templateId: number | null,
  now: number,
): Promise<SiteWrite> {
  const write = stmt(
    db,
    `UPDATE sites SET template_id = ?3, updated_at = ?4
     WHERE domain_id = ?1 AND host = ?2
       AND (?3 IS NULL
            OR EXISTS (SELECT 1 FROM utm_templates t WHERE t.domain_id = ?1 AND t.id = ?3))
     RETURNING host`,
    domainId,
    host,
    templateId,
    now,
  );
  return writeSite(db, domainId, host, templateId, write, null);
}

/** Deletes a site. True when there was one. */
export async function deleteSite(db: D1Database, domainId: number, host: string): Promise<boolean> {
  const result = await stmt(
    db,
    "DELETE FROM sites WHERE domain_id = ?1 AND host = ?2",
    domainId,
    host,
  ).run();
  return (result.meta.changes ?? 0) > 0;
}
