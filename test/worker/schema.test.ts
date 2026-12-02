import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DOMAIN_TABLES } from "../../src/db/query";
import { resetDb, seedDomain, seedLink } from "./helpers/db";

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

  it("a redirect root needs a URL", async () => {
    await expect(seedDomain({ hostname: "a.example", root_mode: "redirect" })).rejects.toThrow(
      /CHECK/,
    );
  });
});
