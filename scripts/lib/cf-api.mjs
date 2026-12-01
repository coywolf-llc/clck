// A small Cloudflare API client for the command-line tools (setup, cf, sync-routes).
// - The token comes from the owner's shell (CLOUDFLARE_API_TOKEN) and is never stored,
//   printed, or written to a file by these tools.
// - Every call has a timeout. Nothing is retried, so a write is never sent twice.
// - `fetch` can be replaced, so tests never call the real API.

export const CF_API = "https://api.cloudflare.com/client/v4";
export const CF_TIMEOUT_MS = 15_000;

export class CfError extends Error {
  constructor(kind, status, message, code = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

const INVALID_TOKEN_CODES = new Set([1000, 1001]);
const PERMISSION_CODES = new Set([10000, 9109]);

export function createCf(token, { fetch: fetchImpl = globalThis.fetch, timeoutMs } = {}) {
  if (!token) throw new Error("A Cloudflare API token is needed.");
  const timeout = timeoutMs ?? CF_TIMEOUT_MS;

  async function call(method, path, { query, body } = {}) {
    const url = new URL(`${CF_API}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const init = { method, headers, signal: AbortSignal.timeout(timeout) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchImpl(url.href, init);
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new CfError("timeout", 504, "Cloudflare did not answer in time. Try again.");
      }
      throw new CfError(
        "network",
        502,
        "Could not reach the Cloudflare API. Check your connection.",
      );
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.ok && data && data.success !== false) {
      return { result: data.result, resultInfo: data.result_info };
    }
    const first = data?.errors?.[0];
    const code = typeof first?.code === "number" ? first.code : null;
    const message = String(
      first?.message || `Cloudflare answered with status ${res.status}.`,
    ).slice(0, 300);
    if (code !== null && INVALID_TOKEN_CODES.has(code)) {
      throw new CfError("invalid_token", res.status, "Cloudflare does not accept the token.", code);
    }
    if (res.status === 401 || res.status === 403 || (code !== null && PERMISSION_CODES.has(code))) {
      throw new CfError("permission", res.status, message, code);
    }
    if (res.status === 404) throw new CfError("not_found", res.status, message, code);
    throw new CfError("api", res.status, message, code);
  }

  async function listAll(path, options = {}, perPage = 50, maxPages = 20) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const { result, resultInfo } = await call("GET", path, {
        ...options,
        query: { ...options.query, page, per_page: perPage },
      });
      out.push(...(result ?? []));
      if (page >= (resultInfo?.total_pages ?? 1) || (result ?? []).length < perPage) break;
    }
    return out;
  }

  return {
    call,
    listAll,
    get: (p, o) => call("GET", p, o),
    post: (p, o) => call("POST", p, o),
    put: (p, o) => call("PUT", p, o),
    patch: (p, o) => call("PATCH", p, o),
    delete: (p, o) => call("DELETE", p, o),
  };
}

/** Checks a token. User tokens and account tokens have different verify endpoints. */
export async function verifyToken(cf, accountId) {
  const attempt = async (path) => {
    try {
      const { result } = await cf.get(path);
      return result?.status === "active";
    } catch (error) {
      if (!(error instanceof CfError)) throw error;
      if (error.kind === "timeout" || error.kind === "network") throw error;
      return false;
    }
  };
  if (await attempt("/user/tokens/verify")) return { valid: true, kind: "user" };
  // An account token needs the account for its verify endpoint. Without one, use the
  // only account that the token can see.
  let account = accountId;
  if (!account) {
    try {
      const accounts = await cf.listAll("/accounts", {}, 50, 1);
      account = accounts.length === 1 ? accounts[0].id : null;
    } catch (error) {
      if (!(error instanceof CfError)) throw error;
    }
  }
  if (account && (await attempt(`/accounts/${account}/tokens/verify`))) {
    return { valid: true, kind: "account" };
  }
  return { valid: false, kind: null };
}

export async function listAccounts(cf) {
  const rows = await cf.listAll("/accounts", {}, 50, 4);
  return rows.map((a) => ({ id: a.id, name: a.name ?? a.id }));
}

export async function listZones(cf, accountId) {
  const rows = await cf.listAll("/zones", { query: { "account.id": accountId } });
  return rows.map((z) => ({ id: z.id, name: String(z.name).toLowerCase(), status: z.status }));
}

/** The zone that holds a hostname: the longest zone name that is a suffix of it. */
export function zoneForHost(zones, hostname) {
  const host = hostname.toLowerCase();
  let best = null;
  for (const z of zones) {
    if (
      (host === z.name || host.endsWith(`.${z.name}`)) &&
      (!best || z.name.length > best.name.length)
    ) {
      best = z;
    }
  }
  return best;
}

export const CONFLICT_TYPES = ["CNAME", "A", "AAAA"];

/** DNS records on the hostname that stop a Workers custom domain. */
export async function dnsConflicts(cf, zoneId, hostname) {
  const { result } = await cf.get(`/zones/${zoneId}/dns_records`, {
    query: { "name.exact": hostname, per_page: 100 },
  });
  return (result ?? []).filter((r) => CONFLICT_TYPES.includes(r.type));
}

export async function deleteDnsRecord(cf, zoneId, recordId) {
  await cf.delete(`/zones/${zoneId}/dns_records/${recordId}`);
}

export async function workerDomains(cf, accountId, { service, hostname } = {}) {
  const { result } = await cf.get(`/accounts/${accountId}/workers/domains`, {
    query: { service, hostname },
  });
  return (result ?? []).map((d) => ({ ...d, hostname: String(d.hostname).toLowerCase() }));
}

/** Attaches a hostname to the Worker as a custom domain. Needs Workers Scripts Edit. */
export async function attachWorkerDomain(cf, accountId, { hostname, service, zoneId }) {
  const { result } = await cf.put(`/accounts/${accountId}/workers/domains`, {
    body: { hostname, service, zone_id: zoneId },
  });
  return result;
}

export async function detachWorkerDomain(cf, accountId, domainId) {
  await cf.delete(`/accounts/${accountId}/workers/domains/${domainId}`);
}

export async function findD1(cf, accountId, name) {
  const { result } = await cf.get(`/accounts/${accountId}/d1/database`, {
    query: { name, per_page: 100 },
  });
  return (result ?? []).find((d) => d.name === name) ?? null;
}

export async function createD1(cf, accountId, name) {
  const { result } = await cf.post(`/accounts/${accountId}/d1/database`, { body: { name } });
  return result;
}

/** A secret name that CLCK never uses. The check below asks to delete it. */
export const PERMISSION_CHECK_SECRET = "CLCK_PERMISSION_CHECK_NOT_A_SECRET";

/**
 * Can the token edit Workers scripts? An admin token must not. There is no read-only way
 * to ask, so this sends one request that cannot change anything: delete a secret that
 * does not exist. A permission error means "no" (correct); not found means "yes".
 * Anything else means unknown, which callers treat as unsafe.
 */
export async function canEditWorkers(cf, accountId, worker) {
  try {
    await cf.delete(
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

export const SIGN_IN_RULE_DESCRIPTION = "CLCK: sign-in rate limit";

/**
 * The sign-in rate-limiting rule from docs/setup.md ("Limit sign-in requests"), with the
 * values that every plan allows: one rule, a 10-second period, a 10-second block, and
 * the data center (cf.colo.id) that every rate-limiting rule must count by.
 */
export function signInRule(primaryHost) {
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

/** Adds the sign-in rule, or updates the one CLCK made. Other rules are never sent. */
export async function upsertSignInRule(cf, zoneId, primaryHost) {
  const phase = "http_ratelimit";
  let entry = null;
  try {
    entry = (await cf.get(`/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`)).result;
  } catch (error) {
    if (!(error instanceof CfError) || error.kind !== "not_found") throw error;
  }
  const rule = signInRule(primaryHost);
  const found = entry?.rules?.find((r) => r.description === SIGN_IN_RULE_DESCRIPTION && r.id);
  if (entry && found) {
    await cf.patch(`/zones/${zoneId}/rulesets/${entry.id}/rules/${found.id}`, { body: rule });
    return "updated";
  }
  if (entry) {
    await cf.post(`/zones/${zoneId}/rulesets/${entry.id}/rules`, { body: rule });
  } else {
    await cf.put(`/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`, {
      body: { rules: [rule] },
    });
  }
  return "added";
}
