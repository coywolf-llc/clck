import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { ConfigError } from "../../auth/crypto";
import { isFresh, readSession, type SessionWithUser } from "../../auth/sessions";
import { uaSummary } from "../../auth/ua-summary";
import type { DomainRow, Role } from "../../db/types";
import type { AppEnv } from "../../env";
import { jsonError } from "../../http/errors";
import { checkOrigin } from "../../http/origin";
import { ServiceError } from "../../links/service";

export type AdminVars = {
  session: SessionWithUser;
  ua: string | null;
  /** Set by the routes under /domains/:domainId. */
  domain: DomainRow;
};

export type AdminEnv = { Bindings: AppEnv; Variables: AdminVars };
export type AdminApp = Hono<AdminEnv>;

/** The admin API at /admin/api/*. Session cookie auth. Origin check on every change. */
export function createAdminApi(): AdminApp {
  const app = new Hono<AdminEnv>().basePath("/admin/api");

  app.use("*", async (c, next) => {
    const blocked = checkOrigin(c.req.raw, c.env, new URL(c.req.url));
    if (blocked) return blocked;
    c.set("ua", uaSummary(c.req.header("User-Agent") ?? null));
    await next();
  });

  app.onError((err) => errorResponse(err));
  app.notFound(() => jsonError(404, "not_found", "Not found."));
  return app;
}

export function errorResponse(err: unknown): Response {
  if (err instanceof ServiceError) {
    return jsonError(err.status, err.code, err.message);
  }
  if (err instanceof ConfigError) {
    return jsonError(500, "config", err.message);
  }
  return jsonError(500, "internal", "Something went wrong. Try again.");
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/** Middleware: needs a valid session, and at least `role`. */
export function requireSession(role: Role = "viewer") {
  return createMiddleware<AdminEnv>(async (c, next) => {
    const session = await readSession(c.env, c.req.raw);
    if (!session) return jsonError(401, "signed_out", "Sign in to continue.");
    if (ROLE_RANK[session.user.role] < ROLE_RANK[role]) {
      return jsonError(403, "forbidden", "Your role does not allow this.");
    }
    c.set("session", session);
    await next();
  });
}

/**
 * Sensitive changes need a session younger than 15 minutes (plan Q28): account changes,
 * Cloudflare changes, and domain removal. Use it after requireSession().
 */
export const requireFresh = createMiddleware<AdminEnv>(async (c, next) => {
  if (!isFresh(c.get("session"))) {
    return jsonError(
      403,
      "reauth_required",
      "For your security, sign in again to make this change.",
    );
  }
  await next();
});

/** Reads a JSON body. Throws a ServiceError (400) when it is not a JSON object. */
export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ServiceError(400, "invalid_json", "The request body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ServiceError(400, "invalid_json", "The request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}
