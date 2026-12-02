import { env } from "cloudflare:test";
import type { OAuthResource } from "../../../src/db/types";
import { accessHandleFor, makeHandleToken } from "../../../src/oauth/tokens";

/**
 * Rows for the Phase 6 tests: apps, switches, and grants written straight to D1, with made-up
 * hashes. The OAuth routes make real ones (src/oauth/tokens.ts).
 */

export const DAY_MS = 86_400_000;

/** Inserts an app and returns its row ID. */
export async function seedClient(
  o: Partial<{
    client_id: string;
    kind: "registered" | "document";
    name: string;
    redirect_uris: string[];
    secret_hash: string | null;
    members: 0 | 1;
    disabled_at: number | null;
  }> = {},
): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, kind, name, redirect_uris, secret_hash, members,
       disabled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1) RETURNING id`,
  )
    .bind(
      o.client_id ?? `clck_app_${crypto.randomUUID().replaceAll("-", "").slice(0, 22)}`,
      o.kind ?? "registered",
      o.name ?? "Test app",
      JSON.stringify(o.redirect_uris ?? ["https://app.example/callback"]),
      o.secret_hash ?? null,
      o.members ?? 0,
      o.disabled_at ?? null,
    )
    .first<{ id: number }>();
  if (!row) throw new Error("seedClient failed");
  return row.id;
}

/** Turns a switch on (`0` is the install) or off. */
export async function setSwitch(domainId: number, key: string, on: boolean): Promise<void> {
  if (on) {
    await env.DB.prepare(
      `INSERT INTO settings (domain_id, key, value) VALUES (?, ?, 'on')
       ON CONFLICT (domain_id, key) DO UPDATE SET value = 'on'`,
    )
      .bind(domainId, key)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM settings WHERE domain_id = ? AND key = ?")
      .bind(domainId, key)
      .run();
  }
}

/** Inserts a user who is not the owner, with a role on each given domain. */
export async function seedMember(
  email: string,
  roles: Record<number, "editor" | "viewer">,
): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'viewer', 1) RETURNING id",
  )
    .bind(email, `handle-${email}`)
    .first<{ id: number }>();
  if (!row) throw new Error("seedMember failed");
  for (const [domainId, role] of Object.entries(roles)) {
    await env.DB.prepare(
      "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, ?, 1)",
    )
      .bind(row.id, Number(domainId), role)
      .run();
  }
  return row.id;
}

/** Inserts the owner and returns its ID. */
export async function seedOwner(email = "owner@example.com"): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'owner', 1) RETURNING id",
  )
    .bind(email, `handle-${email}`)
    .first<{ id: number }>();
  if (!row) throw new Error("seedOwner failed");
  return row.id;
}

export interface SeedGrant {
  domainId: number;
  userId: number;
  clientId: number;
  resource?: OAuthResource;
  scopes?: string;
  /** A name that makes the hashes: `code-<n>`, `ah-<n>`, `at-<n>`, `rh-<n>`, `rt-<n>`. */
  name: string;
  now?: number;
  /** false: a grant with its code only. */
  exchanged?: boolean;
}

/**
 * Inserts a grant with made-up hashes, and the usage row of its user, domain, and resource.
 * An exchanged grant has an access token that ends in an hour and a refresh token that ends in
 * 30 days.
 */
export async function seedGrant(g: SeedGrant): Promise<number> {
  const now = g.now ?? Date.now();
  const exchanged = g.exchanged ?? true;
  const resource = g.resource ?? "mcp";
  const row = await env.DB.prepare(
    `INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
       code_hash, code_challenge, code_expires_at, code_used_at, access_handle_hash, access_hash,
       access_expires_at, refresh_handle_hash, refresh_hash, refresh_expires_at, created_at,
       expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'https://app.example/callback', ?6, 'challenge', ?7, ?8, ?9,
       ?10, ?11, ?12, ?13, ?14, ?15, ?16)
     RETURNING id`,
  )
    .bind(
      g.domainId,
      g.userId,
      g.clientId,
      resource,
      g.scopes ?? "links:read stats:read",
      `code-${g.name}`,
      now + 60_000,
      exchanged ? now : null,
      exchanged ? `ah-${g.name}` : null,
      exchanged ? `at-${g.name}` : null,
      exchanged ? now + 3_600_000 : null,
      exchanged ? `rh-${g.name}` : null,
      exchanged ? `rt-${g.name}` : null,
      exchanged ? now + 30 * DAY_MS : null,
      now,
      now + 90 * DAY_MS,
    )
    .first<{ id: number }>();
  if (!row) throw new Error("seedGrant failed");
  await env.DB.prepare(
    `INSERT INTO oauth_usage (domain_id, user_id, resource) VALUES (?, ?, ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(g.domainId, g.userId, resource)
    .run();
  return row.id;
}

