import type { AppEnv } from "../env";
import {
  adminHeaders,
  manifestHeaders,
  serviceWorkerHeaders,
  workerFileHeaders,
} from "../http/security-headers";

/**
 * The admin shell (`dist/admin/index.html`) for `/login`, `/admin`, and `/admin/*`
 * on the primary domain. The client router shows the screen and checks the session.
 */
export async function adminShell(env: AppEnv, url: URL, method: string): Promise<Response> {
  const asset = await env.ASSETS.fetch(new Request(new URL("/admin/index.html", url)));
  if (!asset.ok) {
    return new Response("The admin interface is not built. Run `npm run build`.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  return new Response(method === "HEAD" ? null : asset.body, {
    status: 200,
    headers: adminHeaders(),
  });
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
  if (asset.status === 304 && etag) return new Response(null, { status: 304, headers });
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
