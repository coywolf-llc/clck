import type { Hono, MiddlewareHandler } from "hono";
import { dayOf } from "../../../shared/day";
import type { Scope } from "../../auth/api-tokens";
import { findLinkById } from "../../db/links";
import type { DomainRow } from "../../db/types";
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

/** The query of a stats request: `from`, `to`, and `bots`, as the REST API reads them. */
export interface StatsQuery {
  from?: string;
  to?: string;
  bots?: string;
}

/**
 * The answer of `GET /links/{id}/stats` as a function (docs/plan-phase-6.md, Task 8), for the
 * REST route and the MCP tool `get_link_stats`: the totals, the daily series, the breakdowns,
 * the group, and the Fathom numbers of one link. Null when the domain has no such link. `base`
 * is the origin of the domain (the short URLs of a group).
 */
export async function linkStatsAnswer(
  db: D1Database,
  domain: DomainRow,
  id: number,
  query: StatsQuery,
  base: string,
  now = Date.now(),
) {
  const link = await findLinkById(db, domain.id, id);
  if (!link) return null;
  const range = parseRange({ from: query.from, to: query.to }, dayOf(now));
  const bots = parseBots(query.bots);
  // A link in a group also has `group`: each link of the group with its own clicks, and
  // the total (Q93). The report of a main link does not add the clicks of its channel links.
  // `variants` has the clicks of each targeting rule and A/B variant (Phase 4). `fathom` has
  // the Fathom visits and conversions of the link's campaign (Phase 4, Q120), or null when
  // the domain has no Fathom site.
  const [r, g, f] = await runParts(db, [
    linkReportPart(db, domain.id, link, range, bots),
    groupPart(db, domain.id, link, range, bots, base),
    fathomLinkPart(db, domain, link, range),
  ] as const);
  const fathom = linkFathom(f, domain, link, range, r.series, r.bots_included);
  return { link_id: link.id, ...r, group: g, fathom: fathom?.report ?? null };
}

/**
 * The answer of `GET /stats` as a function, for the REST route and the MCP tool
 * `get_domain_stats`: the totals and the daily series of the domain, and `fathom`, the Fathom
 * visits and conversions of the domain (Phase 4), or null when the domain has no Fathom site.
 */
export async function domainStatsAnswer(
  db: D1Database,
  domain: DomainRow,
  query: StatsQuery,
  now = Date.now(),
) {
  const range = parseRange({ from: query.from, to: query.to }, dayOf(now));
  const [r, f] = await runParts(db, [
    domainReportPart(db, domain.id, range, parseBots(query.bots)),
    fathomDomainPart(db, domain, range),
  ] as const);
  return { ...r, fathom: domainFathom(f, domain, range, r) };
}

const statsQuery = (c: { req: { query(name: string): string | undefined } }): StatsQuery => ({
  from: c.req.query("from"),
  to: c.req.query("to"),
  bots: c.req.query("bots"),
});

/**
 * The stats routes of the REST API (spec section 11, docs/plan-phase-2.md, section 3).
 * Scope `stats:read`. The token must belong to the domain of the host (403). The numbers
 * come from the same service as the admin (src/reports/service.ts).
 */
export function statsRoutes(
  app: Hono<ApiEnv>,
  requireScope: (scope: Scope, heavy?: boolean) => MiddlewareHandler<ApiEnv>,
  linkId: (value: string) => number,
): void {
  app.get("/links/:id/stats", requireScope("stats:read", true), async (c) => {
    const domain = c.get("domain");
    const base = domainBaseUrl(c.env, new URL(c.req.url), domain);
    const answer = await linkStatsAnswer(
      c.env.DB,
      domain,
      linkId(c.req.param("id")),
      statsQuery(c),
      base,
    );
    if (!answer) return jsonError(404, "not_found", "There is no such link on this domain.");
    return json(answer);
  });

  app.get("/stats", requireScope("stats:read", true), async (c) => {
    return json(await domainStatsAnswer(c.env.DB, c.get("domain"), statsQuery(c)));
  });
}
