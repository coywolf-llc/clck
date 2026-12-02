import type { Context } from "hono";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { resourceMetadataUrl } from "../../../shared/oauth";
import { bearerToken, checkToken, type Scope } from "../../auth/api-tokens";
import { uaSummary } from "../../auth/ua-summary";
import { readConfig } from "../../config";
import { meterRows } from "../../db/meter";
import { oauthSwitchOn } from "../../db/oauth-settings";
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
  ServiceError,
  searchLinks,
  toView,
} from "../../links/service";
import { templatesAndChannels } from "../../links/templates";
import { withWriteRoom } from "../../links/write-room";
import {
  type AllowedCall,
  checkAccessToken,
  type RefusedCall,
  settleCall,
} from "../../oauth/bearer";
import { bearerChallenge } from "../../oauth/errors";
import { requestSafety } from "../../safety/service";
import { deliverAfterResponse } from "../../webhooks/deliver";
import { errorResponse, jsonBody } from "../admin-api/index";
import { openApiDocument } from "./openapi";
import { statsRoutes } from "./stats";

/**
 * Who calls the REST API: an API token of the domain (spec section 11), or an OAuth access token
 * of the domain's REST resource (docs/plan-phase-6.md, "Tokens everywhere"), with the user of its
 * grant and that user's role now.
 */
export type Caller =
  | { kind: "api_token"; token: ApiTokenRow }
  | { kind: "oauth"; call: AllowedCall };

export type ApiEnv = { Bindings: AppEnv; Variables: { domain: DomainRow; caller: Caller } };

type ApiContext = Context<ApiEnv>;

/**
 * A text in the form of an OAuth token, code, client ID, or secret (`clck_xx_…`). An API token
 * is `clck_` and 40 letters and digits with no `_` after the prefix, so such a text is never
 * an API token, and it never reaches `checkToken()`.
 */
const OAUTH_FORM = /^clck_[A-Za-z0-9]*_/;

/** The URL of the protected resource metadata of this domain's REST resource (RFC 9728). */
const metadataUrl = (c: ApiContext) =>
  resourceMetadataUrl(domainBaseUrl(c.env, new URL(c.req.url), c.get("domain")), "api");

/**
 * The `WWW-Authenticate` value of a `401`: `Bearer realm="clck"`, and `resource_metadata` while
 * `oauth` is on (RFC 9728 section 5.1), so an app can find the authorization server. An OAuth
 * token that is not valid also gets `error="invalid_token"` (RFC 6750 section 3.1).
 */
function challenge(c: ApiContext, oauthOn: boolean, invalidToken: boolean): string {
  return bearerChallenge({
    realm: "clck",
    resourceMetadata: oauthOn ? metadataUrl(c) : undefined,
    error: invalidToken ? "invalid_token" : undefined,
  });
}

/** The answer of the REST API to an OAuth call that a check refused (section 3, the table). */
async function refusedAnswer(c: ApiContext, call: RefusedCall, scope: Scope): Promise<Response> {
  const limitHeaders = { "Retry-After": String(Math.max(1, call.retryAfter ?? 1)) };
  switch (call.refusal) {
    case "invalid_token":
    case "no_role":
    case "switch_off": {
      const on = call.grant ? call.grant.oauth_on === 1 : await oauthSwitchOn(c.env.DB);
      return jsonError(401, "unauthorized", "Send a valid access token.", {
        "WWW-Authenticate": challenge(c, on, true),
      });
    }
    case "wrong_domain":
      return jsonError(403, "wrong_domain", "This access token belongs to another domain.");
    case "wrong_resource":
      return jsonError(
        403,
        "wrong_resource",
        "This access token is for the AI tools endpoint (MCP) of this domain, not for the REST API.",
      );
    case "missing_scope":
      return jsonError(
        403,
        "missing_scope",
        `This access token does not have the ${scope} scope.`,
        {
          "WWW-Authenticate": bearerChallenge({
            error: "insufficient_scope",
            scope,
            resourceMetadata: metadataUrl(c),
          }),
        },
      );
    case "role_too_low":
      // A new approval would not help: no `WWW-Authenticate`.
      return jsonError(403, "forbidden", "Your role on this domain does not allow this.");
    case "minute_limit":
      return jsonError(
        429,
        "call_limit",
        "This app made too many requests in this minute for this user and domain.",
        limitHeaders,
      );
    case "day_limit":
      return jsonError(
        429,
        "call_limit",
        "This app used the requests of today for this user and domain. Try again after 00:00 UTC.",
        limitHeaders,
      );
    case "install_limit":
      return jsonError(
        429,
        "install_limit",
        "The apps of this install used the requests of today. Try again after 00:00 UTC.",
        limitHeaders,
      );
    case "heavy_open":
      return jsonError(
        429,
        "call_limit",
        "This app has a search or a report open for this user and domain. Try again when it is done.",
        limitHeaders,
      );
    case "install_heavy":
      return jsonError(
        429,
        "install_limit",
        "The apps of this install have too many searches and reports open. Try again in a few seconds.",
        limitHeaders,
      );
    case "budget":
      return jsonError(
        429,
        "budget_reached",
        "Today's write budget is used up. Try again after 00:00 UTC.",
        limitHeaders,
      );
    case "retry":
      return jsonError(429, "try_again", "Try again in a second.", limitHeaders);
  }
}

