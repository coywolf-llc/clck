import type { Hono, MiddlewareHandler } from "hono";
import { dayOf } from "../../../shared/day";
import type { Scope } from "../../auth/api-tokens";
import { findLinkById } from "../../db/links";
import { domainBaseUrl } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { parseBots, parseRange } from "../../reports/range";
import {
  domainFathom,
  domainReportPart,
  fathomDomainPart,
  fathomLinkPart,
  groupPart,
  linkFathom,
  linkReportPart,
  runParts,
} from "../../reports/service";
import type { ApiEnv } from "./index";

/**
 * The stats routes of the REST API (spec section 11, docs/plan-phase-2.md, section 3).
 * Scope `stats:read`. The token must belong to the domain of the host (403). The numbers
 * come from the same service as the admin (src/reports/service.ts).
 */
export function statsRoutes(
  app: Hono<ApiEnv>,
  requireScope: (scope: Scope) => MiddlewareHandler<ApiEnv>,
  linkId: (value: string) => number,
): void {
  app.get("/links/:id/stats", requireScope("stats:read"), async (c) => {
    const domain = c.get("domain");
    const link = await findLinkById(c.env.DB, domain.id, linkId(c.req.param("id")));
    if (!link) return jsonError(404, "not_found", "There is no such link on this domain.");
    const range = parseRange(
      { from: c.req.query("from"), to: c.req.query("to") },
      dayOf(Date.now()),
    );
    const bots = parseBots(c.req.query("bots"));
    // A link in a group also has `group`: each link of the group with its own clicks, and
    // the total (Q93). The report of a main link does not add the clicks of its channel links.
    // `variants` has the clicks of each targeting rule and A/B variant (Phase 4). `fathom` has
    // the Fathom visits and conversions of the link's campaign (Phase 4, Q120), or null when
    // the domain has no Fathom site.
    const base = domainBaseUrl(c.env, new URL(c.req.url), domain);
    const [r, g, f] = await runParts(c.env.DB, [
      linkReportPart(c.env.DB, domain.id, link, range, bots),
      groupPart(c.env.DB, domain.id, link, range, bots, base),
      fathomLinkPart(c.env.DB, domain, link, range),
    ] as const);
    const fathom = linkFathom(f, domain, link, range, r.series, r.bots_included);
    return json({ link_id: link.id, ...r, group: g, fathom: fathom?.report ?? null });
  });

  app.get("/stats", requireScope("stats:read"), async (c) => {
    const domain = c.get("domain");
    const range = parseRange(
      { from: c.req.query("from"), to: c.req.query("to") },
      dayOf(Date.now()),
    );
    // `fathom`: the Fathom visits and conversions of the domain (Phase 4), or null when the
    // domain has no Fathom site.
    const [r, f] = await runParts(c.env.DB, [
      domainReportPart(c.env.DB, domain.id, range, parseBots(c.req.query("bots"))),
      fathomDomainPart(c.env.DB, domain, range),
    ] as const);
    return json({ ...r, fathom: domainFathom(f, domain, range, r) });
  });
}
