import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { isOwnerUser, roleAllows, sessionDomainAccess } from "../../auth/access";
import { ConfigError } from "../../auth/crypto";
import { isFresh, readSession, type SessionWithUser } from "../../auth/sessions";
import { uaSummary } from "../../auth/ua-summary";
import type { DomainRole, DomainRow, MemberRole } from "../../db/types";
import type { AppEnv } from "../../env";
import { json, jsonError } from "../../http/errors";
import { checkOrigin } from "../../http/origin";
import {
  ItemsError,
  onlyKnownFields,
  ServiceError,
  UnsafeDestinationError,
} from "../../links/service";

export type AdminVars = {
  session: SessionWithUser;
  ua: string | null;
  /** Set by the routes under /domains/:domainId. */
  domain: DomainRow;
  /** The user's role on `domain`, read from D1 for this request (Q44). */
  domainRole: DomainRole;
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
  if (err instanceof ItemsError) {
    return json({ error: { code: err.code, message: err.message, items: err.items } }, err.status);
  }
  if (err instanceof UnsafeDestinationError) {
    // Safe Browsing (Q115): the field of the destination that matched and the threat type.
    return json(
      { error: { code: err.code, message: err.message, field: err.field, threat: err.threat } },
      err.status,
    );
  }
  if (err instanceof ServiceError) {
    // `field` names the place of the problem when there is one (for example
    // `targeting.rules.2.countries`), so a client can show the message at its field.
    if (err.field) {
      return json(
        { error: { code: err.code, message: err.message, field: err.field } },
        err.status,
        err.headers,
      );
    }
    return jsonError(err.status, err.code, err.message, err.headers);
  }
  if (err instanceof ConfigError) {
    return jsonError(500, "config", err.message);
  }
  return jsonError(500, "internal", "Something went wrong. Try again.");
}

/**
 * Middleware: needs a valid session. `requireSession("owner")` also needs the owner. Roles
 * on a domain come from `user_domains` (requireDomainSession and requireDomainRole), never
 * from `users.role`: for a user who is not the owner it is `viewer` and gives nothing (Q44).
 * A session that an earlier middleware of the same request read from D1 and put in the
 * context is used as it is, so a path with two session middlewares reads the session one time.
 */
export function requireSession(only?: "owner") {
  return createMiddleware<AdminEnv>(async (c, next) => {
    const session = sessionOf(c) ?? (await readSession(c.env, c.req.raw));
    if (!session) return jsonError(401, "signed_out", "Sign in to continue.");
    if (only === "owner" && !isOwner(session)) return forbidden();
    c.set("session", session);
    await next();
  });
}

const forbidden = () => jsonError(403, "forbidden", "Your role does not allow this.");

/** True when the user of the session is the owner of the install. */
export function isOwner(session: SessionWithUser): boolean {
  return isOwnerUser(session.user);
}

/** The session that requireSession() set, or undefined when no such middleware ran. */
function sessionOf(c: Context<AdminEnv>): SessionWithUser | undefined {
  return c.get("session") as SessionWithUser | undefined;
}

/**
 * Middleware: only the owner. Use it after requireSession(). Without a session in the
 * context it refuses, so a route that forgot requireSession() fails closed.
 */
export const requireOwner = createMiddleware<AdminEnv>(async (c, next) => {
  const session = sessionOf(c);
  if (!session) return jsonError(401, "signed_out", "Sign in to continue.");
  if (!isOwner(session)) return forbidden();
  await next();
});

/**
 * Middleware for every route under `/domains/:domainId`: needs a valid session, and loads the
 * session, the domain, and the user's role on it into the context, in one D1 call
 * (`sessionDomainAccess()`). `401` without a session, before anything about the domain is
 * told. This is the one place where the access to a domain is checked (Q44). The owner has
 * every domain. Any other user needs a `user_domains` row: without one, the answer is the same
 * `404` as for a domain that does not exist. The role is read from D1 for each request. The
 * middlewares after it (`requireSession()`, `requireFresh`, `requireOwner`,
 * `requireDomainRole()`) read nothing again.
 */
