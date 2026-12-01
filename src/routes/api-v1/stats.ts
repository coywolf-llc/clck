import type { Hono, MiddlewareHandler } from "hono";
import { dayOf } from "../../../shared/day";
import type { Scope } from "../../auth/api-tokens";
import { findLinkById } from "../../db/links";
import { json, jsonError } from "../../http/errors";
import { parseBots, parseRange } from "../../reports/range";
import { domainReportPart, linkReportPart, runParts } from "../../reports/service";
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
    const [r] = await runParts(c.env.DB, [
      linkReportPart(c.env.DB, domain.id, link.id, range, parseBots(c.req.query("bots"))),
    ] as const);
    return json({ link_id: link.id, ...r });
  });

  app.get("/stats", requireScope("stats:read"), async (c) => {
    const domain = c.get("domain");
    const range = parseRange(
      { from: c.req.query("from"), to: c.req.query("to") },
      dayOf(Date.now()),
    );
    const [r] = await runParts(c.env.DB, [
      domainReportPart(c.env.DB, domain.id, range, parseBots(c.req.query("bots"))),
    ] as const);
    return json(r);
  });
}
