import type { AppEnv } from "../env";
import { adminHeaders, workerFileHeaders } from "../http/security-headers";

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
  const missing = () =>
    new Response("Not found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  if (!WORKER_FILE.test(url.pathname)) return missing();
  const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname, url)));
  if (asset.status !== 200) return missing();
  return new Response(method === "HEAD" ? null : asset.body, {
    status: 200,
    headers: workerFileHeaders(),
  });
}
