import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DOMAIN_TABLES } from "../../src/db/query";
import { resetDb, seedDomain, seedLink } from "./helpers/db";

const migrations = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] })
  .TEST_MIGRATIONS;

/** A column name that holds an IP address: "ip" as a word part, or a known alias. */
const IP_COLUMN = /(^|_)ip(_|$)|^ip[a-z]*addr|remote_?addr|forwarded_for|connecting_ip/i;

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
      "ip_address",
      "client_ip",
      "remote_addr",
      "ipaddr",
      "connecting_ip",
    ]) {
      expect(name).toMatch(IP_COLUMN);
    }
    for (const name of ["description", "skip_count", "zip", "tip_text", "shipping", "recipient"]) {
      expect(name).not.toMatch(IP_COLUMN);
    }
  });

  it("no migration makes a column with ip in its name (spec section 17)", async () => {
    expect(migrations.length).toBeGreaterThan(0);
    for (const table of await tables()) {
      for (const column of await columns(table)) {
        expect(`${table}.${column}`).not.toMatch(new RegExp(`\\.(${IP_COLUMN.source})`, "i"));
        expect(column).not.toMatch(IP_COLUMN);
      }
    }
    // Also read the migration text, so a column that a later migration drops still counts.
    for (const m of migrations) {
      for (const q of m.queries) {
        for (const match of q.matchAll(/^\s*([a-z_]+)\s+(INTEGER|TEXT|BLOB|REAL|ANY)\b/gim)) {
          expect(match[1]).not.toMatch(IP_COLUMN);
        }
        expect(q).not.toMatch(/ADD\s+COLUMN\s+\w*ip\w*/i);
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
