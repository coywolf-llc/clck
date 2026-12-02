import { bioPageResponse } from "../bio/page";
import { publicBio } from "../bio/service";
import type { DomainRow } from "../db/types";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { redirect } from "../http/errors";
import { notFoundPage } from "./not-found";

/**
 * The root (`/`) of a domain (spec section 7). `GET` and `HEAD` only: the router answers `405`
 * to other methods before this.
 * - redirect: `root_status` to `root_url`. No cache header (plan Q30).
 * - bio: the link-in-bio page of the domain when it is published (docs/plan-phase-4.md,
 *   "Root (step 6)", Q122, Q123). One read, and no write. Without a published page, the 404
 *   page.
 * - not_found: the 404 page.
 * The 404 page here never uses `redirect_root`, which would loop.
 */
export async function root(
  env: AppEnv,
  domain: DomainRow,
  url: URL,
  now: number = Date.now(),
): Promise<Response> {
  if (domain.root_mode === "redirect" && domain.root_url) {
    return redirect(domain.root_url, domain.root_status);
  }
  if (domain.root_mode === "bio") {
    const page = await publicBio(env.DB, domain.id, now);
    if (page) return bioPageResponse(page, `${domainBaseUrl(env, url, domain)}/`);
  }
  return notFoundPage(env.DB, domain, null);
}