export const requireDomainSession = createMiddleware<AdminEnv>(async (c, next) => {
  const { session, access } = await sessionDomainAccess(
    c.env,
    c.req.raw,
    Number(c.req.param("domainId")),
  );
  if (!session) return jsonError(401, "signed_out", "Sign in to continue.");
  if (!access) return jsonError(404, "not_found", "There is no such domain.");
  c.set("session", session);
  c.set("domain", access.domain);
  c.set("domainRole", access.role);
  await next();
});

/**
 * Middleware: at least `needed` on the domain of the path. Use it after requireDomainSession.
 * Without a role in the context it refuses.
 */
export function requireDomainRole(needed: MemberRole) {
  return createMiddleware<AdminEnv>(async (c, next) => {
    const role = c.get("domainRole") as DomainRole | undefined;
    if (!role || !roleAllows(role, needed)) {
      return jsonError(403, "forbidden", "Your role on this domain does not allow this.");
    }
    await next();
  });
}

/**
 * Sensitive changes need a session younger than 15 minutes (plan Q28): account changes,
 * Cloudflare changes, domain removal, invites, role changes, and user removal. Use it after
 * requireSession().
 */
export const requireFresh = createMiddleware<AdminEnv>(async (c, next) => {
  const session = sessionOf(c);
  if (!session) return jsonError(401, "signed_out", "Sign in to continue.");
  if (!isFresh(session)) {
    return jsonError(
      403,
      "reauth_required",
      "For your security, sign in again to make this change.",
    );
  }
  await next();
});

/**
 * The largest JSON body of a route that needs no session (sign-in, recovery, the first step of
 * an invite or of the setup): a token, an email address, a password or a code, and the answer
 * of a passkey for a sign-in. Anyone can send these requests, so a larger body gets `413`
 * before it is held in memory.
 */
export const AUTH_BODY_MAX = 16 * 1024;

/**
 * The largest JSON body of a route without a session that takes a new passkey (the last step
 * of an invite and of the setup): the attestation of an authenticator can hold a chain of
 * certificates, so it gets more room than a sign-in.
 */
export const PASSKEY_BODY_MAX = 64 * 1024;

/**
 * The text of a body of at most `max` bytes. A `Content-Length` over the limit is refused
 * before any byte is read, and the read stops at the limit, so a body is never held in
 * memory beyond it. Throws a ServiceError (413, `too_large`).
 */
export async function readLimitedBody(request: Request, max: number): Promise<string> {
  return new TextDecoder().decode(await readLimitedBytes(request, max));
}

/** The bytes of a request body of at most `max` bytes. Throws a `413` `ServiceError` past it. */
export async function readLimitedBytes(request: Request, max: number): Promise<Uint8Array> {
  const tooLarge = () => new ServiceError(413, "too_large", "The request is too large.");
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > max) {
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Reads a JSON body. Throws a ServiceError (400) when it is not a JSON object. With `max`,
 * a body of more than `max` bytes gets 413 (`readLimitedBody()`).
 */
export async function jsonBody(request: Request, max?: number): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body =
      max === undefined ? await request.json() : JSON.parse(await readLimitedBody(request, max));
  } catch (e) {
    if (e instanceof ServiceError) throw e;
    throw new ServiceError(400, "invalid_json", "The request body is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ServiceError(400, "invalid_json", "The request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/**
 * For a route that takes no field: no body, or `{}`. Any field is `400 unknown_field`, as the
 * strict schemas of the Phase 3 routes answer, so a value in the wrong place never saves
 * something else.
 */
export async function noFields(request: Request): Promise<void> {
  if ((await request.clone().text()).trim() !== "") onlyKnownFields(await jsonBody(request), []);
}