/**
 * An OAuth access token on the REST API: one D1 batch checks the token, the domain, the
 * resource, the role, the scope, and the limits, and counts the call. The call's own statements
 * run on a metered binding, so the rows that they read and wrote add units after the call, and
 * the written rows count in today's write budget (Q167, Phase 6 review C2).
 */
async function oauthCall(
  c: ApiContext,
  next: () => Promise<void>,
  token: string,
  scope: Scope,
  heavy: boolean,
): Promise<Response | undefined> {
  const domain = c.get("domain");
  const now = Date.now();
  const db = c.env.DB;
  const call = await checkAccessToken(
    db,
    token,
    {
      domainId: domain.id,
      resource: "api",
      scope,
      writeSwitch: null,
      d1WriteBudget: readConfig(c.env).d1WriteBudget,
      heavy,
      now,
    },
    { count: true },
  );
  if (!call.ok) return refusedAnswer(c, call, scope);
  c.set("caller", { kind: "oauth", call });
  const meter = meterRows(db);
  c.env = { ...c.env, DB: meter.db };
  try {
    await next();
  } finally {
    await settleCall(db, c.executionCtx, call, {
      rowsRead: meter.rowsRead(),
      rowsWritten: meter.rowsWritten(),
      rowsUncounted: meter.rowsUncounted(),
    });
  }
  return undefined;
}

/**
 * The filters of `GET /links`. A list with one of them is a heavy call (Phase 6 review, C3): it
 * can read many more rows than its page. A list with no filter reads its page (C9).
 */
const LIST_FILTERS = [
  "q",
  "tag",
  "source",
  "campaign",
  "group",
  "channel",
  "state",
  "health",
  "safety",
] as const;

/** True for a list request with a search or a filter. */
const filteredList = (c: ApiContext): boolean =>
  LIST_FILTERS.some((name) => c.req.query(name) !== undefined);

/**
 * Needs a token of this domain with this scope (spec section 11): an API token, as before, or
 * an OAuth access token of this domain's REST resource (Phase 6). `heavy`: the call is heavy
 * for the call limit of an OAuth token (C3). A write with an API token keeps its room in
 * today's write budget (`withWriteRoom()`, C2).
 */
const requireScope = (scope: Scope, heavy: boolean | ((c: ApiContext) => boolean) = false) =>
  createMiddleware<ApiEnv>(async (c, next) => {
    const token = bearerToken(c.req.raw);
    if (token !== null && OAUTH_FORM.test(token)) {
      return oauthCall(c, next, token, scope, typeof heavy === "function" ? heavy(c) : heavy);
    }
    const result = await checkToken(c.env.DB, token, c.get("domain"), scope, c.executionCtx);
    if (!result.ok) {
      const headers: Record<string, string> =
        result.status === 401
          ? { "WWW-Authenticate": challenge(c, await oauthSwitchOn(c.env.DB), false) }
          : {};
      return jsonError(result.status, result.code, result.message, headers);
    }
    c.set("caller", { kind: "api_token", token: result.token });
    if (scope !== "links:write") {
      await next();
      return;
    }
    const env = c.env;
    await withWriteRoom(env, c.executionCtx, Date.now(), async (db) => {
      c.env = { ...env, DB: db };
      await next();
    });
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

/**
 * The actor of a write: for an OAuth token, the user of its grant (`created_by`, Q175) and
 * `app` (Q182: the link is held from the checks run until a person saves it).
 */
function actorOf(c: ApiContext, externalKey: string | null): Actor {
  const caller = c.get("caller");
  if (caller.kind !== "oauth") return apiActor(externalKey, requestUa(c.req));
  // An app never gets the source `emdash`, and never an EmDash key (Phase 6 review, R4; Q175):
  // EmDash uses an API token, and an app must not label its links as EmDash's or take the
  // keys that EmDash will ask for. The key is compared as it is stored (trimmed), in any case.
  if (externalKey?.trim().toLowerCase().startsWith(EMDASH_KEY_PREFIX)) {
    throw new ServiceError(
      400,
      "external_key_reserved",
      "An external_key that starts with emdash: is for the EmDash integration, which uses an API token. An app cannot use it.",
      "external_key",
    );
  }
  return { userId: caller.call.userId, source: "api", ua: requestUa(c.req), app: true };
}

/** The start of the external keys of the EmDash contract (docs/spec.md, section 11). */
const EMDASH_KEY_PREFIX = "emdash:";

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

  app.get("/links", requireScope("links:read", filteredList), async (c) => {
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
    const result = await createLinks(c.env.DB, c.get("domain"), body, actorOf(c, key), {
      config: readConfig(c.env),
      hash: linkPasswordHasher(c.env),
      safety: requestSafety(c.env),
    });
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
    const result = await createBulk(c.env.DB, c.get("domain"), body, (key) => actorOf(c, key), {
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
      { ...actorOf(c, null), source: "api" },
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
