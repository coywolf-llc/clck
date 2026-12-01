// The admin token allow-list, and the check that the admin and the command line both use.
//
// This file is plain JavaScript, so the Worker, the admin, and the Node scripts load the
// same code. `token-policy.d.mts` has its types.
//
// The check is read-only. It reads the token's own policies from Cloudflare and compares
// every permission group with the allow-list. Anything that it does not know, cannot
// read, or does not understand means "not safe": changes stay off.

/**
 * The permissions of the admin token (the Worker secret CF_API_TOKEN).
 * - `label` is the name in the Cloudflare dashboard: scope > permission group > access.
 * - `api` holds the exact permission group names that the Cloudflare API returns for it.
 * `docs/setup.md` lists the same labels. A Node test checks that they match.
 */
export const ADMIN_TOKEN_PERMISSIONS = Object.freeze([
  {
    id: "tokens_read",
    label: "User > API Tokens > Read",
    use: "Let CLCK check this token's own permissions",
    api: ["API Tokens Read", "Account API Tokens Read"],
  },
  {
    id: "workers_read",
    label: "Account > Workers Scripts > Read",
    use: "Worker status",
    api: ["Workers Scripts Read"],
  },
  { id: "zone_read", label: "Zone > Zone > Read", use: "List the zones", api: ["Zone Read"] },
  {
    id: "dns_read",
    label: "Zone > DNS > Read",
    use: "Check a domain's DNS records",
    api: ["DNS Read"],
  },
  {
    id: "ssl_read",
    label: "Zone > SSL and Certificates > Read",
    use: "Check the TLS certificate",
    api: ["SSL and Certificates Read"],
  },
  {
    id: "zone_settings",
    label: "Zone > Zone Settings > Edit",
    use: "Edge security and security level",
    api: ["Zone Settings Write"],
  },
  {
    id: "cache_purge",
    label: "Zone > Cache Purge > Purge",
    use: "Purge the cache",
    api: ["Cache Purge"],
  },
  {
    id: "cache_rules",
    label: "Zone > Cache Rules > Edit",
    use: "Cache rules",
    api: ["Cache Settings Write"],
  },
  {
    id: "waf",
    label: "Zone > Zone WAF > Edit",
    use: "Custom rules and the sign-in rate limit",
    api: ["Zone WAF Write", "Zone WAF Edit"],
  },
]);

/** The label of an account-owned token's own-permissions group. */
export const ACCOUNT_TOKENS_READ_LABEL = "Account > API Tokens > Read";

const ALLOWED_NAMES = new Set(ADMIN_TOKEN_PERMISSIONS.flatMap((p) => p.api));
const TOKENS_READ_NAMES = new Set(
  ADMIN_TOKEN_PERMISSIONS.find((p) => p.id === "tokens_read")?.api ?? [],
);

const TOKEN_ID = /^[a-f0-9]{32}$/;
const ACCOUNT_PREFIX = "com.cloudflare.api.account.";
const ZONE_PREFIX = "com.cloudflare.api.account.zone.";
const USER_PREFIX = "com.cloudflare.api.user.";

