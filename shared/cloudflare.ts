/**
 * The Cloudflare API token that the admin uses (the Worker secret CF_API_TOKEN).
 *
 * The admin token has zone-level permissions and read-only Workers access. It must never
 * have "Workers Scripts: Edit": with that permission, a stolen admin session or a flaw in
 * the Worker could upload new code or change the secrets. Changes to the Worker itself
 * (code, secrets, variables, versions, custom domains) happen on the command line with a
 * separate setup token that stays on the owner's computer (`npm run cf`).
 *
 * The names are the labels of the Cloudflare dashboard: scope > permission group > access.
 * `docs/setup.md` lists the same permissions. A Node test checks that they match.
 */
export const ADMIN_TOKEN_PERMISSIONS = [
  { id: "workers_read", label: "Account > Workers Scripts > Read", use: "Worker status" },
  { id: "zone_read", label: "Zone > Zone > Read", use: "List the zones" },
  { id: "dns_read", label: "Zone > DNS > Read", use: "Check a domain's DNS records" },
  {
    id: "ssl_read",
    label: "Zone > SSL and Certificates > Read",
    use: "Check the TLS certificate",
  },
  {
    id: "zone_settings",
    label: "Zone > Zone Settings > Edit",
    use: "Edge security and security level",
  },
  { id: "cache_purge", label: "Zone > Cache Purge > Purge", use: "Purge the cache" },
  { id: "cache_rules", label: "Zone > Cache Rules > Edit", use: "Cache rules" },
  { id: "waf", label: "Zone > Zone WAF > Edit", use: "Custom rules and the sign-in rate limit" },
] as const;

export type AdminPermissionId = (typeof ADMIN_TOKEN_PERMISSIONS)[number]["id"];

export function permissionLabel(id: AdminPermissionId): string {
  return ADMIN_TOKEN_PERMISSIONS.find((p) => p.id === id)?.label ?? id;
}

/** Rules that CLCK made have a description that starts with this text. Others are read-only. */
export const CLCK_RULE_PREFIX = "CLCK: ";

/** The description of the sign-in rate-limiting rule. */
export const SIGN_IN_RULE_DESCRIPTION = `${CLCK_RULE_PREFIX}sign-in rate limit`;

/** Secrets that the app needs. SETUP_TOKEN is needed only until the owner account exists. */
export const REQUIRED_SECRETS = ["SESSION_SECRET", "ENCRYPTION_KEY"] as const;

/** The edge security baseline (zone settings) that the admin recommends. */
export const HSTS_MAX_AGE = 2_592_000; // 30 days. Modest, so a mistake does not last long.

export const SECURITY_LEVELS = [
  "off",
  "essentially_off",
  "low",
  "medium",
  "high",
  "under_attack",
] as const;
export type SecurityLevel = (typeof SECURITY_LEVELS)[number];

/** Kinds of rules that the admin can list and change. */
export const RULE_KINDS = ["cache", "waf"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export const WAF_ACTIONS = ["block", "managed_challenge", "skip"] as const;
export type WafAction = (typeof WAF_ACTIONS)[number];

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

/** A path prefix for a rule: starts with "/", plain URL characters only (no quotes). */
export function pathPrefixProblem(value: string): string | null {
  if (value === "") return null;
  if (!value.startsWith("/")) return "The path starts with /.";
  if (value.length > 200) return "The path can have at most 200 characters.";
  if (!/^\/[A-Za-z0-9/_.~%-]*$/.test(value)) {
    return "The path can have letters, digits, and / _ . ~ % - only.";
  }
  return null;
}

/** The command that changes a secret, on the owner's computer. */
export function secretCommand(name: string, action: "set" | "delete" = "set"): string {
  return `npm run cf -- secrets ${action} ${name}`;
}

export function varCommand(name: string, value = "<value>"): string {
  return `npm run cf -- vars set ${name} ${value}`;
}
