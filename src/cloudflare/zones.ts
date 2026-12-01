import { HSTS_MAX_AGE, type SecurityLevel } from "../../shared/cloudflare";
import { type CfClient, CfError } from "./client";

export interface Zone {
  id: string;
  name: string;
  status: string | null;
  plan: string | null;
}

interface RawZone {
  id: string;
  name: string;
  status?: string;
  plan?: { legacy_id?: string; name?: string };
}

/** Every zone of the account (paginated). Needs Zone > Zone > Read. */
export async function listZones(client: CfClient, accountId: string): Promise<Zone[]> {
  const rows = await client.listAll<RawZone>("/zones", {
    query: { "account.id": accountId },
    permission: "zone_read",
  });
  return rows.map((z) => ({
    id: z.id,
    name: z.name.toLowerCase(),
    status: z.status ?? null,
    plan: z.plan?.legacy_id ?? z.plan?.name ?? null,
  }));
}

/** The zone that holds a hostname: the longest zone name that is a suffix of it. */
export function zoneForHost(zones: Zone[], hostname: string): Zone | null {
  const host = hostname.toLowerCase();
  let best: Zone | null = null;
  for (const z of zones) {
    if (host === z.name || host.endsWith(`.${z.name}`)) {
      if (!best || z.name.length > best.name.length) best = z;
    }
  }
  return best;
}

/** DNS record types that stop a Workers custom domain on the same name. */
export const CONFLICT_TYPES = ["CNAME", "A", "AAAA"] as const;

export interface DnsConflict {
  type: string;
  name: string;
  proxied: boolean | null;
}

/**
 * Records on the hostname that would block a Workers custom domain. Only the type and
 * name are returned: the record content can be a server address and is not needed.
 */
export async function dnsConflicts(
  client: CfClient,
  zoneId: string,
  hostname: string,
): Promise<DnsConflict[]> {
  const { result } = await client.get<{ type: string; name: string; proxied?: boolean }[]>(
    `/zones/${zoneId}/dns_records`,
    { query: { "name.exact": hostname, per_page: 100 }, permission: "dns_read" },
  );
  return (result ?? [])
    .filter((r) => (CONFLICT_TYPES as readonly string[]).includes(r.type))
    .map((r) => ({ type: r.type, name: r.name, proxied: r.proxied ?? null }));
}

export interface WorkerDomain {
  id: string;
  hostname: string;
  service: string;
  zoneId: string | null;
  zoneName: string | null;
}

/** Workers custom domains in the account, for one hostname or one Worker. */
export async function workerDomains(
  client: CfClient,
  accountId: string,
  filter: { hostname?: string; service?: string },
): Promise<WorkerDomain[]> {
  const { result } = await client.get<
    { id: string; hostname: string; service: string; zone_id?: string; zone_name?: string }[]
  >(`/accounts/${accountId}/workers/domains`, {
    query: { hostname: filter.hostname, service: filter.service },
    permission: "workers_read",
  });
  return (result ?? []).map((d) => ({
    id: d.id,
    hostname: d.hostname.toLowerCase(),
    service: d.service,
    zoneId: d.zone_id ?? null,
    zoneName: d.zone_name ?? null,
  }));
}

/** True when a certificate host entry (for example "*.example.com") covers the hostname. */
export function certCovers(entry: string, hostname: string): boolean {
  const e = entry.toLowerCase();
  const h = hostname.toLowerCase();
  if (e === h) return true;
  if (!e.startsWith("*.")) return false;
  const base = e.slice(2);
  return h.endsWith(`.${base}`) && !h.slice(0, -base.length - 1).includes(".");
}

export type CertStatus = "active" | "pending" | "none";

/**
 * The TLS certificate for a hostname. A Workers custom domain gets its own certificate
 * pack; Universal SSL covers the apex and one level of subdomain. Needs
 * Zone > SSL and Certificates > Read.
 */
export async function certificateStatus(
  client: CfClient,
  zoneId: string,
  hostname: string,
): Promise<{ status: CertStatus; detail: string | null }> {
  const packs = await client.listAll<{ hosts?: string[]; status?: string }>(
    `/zones/${zoneId}/ssl/certificate_packs`,
    { query: { status: "all" }, permission: "ssl_read" },
    50,
    5,
  );
  const covering = packs.filter((p) => (p.hosts ?? []).some((h) => certCovers(h, hostname)));
  if (covering.some((p) => p.status === "active")) return { status: "active", detail: null };
  const pending = covering.find((p) => p.status && p.status !== "active");
  if (pending) return { status: "pending", detail: pending.status ?? null };
  return { status: "none", detail: null };
}

// Zone settings ------------------------------------------------------------------------

export interface HstsValue {
  enabled?: boolean;
  max_age?: number;
  include_subdomains?: boolean;
  preload?: boolean;
  nosniff?: boolean;
}

export interface ZoneSettings {
  always_use_https: string | null;
  min_tls_version: string | null;
  hsts: HstsValue | null;
  security_level: string | null;
  browser_check: string | null;
  /** Settings that the zone's plan does not let the token change. */
  notEditable: string[];
}

