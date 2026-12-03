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
    if (res.ok && data && data.success === true) {
      return { result: data.result, resultInfo: data.result_info };
    }
    // Only a JSON envelope from the Cloudflare API says what went wrong. Anything else
    // (a block page, an empty body) is "unknown", never "permission".
    const envelope =
      typeof data === "object" && data !== null && Array.isArray(data.errors) ? data : null;
    if (!envelope) {
      throw new CfError("unknown", res.status, `Cloudflare answered with status ${res.status}.`);
    }
    const first = envelope.errors[0];
    const code = typeof first?.code === "number" ? first.code : null;
    const message = String(
      (typeof first?.message === "string" && first.message.trim()) ||
        `Cloudflare answered with status ${res.status}.`,
    ).slice(0, 300);
    if (code !== null && INVALID_TOKEN_CODES.has(code)) {
      throw new CfError("invalid_token", res.status, "Cloudflare does not accept the token.", code);
    }
    if (code !== null && PERMISSION_CODES.has(code)) {
      throw new CfError("permission", res.status, message, code);
    }
    if (res.status === 404) throw new CfError("not_found", res.status, message, code);
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
      throw new CfError("unknown", res.status, message, code);
    }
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

/** The fields of a DNS record that are needed to make it again. */
const DNS_FIELDS = [
  "type",
  "name",
  "content",
  "ttl",
  "proxied",
  "priority",
  "data",
  "comment",
  "tags",
  "settings",
];

/** A DNS record as it is saved in a backup: every field that recreates it. */
export function dnsRecordForBackup(record) {
  const out = {};
  for (const key of DNS_FIELDS) {
    if (record[key] !== undefined && record[key] !== null) out[key] = record[key];
  }
  return out;
}

/** Makes a DNS record again from a backup entry. */
export async function createDnsRecord(cf, zoneId, record) {
  const { result } = await cf.post(`/zones/${zoneId}/dns_records`, {
    body: dnsRecordForBackup(record),
  });
  return result;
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

/** The modes of D1 read replication: `auto` is on, `disabled` is off. */
export const D1_REPLICATION_MODES = ["auto", "disabled"];

/** The read replication mode of a D1 database, from a read. Null when the answer has none. */
export async function getD1Replication(cf, accountId, databaseId) {
  const { result } = await cf.get(
    `/accounts/${accountId}/d1/database/${encodeURIComponent(databaseId)}`,
  );
  const mode = result?.read_replication?.mode;
  return typeof mode === "string" ? mode : null;
}

/**
 * Turns read replication of a D1 database on (`auto`) or off (`disabled`), with one `PATCH`
 * that names only `read_replication`. Needs Account > D1 > Edit. Returns the mode of the answer,
 * or null when it has none.
 */
export async function setD1Replication(cf, accountId, databaseId, mode) {
  if (!D1_REPLICATION_MODES.includes(mode)) {
    throw new Error(`The read replication mode is auto or disabled, not ${String(mode)}.`);
  }
  const { result } = await cf.patch(
    `/accounts/${accountId}/d1/database/${encodeURIComponent(databaseId)}`,
    { body: { read_replication: { mode } } },
  );
  const now = result?.read_replication?.mode;
  return typeof now === "string" ? now : null;
}

/**
 * The secret names of a Worker, from the API. Null when the Worker does not exist yet:
 * only Cloudflare's own "script not found" answer (404 with code 10007) means that. Any
 * other failure is thrown, so a caller never reads "no secrets" from an error.
 */
export async function workerSecretNames(cf, accountId, worker) {
  try {
    const { result } = await cf.get(
      `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}/secrets`,
    );
    if (!Array.isArray(result)) {
      throw new CfError("unknown", 502, "Cloudflare did not return the list of secrets.");
    }
    return result.map((s) => String(s.name));
  } catch (error) {
    if (error instanceof CfError && error.kind === "not_found" && error.code === 10007) return null;
    throw error;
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

/**
 * Adds the sign-in rule, or updates the one CLCK made. Other rules are never sent.
 * - An update keeps the rule on or off, as it is now.
 * - When the zone has no entry point for the phase, it is created with POST, which fails
 *   when one exists. A PUT of the entry point would replace rules that someone added in
 *   the meantime. On that failure, the entry point is read again and the rule is added.
 */
export async function upsertSignInRule(cf, zoneId, primaryHost) {
  const phase = "http_ratelimit";
  const read = async () => {
    try {
      return (await cf.get(`/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`)).result;
    } catch (error) {
      if (!(error instanceof CfError) || error.kind !== "not_found") throw error;
      return null;
    }
  };
  const entry = await read();
  const rule = signInRule(primaryHost);
  const found = entry?.rules?.find((r) => r.description === SIGN_IN_RULE_DESCRIPTION && r.id);
  if (entry && found) {
    await cf.patch(`/zones/${zoneId}/rulesets/${entry.id}/rules/${found.id}`, {
      body: { ...rule, enabled: found.enabled !== false },
    });
    return "updated";
  }
  if (entry) {
    await cf.post(`/zones/${zoneId}/rulesets/${entry.id}/rules`, { body: rule });
    return "added";
  }
  try {
    await cf.post(`/zones/${zoneId}/rulesets`, {
      body: { name: "default", kind: "zone", phase, rules: [rule] },
    });
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    // A write that got no answer may have worked. Never send it a second time.
    if (error.kind === "timeout" || error.kind === "network") throw error;
    const now = await read();
    if (!now) throw error;
    if ((now.rules ?? []).some((r) => r.description === SIGN_IN_RULE_DESCRIPTION)) return "added";
    await cf.post(`/zones/${zoneId}/rulesets/${now.id}/rules`, { body: rule });
  }
  return "added";
}
