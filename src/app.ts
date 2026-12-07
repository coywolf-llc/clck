import { dayOf } from "../shared/day";
import { reservedSegment } from "../shared/reserved";
import { slugProblem } from "../shared/slug";
import { hasGrant } from "./auth/link-password";
import { clickLimits, clicksCanStop } from "./budget";
import { isBotClick } from "./clicks/bot";
import { readCountry, readDevice } from "./clicks/input";
import { type ClickRecorder, clickRecorder } from "./clicks/record";
import { splitBucket } from "./clicks/split";
import { readConfig } from "./config";
import { findDomainByHostname } from "./db/domains";
import { replicaReader } from "./db/replica";
import { markClicksStopped } from "./db/write-usage";
import type { AppEnv } from "./env";
import { requestDomain } from "./http/context";
import { methodNotAllowed, plainNotFound, redirect } from "./http/errors";
import { primaryHostname, primaryUrl, requestHostname } from "./http/host";
import { resolve, resolvePost } from "./links/resolve";
import { mcpEndpoint } from "./mcp/http";
import { adminApi } from "./routes/admin-api/app";
import {
  adminAppFile,
  adminShell,
  adminWorkerFile,
  appFileHeaders,
  SHARE_PATH,
  sharePost,
  WORKER_FILES_PREFIX,
} from "./routes/admin-shell";
import { apiV1 } from "./routes/api-v1/index";
import { health } from "./routes/health";
import {
  type LinkPath,
  notRecentPage,
  passwordFormPage,
  passwordPost,
  previewPage,
  uncheckedPage,
  unsafePage,
} from "./routes/link-pages";
import { notFound } from "./routes/not-found";
import { oauthEndpoints } from "./routes/oauth";
import {
  domainForVisitor,
  lookupForVisitor,
  lookupRedirect,
  redirectResponse,
} from "./routes/redirect";
import { favicon, robotsTxt } from "./routes/reserved-files";
import { rootOfHost } from "./routes/root";
import { wellKnown } from "./routes/well-known";
import { yourlsApi } from "./routes/yourls";
import { safetyKey } from "./safety/service";

export interface RequestInfo {
  request: Request;
  env: AppEnv;
  ctx: ExecutionContext;
  url: URL;
  hostname: string;
  isPrimary: boolean;
  clicks: ClickRecorder;
}

/**
 * The first path segment (decoded) and the rest of the path. Every leading `/` is removed, so
 * `//evil.example/x` has the segment `evil.example` and the rest `x`. The rest is still encoded
 * as it was sent: path passthrough checks it with `restProblem()` (shared/build-url.ts).
 */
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
 * The slug of a slug segment, and whether it ended with `~` (the preview page, Q106). The `~`
 * belongs to the slug segment: `/slug~` and `/slug~/rest`. A slug never ends with `~`
 * (shared/slug.ts), so no link is hidden by this. `slug~~` keeps one `~` and is not a slug.
 */
