import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DOMAIN_TABLES } from "../../shared/domain-tables";

/** Every .ts file under a folder. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** SQL statements in the string literals of a source file. */
function sqlStrings(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"/g)) {
    const text = m[1] ?? m[2] ?? "";
    if (/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/i.test(text)) out.push(text);
  }
  return out;
}

/** Problems: statements on a domain table without domain_id and without an exemption. */
function scopeProblems(sql: string): string | null {
  if (/--\s*no-domain-filter:\s*\S/.test(sql)) return null;
  const tables = [...sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/gi)].map((m) =>
    (m[1] ?? "").toLowerCase(),
  );
  const domainTables = tables.filter((t) => (DOMAIN_TABLES as readonly string[]).includes(t));
  if (domainTables.length === 0) return null;
  if (/\bdomain_id\b/.test(sql)) return null;
  return `no domain_id on ${domainTables.join(", ")}: ${sql.replace(/\s+/g, " ").trim()}`;
}

describe("domain scope of SQL statements", () => {
  it("finds statements without domain_id", () => {
    expect(scopeProblems("SELECT * FROM links WHERE id = ?")).not.toBeNull();
    expect(scopeProblems("UPDATE links SET title = ? WHERE id = ?")).not.toBeNull();
    expect(scopeProblems("INSERT INTO link_tags (link_id, tag) VALUES (?, ?)")).not.toBeNull();
    expect(scopeProblems("SELECT * FROM links WHERE domain_id = ? AND id = ?")).toBeNull();
    expect(scopeProblems("SELECT * FROM users WHERE id = ?")).toBeNull();
    expect(
      scopeProblems("SELECT * FROM api_tokens WHERE token_hash = ? -- no-domain-filter: lookup"),
    ).toBeNull();
    expect(sqlStrings('const a = "SELECT 1"; const b = `\n  DELETE FROM links`;')).toHaveLength(2);
  });

  it("every statement in src/, in the import statements, and in the CLI filters by domain_id", () => {
    const problems: string[] = [];
    // The import statements are shared by the Worker and the CLI (docs/plan-phase-2.md).
    const importSql = join("shared", "importers", "sql.ts");
    expect(sqlStrings(readFileSync(importSql, "utf8")).length).toBeGreaterThan(20);
    // The command-line importer and its D1 client have a few statements of their own.
    const cli = [join("scripts", "import-yourls.mjs"), join("scripts", "lib", "d1-rest.mjs")];
    for (const file of cli)
      expect(sqlStrings(readFileSync(file, "utf8")).length).toBeGreaterThan(0);
    for (const file of [...files("src"), importSql, ...cli]) {
      for (const sql of sqlStrings(readFileSync(file, "utf8"))) {
        const p = scopeProblems(sql);
        if (p) problems.push(`${file}: ${p}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
