import type { AppEnv } from "../env";
import { escapeHtml } from "../http/html";
import {
  adminHeaders,
  manifestHeaders,
  serviceWorkerHeaders,
  workerFileHeaders,
} from "../http/security-headers";
import { ServiceError } from "../links/service";
import { readLimitedBody } from "./admin-api/index";

/**
 * The share target of the installed app (the manifest's `share_target`, docs/spec.md section 12,
 * "Share to CLCK"). An Android app that shares a link opens `/admin/share` with a `POST` of the
 * form fields `title`, `text`, and `url` (`application/x-www-form-urlencoded`).
 */
export const SHARE_PATH = "/admin/share";

/** The most bytes of a shared form. A share is a link and a short text. */
export const SHARE_BODY_MAX = 16 * 1024;

/** The mark of a share launch in the admin shell (`admin/src/share-payload.ts` reads it). */
export const SHARE_LAUNCH_META = '<meta name="clck-share-launch" content="1">';

/** What an app shared, as the shell carries it to the share screen. */
export interface SharedForm {
  title: string;
  text: string;
  url: string;
}

/** The shell of a share: what was shared, and whether the browser itself started it. */
interface ShellShare {
  form: SharedForm;
  launch: boolean;
}

const plain = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

/**
 * `POST /admin/share`: the share target. The answer is the admin shell with what was shared in
 * a `<meta name="clck-share">` (escaped), which the share screen reads.
 *
 * The share screen makes a link with no tap only with the mark `SHARE_LAUNCH_META`, and only a
 * `POST` with `Sec-Fetch-Site: none` gets it: a `POST` that the browser itself started, as the
 * share target of an installed app is. A page can send a `POST` here only as a form, which is
 * `cross-site` or `same-origin`, never `none`. A link that a person taps in another app, also
 * through redirects, is a `GET`: `none` stays through redirects, and so does the method. So no
 * other site or app can make a link in the user's name with no tap. Nothing is written here.
 */
export async function sharePost(env: AppEnv, url: URL, request: Request): Promise<Response> {
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") {
    return plain(415, "Share a link to CLCK from another app.");
  }
  const declared = request.headers.get("Content-Length");
  const tooLarge = "The shared text is too large. Share the link alone.";
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > SHARE_BODY_MAX) {
    return plain(413, tooLarge);
  }
  let body: string;
  try {
    body = await readLimitedBody(request, SHARE_BODY_MAX);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 413) return plain(413, tooLarge);
    throw e;
  }
  const fields = new URLSearchParams(body);
  const form: SharedForm = {
    title: fields.get("title") ?? "",
    text: fields.get("text") ?? "",
    url: fields.get("url") ?? "",
  };
  const launch = request.headers.get("Sec-Fetch-Site") === "none";
  return adminShell(env, url, "GET", { form, launch });
}

/**
 * The admin shell (`dist/admin/index.html`) for `/login`, `/admin`, and `/admin/*`
 * on the primary domain. The client router shows the screen and checks the session.
 *
 * `/admin/share` gets `no-store`: the shell of a share holds what was shared (`share`), and
 * the mark `SHARE_LAUNCH_META` for a launch. Both go only into the answer of that request, so
 * a page can never put them there. A `GET` of `/admin/share` never has them.
 */
export async function adminShell(
  env: AppEnv,
  url: URL,
  method: string,
  share: ShellShare | null = null,
): Promise<Response> {
  const asset = await env.ASSETS.fetch(new Request(new URL("/admin/index.html", url)));
  if (!asset.ok) {
    return new Response("The admin interface is not built. Run `npm run build`.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const headers = adminHeaders();
  if (url.pathname !== SHARE_PATH) {
    return new Response(method === "HEAD" ? null : asset.body, { status: 200, headers });
  }
  headers.set("Cache-Control", "no-store");
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  if (!share) return new Response(asset.body, { status: 200, headers });
  const meta =
    `<meta name="clck-share" content="${escapeHtml(JSON.stringify(share.form))}">` +
    (share.launch ? SHARE_LAUNCH_META : "");
  const html = await asset.text();
  const at = html.indexOf("</head>");
  const body = at === -1 ? html : `${html.slice(0, at)}${meta}${html.slice(at)}`;
  return new Response(body, { status: 200, headers });
}

/**
 * The two files of the installed app (docs/spec.md section 12): the service worker and the
 * web app manifest of the admin build (admin/vite.config.ts). They are outside /admin/assets/
 * because their names never change, and the Worker serves them with their own headers. The
 * service worker is in /admin/, so its scope can never be wider than /admin/: it never sees a
 * short link.
 */
export const SERVICE_WORKER_PATH = "/admin/sw.js";
export const MANIFEST_PATH = "/admin/manifest.webmanifest";

const notFound = () =>
  new Response("Not found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });

/**
 * The service worker or the manifest of the admin build, with `headers`. A build without the
 * file gets 404, never the admin shell: a browser must not take the shell for a service
 * worker or a manifest. The update check of the browser sends the `ETag` of its copy back
 * (`If-None-Match`): an unchanged file gets `304` with no body. No other header of the
 * request goes to the assets.
 */
export async function adminAppFile(
  env: AppEnv,
  url: URL,
  request: Request,
  headers: Headers,
): Promise<Response> {
  const ifNoneMatch = request.headers.get("If-None-Match");
  const asset = await env.ASSETS.fetch(
    new Request(new URL(url.pathname, url), {
      headers: ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {},
    }),
  );
  const etag = asset.headers.get("ETag");
  if (etag) headers.set("ETag", etag);
  if (asset.status === 304) return new Response(null, { status: 304, headers });
  if (asset.status !== 200) return notFound();
  return new Response(request.method === "HEAD" ? null : asset.body, { status: 200, headers });
}

/** The headers of a file of the installed app, by its path. */
export function appFileHeaders(pathname: string): Headers | null {
  if (pathname === SERVICE_WORKER_PATH) return serviceWorkerHeaders();
  if (pathname === MANIFEST_PATH) return manifestHeaders();
  return null;
}

/** The folder of the Web Worker files of the admin build (admin/vite.config.ts). */
export const WORKER_FILES_PREFIX = "/admin/workers/";

/** The only worker file names that the build makes: a fixed name and a content hash. */
const WORKER_FILE = /^\/admin\/workers\/import-worker-[A-Za-z0-9_-]+\.js$/;

/**
 * A Web Worker file of the admin build (`dist/admin/workers/`). Static assets are served
 * without the Worker only in `/admin/assets/`, and a file that is served that way gets no
 * header from this code. A worker takes its CSP from its own response, so its file is
 * outside that folder, and this function serves it with `workerFileHeaders()`.
 * Any other path in the folder is 404.
 */
export async function adminWorkerFile(env: AppEnv, url: URL, method: string): Promise<Response> {
  if (!WORKER_FILE.test(url.pathname)) return notFound();
  const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname, url)));
  if (asset.status !== 200) return notFound();
  return new Response(method === "HEAD" ? null : asset.body, {
    status: 200,
    headers: workerFileHeaders(),
  });
}
