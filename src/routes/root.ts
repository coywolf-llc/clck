import { bioPageResponse, publicBioOf } from "../bio/page";
import { type BioPublicRow, bioRootStatement } from "../db/bio";
import { findDomainByHostnameStatement } from "../db/domains";
import { fromPrimary, type Reader, replicaReader } from "../db/replica";
import type { DomainRow } from "../db/types";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { redirect } from "../http/errors";
import { notFoundPage } from "./not-found";

/** The domain of a hostname and the rows of its published link-in-bio page, from one batch. */
interface RootRead {
  domain: DomainRow | undefined;
  bioRows: BioPublicRow[];
  /** True when the primary answered (`fromPrimary()`). */
  primary: boolean;
}

/**
 * The one batch of the root: the domain of the hostname and the rows of its published page.
 * Both statements are prepared on `reader` and batched on `reader`: a statement of one reader
 * never goes in the batch of another.
 */
async function readRoot(reader: Reader, hostname: string, now: number): Promise<RootRead> {
  const [domains, bio] = await reader.batch<DomainRow | BioPublicRow>([
    findDomainByHostnameStatement(reader, hostname),
    bioRootStatement(reader, hostname, now),
  ]);
  return {
    domain: domains?.results[0] as DomainRow | undefined,
    bioRows: (bio?.results ?? []) as BioPublicRow[],
    primary: fromPrimary(domains?.meta),
  };
}

/**
 * The root (`/`) of the domain of a hostname (spec section 7), or null for an unknown host.
 * `GET` and `HEAD` only: the router answers `405` to other methods of a known domain.
 *
 * One D1 call reads the domain and, for the root mode `bio`, the rows of its published
 * link-in-bio page: both statements go in one `batch()`, and the second finds the domain
 * through the hostname. The rows are used only when `root_mode` is `bio`.
 *
 * The batch runs on a session (src/db/replica.ts), so a read replica near the visitor can
 * answer. The root setting and the page may then lag behind a change for a moment. When the
 * session finds no domain and the primary did not answer, the batch runs again on `env.DB`
 * (the primary): a domain added a moment ago works at once, and a replica that is behind never
 * answers with the plain 404.
 */
export async function rootOfHost(
  env: AppEnv,
  hostname: string,
  url: URL,
  now: number = Date.now(),
): Promise<Response | null> {
  const reader = replicaReader(env.DB);
  let read = await readRoot(reader, hostname, now);
  if (!read.domain && !read.primary) read = await readRoot(env.DB, hostname, now);
  if (!read.domain) return null;
  return root(env, read.domain, url, read.bioRows);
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
