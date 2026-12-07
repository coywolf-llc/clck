import { env } from "cloudflare:test";
import { clearRefusalCache } from "../../../src/oauth/bearer";

/** Tables in an order that respects foreign keys when rows are deleted. */
export const TABLES = [
  // Phase 6: grants refer to apps, users, and domains; usage rows to users and domains; apps
  // to users. No table refers to grants or usage rows.
  "oauth_grants",
  "oauth_usage",
  "oauth_clients",
  // Phase 4 bio pages: the items refer to the pages and to links, the pages to users and
  // domains. Fathom numbers have no foreign keys.
  "bio_items",
  "bio_pages",
  "fathom_daily",
  // Phase 2 click and report tables. They have no foreign keys (Q68).
  "clicks",
  "salts",
  "daily_link_stats",
  "daily_dim_stats",
  "daily_domain_stats",
  "link_totals",
  "write_usage",
  // Phase 3 webhooks: the deliveries refer to the webhooks, the webhooks to users and domains.
  "webhook_deliveries",
  "webhooks",
  // "Your sites" (Share to CLCK): they refer to domains and to templates.
  "sites",
  // Phase 3 templates, channels, and groups. They refer to users and domains. Only sites
  // refer to them (templates).
  "utm_templates",
  "channels",
  "destination_groups",
  // Phase 2 import runs, roles, and invites. They refer to users and domains.
  "import_runs",
  "invite_domains",
  "invites",
  "user_domains",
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

/**
 * Deletes every row, so that each test starts from an empty database. The refusals of the call
 * limit that the isolate remembers (src/oauth/bearer.ts) go too: they are state of the tests.
 */
export async function resetDb(): Promise<void> {
  clearRefusalCache();
  await env.DB.batch([
    ...TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    // The update check (src/cron/release.ts) is on for every install, so each checks run
    // would send its request to GitHub. The tests of the other steps turn it off, as the
    // owner can: test/worker/update-check.test.ts turns it on again (`turnOnUpdateCheck()`).
    env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (0, 'update_check', 'off')",
    ),
  ]);
}

/** Turns the update check on again, as it is on a new install (no `update_check` row). */
export async function turnOnUpdateCheck(): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE domain_id = 0 AND key = 'update_check'").run();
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

/**
 * Inserts a link row with defaults and its `link_totals` row, as the links service does
 * (every link has one, Q52), and returns the link's ID.
 */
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
    /* The redirect rules of Phase 4. */
    expires_at: number | null;
    max_clicks: number | null;
    counted_clicks: number;
    path_passthrough: 0 | 1;
    targeting: string | null;
    password_hash: string | null;
    preview: 0 | 1;
  }> = {},
): Promise<number> {
  const now = Date.now();
  const [inserted] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, utm_source,
         utm_medium, utm_campaign, utm_extra, deleted_at, external_key, created_at, updated_at,
         expires_at, max_clicks, counted_clicks, path_passthrough, targeting, password_hash,
         preview)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(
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
      extra.expires_at ?? null,
      extra.max_clicks ?? null,
      extra.counted_clicks ?? 0,
      extra.path_passthrough ?? 0,
      extra.targeting ?? null,
      extra.password_hash ?? null,
      extra.preview ?? 0,
    ),
    env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, imported_click_offset FROM links WHERE domain_id = ? AND slug = ?`,
    ).bind(domainId, slug),
  ]);
  const row = inserted?.results[0];
  if (!row) throw new Error("seedLink failed");
  return row.id;
}

/** The numbers of a `link_totals` row. A number that is not given is 0. */
export interface LinkTotalsSeed {
  clicks?: number;
  bots?: number;
  imported?: number;
  imported_bots?: number;
}

/**
 * Sets the `link_totals` row of a link (for example, as the daily job or Task 12 would leave
 * it), with `sort_clicks` = the link's YOURLS offset + `clicks` + `imported`. Change the
 * offset first. Returns the statement, so a test can put it in a batch.
 */
export function setLinkTotals(
  domainId: number,
  linkId: number,
  t: LinkTotalsSeed,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO link_totals (domain_id, link_id, clicks, bots, imported, imported_bots,
       sort_clicks)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, l.imported_click_offset + ?3 + ?5
     FROM links l WHERE l.domain_id = ?1 AND l.id = ?2
     ON CONFLICT (domain_id, link_id) DO UPDATE SET clicks = excluded.clicks,
       bots = excluded.bots, imported = excluded.imported,
       imported_bots = excluded.imported_bots, sort_clicks = excluded.sort_clicks`,
  ).bind(domainId, linkId, t.clicks ?? 0, t.bots ?? 0, t.imported ?? 0, t.imported_bots ?? 0);
}

