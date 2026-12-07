import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { deleteDomainWithoutLinks } from "../../src/db/domains";
import { DOMAIN_TABLES } from "../../src/db/query";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { seedClient, seedGrant, seedOwner } from "./helpers/oauth";

const migrations = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] })
  .TEST_MIGRATIONS;

/**
 * Words that have the letters "ip" and are not an IP address. A column name is split at
 * `_`, and a part with "ip" in it must be one of these words. So a new name such as `ipv4`,
 * `visitor_ipv6`, or `clientip` is found, and a new real word must be added here on purpose.
 */
const IP_FREE_WORDS = new Set([
  "description",
  "descriptions",
  "zip",
  "skip",
  "skipped",
  "tip",
  "tips",
  "recipient",
  "recipients",
  "shipping",
  "ship",
  "script",
  "scripts",
  "subscription",
  "subscriptions",
  "multiple",
  "principal",
  "participant",
  "participants",
  "snippet",
  "pipeline",
  "clip",
  "strip",
  "stripped",
  "trip",
  "equipment",
  "recipe",
]);

/** Other names of an IP address column, with no "ip" in them. */
const IP_ALIAS = /(remote|client|peer|source|src)_?addr|^addr(ess)?$|forwarded(_for)?$|^xff$/i;

/** True when a column name can hold an IP address. */
function isIpColumn(name: string): boolean {
  const lower = name.toLowerCase();
  if (IP_ALIAS.test(lower)) return true;
  return lower.split(/[^a-z0-9]+/).some((part) => part.includes("ip") && !IP_FREE_WORDS.has(part));
}

async function tables(): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'",
  ).all<{ name: string }>();
  return rows.results.map((r) => r.name);
}

async function columns(table: string): Promise<string[]> {
  const rows = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return rows.results.map((r) => r.name);
}

