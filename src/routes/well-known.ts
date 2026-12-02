import { findDomainByHostname } from "../db/domains";
import type { AppEnv } from "../env";
import { methodNotAllowed, plainNotFound } from "../http/errors";

/**
 * `/.well-known/*` (spec section 5, step 3; docs/plan-phase-6.md, "Step 2b"). The path is
 * reserved on every domain (Q151). It is for the OAuth metadata documents only: every other
 * path under it, and an unknown host, gets the plain `404`, never the not-found behavior of
 * the domain (a `302` to the root is a wrong answer to a client that looks for metadata).
 * `GET` and `HEAD` only. No cookie is read or set.
 *
 * Task 1 serves no document yet, so every path of a known host is the plain `404`.
 */
export async function wellKnown(env: AppEnv, hostname: string, method: string): Promise<Response> {
  if (!(await findDomainByHostname(env.DB, hostname))) return plainNotFound();
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed("GET, HEAD");
  return plainNotFound();
}
