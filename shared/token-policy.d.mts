export type AdminPermissionId =
  | "tokens_read"
  | "workers_read"
  | "zone_read"
  | "dns_read"
  | "ssl_read"
  | "zone_settings"
  | "cache_purge"
  | "cache_rules"
  | "waf";

export interface AdminPermission {
  readonly id: AdminPermissionId;
  /** The name in the Cloudflare dashboard. */
  readonly label: string;
  readonly use: string;
  /** The exact permission group names that the Cloudflare API returns. */
  readonly api: readonly string[];
}

export const ADMIN_TOKEN_PERMISSIONS: readonly AdminPermission[];
export const ACCOUNT_TOKENS_READ_LABEL: string;

export interface TokenCheck {
  ok: boolean;
  /** Permission groups of the token that are not on the allow-list. */
  extra: string[];
  /** Other reasons why the token is not safe, or why the check failed. */
  problems: string[];
}

export interface TokenInspection extends TokenCheck {
  /** True when Cloudflare returned the token's policies and CLCK compared them. */
  checked: boolean;
  kind: "user" | "account" | null;
  message: string;
}

export interface TokenCheckOptions {
  accountId: string;
  zoneIds: Iterable<string>;
  now?: number;
}

export function evaluateAdminToken(details: unknown, options: TokenCheckOptions): TokenCheck;
export function adminTokenMessage(result: TokenCheck): string;
export function inspectAdminToken(
  cf: { get(path: string): Promise<{ result: unknown }> },
  options: TokenCheckOptions,
): Promise<TokenInspection>;
