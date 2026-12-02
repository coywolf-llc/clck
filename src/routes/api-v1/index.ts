import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { bearerToken, checkToken, type Scope } from "../../auth/api-tokens";
import { uaSummary } from "../../auth/ua-summary";
import { readConfig } from "../../config";
import type { ApiTokenRow, DomainRow } from "../../db/types";
import type { AppEnv } from "../../env";
import { domainBaseUrl, requestDomain } from "../../http/context";
import { json, jsonError } from "../../http/errors";
import { createBulk, createLinks, type ItemResult } from "../../links/create-many";
import {
  type Actor,
  type BaseUrl,
  changeLink,
  getLink,
  linkPasswordHasher,
  removeLink,
  searchLinks,
  toView,
} from "../../links/service";
import { templatesAndChannels } from "../../links/templates";
import { requestSafety } from "../../safety/service";
import { deliverAfterResponse } from "../../webhooks/deliver";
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
export function createdAnswer(result: ItemResult, base: BaseUrl) {
  return {
    status: result.links.some((l) => l.created) ? 201 : 200,
    body: {
      links: result.links.map((l) => ({ ...toView(l.link, l.tags, base), created: l.created })),
      skipped: result.skipped,
    },
  } as const;
}

/** The source of the links of an API request: `emdash` for an EmDash key, else `api`. */
function apiActor(externalKey: string | null, ua: string | null = null): Actor {
  return { userId: null, source: externalKey?.startsWith("emdash:") ? "emdash" : "api", ua };
}

/** The browser and OS of a request, for an audit row (never the full user agent). */
const requestUa = (req: { header(name: string): string | undefined }) =>
  uaSummary(req.header("User-Agent") ?? null);

/** The largest body of `POST /links/bulk` (docs/plan-phase-3.md, section 3). */
export const BULK_BODY_MAX = 512 * 1024;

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
      state: q.state,
      health: q.health,
      safety: q.safety,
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
    const key = typeof body.external_key === "string" ? body.external_key : null;
    const result = await createLinks(
      c.env.DB,
      c.get("domain"),
      body,
      apiActor(key, requestUa(c.req)),
      {
        config: readConfig(c.env),
        hash: linkPasswordHasher(c.env),
        safety: requestSafety(c.env),
      },
    );
    deliverAfterResponse(c.executionCtx, c.env, c.get("domain").id, result.outbox);
    const answer = createdAnswer(result, base(c));
    return json(answer.body, answer.status);
  });

  // Up to 100 links, channel links counted. All or nothing (Q78). The budget of an import
  // (Q79). The scope is checked before the body is read.
  app.post("/links/bulk", requireScope("links:write"), async (c) => {
    const body = await jsonBody(c.req.raw, BULK_BODY_MAX);
    // Safe Browsing (Q115): checked in the request with the Paid plan values, `pending` for
    // the checks run with the Free plan values.
    const result = await createBulk(c.env.DB, c.get("domain"), body, apiActor, {
      config: readConfig(c.env),
      safety: requestSafety(c.env),
    });
    deliverAfterResponse(c.executionCtx, c.env, c.get("domain").id, result.outbox);
    const b = base(c);
    const answers = result.items.map((item) => createdAnswer(item, b));
    return json(
      { items: answers.map((a) => a.body) },
      answers.some((a) => a.status === 201) ? 201 : 200,
    );
  });

  app.get("/links/:id", requireScope("links:read"), async (c) => {
    const found = await getLink(c.env.DB, c.get("domain").id, linkId(c.req.param("id")));
    if (!found) return jsonError(404, "not_found", "There is no such link on this domain.");
    return json({ link: toView(found.link, found.tags, base(c)) });
  });

  app.patch("/links/:id", requireScope("links:write"), async (c) => {
    const body = await jsonBody(c.req.raw);
    const changed = await changeLink(
      c.env.DB,
      c.get("domain"),
      linkId(c.req.param("id")),
      body,
      { userId: null, source: "api", ua: requestUa(c.req) },
      linkPasswordHasher(c.env),
      requestSafety(c.env),
    );
    deliverAfterResponse(c.executionCtx, c.env, c.get("domain").id, changed.outbox);
    return json({ link: toView(changed.link, changed.tags, base(c)) });
  });

  app.delete("/links/:id", requireScope("links:write"), async (c) => {
    const removed = await removeLink(c.env.DB, c.get("domain").id, linkId(c.req.param("id")));
    deliverAfterResponse(c.executionCtx, c.env, c.get("domain").id, removed.outbox);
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
