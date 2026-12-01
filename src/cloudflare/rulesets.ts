import {
  ADMIN_LOCKOUT_MESSAGE,
  type AdminPermissionId,
  CLCK_RULE_PREFIX,
  HTTP_METHODS,
  matchesAdminPaths,
  pathPrefixProblem,
  type RuleKind,
  SIGN_IN_RULE_DESCRIPTION,
  WAF_ACTIONS,
  type WafAction,
} from "../../shared/cloudflare";
import { type CfClient, CfError } from "./client";

/**
 * Zone rules through the Rulesets API. CLCK changes only the rules that it made (their
 * description starts with "CLCK: "). Other rules in the zone can belong to other sites,
 * so they are shown read-only and are never sent back to Cloudflare. CLCK adds, changes,
 * and deletes one rule at a time with the per-rule endpoints, so the other rules stay.
 */

export type Phase =
  | "http_request_cache_settings"
  | "http_request_firewall_custom"
  | "http_ratelimit";

export const PHASES: Record<
  RuleKind | "ratelimit",
  { phase: Phase; permission: AdminPermissionId }
> = {
  cache: { phase: "http_request_cache_settings", permission: "cache_rules" },
  waf: { phase: "http_request_firewall_custom", permission: "waf" },
  ratelimit: { phase: "http_ratelimit", permission: "waf" },
};

export interface Rule {
  id?: string;
  description?: string;
  expression: string;
  action: string;
  action_parameters?: Record<string, unknown>;
  ratelimit?: Record<string, unknown>;
  enabled?: boolean;
}

export interface Entrypoint {
  id: string;
  rules: Rule[];
}

export function isClckRule(rule: Pick<Rule, "description">): boolean {
  return (rule.description ?? "").startsWith(CLCK_RULE_PREFIX);
}

/** The phase entry point ruleset of a zone, or null when the zone has none yet. */
export async function getEntrypoint(
  client: CfClient,
  zoneId: string,
  kind: RuleKind | "ratelimit",
): Promise<Entrypoint | null> {
  const { phase, permission } = PHASES[kind];
  try {
    const { result } = await client.get<{ id: string; rules?: Rule[] }>(
      `/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`,
      { permission },
    );
    return { id: result.id, rules: result.rules ?? [] };
  } catch (error) {
    if (error instanceof CfError && error.kind === "not_found") return null;
    throw error;
  }
}

/**
 * Adds a rule with the per-rule endpoint, so the other rules stay.
 *
 * When the zone has no entry point for the phase, CLCK creates one with
 * `POST /zones/{zone_id}/rulesets`. That call fails when an entry point exists, so it can
 * never replace rules that someone added in the meantime (a PUT of the entry point
 * would). On that failure, CLCK reads the entry point again and adds the rule to it.
 */
export async function addRule(
  client: CfClient,
  zoneId: string,
  kind: RuleKind | "ratelimit",
  rule: Rule,
  existing: Entrypoint | null,
): Promise<void> {
  const { phase, permission } = PHASES[kind];
  const addTo = (rulesetId: string) =>
    client.post(`/zones/${zoneId}/rulesets/${rulesetId}/rules`, { body: rule, permission });
  if (existing) {
    await addTo(existing.id);
    return;
  }
  try {
    await client.post(`/zones/${zoneId}/rulesets`, {
      body: { name: "default", kind: "zone", phase, rules: [rule] },
      permission,
    });
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    // A write that got no answer may have worked. Never send it a second time.
    if (error.kind === "timeout" || error.kind === "network") throw error;
    const now = await getEntrypoint(client, zoneId, kind);
    if (!now) throw error;
    // The create can fail after Cloudflare stored it. Then the rule is there already.
    if (rule.description && now.rules.some((r) => r.description === rule.description)) return;
    await addTo(now.id);
  }
}

export async function updateRule(
  client: CfClient,
  zoneId: string,
  kind: RuleKind | "ratelimit",
  rulesetId: string,
  ruleId: string,
  rule: Rule,
): Promise<void> {
  await client.patch(`/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`, {
    body: rule,
    permission: PHASES[kind].permission,
  });
}

export async function deleteRule(
  client: CfClient,
  zoneId: string,
  kind: RuleKind | "ratelimit",
  rulesetId: string,
  ruleId: string,
): Promise<void> {
  await client.delete(`/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`, {
    permission: PHASES[kind].permission,
  });
}

/** The name that the owner sees and types to confirm a delete. */
export function ruleName(rule: Pick<Rule, "description">): string {
  const d = rule.description ?? "";
  return d.startsWith(CLCK_RULE_PREFIX) ? d.slice(CLCK_RULE_PREFIX.length) : d;
}

// Guided forms --------------------------------------------------------------------------

export class RuleInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

function hostExpression(hostname: string, pathPrefix: string): string {
  // The hostname is checked against the CLCK domains and the path against a strict
  // character list, so neither can close the string in the expression.
  let expr = `(http.host eq "${hostname}")`;
  if (pathPrefix) expr += ` and starts_with(http.request.uri.path, "${pathPrefix}")`;
  return expr;
}

/** The name of a CLCK rule. It is never empty: the owner types it to confirm a delete. */
function cleanName(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/[\r\n\t]/g, " ").trim() : "";
  const name = (text || fallback.trim()).slice(0, 80).trim();
  if (!name) throw new RuleInputError("name", "Type a name for the rule.");
  return name;
}

