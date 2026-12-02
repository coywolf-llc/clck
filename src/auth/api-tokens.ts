import {
  findApiTokenByHash,
  insertApiToken,
  insertApiTokenWithAudit,
  type TokenAudit,
  touchApiToken,
} from "../db/api-tokens";
import type { ApiTokenRow, DomainRow } from "../db/types";
import { sha256Hex } from "./crypto";

/** API tokens (spec section 11). A token works on one domain only. */
export const SCOPES = ["links:read", "links:write", "stats:read"] as const;
export type Scope = (typeof SCOPES)[number];

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_CHARS = 40;
const PREFIX_LENGTH = 10;

/** `clck_` plus 40 random characters (about 238 bits). */
export function generateToken(): string {
  const n = ALPHABET.length;
  const limit = 256 - (256 % n);
  const out: string[] = [];
  while (out.length < TOKEN_CHARS) {
    for (const b of crypto.getRandomValues(new Uint8Array(64))) {
      if (b < limit && out.length < TOKEN_CHARS) out.push(ALPHABET[b % n] as string);
    }
  }
  return `clck_${out.join("")}`;
}

export function tokenHash(token: string): Promise<string> {
  return sha256Hex(`clck-token:${token}`);
}

export function parseScopes(value: unknown): Scope[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const set = new Set<Scope>();
  for (const s of value) {
    if (!(SCOPES as readonly unknown[]).includes(s)) return null;
    set.add(s as Scope);
  }
  return [...set];
}

/** Makes a token. The token is returned one time; only its hash is stored. */
export async function createApiToken(
  db: D1Database,
  domainId: number,
  values: { name: string; scopes: Scope[]; expiresAt: number | null; createdBy: number | null },
  /** The user who makes the token in the admin: the batch also writes `api_token_created`. */
  audit: TokenAudit | null = null,
): Promise<{ token: string; row: ApiTokenRow }> {
  const token = generateToken();
  const values_ = {
    domain_id: domainId,
    name: values.name,
    prefix: token.slice(0, PREFIX_LENGTH),
    token_hash: await tokenHash(token),
    scopes: values.scopes.join(" "),
    expires_at: values.expiresAt,
    created_by: values.createdBy,
    created_at: audit?.now ?? Date.now(),
  };
  const row = audit
    ? await insertApiTokenWithAudit(db, values_, audit)
    : await insertApiToken(db, values_);
  return { token, row };
}

export type TokenCheck =
  | { ok: true; token: ApiTokenRow }
  | { ok: false; status: 401 | 403; code: string; message: string };

/**
 * Checks a token, in order: it exists (401), it has not expired (401), its domain is the
 * domain of the host (403), it has the scope (403). With a list of scopes, one of them is
 * enough. With `scope` null, any scope passes.
 */
export async function checkToken(
  db: D1Database,
  token: string | null,
  domain: DomainRow,
  scope: Scope | readonly Scope[] | null,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  now = Date.now(),
): Promise<TokenCheck> {
  if (!token || token.length > 200) {
    return { ok: false, status: 401, code: "unauthorized", message: "Send a valid API token." };
  }
  const row = await findApiTokenByHash(db, await tokenHash(token));
  if (!row)
    return { ok: false, status: 401, code: "unauthorized", message: "Send a valid API token." };
  if (row.expires_at !== null && row.expires_at <= now) {
    return {
      ok: false,
      status: 401,
      code: "token_expired",
      message: "This API token has expired.",
    };
  }
  if (row.domain_id !== domain.id) {
    return {
      ok: false,
      status: 403,
      code: "wrong_domain",
      message: "This API token belongs to another domain.",
    };
  }
  const wanted: readonly Scope[] =
    scope === null ? [] : typeof scope === "string" ? [scope] : scope;
  const has = row.scopes.split(" ");
  if (scope !== null && !wanted.some((s) => has.includes(s))) {
    return {
      ok: false,
      status: 403,
      code: "missing_scope",
      message:
        wanted.length === 1
          ? `This API token does not have the ${wanted[0]} scope.`
          : `This API token needs one of these scopes: ${wanted.join(", ")}.`,
    };
  }
  ctx.waitUntil(touchApiToken(db, domain.id, row.id, now).catch(() => {}));
  return { ok: true, token: row };
}

/** The token from `Authorization: Bearer <token>`. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? (m[1] as string) : null;
}