/**
 * The rule of the order "Clicks, all time" (Q52): every link has a `link_totals` row, and its
 * `sort_clicks` is the link's YOURLS offset + `clicks` + `imported`. Returns one line for each
 * link that breaks it. A test that makes links or writes totals calls it at its end.
 */
export async function sortClicksErrors(): Promise<string[]> {
  const rows = await env.DB.prepare(
    `SELECT l.domain_id, l.id AS link_id, t.link_id IS NULL AS missing, t.sort_clicks,
       l.imported_click_offset + COALESCE(t.clicks, 0) + COALESCE(t.imported, 0) AS expected
     FROM links l
     LEFT JOIN link_totals t ON t.domain_id = l.domain_id AND t.link_id = l.id
     WHERE t.link_id IS NULL
       OR t.sort_clicks <> l.imported_click_offset + t.clicks + t.imported
     ORDER BY l.domain_id, l.id`,
  ).all<{
    domain_id: number;
    link_id: number;
    missing: number;
    sort_clicks: number | null;
    expected: number;
  }>();
  return rows.results.map((r) =>
    r.missing
      ? `link_totals: domain ${r.domain_id}, link ${r.link_id} has no row`
      : `link_totals: domain ${r.domain_id}, link ${r.link_id} sort_clicks ${r.sort_clicks}, expected ${r.expected}`,
  );
}

/**
 * The rules of destination groups (docs/plan-phase-3.md, "Groups", Q72). Returns one line for
 * each link whose destination is not the destination of its group, each `group_id` without
 * a group row on the same domain, each `channel` without a `group_id`, and each group without
 * exactly one main link. A test that writes groups calls it at its end and expects an empty
 * list.
 */
export async function groupErrors(): Promise<string[]> {
  const checks: [string, string][] = [
    [
      "destination",
      `SELECT l.domain_id, l.id, l.group_id FROM links l
       JOIN destination_groups g ON g.id = l.group_id AND g.domain_id = l.domain_id
       WHERE l.destination <> g.destination`,
    ],
    [
      "no group row",
      `SELECT l.domain_id, l.id, l.group_id FROM links l
       LEFT JOIN destination_groups g ON g.id = l.group_id AND g.domain_id = l.domain_id
       WHERE l.group_id IS NOT NULL AND g.id IS NULL`,
    ],
    [
      "channel without a group",
      `SELECT domain_id, id, group_id FROM links WHERE channel IS NOT NULL AND group_id IS NULL`,
    ],
    [
      "not one main link",
      `SELECT g.domain_id, NULL AS id, g.id AS group_id FROM destination_groups g
       WHERE (SELECT COUNT(*) FROM links l
              WHERE l.domain_id = g.domain_id AND l.group_id = g.id AND l.channel IS NULL) <> 1`,
    ],
  ];
  const results = await env.DB.batch<{ domain_id: number; id: number | null; group_id: number }>(
    checks.map(([, sql]) => env.DB.prepare(sql)),
  );
  return results.flatMap((r, i) =>
    r.results.map(
      (row) => `${checks[i]?.[0]}: domain ${row.domain_id}, group ${row.group_id}, link ${row.id}`,
    ),
  );
}