const SETTING_IDS = [
  "always_use_https",
  "min_tls_version",
  "security_header",
  "security_level",
  "browser_check",
] as const;

/** The zone settings that the admin shows. Needs Zone > Zone Settings > Read or Edit. */
export async function zoneSettings(client: CfClient, zoneId: string): Promise<ZoneSettings> {
  const { result } = await client.get<{ id: string; value: unknown; editable?: boolean }[]>(
    `/zones/${zoneId}/settings`,
    { permission: "zone_settings" },
  );
  const byId = new Map((result ?? []).map((s) => [s.id, s]));
  const str = (id: string) => {
    const v = byId.get(id)?.value;
    return typeof v === "string" ? v : null;
  };
  const header = byId.get("security_header")?.value as
    | { strict_transport_security?: HstsValue }
    | undefined;
  return {
    always_use_https: str("always_use_https"),
    min_tls_version: str("min_tls_version"),
    hsts: header?.strict_transport_security ?? null,
    security_level: str("security_level"),
    browser_check: str("browser_check"),
    notEditable: SETTING_IDS.filter((id) => byId.get(id)?.editable === false),
  };
}

export const BASELINE_IDS = ["always_use_https", "min_tls_version", "hsts"] as const;
export type BaselineId = (typeof BASELINE_IDS)[number];

export interface BaselineItem {
  id: BaselineId;
  label: string;
  current: string;
  recommended: string;
  ok: boolean;
  editable: boolean;
}

const TLS_ORDER = ["1.0", "1.1", "1.2", "1.3"];

function hstsText(h: HstsValue | null): string {
  if (!h?.enabled) return "Off";
  const days = Math.round((h.max_age ?? 0) / 86_400);
  const parts = [`On, ${days} days`];
  if (h.include_subdomains) parts.push("with subdomains");
  if (h.preload) parts.push("preload");
  return parts.join(", ");
}

/**
 * The recommended edge security baseline. HSTS is on with a modest max-age and without
 * includeSubDomains and preload, because other sites can share the zone.
 */
export function baseline(s: ZoneSettings): BaselineItem[] {
  const tlsIndex = TLS_ORDER.indexOf(s.min_tls_version ?? "1.0");
  const h = s.hsts;
  return [
    {
      id: "always_use_https",
      label: "Always Use HTTPS",
      current: s.always_use_https === "on" ? "On" : "Off",
      recommended: "On",
      ok: s.always_use_https === "on",
      editable: !s.notEditable.includes("always_use_https"),
    },
    {
      id: "min_tls_version",
      label: "Minimum TLS version",
      current: s.min_tls_version ?? "Unknown",
      recommended: "1.2",
      ok: tlsIndex >= 2,
      editable: !s.notEditable.includes("min_tls_version"),
    },
    {
      id: "hsts",
      label: "HSTS",
      current: hstsText(h),
      recommended: `On, ${HSTS_MAX_AGE / 86_400} days, without subdomains and preload`,
      ok: Boolean(h?.enabled && (h.max_age ?? 0) > 0 && !h.include_subdomains && !h.preload),
      editable: !s.notEditable.includes("security_header"),
    },
  ];
}

/** Applies one baseline setting. Needs Zone > Zone Settings > Edit. */
export async function applyBaseline(
  client: CfClient,
  zoneId: string,
  id: BaselineId,
  current: ZoneSettings,
): Promise<void> {
  if (id === "always_use_https") {
    await patchSetting(client, zoneId, "always_use_https", "on");
  } else if (id === "min_tls_version") {
    await patchSetting(client, zoneId, "min_tls_version", "1.2");
  } else {
    await patchSetting(client, zoneId, "security_header", {
      strict_transport_security: {
        enabled: true,
        max_age: HSTS_MAX_AGE,
        include_subdomains: false,
        preload: false,
        // Keep the zone's own choice for X-Content-Type-Options.
        nosniff: current.hsts?.nosniff ?? false,
      },
    });
  }
}

export async function patchSetting(
  client: CfClient,
  zoneId: string,
  id: string,
  value: unknown,
): Promise<void> {
  await client.patch(`/zones/${zoneId}/settings/${id}`, {
    body: { value },
    permission: "zone_settings",
  });
}

export async function setSecurityLevel(
  client: CfClient,
  zoneId: string,
  value: SecurityLevel,
): Promise<void> {
  await patchSetting(client, zoneId, "security_level", value);
}

/** Purges the zone cache for one hostname. Available on all plans. */
export async function purgeHost(client: CfClient, zoneId: string, hostname: string) {
  await client.post(`/zones/${zoneId}/purge_cache`, {
    body: { hosts: [hostname] },
    permission: "cache_purge",
  });
}

/** True when the error means "the token lacks a permission". */
export function isPermissionError(error: unknown): error is CfError {
  return error instanceof CfError && error.kind === "permission";
}