function common(body: Record<string, unknown>, hostnames: string[]) {
  const hostname = typeof body.hostname === "string" ? body.hostname.trim().toLowerCase() : "";
  if (!hostnames.includes(hostname)) {
    throw new RuleInputError("hostname", "Choose one of your CLCK domains in this zone.");
  }
  const pathPrefix = typeof body.pathPrefix === "string" ? body.pathPrefix.trim() : "";
  const pathError = pathPrefixProblem(pathPrefix);
  if (pathError) throw new RuleInputError("pathPrefix", pathError);
  return { hostname, pathPrefix };
}

function ttl(value: unknown, field: string, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 31_536_000) {
    throw new RuleInputError(field, `${label} is a whole number of seconds, 1 to 31536000.`);
  }
  return n;
}

/** A cache rule from the guided form: bypass the cache, or cache with set TTLs. */
export function cacheRuleFromInput(body: Record<string, unknown>, hostnames: string[]): Rule {
  const { hostname, pathPrefix } = common(body, hostnames);
  const where = `${hostname}${pathPrefix}`;
  if (body.mode === "bypass") {
    return {
      description: `${CLCK_RULE_PREFIX}${cleanName(body.name, `bypass cache for ${where}`)}`,
      expression: hostExpression(hostname, pathPrefix),
      action: "set_cache_settings",
      action_parameters: { cache: false },
      enabled: true,
    };
  }
  if (body.mode !== "cache") {
    throw new RuleInputError("mode", "Choose to bypass the cache or to cache.");
  }
  return {
    description: `${CLCK_RULE_PREFIX}${cleanName(body.name, `cache ${where}`)}`,
    expression: hostExpression(hostname, pathPrefix),
    action: "set_cache_settings",
    action_parameters: {
      cache: true,
      edge_ttl: { mode: "override_origin", default: ttl(body.edgeTtl, "edgeTtl", "Edge TTL") },
      browser_ttl: {
        mode: "override_origin",
        default: ttl(body.browserTtl, "browserTtl", "Browser TTL"),
      },
    },
    enabled: true,
  };
}

/**
 * A custom (WAF) rule from the guided form. A rule that blocks or challenges must not
 * match the admin or the sign-in page on the primary domain: the owner would be locked
 * out, and could then not remove the rule from the admin.
 */
export function wafRuleFromInput(
  body: Record<string, unknown>,
  hostnames: string[],
  primaryHost: string,
): Rule {
  const { hostname, pathPrefix } = common(body, hostnames);
  const method = typeof body.method === "string" ? body.method.toUpperCase() : "ANY";
  if (method !== "ANY" && !(HTTP_METHODS as readonly string[]).includes(method)) {
    throw new RuleInputError("method", "Choose a request method.");
  }
  const action = body.action as WafAction;
  if (!(WAF_ACTIONS as readonly string[]).includes(action)) {
    throw new RuleInputError("action", "Choose block, managed challenge, or skip.");
  }
  if (
    action !== "skip" &&
    hostname === primaryHost.trim().toLowerCase() &&
    matchesAdminPaths(pathPrefix)
  ) {
    throw new RuleInputError("pathPrefix", ADMIN_LOCKOUT_MESSAGE);
  }
  let expression = hostExpression(hostname, pathPrefix);
  if (method !== "ANY") expression += ` and http.request.method eq "${method}"`;
  const label = action === "managed_challenge" ? "challenge" : action;
  const rule: Rule = {
    description: `${CLCK_RULE_PREFIX}${cleanName(body.name, `${label} ${method === "ANY" ? "" : `${method} `}${hostname}${pathPrefix}`)}`,
    expression,
    action,
    enabled: true,
  };
  // Skip: the remaining custom rules of this zone do not run for matching requests.
  if (action === "skip") rule.action_parameters = { ruleset: "current" };
  return rule;
}

/**
 * The sign-in rate-limiting rule (docs/setup.md, "Limit sign-in requests"). It uses the
 * values that every plan allows: the Free plan has one rule, a 10-second period, and a
 * 10-second block. Every rate-limiting rule must count by data center (cf.colo.id).
 */
export function signInRule(primaryHost: string): Rule {
  return {
    description: SIGN_IN_RULE_DESCRIPTION,
    expression: `(http.host eq "${primaryHost}" and http.request.method eq "POST" and (starts_with(http.request.uri.path, "/admin/api/auth/") or starts_with(http.request.uri.path, "/admin/api/setup/")))`,
    action: "block",
    ratelimit: {
      characteristics: ["cf.colo.id", "ip.src"],
      period: 10,
      requests_per_period: 10,
      mitigation_timeout: 10,
    },
    enabled: true,
  };
}

/** Adds the sign-in rule, or updates it when CLCK made it before (it stays on or off). */
export async function upsertSignInRule(
  client: CfClient,
  zoneId: string,
  primaryHost: string,
): Promise<"added" | "updated"> {
  const entry = await getEntrypoint(client, zoneId, "ratelimit");
  const rule = signInRule(primaryHost);
  const found = entry?.rules.find((r) => r.description === SIGN_IN_RULE_DESCRIPTION && r.id);
  if (entry && found?.id) {
    await updateRule(client, zoneId, "ratelimit", entry.id, found.id, {
      ...rule,
      enabled: found.enabled !== false,
    });
    return "updated";
  }
  await addRule(client, zoneId, "ratelimit", rule, entry);
  return "added";
}

/** A rule as the admin sees it. Values that are not CLCK's own are shown, not changed. */
export function ruleView(rule: Rule) {
  return {
    id: rule.id ?? null,
    description: rule.description ?? "",
    name: ruleName(rule),
    expression: rule.expression,
    action: rule.action,
    actionParameters: rule.action_parameters ?? null,
    enabled: rule.enabled !== false,
    clck: isClckRule(rule),
  };
}