describe("schema", () => {
  beforeEach(resetDb);

  it("the IP pattern finds IP columns and not other words", () => {
    for (const name of [
      "ip",
      "IP",
      "ip_address",
      "client_ip",
      "remote_addr",
      "ipaddr",
      "connecting_ip",
      // Names that the old pattern (`ip` as a whole word part) did not find.
      "ipv4",
      "ipv6",
      "visitor_ipv6",
      "clientip",
      "userip",
      "ip4",
      "ips",
      "ipaddress",
      "geoip",
      "last_ipv4_hash",
      "x_forwarded_for",
      "client_addr",
      "forwarded",
    ]) {
      expect(isIpColumn(name), name).toBe(true);
    }
    for (const name of [
      "description",
      "skip_count",
      "zip",
      "tip_text",
      "shipping",
      "recipient",
      "script_name",
      "email_address",
      "ua_summary",
      "visitor_hash",
      "id",
      "expires_at",
    ]) {
      expect(isIpColumn(name), name).toBe(false);
    }
  });

  it("no migration makes a column with ip in its name (spec section 17)", async () => {
    expect(migrations.length).toBeGreaterThan(0);
    for (const table of await tables()) {
      for (const column of await columns(table)) {
        expect(isIpColumn(column), `${table}.${column}`).toBe(false);
      }
    }
    // Also read the migration text, so a column that a later migration drops still counts.
    for (const m of migrations) {
      for (const q of m.queries) {
        for (const match of q.matchAll(/^\s*([a-z_]+)\s+(INTEGER|TEXT|BLOB|REAL|ANY)\b/gim)) {
          expect(isIpColumn(match[1] ?? ""), match[1]).toBe(false);
        }
        for (const match of q.matchAll(/ADD\s+COLUMN\s+(\w+)/gi)) {
          expect(isIpColumn(match[1] ?? ""), match[1]).toBe(false);
        }
      }
    }
  });

  it("every table that holds domain data has domain_id", async () => {
    const all = await tables();
    for (const table of DOMAIN_TABLES) {
      expect(all).toContain(table);
      expect(await columns(table)).toContain("domain_id");
    }
  });

  it("the five large tables have no foreign keys (Q68)", async () => {
    for (const table of [
      "clicks",
      "daily_link_stats",
      "daily_dim_stats",
      "daily_domain_stats",
      "link_totals",
    ]) {
      const fks = await env.DB.prepare(`PRAGMA foreign_key_list(${table})`).all();
      expect(fks.results, table).toEqual([]);
    }
  });

  it("clicks has only its primary key, so a click writes one row (Q36)", async () => {
    const sql = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'clicks'",
    ).first<{ sql: string }>();
    expect(sql?.sql).toMatch(/WITHOUT ROWID/);
    expect(sql?.sql).toMatch(/PRIMARY KEY \(domain_id, day, link_id, id\)/);
    const indexes = await env.DB.prepare("PRAGMA index_list(clicks)").all<{ origin: string }>();
    expect(indexes.results.map((i) => i.origin)).toEqual(["pk"]);
  });

  it("new columns whose list of values can grow have no CHECK list", async () => {
    for (const table of ["clicks", "daily_dim_stats"]) {
      const row = await env.DB.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
        .bind(table)
        .first<{ sql: string }>();
      expect(row?.sql).not.toMatch(/CHECK\s*\(\s*(device|browser|os|dim)\b/i);
    }
    // Webhook events, delivery status, and codes (docs/plan-phase-3.md, section 1).
    for (const table of ["webhooks", "webhook_deliveries"]) {
      const row = await env.DB.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
        .bind(table)
        .first<{ sql: string }>();
      expect(row?.sql).toBeTruthy();
      expect(row?.sql).not.toMatch(
        /CHECK\s*\(\s*(events|event_type|status|last_code|disabled_reason)\b/i,
      );
    }
  });

  it("a slug is unique on its own domain only", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const b = await seedDomain({ hostname: "b.example" });
    await seedLink(a, "abc", "https://example.com/");
    await expect(seedLink(a, "abc", "https://example.com/2")).rejects.toThrow(/UNIQUE/);
    await expect(seedLink(b, "abc", "https://example.com/3")).resolves.toBeTypeOf("number");
  });

  it("an external_key is unique on its own domain only, and may be empty", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const b = await seedDomain({ hostname: "b.example" });
    await seedLink(a, "one", "https://example.com/", { external_key: "emdash:1:2" });
    await expect(
      seedLink(a, "two", "https://example.com/", { external_key: "emdash:1:2" }),
    ).rejects.toThrow(/UNIQUE/);
    await seedLink(b, "two", "https://example.com/", { external_key: "emdash:1:2" });
    await seedLink(a, "three", "https://example.com/");
    await seedLink(a, "four", "https://example.com/");
  });

  it("only one domain can be primary", async () => {
    await seedDomain({ hostname: "a.example", is_primary: 1 });
    await seedDomain({ hostname: "b.example", is_primary: 0 });
    await expect(seedDomain({ hostname: "c.example", is_primary: 1 })).rejects.toThrow(/UNIQUE/);
  });

  it("has the Phase 3 domain tables in the domain list", () => {
    for (const table of [
      "utm_templates",
      "channels",
      "destination_groups",
      "webhooks",
      "webhook_deliveries",
    ]) {
      expect(DOMAIN_TABLES as readonly string[]).toContain(table);
    }
  });

  it("a channel link needs a group, and a group has one main link and one link for each channel", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const b = await seedDomain({ hostname: "b.example" });
    const now = Date.now();
    const insert = (
      domainId: number,
      slug: string,
      groupId: number | null,
      channel: string | null,
    ) =>
      env.DB.prepare(
        `INSERT INTO links (domain_id, slug, destination, status_code, group_id, channel,
           created_at, updated_at)
         VALUES (?, ?, 'https://example.com/', 301, ?, ?, ?, ?)`,
      )
        .bind(domainId, slug, groupId, channel, now, now)
        .run();
    // The CHECK on links.channel (measured on the local D1).
    await expect(insert(a, "no-group", null, "bluesky")).rejects.toThrow(/CHECK constraint failed/);
    await insert(a, "main", 7, null);
    await insert(a, "main-bs", 7, "bluesky");
    await insert(a, "main-ma", 7, "mastodon");
    // A second main link, and a second link of one channel, in the same group.
    await expect(insert(a, "main2", 7, null)).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insert(a, "main-bs2", 7, "bluesky")).rejects.toThrow(/UNIQUE constraint failed/);
    // Deleted links count, as slugs do.
    await env.DB.prepare("UPDATE links SET deleted_at = ? WHERE domain_id = ? AND slug = 'main-ma'")
      .bind(now, a)
      .run();
    await expect(insert(a, "main-ma2", 7, "mastodon")).rejects.toThrow(/UNIQUE constraint failed/);
    // Links without a group have no row in the index. The index is for one domain.
    await insert(a, "plain1", null, null);
    await insert(a, "plain2", null, null);
    await insert(b, "main", 7, null);
    await insert(b, "main-bs", 7, "bluesky");
    // A channel link cannot leave its group.
    await expect(
      env.DB.prepare("UPDATE links SET group_id = NULL WHERE domain_id = ? AND slug = 'main-bs'")
        .bind(a)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    // The links of a group are one range of the index.
    const plan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM links WHERE domain_id = ? AND group_id = ?",
    )
      .bind(a, 7)
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toMatch(/links_group_channel/);
  });

  it("a channel key and a slug ending are unique on their own domain, a template name too, without case", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const b = await seedDomain({ hostname: "b.example" });
    const now = Date.now();
    const channel = (domainId: number, key: string, suffix: string) =>
      env.DB.prepare(
        `INSERT INTO channels (domain_id, key, name, source, suffix, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(domainId, key, key, key, suffix, now)
        .run();
    const template = (domainId: number, name: string) =>
      env.DB.prepare(
        "INSERT INTO utm_templates (domain_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind(domainId, name, now, now)
        .run();
    await channel(a, "bluesky", "bs");
    await expect(channel(a, "bluesky", "bx")).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(channel(a, "other", "bs")).rejects.toThrow(/UNIQUE constraint failed/);
    await channel(b, "bluesky", "bs");
    await template(a, "Article launch");
    await expect(template(a, "ARTICLE LAUNCH")).rejects.toThrow(/UNIQUE constraint failed/);
    await template(b, "Article launch");
    const row = await env.DB.prepare(
      "SELECT channels, extra FROM utm_templates WHERE domain_id = ?",
    )
      .bind(a)
      .first();
    expect(row).toEqual({ channels: "[]", extra: null });
  });

  it("removes a domain with templates, channels, groups, and webhooks and no links", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const keep = await seedDomain({ hostname: "b.example" });
    const now = Date.now();
    const rows = (domainId: number) => [
      env.DB.prepare(
        `INSERT INTO channels (domain_id, key, name, source, suffix, created_at)
         VALUES (?, 'bluesky', 'Bluesky', 'bluesky', 'bs', ?)`,
      ).bind(domainId, now),
      env.DB.prepare(
        `INSERT INTO utm_templates (domain_id, name, channels, created_at, updated_at)
         VALUES (?, 'Launch', '["bluesky"]', ?, ?)`,
      ).bind(domainId, now, now),
      env.DB.prepare(
        `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
         VALUES (?, ?, 'old', 'https://example.com/', ?, ?)`,
      ).bind(domainId * 1000, domainId, now, now),
      // A webhook and a test event: a domain without links can have both.
      env.DB.prepare(
        `INSERT INTO webhooks (id, domain_id, name, url_encrypted, host, events, secret_encrypted,
           created_at, updated_at)
         VALUES (?, ?, 'Hook', 'v1.a.b', 'hooks.example.org', 'links.created', 'v1.a.b', ?, ?)`,
      ).bind(domainId * 1000, domainId, now, now),
      env.DB.prepare(
        `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject,
           next_attempt_at, created_at)
         VALUES (?, ?, 1, 'webhook.test', '{}', ?, ?)`,
      ).bind(domainId, domainId * 1000, now, now),
    ];
    await env.DB.batch([...rows(a), ...rows(keep)]);
    await seedLink(keep, "x", "https://example.com/");
    const actor = { userId: null, now, ua: null };
    expect(await deleteDomainWithoutLinks(env.DB, a, actor)).toBe(true);
    // The domain with a link keeps everything.
    expect(await deleteDomainWithoutLinks(env.DB, keep, actor)).toBe(false);
    for (const table of [
      "channels",
      "utm_templates",
      "destination_groups",
      "webhooks",
      "webhook_deliveries",
    ]) {
      const left = await env.DB.prepare(`SELECT domain_id FROM ${table}`).all();
      expect(left.results, table).toEqual([{ domain_id: keep }]);
    }
    const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });

  it("has the Phase 4 domain tables in the domain list", () => {
    for (const table of ["fathom_daily", "bio_pages", "bio_items"]) {
      expect(DOMAIN_TABLES as readonly string[]).toContain(table);
    }
  });

  it("the Phase 4 columns whose list of values can grow have no CHECK list", async () => {
    for (const table of ["links", "clicks", "daily_dim_stats"]) {
      const row = await env.DB.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
        .bind(table)
        .first<{ sql: string }>();
      expect(row?.sql).toBeTruthy();
      expect(row?.sql).not.toMatch(
        /CHECK\s*\(\s*(health_status|health_reason|safety_status|safety_threat|variant|dim)\b/i,
      );
    }
  });

  it("links.import_kind has no CHECK list and no index, and a new link has NULL (Q130)", async () => {
    const row = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'links'",
    ).first<{ sql: string }>();
    expect(row?.sql).toMatch(/\bimport_kind TEXT\b/);
    expect(row?.sql).not.toMatch(/CHECK\s*\(\s*import_kind\b/i);
    const indexes = await env.DB.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'links'",
    ).all<{ name: string; sql: string | null }>();
    expect(indexes.results.filter((i) => /import_kind/.test(i.sql ?? ""))).toEqual([]);
    const a = await seedDomain({ hostname: "a.example" });
    const id = await seedLink(a, "x", "https://example.com/");
    expect(
      await env.DB.prepare("SELECT import_kind FROM links WHERE domain_id = ? AND id = ?")
        .bind(a, id)
        .first(),
    ).toEqual({ import_kind: null });
  });

  it("a bio item is a short link or a URL, never both and never neither", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const link = await seedLink(a, "x", "https://example.com/");
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO bio_pages (domain_id, title, created_at, updated_at) VALUES (?, 'T', ?, ?)",
    )
      .bind(a, now, now)
      .run();
    const item = (linkId: number | null, url: string | null) =>
      env.DB.prepare(
        "INSERT INTO bio_items (domain_id, position, label, link_id, url) VALUES (?, 0, 'L', ?, ?)",
      )
        .bind(a, linkId, url)
        .run();
    await expect(item(link, "https://example.com/")).rejects.toThrow(/CHECK constraint failed/);
    await expect(item(null, null)).rejects.toThrow(/CHECK constraint failed/);
    await item(link, null);
    await item(null, "https://example.com/");
    // An item needs its page, and a page needs its domain.
    await expect(
      env.DB.prepare(
        "INSERT INTO bio_items (domain_id, position, label, url) VALUES (?, 0, 'L', 'https://example.com/')",
      )
        .bind(a + 100)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await expect(
      env.DB.prepare(
        "INSERT INTO bio_pages (domain_id, title, created_at, updated_at) VALUES (?, 'T', 0, 0)",
      )
        .bind(a + 100)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });

  it("the counts of broken and flagged links read their partial indexes only", async () => {
    const plan = async (sql: string) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(1).all<{ detail: string }>()).results
        .map((r) => r.detail)
        .join(" | ");
    expect(
      await plan("SELECT COUNT(*) FROM links WHERE domain_id = ? AND health_status = 'broken'"),
    ).toMatch(/USING COVERING INDEX links_health_broken/);
    expect(
      await plan("SELECT COUNT(*) FROM links WHERE domain_id = ? AND safety_status = 'flagged'"),
    ).toMatch(/USING COVERING INDEX links_safety_flagged/);
    // The links of one channel are a range of links_channel, in the order of the list.
    const channel = await plan(
      "SELECT id FROM links WHERE domain_id = ? AND channel = 'bluesky' AND channel > '' ORDER BY created_at DESC, id DESC",
    );
    expect(channel).toMatch(/links_channel/);
    expect(channel).not.toMatch(/TEMP B-TREE/);
    // A statement of a group keeps the index of the group: links_channel is only for a
    // statement that names its condition.
    expect(
      await plan(
        "SELECT id FROM links l WHERE l.domain_id = ?1 AND l.group_id = 7 AND l.channel IS NOT NULL",
      ),
    ).toMatch(/links_group_channel/);
  });

  it("removes the bio page, its items, and the Fathom numbers of a domain with no links", async () => {
    const a = await seedDomain({ hostname: "a.example" });
    const keep = await seedDomain({ hostname: "b.example" });
    const now = Date.now();
    const rows = (domainId: number) => [
      env.DB.prepare(
        `INSERT INTO bio_pages (domain_id, title, published, created_at, updated_at)
         VALUES (?, 'Page', 1, ?, ?)`,
      ).bind(domainId, now, now),
      env.DB.prepare(
        `INSERT INTO bio_items (domain_id, position, label, url)
         VALUES (?, 0, 'Shop', 'https://shop.example.com/')`,
      ).bind(domainId),
      env.DB.prepare(
        `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
         VALUES (?, 20000, 'launch', '', 4, 1)`,
      ).bind(domainId),
    ];
    await env.DB.batch([...rows(a), ...rows(keep)]);
    await seedLink(keep, "x", "https://example.com/");
    const actor = { userId: null, now, ua: null };
    expect(await deleteDomainWithoutLinks(env.DB, a, actor)).toBe(true);
    expect(await deleteDomainWithoutLinks(env.DB, keep, actor)).toBe(false);
    for (const table of ["bio_pages", "bio_items", "fathom_daily"]) {
      const left = await env.DB.prepare(`SELECT domain_id FROM ${table}`).all();
      expect(left.results, table).toEqual([{ domain_id: keep }]);
    }
    const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });

  it("has the Phase 6 grant and usage tables in the domain list, and not the apps", () => {
    expect(DOMAIN_TABLES as readonly string[]).toContain("oauth_grants");
    expect(DOMAIN_TABLES as readonly string[]).toContain("oauth_usage");
    expect(DOMAIN_TABLES as readonly string[]).not.toContain("oauth_clients");
  });

  it("no foreign key deletes a grant (Phase 6, section 2)", async () => {
    for (const table of await tables()) {
      const keys = await env.DB.prepare(`PRAGMA foreign_key_list(${table})`).all<{
        table: string;
        on_delete: string;
      }>();
      if (table === "oauth_grants") {
        expect(keys.results.map((k) => k.on_delete)).toEqual([
          "NO ACTION",
          "NO ACTION",
          "NO ACTION",
        ]);
      }
      expect(
        keys.results.map((k) => k.table),
        table,
      ).not.toContain("oauth_grants");
    }
  });

  it("a domain with a grant cannot be deleted, and keeps every row (Phase 6)", async () => {
    const now = Date.now();
    const a = await seedDomain({ hostname: "a.example" });
    const owner = await seedOwner();
    const app = await seedClient();
    await env.DB.prepare("INSERT INTO settings (domain_id, key, value) VALUES (?, 'mcp', 'on')")
      .bind(a)
      .run();
    await seedGrant({ domainId: a, userId: owner, clientId: app, name: "g" });
    const actor = { userId: owner, now, ua: null };
    expect(await deleteDomainWithoutLinks(env.DB, a, actor)).toBe(false);
    // The settings of the install (domain 0) are not rows of the domain: the tests keep the
    // switch of the update check there.
    const count = async (table: string) =>
      (await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ${table}${table === "settings" ? " WHERE domain_id <> 0" : ""}`,
      ).first<number>("n")) ?? 0;
    for (const table of ["domains", "oauth_grants", "oauth_usage", "settings"]) {
      expect(await count(table), table).toBe(1);
    }
    await env.DB.prepare("DELETE FROM oauth_grants").run();
    expect(await deleteDomainWithoutLinks(env.DB, a, actor)).toBe(true);
    for (const table of ["domains", "oauth_usage", "settings"]) {
      expect(await count(table), table).toBe(0);
    }
  });

  it("a redirect root needs a URL", async () => {
    await expect(seedDomain({ hostname: "a.example", root_mode: "redirect" })).rejects.toThrow(
      /CHECK/,
    );
  });
});
