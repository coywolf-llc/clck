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

/** A secret name that CLCK never uses. The check below asks to delete it. */
export const PERMISSION_CHECK_SECRET = "CLCK_PERMISSION_CHECK_NOT_A_SECRET";

/**
 * Can the token edit Workers scripts? It must not.
 *
 * Cloudflare has no read-only way to ask a token for its own permissions. So the check
 * sends one request that cannot change anything: delete a secret that does not exist.
 * - A permission error means the token cannot edit Workers scripts: correct.
 * - "Not found" (or success) means the token has the permission: too broad.
 * - Anything else (timeout, server error) means unknown. Callers treat unknown as unsafe.
 */
export async function canEditWorkers(
  client: CfClient,
  accountId: string,
  worker: string,
): Promise<boolean | null> {
  try {
    await client.delete(
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets/${PERMISSION_CHECK_SECRET}`,
    );
    return true;
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    if (error.kind === "permission") return false;
    if (error.kind === "not_found") return true;
    return null;
  }
}
