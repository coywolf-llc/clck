import { reservedSegment } from "../shared/reserved";
import { slugProblem } from "../shared/slug";
import { type ClickRecorder, clickRecorder } from "./clicks/record";
import { findDomainByHostname } from "./db/domains";
import type { AppEnv } from "./env";
import { requestDomain } from "./http/context";
import { methodNotAllowed, plainNotFound, redirect } from "./http/errors";
import { primaryHostname, primaryUrl, requestHostname } from "./http/host";
import { adminApi } from "./routes/admin-api/app";
import { adminShell, adminWorkerFile, WORKER_FILES_PREFIX } from "./routes/admin-shell";
import { apiV1 } from "./routes/api-v1/index";
import { health } from "./routes/health";
import { notFound } from "./routes/not-found";
import { lookupRedirect } from "./routes/redirect";
import { favicon, robotsTxt } from "./routes/reserved-files";
import { root } from "./routes/root";
import { yourlsApi } from "./routes/yourls";

export interface RequestInfo {
  request: Request;
  env: AppEnv;
  ctx: ExecutionContext;
  url: URL;
  hostname: string;
  isPrimary: boolean;
  clicks: ClickRecorder;
}

/** The first path segment (decoded) and the rest of the path. */
export function splitPath(pathname: string): { segment: string; rest: string; raw: string } {
  const trimmed = pathname.replace(/^\/+/, "");
  const slash = trimmed.indexOf("/");
  const raw = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const rest = slash === -1 ? "" : trimmed.slice(slash + 1);
  let segment = raw;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    // Not valid percent-encoding: keep the raw text. It is never a valid slug.
  }
  return { segment, rest, raw };
}

const isRead = (method: string) => method === "GET" || method === "HEAD";

/**
 * The request router. Checks run in the order of spec section 5.
 * An unknown host gets 404 on every path except /_health and /admin/assets/*.
 * `clicks` is the click recorder of this isolate. Tests pass their own.
 */
export async function handleRequest(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
  clicks: ClickRecorder = clickRecorder,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;

  // 1. Health check: every host, no database read.
  if (url.pathname === "/_health") {
    return isRead(method) ? health(request) : methodNotAllowed("GET, HEAD");
  }

  // 2. Admin files are served before the Worker runs (run_worker_first). A request
  //    that reaches the Worker here is for a file that does not exist.
  if (url.pathname.startsWith("/admin/assets/")) return plainNotFound();

  const hostname = requestHostname(url);
  const isPrimary = hostname !== "" && hostname === primaryHostname(env);
  const info: RequestInfo = { request, env, ctx, url, hostname, isPrimary, clicks };
  const { segment, rest } = splitPath(url.pathname);
  const reserved = segment === "" ? undefined : reservedSegment(segment);

  // A reserved path in another case (for example /Admin): 302 to the lowercase path.
  if (reserved && reserved !== segment) {
    if (!isPrimary && !(await findDomainByHostname(env.DB, hostname))) return plainNotFound();
    const path = `/${reserved}${rest ? `/${rest}` : ""}`;
    return redirect(`${path}${url.search}`, 302);
  }

  // 3. Sign-in and admin: on the primary domain only.
  if (reserved === "login" || reserved === "admin") {
    if (isPrimary) return admin(info, reserved, rest);
    if (!(await findDomainByHostname(env.DB, hostname))) return plainNotFound();
    return redirect(primaryUrl(env, url), 302);
  }

  // 7. Link redirect: the hot path. One query finds the domain and the link.
  if (segment !== "" && !reserved) {
    if (!isRead(method)) {
      return (await findDomainByHostname(env.DB, hostname))
        ? methodNotAllowed("GET, HEAD")
        : plainNotFound();
    }
    return linkOrNotFound(info, segment);
  }

  // Everything below needs a known domain.
  const domain = await findDomainByHostname(env.DB, hostname);
  if (!domain) return plainNotFound();

  // 4. REST API for this domain.
  if (reserved === "api") {
    requestDomain.set(request, domain);
    return apiV1.fetch(request, env, ctx);
  }

  // 5. YOURLS-compatible API for this domain.
  if (reserved === "yourls-api.php") {
    if (rest !== "") return notFound(env.DB, domain, null);
    if (method !== "GET" && method !== "POST") return methodNotAllowed("GET, POST");
    return yourlsApi(request, env, ctx, domain);
  }

  if (!isRead(method)) return methodNotAllowed("GET, HEAD");

  // 6. Root of the domain.
  if (segment === "") return root(env.DB, domain);

  // Reserved files.
  if (reserved === "robots.txt" && rest === "") return robotsTxt();
  if (reserved === "favicon.ico") return favicon();

  // 8. Else: the not-found behavior of the domain.
  return notFound(env.DB, domain, null);
}

async function admin(info: RequestInfo, reserved: string, rest: string): Promise<Response> {
  const { request, env, url } = info;
  if (reserved === "admin" && (rest === "api" || rest.startsWith("api/"))) {
    return adminApi.fetch(request, env, info.ctx);
  }
  if (!isRead(request.method)) return methodNotAllowed("GET, HEAD");
  // The Web Worker files of the admin build get their own headers (CSP for a worker).
  if (url.pathname.startsWith(WORKER_FILES_PREFIX)) {
    return adminWorkerFile(env, url, request.method);
  }
  return adminShell(env, url, request.method);
}

async function linkOrNotFound(info: RequestInfo, segment: string): Promise<Response> {
  const { request, env, ctx, hostname, url, clicks } = info;
  // A segment that breaks the slug rules is never a link: skip the link lookup.
  if (slugProblem(segment) !== null) {
    const domain = await findDomainByHostname(env.DB, hostname);
    return domain ? notFound(env.DB, domain, null) : plainNotFound();
  }
  const found = await lookupRedirect(env.DB, hostname, segment, url.search);
  if (found.kind === "unknown_host") return plainNotFound();
  if (found.kind === "link") {
    // Step 7: record the click after the response is made. The response needs only the
    // lookup query. The click function starts in a later microtask, never throws, and
    // never logs. HEAD records no click (Q50).
    if (request.method === "GET") {
      const target = { domainId: found.domain.id, linkId: found.linkId };
      ctx.waitUntil(
        Promise.resolve()
          .then(() => clicks.record(request, env, target))
          .catch(() => {}),
      );
    }
    return found.response;
  }
  // 8. The not-found behavior of the domain.
  return notFound(env.DB, found.domain, segment);
}
