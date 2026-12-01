import { env } from "cloudflare:test";

/** Tables in an order that respects foreign keys when rows are deleted. */
export const TABLES = [
  // Phase 2 click and report tables. They have no foreign keys (Q68).
  "clicks",
  "salts",
  "daily_link_stats",
  "daily_dim_stats",
  "daily_domain_stats",
  "link_totals",
  "write_usage",
  // Phase 1 tables.
  "link_tags",
  "destination_history",
  "links",
  "api_tokens",
  "settings",
  "auth_challenges",
  "auth_events",
  "trusted_browsers",
  "sessions",
  "recovery_codes",
  "totp",
  "passkeys",
  "users",
  "domains",
];

/** Deletes every row, so that each test starts from an empty database. */
export async function resetDb(): Promise<void> {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

/**
 * The five large tables have no foreign keys (Q68). This finds their rows that have no
 * link on the same domain (or, for daily_domain_stats, no domain). A test that writes
 * clicks, totals, or imports calls it at its end and expects an empty list.
 */
export async function orphanRows(): Promise<string[]> {
  const checks: [string, string][] = [
    [
      "clicks",
      `SELECT t.domain_id, t.link_id FROM clicks t
       LEFT JOIN links l ON l.id = t.link_id AND l.domain_id = t.domain_id WHERE l.id IS NULL`,
    ],
    [
      "daily_link_stats",
      `SELECT t.domain_id, t.link_id FROM daily_link_stats t
       LEFT JOIN links l ON l.id = t.link_id AND l.domain_id = t.domain_id WHERE l.id IS NULL`,
    ],
    [
      "daily_dim_stats",
      `SELECT t.domain_id, t.link_id FROM daily_dim_stats t
       LEFT JOIN links l ON l.id = t.link_id AND l.domain_id = t.domain_id WHERE l.id IS NULL`,
    ],
    [
      "link_totals",
      `SELECT t.domain_id, t.link_id FROM link_totals t
       LEFT JOIN links l ON l.id = t.link_id AND l.domain_id = t.domain_id WHERE l.id IS NULL`,
    ],
    [
      "daily_domain_stats",
      `SELECT t.domain_id, NULL AS link_id FROM daily_domain_stats t
       LEFT JOIN domains d ON d.id = t.domain_id WHERE d.id IS NULL`,
    ],
  ];
  const results = await env.DB.batch<{ domain_id: number; link_id: number | null }>(
    checks.map(([, sql]) => env.DB.prepare(sql)),
  );
  return results.flatMap((r, i) =>
    r.results.map((row) => `${checks[i]?.[0]}: domain ${row.domain_id}, link ${row.link_id}`),
  );
}

export interface SeedDomain {
  hostname: string;
  is_primary?: 0 | 1;
  case_sensitive?: 0 | 1;
  root_mode?: "redirect" | "bio" | "not_found";
  root_url?: string | null;
  root_status?: 301 | 302;
  not_found_mode?: "page" | "redirect_root";
  default_status?: 301 | 302 | 307 | 308;
}

/** Inserts a domain row and returns its ID. */
export async function seedDomain(d: SeedDomain): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO domains (hostname, is_primary, case_sensitive, root_mode, root_url, root_status,
       not_found_mode, default_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      d.hostname,
      d.is_primary ?? 0,
      d.case_sensitive ?? 0,
      d.root_mode ?? "not_found",
      d.root_url ?? null,
      d.root_status ?? 302,
      d.not_found_mode ?? "page",
      d.default_status ?? 301,
      Date.now(),
    )
    .first<{ id: number }>();
  if (!row) throw new Error("seedDomain failed");
  return row.id;
}

/** Inserts a link row with defaults and returns its ID. */
export async function seedLink(
  domainId: number,
  slug: string,
  destination: string,
  extra: Partial<{
    status_code: number;
    query_mode: "pass" | "drop";
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_extra: string;
    deleted_at: number;
    external_key: string;
  }> = {},
): Promise<number> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, utm_source,
       utm_medium, utm_campaign, utm_extra, deleted_at, external_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      domainId,
      slug,
      destination,
      extra.status_code ?? 301,
      extra.query_mode ?? "pass",
      extra.utm_source ?? null,
      extra.utm_medium ?? null,
      extra.utm_campaign ?? null,
      extra.utm_extra ?? null,
      extra.deleted_at ?? null,
      extra.external_key ?? null,
      now,
      now,
    )
    .first<{ id: number }>();
  if (!row) throw new Error("seedLink failed");
  return row.id;
}
