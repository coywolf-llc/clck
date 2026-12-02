import { BIO_BODY_MAX, deleteBio, getBio, parseBio, saveBio } from "../../bio/service";
import { domainBaseUrl } from "../../http/context";
import { json } from "../../http/errors";
import type { AdminApp } from "./index";
import { jsonBody, noFields, requireDomainRole } from "./index";

/**
 * The link-in-bio page of a domain (docs/plan-phase-4.md, section 3, "Admin API", Q122, Q124).
 * The session and the domain access are checked by the middleware of manageRoutes(), so
 * register these after it.
 *
 * - `GET`: every member of the domain.
 * - `PUT` and `DELETE`: an editor or the owner. The owner sets the root of the domain
 *   (`PATCH /domains/:domainId`, `rootMode: "bio"`).
 * - A body with a field that the route does not know is refused with `400 unknown_field`.
 * - Every save and delete is counted in the write budget, with its audit row first.
 */
export function bioRoutes(app: AdminApp): void {
  const actor = (c: { get(k: "session"): { user_id: number }; get(k: "ua"): string | null }) => ({
    userId: c.get("session").user_id,
    ua: c.get("ua"),
    now: Date.now(),
  });
  const base = (
    c: { env: Parameters<typeof domainBaseUrl>[0]; req: { url: string } },
    hostname: string,
  ) => domainBaseUrl(c.env, new URL(c.req.url), { hostname });

  app.get("/domains/:domainId/bio", async (c) => {
    const domain = c.get("domain");
    return json(await getBio(c.env.DB, domain, base(c, domain.hostname), Date.now()));
  });

  app.put("/domains/:domainId/bio", requireDomainRole("editor"), async (c) => {
    const domain = c.get("domain");
    const page = parseBio(await jsonBody(c.req.raw, BIO_BODY_MAX));
    const who = actor(c);
    await saveBio(c.env, domain, page, who);
    return json(await getBio(c.env.DB, domain, base(c, domain.hostname), who.now));
  });

  app.delete("/domains/:domainId/bio", requireDomainRole("editor"), async (c) => {
    // No field: a body with one is refused before anything is read or written.
    await noFields(c.req.raw);
    await deleteBio(c.env, c.get("domain"), actor(c));
    return new Response(null, { status: 204 });
  });
}
