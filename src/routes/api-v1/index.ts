import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { bearerToken, checkToken, type Scope } from "../../auth/api-tokens";
import { readConfig } from "../../config";
import type { ApiTokenRow, DomainRow } from "../../db/types";
import type { AppEnv } from "../../env";
import { domainBaseUrl, requestDomain } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { createLinks, type ManyResult } from "../../links/create-many";
import {
  type BaseUrl,
  changeLink,
  getLink,
  removeLink,
  searchLinks,
  toView,
} from "../../links/service";
import { templatesAndChannels } from "../../links/templates";
import { errorResponse, jsonBody } from "../admin-api/index";
import { openApiDocument } from "./openapi";
import { statsRoutes } from "./stats";

export type ApiEnv = { Bindings: AppEnv; Variables: { domain: DomainRow; token: ApiTokenRow } };

/** Needs a token of this domain with this scope (spec section 11). */
const requireScope = (scope: Scope) =>
  createMiddleware<ApiEnv>(async (c, next) => {
    const result = await checkToken(
      c.env.DB,
      bearerToken(c.req.raw),
      c.get("domain"),
      scope,
      c.executionCtx,
    );
    if (!result.ok) {
      const headers: Record<string, string> =
        result.status === 401 ? { "WWW-Authenticate": 'Bearer realm="clck"' } : {};
      return jsonError(result.status, result.code, result.message, headers);
    }
    c.set("token", result.token);
    await next();
  });

/**
 * The answer of a request that made links: every link, the main link first, each with
 * `created`, and the channels that were skipped (a deleted channel link, Q76). `201` when
 * at least one link was made, else `200`.
 */
export function createdAnswer(result: ManyResult, base: BaseUrl) {
  return {
    status: result.links.some((l) => l.created) ? 201 : 200,
    body: {
      links: result.links.map((l) => ({ ...toView(l.link, l.tags, base), created: l.created })),
      skipped: result.skipped,
    },
  } as const;
}

function linkId(value: string): number {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}

/** The REST API at /api/v1 on each domain. No CORS headers (plan Q33). */
export function createApiV1(): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>().basePath("/api/v1");

  app.use("*", async (c, next) => {
    const domain = requestDomain.get(c.req.raw);
    if (!domain) return jsonError(404, "not_found", "Not found.");
    c.set("domain", domain);
    await next();
  });

  const base = (c: { env: AppEnv; req: { url: string }; get: (k: "domain") => DomainRow }) =>
    domainBaseUrl(c.env, new URL(c.req.url), c.get("domain"));

  app.get("/openapi.json", (c) => json(openApiDocument(base(c))));

  app.get("/links", requireScope("links:read"), async (c) => {
    const q = c.req.query();
    const limit = q.limit ? Number(q.limit) : undefined;
    const page = await searchLinks(c.env.DB, c.get("domain").id, {
      q: q.q,
      tag: q.tag,
      source: q.source,
      campaign: q.campaign,
      group: q.group,
      channel: q.channel,
      cursor: q.cursor,
      limit,
    });
    const b = base(c);
    return json({
      links: page.links.map((l) => toView(l.link, l.tags, b)),
      next_cursor: page.nextCursor,
    });
  });

  app.post("/links", requireScope("links:write"), async (c) => {
    const body = await jsonBody(c.req.raw);
    const key = typeof body.external_key === "string" ? body.external_key : "";
    const source = key.startsWith("emdash:") ? "emdash" : "api";
    const result = await createLinks(
      c.env.DB,
      c.get("domain"),
      body,
      { userId: null, source },
      { config: readConfig(c.env) },
    );
    const answer = createdAnswer(result, base(c));
    return json(answer.body, answer.status);
  });

  app.get("/links/:id", requireScope("links:read"), async (c) => {
    const found = await getLink(c.env.DB, c.get("domain").id, linkId(c.req.param("id")));
    if (!found) return jsonError(404, "not_found", "There is no such link on this domain.");
    return json({ link: toView(found.link, found.tags, base(c)) });
  });

  app.patch("/links/:id", requireScope("links:write"), async (c) => {
    const body = await jsonBody(c.req.raw);
    const changed = await changeLink(c.env.DB, c.get("domain"), linkId(c.req.param("id")), body, {
      userId: null,
      source: "api",
    });
    return json({ link: toView(changed.link, changed.tags, base(c)) });
  });

  app.delete("/links/:id", requireScope("links:write"), async (c) => {
    await removeLink(c.env.DB, c.get("domain").id, linkId(c.req.param("id")));
    return new Response(null, { status: 204 });
  });

  // The UTM templates and the channels of this domain (Q80: links:read only).
  app.get("/utm-templates", requireScope("links:read"), async (c) => {
    return json(await templatesAndChannels(c.env.DB, c.get("domain").id));
  });

  statsRoutes(app, requireScope, linkId);

  app.onError((err) => errorResponse(err));
  app.notFound(() => jsonError(404, "not_found", "Not found."));
  return app;
}

export const apiV1 = createApiV1();
