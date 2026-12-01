import type { DomainRow } from "../db/types";
import { redirect } from "../http/errors";
import { notFoundPage } from "./not-found";

/**
 * The root (`/`) of a domain (spec section 7).
 * - redirect: `root_status` to `root_url`. No cache header (plan Q30).
 * - bio: link-in-bio pages arrive in Phase 4. Until then, the 404 page.
 * - not_found: the 404 page. It never uses `redirect_root`, which would loop.
 */
export async function root(db: D1Database, domain: DomainRow): Promise<Response> {
  if (domain.root_mode === "redirect" && domain.root_url) {
    return redirect(domain.root_url, domain.root_status);
  }
  return notFoundPage(db, domain, null);
}
