import { bioPageResponse, publicBioOf } from "../bio/page";
import { type BioPublicRow, bioRootStatement } from "../db/bio";
import { findDomainByHostnameStatement } from "../db/domains";
import type { DomainRow } from "../db/types";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { redirect } from "../http/errors";
import { notFoundPage } from "./not-found";

/**
 * The root (`/`) of the domain of a hostname (spec section 7), or null for an unknown host.
 * `GET` and `HEAD` only: the router answers `405` to other methods of a known domain.
 *
 * One D1 call reads the domain and, for the root mode `bio`, the rows of its published
 * link-in-bio page: both statements go in one `db.batch()`, and the second finds the domain
 * through the hostname. The rows are used only when `root_mode` is `bio`.
 */
export async function rootOfHost(
  env: AppEnv,
  hostname: string,
  url: URL,
  now: number = Date.now(),
): Promise<Response | null> {
  const [domains, bio] = await env.DB.batch<DomainRow | BioPublicRow>([
    findDomainByHostnameStatement(env.DB, hostname),
    bioRootStatement(env.DB, hostname, now),
  ]);
  const domain = domains?.results[0] as DomainRow | undefined;
  if (!domain) return null;
  return root(env, domain, url, (bio?.results ?? []) as BioPublicRow[]);
}

/**
 * The root of a known domain.
 * - redirect: `root_status` to `root_url`. No cache header (plan Q30).
 * - bio: the link-in-bio page of the domain when it is published (docs/plan-phase-4.md,
 *   "Root (step 6)", Q122, Q123), from `bioRows`, the rows of the one read. No write. Without
 *   a published page, the 404 page.
 * - not_found: the 404 page.
 * The 404 page here never uses `redirect_root`, which would loop.
 */
function root(
  env: AppEnv,
  domain: DomainRow,
  url: URL,
  bioRows: readonly BioPublicRow[],
): Promise<Response> | Response {
  if (domain.root_mode === "redirect" && domain.root_url) {
    return redirect(domain.root_url, domain.root_status);
  }
  if (domain.root_mode === "bio") {
    const page = publicBioOf(bioRows);
    if (page) return bioPageResponse(page, `${domainBaseUrl(env, url, domain)}/`);
  }
  return notFoundPage(env.DB, domain, null);
}