/** Text from the API, safe to show: one line, printable, at most 80 characters. */
function shown(value) {
  const text = typeof value === "string" ? value : "";
  const clean = text.replace(/[^\x20-\x7e]/g, "?").trim();
  return clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A problem with one resource of a policy, or null. */
function resourceProblem(key, value, accountId, zoneIds, userLevelOnly) {
  if (typeof key !== "string") return "a resource that CLCK does not understand";
  if (key.startsWith(ZONE_PREFIX)) {
    const id = key.slice(ZONE_PREFIX.length);
    if (value === "*" && zoneIds.has(id)) return null;
    return id === "*"
      ? "all zones of all accounts"
      : `a zone outside this account (${shown(id) || "unknown"})`;
  }
  if (key === `${ACCOUNT_PREFIX}${accountId}`) {
    if (value === "*") return null;
    if (!isObject(value)) return "an account resource that CLCK does not understand";
    for (const [inner, innerValue] of Object.entries(value)) {
      const id = inner.startsWith(ZONE_PREFIX) ? inner.slice(ZONE_PREFIX.length) : null;
      if (id === null || innerValue !== "*" || (id !== "*" && !zoneIds.has(id))) {
        return `a resource outside this account's zones (${shown(inner) || "unknown"})`;
      }
    }
    return null;
  }
  if (key.startsWith(USER_PREFIX)) {
    // A user resource is for the token's own "API Tokens Read" permission only.
    return userLevelOnly && value === "*" ? null : "a user resource";
  }
  if (key.startsWith(ACCOUNT_PREFIX)) {
    const id = key.slice(ACCOUNT_PREFIX.length);
    return id === "*" ? "all accounts" : `another account (${shown(id) || "unknown"})`;
  }
  return `a resource that CLCK does not understand (${shown(key) || "unknown"})`;
}

/**
 * Compares the details of a token (the result of "Token Details" in the Cloudflare API)
 * with the allow-list. `ok` is true only when the token is active and not expired, every
 * policy allows, every permission group is on the allow-list, and every resource is this
 * account or one of its zones.
 */
export function evaluateAdminToken(details, { accountId, zoneIds, now = Date.now() }) {
  const extra = [];
  const problems = [];
  const zones = new Set(zoneIds ?? []);
  const done = () => ({
    ok: extra.length === 0 && problems.length === 0,
    extra: [...new Set(extra)],
    problems: [...new Set(problems)],
  });
  if (!isObject(details)) {
    problems.push("Cloudflare did not return the token's details.");
    return done();
  }
  if (typeof accountId !== "string" || !TOKEN_ID.test(accountId)) {
    problems.push("The account is not known.");
    return done();
  }
  if (details.status !== "active") problems.push("The token is not active.");
  if (details.expires_on !== undefined && details.expires_on !== null) {
    const expires = Date.parse(String(details.expires_on));
    if (!Number.isFinite(expires) || expires <= now) problems.push("The token is expired.");
  }
  if (details.not_before !== undefined && details.not_before !== null) {
    const start = Date.parse(String(details.not_before));
    if (!Number.isFinite(start) || start > now) problems.push("The token is not valid yet.");
  }
  const policies = details.policies;
  if (!Array.isArray(policies) || policies.length === 0) {
    problems.push("Cloudflare did not return the token's policies.");
    return done();
  }
  for (const policy of policies) {
    if (!isObject(policy) || policy.effect !== "allow") {
      problems.push("The token has a policy that CLCK does not understand.");
      continue;
    }
    const groups = policy.permission_groups;
    if (!Array.isArray(groups) || groups.length === 0) {
      problems.push("The token has a policy without permission groups.");
      continue;
    }
    let userLevelOnly = true;
    for (const group of groups) {
      const name = isObject(group) && typeof group.name === "string" ? group.name : "";
      if (!TOKENS_READ_NAMES.has(name)) userLevelOnly = false;
      if (!ALLOWED_NAMES.has(name)) {
        extra.push(shown(name) || `unknown permission (${shown(group?.id) || "no name"})`);
      }
    }
    const resources = policy.resources;
    if (!isObject(resources) || Object.keys(resources).length === 0) {
      problems.push("The token has a policy without resources.");
      continue;
    }
    for (const [key, value] of Object.entries(resources)) {
      const problem = resourceProblem(key, value, accountId, zones, userLevelOnly);
      if (problem)
        problems.push(`The token is not limited to this account and its zones: ${problem}.`);
    }
  }
  return done();
}

/** One clear sentence (or two) for the owner. Never holds a token. */
export function adminTokenMessage(result) {
  if (result.ok) return "The token has only the permissions of the admin token.";
  const parts = [];
  if (result.extra.length > 0) {
    parts.push(
      `The token has permissions that the admin token must not have: ${result.extra.join(", ")}.`,
    );
  }
  parts.push(...result.problems);
  return parts.join(" ");
}

function failed(problem, kind = null) {
  const result = { ok: false, checked: false, extra: [], problems: [problem], kind };
  return { ...result, message: adminTokenMessage(result) };
}

function isApiError(error) {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof error.kind === "string" &&
    typeof error.message === "string"
  );
}

/**
 * The read-only check of an admin token. `cf` is a Cloudflare client with `get(path)`
 * that returns `{ result }` and throws an error with `kind` and `message`.
 *
 * 1. Verify the token (user endpoint, then account endpoint) to get its ID.
 * 2. Read the token's own details. This needs "API Tokens Read" on the token.
 * 3. Compare its policies with the allow-list.
 *
 * It never throws for an API error: every failure returns `ok: false` with the reason.
 */
export async function inspectAdminToken(cf, { accountId, zoneIds, now = Date.now() }) {
  if (typeof accountId !== "string" || !TOKEN_ID.test(accountId)) {
    return failed("The account is not known.");
  }
  let verified = null;
  let lastError = "Cloudflare does not accept the token.";
  for (const [kind, path] of [
    ["user", "/user/tokens/verify"],
    ["account", `/accounts/${accountId}/tokens/verify`],
  ]) {
    try {
      const { result } = await cf.get(path);
      if (isObject(result) && typeof result.id === "string") {
        verified = { kind, id: result.id, status: result.status };
        break;
      }
      lastError = "Cloudflare did not return the token's ID.";
    } catch (error) {
      if (!isApiError(error)) throw error;
      // A token of the other kind gets "invalid token" here. Anything else is a failure
      // of the check itself, so stop: changes stay off.
      if (error.kind !== "invalid_token") {
        return failed(`Could not check the token: ${shown(error.message)}`);
      }
    }
  }
  if (!verified) return failed(lastError);
  if (verified.status !== "active") return failed("The token is not active.", verified.kind);
  if (!TOKEN_ID.test(verified.id)) {
    return failed("Cloudflare returned a token ID that CLCK does not understand.", verified.kind);
  }
  const path =
    verified.kind === "user"
      ? `/user/tokens/${verified.id}`
      : `/accounts/${accountId}/tokens/${verified.id}`;
  let details;
  try {
    details = (await cf.get(path)).result;
  } catch (error) {
    if (!isApiError(error)) throw error;
    const label =
      verified.kind === "user" ? ADMIN_TOKEN_PERMISSIONS[0].label : ACCOUNT_TOKENS_READ_LABEL;
    return failed(
      `Could not read the token's own permissions (${shown(error.message)}). The token needs ${label}.`,
      verified.kind,
    );
  }
  if (isObject(details) && details.id !== verified.id) {
    return failed("Cloudflare returned the details of another token.", verified.kind);
  }
  const result = {
    ...evaluateAdminToken(details, { accountId, zoneIds, now }),
    checked: true,
    kind: verified.kind,
  };
  return { ...result, message: adminTokenMessage(result) };
}