/** Every row of the tables that a refused call must not change, as text. */
export async function oauthSnapshot(): Promise<string> {
  const tables = ["oauth_grants", "oauth_usage", "oauth_clients", "write_usage", "auth_events"];
  const out: unknown[] = [];
  for (const t of tables) {
    out.push((await env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all()).results);
  }
  return JSON.stringify(out);
}

/** The S256 example of RFC 7636 appendix B. */
export const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
export const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

/**
 * The query of an authorization request: `base` with `over` on top. A null value leaves the
 * parameter out; a list sends it one time for each value.
 */
export function authorizeQuery(
  base: Record<string, string>,
  over: Record<string, string | null | string[]> = {},
): string {
  const q = new URLSearchParams();
  const merged: Record<string, string | null | string[]> = { ...base, ...over };
  for (const [key, value] of Object.entries(merged)) {
    if (value === null) continue;
    for (const v of Array.isArray(value) ? value : [value]) q.append(key, v);
  }
  return q.toString();
}

/** The parameters of a `redirect_to` answer. */
export function redirectParams(redirectTo: string): Record<string, string> {
  return Object.fromEntries(new URL(redirectTo).searchParams);
}

/** Every value of every row of every table, as one text (a test looks for a secret in it). */
export async function everyValue(): Promise<string> {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const out: unknown[] = [];
  for (const { name } of tables.results) {
    out.push((await env.DB.prepare(`SELECT * FROM ${name}`).all()).results);
  }
  return JSON.stringify(out);
}

/** A request to the token or revoke endpoint, as an app sends it. */
export function oauthPost(
  url: string,
  fields: Record<string, string>,
  o: { basic?: [string, string]; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    ...(o.headers ?? {}),
  };
  if (o.basic) {
    const enc = (s: string) => encodeURIComponent(s);
    headers.Authorization = `Basic ${btoa(`${enc(o.basic[0])}:${enc(o.basic[1])}`)}`;
  }
  return new Request(url, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

/** The token answer of RFC 6749 section 5.1. */
export interface TokenBody {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** A grant with real tokens, written straight to D1 (as an approval and an exchange make it). */
export interface TokenGrant {
  id: number;
  accessToken: string;
  refreshToken: string;
}

/**
 * Inserts an exchanged grant with real token hashes (src/oauth/tokens.ts), and the usage row of
 * its user, domain, and resource. The access token ends in an hour.
 */
export async function seedTokenGrant(g: {
  domainId: number;
  userId: number;
  clientId: number;
  resource?: OAuthResource;
  scopes?: string;
  now?: number;
}): Promise<TokenGrant> {
  const now = g.now ?? Date.now();
  const refresh = await makeHandleToken("refresh");
  const access = await makeHandleToken("access", await accessHandleFor(refresh.handle));
  const resource = g.resource ?? "api";
  const row = await env.DB.prepare(
    `INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
       code_used_at, access_handle_hash, access_hash, access_expires_at, refresh_handle_hash,
       refresh_hash, refresh_expires_at, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 'https://app.example/callback', ?6, ?7, ?8, ?9, ?10, ?11, ?12,
       ?6, ?13)
     RETURNING id`,
  )
    .bind(
      g.domainId,
      g.userId,
      g.clientId,
      resource,
      g.scopes ?? "links:read stats:read links:write",
      now,
      access.handleHash,
      access.hash,
      now + 3_600_000,
      refresh.handleHash,
      refresh.hash,
      now + 30 * DAY_MS,
      now + 90 * DAY_MS,
    )
    .first<{ id: number }>();
  if (!row) throw new Error("seedTokenGrant failed");
  await env.DB.prepare(
    `INSERT INTO oauth_usage (domain_id, user_id, resource) VALUES (?, ?, ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(g.domainId, g.userId, resource)
    .run();
  return { id: row.id, accessToken: access.token, refreshToken: refresh.token };
}

/**
 * Waits until at least `ms` are left in the current minute, so a test of one minute holds. It
 * can wait up to `ms`: give the test a longer timeout.
 */
export async function awayFromMinuteEnd(ms = 15_000): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < ms) await new Promise((r) => setTimeout(r, left + 50));
}
