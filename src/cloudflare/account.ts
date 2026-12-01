import { inspectAdminToken, type TokenInspection } from "../../shared/cloudflare";
import type { AppEnv } from "../env";
import { CfClient, CfError, type CfFetch } from "./client";

/** The Worker name in the Cloudflare account (var WORKER_NAME, default "clck"). */
export function workerName(env: AppEnv): string {
  const name = (env.WORKER_NAME ?? "").trim();
  return name || "clck";
}

/** A client with the admin token, or null when the owner did not set CF_API_TOKEN. */
export function cfClient(env: AppEnv, fetchImpl?: CfFetch): CfClient | null {
  const token = (env.CF_API_TOKEN ?? "").trim();
  if (!token) return null;
  return new CfClient(token, fetchImpl);
}

export interface TokenInfo {
  valid: boolean;
  kind: "user" | "account" | null;
  status: string | null;
}

interface VerifyResult {
  id?: string;
  status?: string;
}

/**
 * Checks the token. User tokens and account tokens have different verify endpoints, so
 * both are tried. The account verify endpoint needs the account ID.
 */
export async function verifyToken(client: CfClient, accountId: string | null): Promise<TokenInfo> {
  let lastStatus: string | null = null;
  const attempt = async (path: string): Promise<boolean> => {
    try {
      const { result } = await client.get<VerifyResult>(path);
      lastStatus = result?.status ?? null;
      return result?.status === "active";
    } catch (error) {
      if (!(error instanceof CfError)) throw error;
      if (error.kind === "timeout" || error.kind === "network") throw error;
      return false;
    }
  };
  if (await attempt("/user/tokens/verify")) {
    return { valid: true, kind: "user", status: "active" };
  }
  // An account token: its verify endpoint needs the account. Without CF_ACCOUNT_ID, use
  // the only account that the token can see.
  let account = accountId;
  if (!account) {
    try {
      const accounts = await client.listAll<{ id: string }>("/accounts", {}, 50, 1);
      account = accounts.length === 1 ? (accounts[0]?.id ?? null) : null;
    } catch (error) {
      if (!(error instanceof CfError)) throw error;
    }
  }
  if (account && (await attempt(`/accounts/${account}/tokens/verify`))) {
    return { valid: true, kind: "account", status: "active" };
  }
  return { valid: false, kind: null, status: lastStatus };
}

export interface AccountInfo {
  id: string;
  name: string | null;
}

/**
 * The account: the var CF_ACCOUNT_ID, or the only account that the token can see.
 * Returns null when the token sees several accounts and CF_ACCOUNT_ID is not set.
 */
export async function resolveAccount(client: CfClient, env: AppEnv): Promise<AccountInfo | null> {
  const configured = (env.CF_ACCOUNT_ID ?? "").trim();
  let accounts: { id: string; name?: string }[] = [];
  try {
    accounts = await client.listAll<{ id: string; name?: string }>("/accounts", {}, 50, 2);
  } catch (error) {
    if (!(error instanceof CfError) || !configured) throw error;
  }
  if (configured) {
    const match = accounts.find((a) => a.id === configured);
    return { id: configured, name: match?.name ?? null };
  }
  const only = accounts.length === 1 ? accounts[0] : undefined;
  return only ? { id: only.id, name: only.name ?? null } : null;
}

/** A Worker name that Cloudflare accepts: letters, digits, "-" and "_". */
export function workerNameProblem(name: string): string | null {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)
    ? null
    : 'vars.WORKER_NAME is not a Worker name. Set it to the "name" in wrangler.jsonc and deploy.';
}

/**
 * Is the token safe for changes? The check is read-only and runs for every request, so
 * there is no stored result that someone could influence. It verifies the token, reads
 * the token's own policies, and compares every permission group with the allow-list
 * (`ADMIN_TOKEN_PERMISSIONS`). An extra permission, a resource outside this account, a
 * token that is not active, or a check that fails means `ok: false`: changes stay off.
 */
export async function tokenGate(
  client: CfClient,
  accountId: string,
  zoneIds: Iterable<string>,
): Promise<TokenInspection> {
  try {
    return await inspectAdminToken(client, { accountId, zoneIds });
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    const problem = `Could not check the token: ${error.message}`;
    return {
      ok: false,
      checked: false,
      extra: [],
      problems: [problem],
      kind: null,
      message: problem,
    };
  }
}
