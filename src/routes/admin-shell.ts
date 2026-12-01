import type { AppEnv } from "../env";
import { adminHeaders } from "../http/security-headers";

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
