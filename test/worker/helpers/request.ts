import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { handleRequest } from "../../../src/app";
import { createSession } from "../../../src/auth/sessions";
import type { MemberRole } from "../../../src/db/types";
import type { AppEnv } from "../../../src/env";
import { SoftAuthenticator } from "./webauthn-authenticator";

export const PRIMARY = "https://links.example.com";
export const SETUP_TOKEN = "test-setup-token";

export interface ApiOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  origin?: string | null;
  headers?: Record<string, string>;
  env?: Partial<AppEnv>;
}

/** Calls the admin API on the primary domain like the admin interface does. */
export async function api(path: string, o: ApiOptions = {}): Promise<Response> {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.origin !== null) headers.Origin = o.origin ?? PRIMARY;
  if (method !== "GET") headers["Content-Type"] = "application/json";
  if (o.cookie) headers.Cookie = o.cookie;
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (o.body !== undefined) init.body = JSON.stringify(o.body);
  const url = `${PRIMARY}/admin/api${path}`;
  if (o.env) {
    return handleRequest(
      new Request(url, init),
      { ...env, ...o.env } as AppEnv,
      createExecutionContext(),
    );
  }
  return exports.default.fetch(url, init);
}

/** `name=value` pairs from the Set-Cookie headers of a response, for the next request. */
export function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] as string)
    .filter((c) => !c.endsWith("="))
    .join("; ");
}

export interface Owner {
  cookie: string;
  authenticator: SoftAuthenticator;
  recoveryCodes: string[];
  userId: number;
}

/** Runs first-run setup with a software passkey. */
export async function setupOwner(email = "owner@example.com"): Promise<Owner> {
  const authenticator = await SoftAuthenticator.create();
  const start = await api("/setup/options", { body: { token: SETUP_TOKEN, email } });
  if (start.status !== 200) throw new Error(`setup/options: ${start.status} ${await start.text()}`);
  const { challengeId, options } = (await start.json()) as {
    challengeId: string;
    options: Parameters<SoftAuthenticator["register"]>[0];
  };
  const response = await authenticator.register(options, PRIMARY);
  const done = await api("/setup/verify", {
    body: { token: SETUP_TOKEN, challengeId, response, name: "Test key" },
  });
  if (done.status !== 201) throw new Error(`setup/verify: ${done.status} ${await done.text()}`);
  const data = (await done.json()) as { user: { id: number }; recoveryCodes: string[] };
  return {
    cookie: cookiesFrom(done),
    authenticator,
    recoveryCodes: data.recoveryCodes,
    userId: data.user.id,
  };
}

/** Adds one more passkey to the signed-in user and returns its authenticator. */
export async function addPasskey(cookie: string, name = "Second key"): Promise<SoftAuthenticator> {
  const authenticator = await SoftAuthenticator.create();
  const start = await api("/account/passkeys/options", { body: {}, cookie });
  if (start.status !== 200) throw new Error(`passkeys/options: ${start.status}`);
  const { challengeId, options } = (await start.json()) as {
    challengeId: string;
    options: Parameters<SoftAuthenticator["register"]>[0];
  };
  const response = await authenticator.register(options, PRIMARY);
  const done = await api("/account/passkeys/verify", {
    body: { challengeId, response, name },
    cookie,
  });
  if (done.status !== 201) throw new Error(`passkeys/verify: ${done.status} ${await done.text()}`);
  return authenticator;
}

/** Signs in with a passkey and returns the session cookie. */
export async function passkeySignIn(authenticator: SoftAuthenticator): Promise<Response> {
  const start = await api("/auth/passkey/options", { body: {} });
  const { challengeId, options } = (await start.json()) as {
    challengeId: string;
    options: Parameters<SoftAuthenticator["authenticate"]>[0];
  };
  const response = await authenticator.authenticate(options, PRIMARY);
  return api("/auth/passkey/verify", { body: { challengeId, response } });
}

export interface Member {
  cookie: string;
  userId: number;
}

/**
 * Makes a user who is not the owner (`users.role = 'viewer'`, Q44), with a role on each
 * given domain, and a session for that user. No row for a domain means no access.
 */
export async function memberSession(
  email: string,
  roles: Record<number, MemberRole>,
  now = Date.now(),
): Promise<Member> {
  const row = await env.DB.prepare(
    "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'viewer', ?) RETURNING id",
  )
    .bind(email, `handle-${email}`, now)
    .first<{ id: number }>();
  if (!row) throw new Error("memberSession: no user");
  const entries = Object.entries(roles);
  if (entries.length > 0) {
    await env.DB.batch(
      entries.map(([domainId, role]) =>
        env.DB.prepare(
          "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, ?, ?)",
        ).bind(row.id, Number(domainId), role, now),
      ),
    );
  }
  const { setCookie } = await createSession(env as AppEnv, row.id, null, now);
  return { cookie: setCookie.split(";")[0] as string, userId: row.id };
}