export function tildeSlug(segment: string): { slug: string; tilde: boolean } {
  return segment.endsWith("~")
    ? { slug: segment.slice(0, -1), tilde: true }
    : { slug: segment, tilde: false };
}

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

  // 2. Admin files are served without the Worker (the `!/admin/assets/*` pattern of
  //    run_worker_first): on Cloudflare a request for them, also for a missing file, never
  //    gets here. This guard answers one that does (a changed config, tests) with a plain
  //    404 that a browser does not keep.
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

  // 3. The OAuth metadata (Phase 6). Every other path under `/.well-known` is the plain 404,
  //    never the not-found behavior of the domain. An unknown host gets the plain 404 too.
  if (reserved === ".well-known") return wellKnown(env, url, hostname, isPrimary, method);

  // 4. Sign-in and admin: on the primary domain only.
  if (reserved === "login" || reserved === "admin") {
    if (isPrimary) return admin(info, reserved, rest);
    if (!(await findDomainByHostname(env.DB, hostname))) return plainNotFound();
    return redirect(primaryUrl(env, url), 302);
  }

  // 8. Link redirect: the hot path. One query finds the domain and the link, on a read
  //    replica when one is near (a second one on the primary for a miss or a link with a
  //    rule). A `POST` is the password form of a link (Phase 4), on the primary only.
  if (segment !== "" && !reserved) {
    if (method === "POST") return linkPost(info, segment, rest);
    if (!isRead(method)) {
      return (await findDomainByHostname(env.DB, hostname))
        ? methodNotAllowed("GET, HEAD")
        : plainNotFound();
    }
    return linkOrNotFound(info, segment, rest);
  }

  // 5. The MCP endpoint of this domain (Phase 6): its first D1 call reads the domain with the
  //    switches (src/mcp/http.ts), so it runs before the plain read of the domain.
  if (reserved === "api" && rest === "mcp") return mcpEndpoint(request, env, ctx, url, hostname);

  // 7. Root of the domain, for a read: one D1 call reads the domain and, for the root mode
  //    `bio`, its link-in-bio page (src/routes/root.ts), on a read replica when one is near (a
  //    second one on the primary when the replica does not know the domain). Another method
  //    gets `405` below, for a known domain.
  if (segment === "" && isRead(method)) {
    return (await rootOfHost(env, hostname, url)) ?? plainNotFound();
  }

  // Everything below needs a known domain.
  const domain = await findDomainByHostname(env.DB, hostname);
  if (!domain) return plainNotFound();

  // 5. REST API, MCP endpoint, and OAuth token endpoints for this domain. The token and revoke
  //    endpoints are on the primary domain only (src/routes/oauth.ts).
  if (reserved === "api") {
    if (rest === "oauth" || rest.startsWith("oauth/")) {
      return oauthEndpoints(request, env, url, isPrimary, rest);
    }
    requestDomain.set(request, domain);
    return apiV1.fetch(request, env, ctx);
  }

  // 6. YOURLS-compatible API for this domain.
  if (reserved === "yourls-api.php") {
    if (rest !== "") return notFound(env.DB, domain, null);
    if (method !== "GET" && method !== "POST") return methodNotAllowed("GET, POST");
    return yourlsApi(request, env, ctx, domain);
  }

  if (!isRead(method)) return methodNotAllowed("GET, HEAD");

  // Reserved files.
  if (reserved === "robots.txt" && rest === "") return robotsTxt();
  if (reserved === "favicon.ico") return favicon();

  // 9. Else: the not-found behavior of the domain.
  return notFound(env.DB, domain, null);
}

async function admin(info: RequestInfo, reserved: string, rest: string): Promise<Response> {
  const { request, env, url } = info;
  if (reserved === "admin" && (rest === "api" || rest.startsWith("api/"))) {
    return adminApi.fetch(request, env, info.ctx);
  }
  // The share target of the installed app ("Share to CLCK"): a form `POST`.
  if (url.pathname === SHARE_PATH && request.method === "POST") {
    return sharePost(env, url, request);
  }
  if (!isRead(request.method)) return methodNotAllowed("GET, HEAD");
  // The service worker and the manifest of the installed app: exact paths, own headers.
  const appFile = appFileHeaders(url.pathname);
  if (appFile) return adminAppFile(env, url, request, appFile);
  // The Web Worker files of the admin build get their own headers (CSP for a worker).
  if (url.pathname.startsWith(WORKER_FILES_PREFIX)) {
    return adminWorkerFile(env, url, request.method);
  }
  return adminShell(env, url, request.method);
}

/**
 * A visitor's `GET` or `HEAD` of a link. Its reads go through one session (src/db/replica.ts),
 * so a read replica near the visitor can answer: the lookup, the domain of a path that is never
 * a link, and the slugs that the 404 page suggests (these may lag behind a change). A miss and
 * a link with a rule are read again on the primary (`lookupForVisitor()`). Every write stays on
 * `env.DB`: the click, and the mark of a day when clicks are stopped.
 */
