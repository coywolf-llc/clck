import { SiteCreateSchema, SitePatchSchema } from "../../shared/schemas";
import { normalizeSiteHost, SITE_HOST_TEXT, SITES_MAX } from "../../shared/tracking";
import { isUniqueViolation } from "../db/query";
import {
  deleteSite,
  insertSite,
  listSites,
  listSitesForEditor,
  type SiteRow,
  type SiteWrite,
  updateSiteTemplate,
} from "../db/sites";
import { parseInput, ServiceError } from "./service";

/**
 * "Your sites" of a domain (docs/spec.md section 12, "Share to CLCK"). The admin API is the only
 * caller: no REST route and no MCP tool. Every member of a domain reads its sites, and editors
 * and the owner change them, as for UTM templates (Q88): the routes check the role. A change
 * changes no link.
 */

export interface SiteView {
  domain_id: number;
  host: string;
  /** A UTM template of the same domain, or null: remove the tracking parameters only. */
  template_id: number | null;
  template_name: string | null;
  created_at: string;
  updated_at: string;
}

export function siteView(row: SiteRow): SiteView {
  return {
    domain_id: row.domain_id,
    host: row.host,
    template_id: row.template_id,
    template_name: row.template_name,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

export async function siteViews(db: D1Database, domainId: number): Promise<SiteView[]> {
  return (await listSites(db, domainId)).map(siteView);
}

/** The sites of every domain on which the user can make links (the share screen). */
export async function editorSiteViews(
  db: D1Database,
  user: { id: number; isOwner: boolean },
): Promise<SiteView[]> {
  return (await listSitesForEditor(db, user)).map(siteView);
}

const unknownTemplate = () =>
  new ServiceError(
    400,
    "unknown_template",
    "Choose a UTM template of this domain, or None.",
    "template_id",
  );

/** A template ID of a request: a positive whole number or null. */
function templateIdOf(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value <= 0) throw unknownTemplate();
  return value;
}

/** The error of a write that wrote nothing, from the checks of its batch. */
function writeError(result: Extract<SiteWrite, { ok: false }>, adding: boolean): ServiceError {
  const { check } = result;
  if (!adding && !check.found) {
    return new ServiceError(404, "not_found", "There is no such site on this domain.");
  }
  if (check.isDomain && adding) {
    return new ServiceError(
      400,
      "site_is_clck_domain",
      "This is a domain of CLCK. Its links are short links already.",
      "host",
    );
  }
  if (!check.templateOk) return unknownTemplate();
  if (check.full) {
    return new ServiceError(
      409,
      "too_many_sites",
      `A domain can have at most ${SITES_MAX} sites. Delete a site first.`,
    );
  }
  return new ServiceError(409, "conflict", "The site changed at the same time. Try again.");
}

/** Adds a site. 409 when the domain has it, or at the limit of 50. */
export async function createSite(
  db: D1Database,
  domainId: number,
  rawInput: unknown,
): Promise<SiteView> {
  const input = parseInput(SiteCreateSchema, rawInput);
  const host = normalizeSiteHost(input.host);
  if (host === null) throw new ServiceError(400, "invalid_site_host", SITE_HOST_TEXT, "host");
  const templateId = templateIdOf(input.template_id);
  let result: SiteWrite;
  try {
    result = await insertSite(db, domainId, host, templateId, SITES_MAX, Date.now());
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    throw new ServiceError(409, "site_taken", "This domain has this site already.", "host");
  }
  if (!result.ok) throw writeError(result, true);
  return siteView(result.site);
}

/** The host of a path, as it is stored. A host that cannot be a site is no site. */
function hostOfPath(value: string): string {
  const host = normalizeSiteHost(value);
  if (host === null)
    throw new ServiceError(404, "not_found", "There is no such site on this domain.");
  return host;
}

/** Changes the template of a site. The host never changes: delete the site and add another. */
export async function changeSite(
  db: D1Database,
  domainId: number,
  pathHost: string,
  rawPatch: unknown,
): Promise<SiteView> {
  const patch = parseInput(SitePatchSchema, rawPatch);
  const host = hostOfPath(pathHost);
  const templateId = templateIdOf(patch.template_id);
  const result = await updateSiteTemplate(db, domainId, host, templateId, Date.now());
  if (!result.ok) throw writeError(result, false);
  return siteView(result.site);
}

export async function removeSite(
  db: D1Database,
  domainId: number,
  pathHost: string,
): Promise<void> {
  if (!(await deleteSite(db, domainId, hostOfPath(pathHost)))) {
    throw new ServiceError(404, "not_found", "There is no such site on this domain.");
  }
}
