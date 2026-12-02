/**
 * The Cloudflare API token that the admin uses (the Worker secret CF_API_TOKEN).
 *
 * The admin token has zone-level permissions, read-only Workers access, and read access
 * to its own details. It must never have a permission that is not on this list: with
 * "Workers Scripts: Edit", for example, a stolen admin session or a flaw in the Worker
 * could upload new code or change the secrets. Changes to the Worker itself (code,
 * secrets, variables, versions, custom domains) happen on the command line with a
 * separate setup token that stays on the owner's computer (`npm run cf`).
 *
 * The list and the check are in `token-policy.mjs`, so the Node scripts use the same
 * code. Before every change, the admin reads the token's own policies (read-only) and
 * makes the change only when every permission group is on the list.
 */
import { ADMIN_TOKEN_PERMISSIONS, type AdminPermissionId } from "./token-policy.mjs";

export {
  ACCOUNT_TOKENS_READ_LABEL,
  ADMIN_TOKEN_PERMISSIONS,
  type AdminPermissionId,
  adminTokenMessage,
  evaluateAdminToken,
  inspectAdminToken,
  type TokenCheck,
  type TokenInspection,
} from "./token-policy.mjs";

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

/** Paths of the admin and sign-in on the primary domain. A rule must not block them. */
export const ADMIN_PATHS = ["/admin", "/login"] as const;

/**
 * True when a rule for requests whose path starts with `pathPrefix` would match the
 * admin or the sign-in page: `/admin`, `/admin/*` (with `/admin/api/*`), or `/login`.
 * An empty prefix matches every path. The comparison ignores case, to be safe.
 */
export function matchesAdminPaths(pathPrefix: string): boolean {
  const prefix = pathPrefix.toLowerCase();
  if (ADMIN_PATHS.some((p) => p.startsWith(prefix))) return true;
  return prefix === "/admin" || prefix.startsWith("/admin/");
}

/**
 * The paths that connected apps and AI tools call (Phase 6, Q184): the OAuth endpoints and the
 * issuer metadata on the primary domain, and the MCP endpoint and its resource metadata on
 * every domain. Clients call them from their own servers, which a block or a challenge stops.
 */
export const APP_PATHS = [
  "/api/mcp",
  "/.well-known/oauth-protected-resource/api/mcp",
  "/.well-known/oauth-protected-resource/api/v1",
] as const;
export const PRIMARY_APP_PATHS = [
  "/api/oauth/token",
  "/api/oauth/revoke",
  "/.well-known/oauth-authorization-server",
] as const;

/**
 * True when a rule for requests whose path starts with `pathPrefix` matches a path of apps on
 * a domain (`primary`: the primary domain, which has the OAuth endpoints too). An empty prefix
 * matches every path. The comparison ignores case, to be safe. The method is not compared: a
 * warning too many is better than one too few.
 */
export function matchesAppPaths(pathPrefix: string, primary: boolean): boolean {
  const prefix = pathPrefix.toLowerCase();
  const paths: readonly string[] = primary ? [...APP_PATHS, ...PRIMARY_APP_PATHS] : APP_PATHS;
  return paths.some((p) => p.startsWith(prefix));
}

/**
 * The warning before a block or challenge rule on a path of apps is saved while apps (OAuth)
 * are on (Q184). The rule may be saved after the confirm: a rule that limits these paths to
 * the addresses of one client is a good rule.
 */
export const APP_PATHS_WARNING =
  "Apps (OAuth) are on, and this rule blocks or challenges a path that connected apps and AI tools call (/api/oauth, /api/mcp, or /.well-known). They call from their own servers, so the rule can stop every connected app on this domain. Save it only if that is what you want, for example to let only the addresses of one client through.";

export const ADMIN_LOCKOUT_MESSAGE =
  "This rule would block or challenge the admin or the sign-in page (/admin, /admin/api, /login) on the primary domain, and could lock you out. Choose a path that does not cover them, or the skip action.";

/** The command that changes a secret, on the owner's computer. */
export function secretCommand(name: string, action: "set" | "delete" = "set"): string {
  return `npm run cf -- secrets ${action} ${name}`;
}

export function varCommand(name: string, value = "<value>"): string {
  return `npm run cf -- vars set ${name} ${value}`;
}
