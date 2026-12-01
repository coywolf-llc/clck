import { env } from "cloudflare:test";

/** Tables in an order that respects foreign keys when rows are deleted. */
const TABLES = [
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