async function linkOrNotFound(info: RequestInfo, segment: string, rest: string): Promise<Response> {
  const { request, env, ctx, hostname, url, clicks } = info;
  const { slug, tilde } = tildeSlug(segment);
  const reader = replicaReader(env.DB);
  // A segment that breaks the slug rules is never a link: skip the link lookup. With the `~`
  // removed, a reserved name stays refused, so `/login~` and `/admin~` are never links.
  if (slugProblem(slug) !== null) {
    const domain = await domainForVisitor(env.DB, reader, hostname);
    return domain ? notFound(reader, domain, null) : plainNotFound();
  }
  // One clock for the lookup and the click: the expiry and the day of the usage row.
  const now = clicks.now();
  const day = dayOf(now);
  const config = readConfig(env);
  const limits = clickLimits(config);
  const found = await lookupForVisitor(
    env.DB,
    reader,
    hostname,
    slug,
    day,
    clicksCanStop(limits),
    config.uniqueVisitors,
  );
  if (found.kind === "unknown_host") return plainNotFound();
  // 9. No link: the not-found behavior of the domain.
  if (found.kind === "not_found") return notFound(reader, found.domain, slug, now);

  // A link with a password: the grant in the cookie is one HMAC in memory, no query (Q104).
  const { link } = found;
  const granted =
    link.password_hash !== null &&
    (await hasGrant(
      env,
      request,
      found.domain.id,
      { id: link.id, password_hash: link.password_hash },
      now,
    ));
  const resolution = resolve(link, {
    now,
    method: request.method,
    rest,
    search: url.search,
    limits,
    usage: found.usage,
    isBot: () => isBotClick(request.headers.get("User-Agent"), request.headers),
    granted,
    tilde,
    country: readCountry(request.cf),
    device: () => readDevice(request),
    safeBrowsing: safetyKey(env) !== null,
  });
  // Step 4: the A/B split decides. The bucket is one HMAC in memory, or a random number
  // (src/clicks/split.ts), and needs no query.
  const result =
    resolution.kind === "split"
      ? resolution.pick(
          await splitBucket(env, request, {
            linkId: link.id,
            day,
            salt: found.salt,
            uniqueVisitors: config.uniqueVisitors,
            random: () => clicks.randomBucket(),
          }),
        )
      : resolution;
  if (result.kind === "not_found") {
    // A limited link on a day when clicks are stopped (Q127). No click insert runs for it, so
    // set `clicks_stopped` here, after the response, for the note in the admin. One write a
    // day at most: the statement writes only while the flag is 0 and a limit is reached.
    if (result.reason === "clicks_stopped" && !found.usage?.marked) {
      ctx.waitUntil(
        Promise.resolve()
          .then(() => markClicksStopped(env.DB, day, limits))
          .catch(() => {}),
      );
    }
    return notFound(reader, found.domain, slug, now);
  }
  // Step 3: the password form, status 401. No click is recorded for it.
  if (result.kind === "password") return passwordFormPage(401);

  // Step 7: record the click after the response is made, for the redirect and for the
  // preview page and the two Safe Browsing pages. The response needs only the lookup query. The click function starts in a
  // later microtask, never throws, and never logs. HEAD records no click (Q50).
  if (request.method === "GET") {
    const target = {
      domainId: found.domain.id,
      linkId: link.id,
      limited: result.limited,
      variant: result.variant,
    };
    ctx.waitUntil(
      Promise.resolve()
        .then(() => clicks.record(request, env, target))
        .catch(() => {}),
    );
  }
  if (result.kind === "redirect") {
    return redirectResponse(result.location, result.status, result.noStore);
  }
  if (result.kind === "unsafe") return unsafePage(result.location, result.threat);
  if (result.kind === "unchecked") return uncheckedPage(result.location);
  if (result.kind === "stale") return notRecentPage(result.location);
  return previewPage(result.location);
}

/**
 * A `POST` on a link: the password form (docs/plan-phase-4.md, "Link password"). The lookup is
 * the query of the redirect. No link, and a link that would not redirect, get the not-found
 * behavior of the domain. A link without a password gets `405`, as before Phase 4. Else the
 * check of src/routes/link-pages.ts. An unknown host gets the plain 404 (spec section 5). It
 * reads the primary only (`env.DB`), never a read replica: the check writes, and it must see
 * the password of now.
 */
async function linkPost(info: RequestInfo, segment: string, rest: string): Promise<Response> {
  const { request, env, hostname, url, clicks } = info;
  const { slug, tilde } = tildeSlug(segment);
  if (slugProblem(slug) !== null) {
    return (await findDomainByHostname(env.DB, hostname))
      ? methodNotAllowed("GET, HEAD")
      : plainNotFound();
  }
  const now = clicks.now();
  const limits = clickLimits(readConfig(env));
  const found = await lookupRedirect(env.DB, hostname, slug, dayOf(now), clicksCanStop(limits));
  if (found.kind === "unknown_host") return plainNotFound();
  if (found.kind === "not_found") return notFound(env.DB, found.domain, slug, now);
  const post = resolvePost(found.link, { now, rest, limits, usage: found.usage });
  if (post.kind === "not_found") return notFound(env.DB, found.domain, slug, now);
  if (post.kind === "no_password") return methodNotAllowed("GET, HEAD");
  const path: LinkPath = { slug, tilde, rest, search: url.search };
  return passwordPost(request, env, url, found.domain.id, found.link.id, path, now);
}
