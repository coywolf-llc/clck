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

/** The string literals of a source file. */
function literals(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/`([^`]*)`|"((?:[^"\\\n]|\\.)*)"/g)) out.push(m[1] ?? m[2] ?? "");
  return out;
}

const TABLE_NAMES = (DOMAIN_TABLES as readonly string[]).join("|");
/** A domain table after FROM, JOIN, INTO, or UPDATE, with the word after it (an alias or a keyword). */
const TABLE_REF = new RegExp(
  `\\b(FROM|JOIN|INTO|UPDATE)\\s+(${TABLE_NAMES})\\b(?:\\s+(?:AS\\s+)?([A-Za-z_]\\w*))?(\\s*\\([^)]*\\))?`,
  "gi",
);
/** Words that can follow a table name and are not an alias. */
const NOT_ALIAS = new Set(
  "where set on left right inner outer cross natural join order group limit values select using indexed not union returning default do as and or".split(
    " ",
  ),
);

/**
 * SQL in the string literals of a source file: every literal that names a domain table
 * after FROM, JOIN, INTO, or UPDATE. So a fragment that is put into a statement later (a
 * CTE, a subquery, a FROM clause in a constant) is checked too, not only a literal that
 * starts with SELECT, INSERT, UPDATE, DELETE, WITH, or REPLACE.
 */
function sqlStrings(source: string): string[] {
  return literals(source).filter(
    (text) =>
      /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/i.test(text) ||
      new RegExp(TABLE_REF.source, "i").test(text),
  );
}

const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;

/**
 * Problems: a domain table that is named in the SQL without a `domain_id` condition of its
 * own. Each name (the alias, or the table name without one) needs as many conditions
 * (`x.domain_id = …`, `… = x.domain_id`, `x.domain_id IN …`) as it is named. An INSERT needs
 * `domain_id` in its column list. `domain_id` anywhere in the text is not enough: a
 * subquery on another table, or the column in a SELECT list, does not filter this table.
 */
function scopeProblems(sql: string): string | null {
  if (/--\s*no-domain-filter:\s*\S/.test(sql)) return null;
  const refs = new Map<string, number>();
  let bare = 0;
  const problems: string[] = [];
  for (const m of sql.matchAll(TABLE_REF)) {
    const verb = (m[1] ?? "").toUpperCase();
    const table = (m[2] ?? "").toLowerCase();
    const word = (m[3] ?? "").toLowerCase();
    if (verb === "INTO") {
      // The column list is the parenthesis that follows the table name.
      const columns = /^\s*\(([^)]*)\)/.exec(
        sql.slice((m.index ?? 0) + m[0].length - (m[4] ?? "").length),
      );
      if (!columns || !/\bdomain_id\b/.test(columns[1] ?? ""))
        problems.push(`INSERT INTO ${table}`);
      continue;
    }
    const alias = word && !NOT_ALIAS.has(word) ? word : null;
    if (alias) refs.set(alias, (refs.get(alias) ?? 0) + 1);
    else {
      bare += 1;
      refs.set(table, refs.get(table) ?? 0);
    }
  }
  const conditions = (name: string) =>
    count(sql, new RegExp(`(?<![\\w.])${name}\\.domain_id\\s*(?:=|IN\\b|IS\\b)`, "gi")) +
    count(sql, new RegExp(`=\\s*${name}\\.domain_id\\b`, "gi"));
  let qualifiedForBare = 0;
  for (const [name, n] of refs) {
    if ((DOMAIN_TABLES as readonly string[]).includes(name) && n === 0) {
      qualifiedForBare += conditions(name);
      continue;
    }
    if (conditions(name) < n) problems.push(`${name} (named ${n}, filtered ${conditions(name)})`);
  }
  // Tables with no alias: conditions with the table name, or with no name at all.
  const plain =
    count(sql, /(?<![\w.])domain_id\s*(?:=|IN\b|IS\b)/gi) + count(sql, /=\s*domain_id\b/gi);
  if (plain + qualifiedForBare < bare) {
    problems.push(`a table with no alias (named ${bare}, filtered ${plain + qualifiedForBare})`);
  }
  if (problems.length === 0) return null;
  return `no domain_id on ${problems.join("; ")}: ${sql.replace(/\s+/g, " ").trim()}`;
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

  it("checks fragments, and each table of a statement by itself (C2)", () => {
    // A fragment that does not start with SELECT is SQL too.
    expect(
      sqlStrings("const R = `COALESCE((SELECT 1 FROM settings r WHERE r.key = 'x'), -1)`;"),
    ).toHaveLength(1);
    expect(
      sqlStrings("const F = `FROM links l LEFT JOIN raw r ON r.link_id = l.id`;"),
    ).toHaveLength(1);
    expect(sqlStrings('const t = "the links of a domain";')).toHaveLength(0);
    // The three changes that the old check did not see.
    expect(
      scopeProblems(
        "COALESCE((SELECT CAST(r.value AS INTEGER) FROM settings r WHERE r.key = 'rollup_day'), -1)",
      ),
    ).toMatch(/no domain_id on r /);
    expect(
      scopeProblems(
        "raw AS (SELECT c.link_id FROM clicks c WHERE c.day > (SELECT 1 FROM settings r WHERE r.domain_id = ?1))",
      ),
    ).toMatch(/no domain_id on c /);
    const join = `FROM links l
      LEFT JOIN link_totals t ON t.link_id = l.id
      WHERE l.domain_id = ?1 AND l.deleted_at IS NULL`;
    expect(scopeProblems(join)).toMatch(/no domain_id on t /);
    expect(
      scopeProblems(join.replace("ON t.link_id", "ON t.domain_id = l.domain_id AND t.link_id")),
    ).toBeNull();
    // `domain_id` in a SELECT list or in another table's filter does not count.
    expect(scopeProblems("SELECT domain_id FROM links WHERE id = ?")).not.toBeNull();
    expect(
      scopeProblems(
        "SELECT * FROM links WHERE id IN (SELECT link_id FROM link_tags WHERE domain_id = ?)",
      ),
    ).not.toBeNull();
    expect(
      scopeProblems(
        "SELECT * FROM links WHERE domain_id = ? AND id IN (SELECT link_id FROM link_tags WHERE domain_id = ?)",
      ),
    ).toBeNull();
    // The same alias two times needs two filters.
    expect(
      scopeProblems(
        "SELECT (SELECT 1 FROM clicks c WHERE c.domain_id = ?1), (SELECT 2 FROM clicks c)",
      ),
    ).not.toBeNull();
    // An insert names the column. An upsert target is not a filter.
    expect(
      scopeProblems(
        "INSERT INTO link_totals (link_id) VALUES (?) ON CONFLICT (domain_id, link_id) DO NOTHING",
      ),
    ).not.toBeNull();
    expect(scopeProblems("INSERT INTO link_totals (domain_id, link_id) VALUES (?, ?)")).toBeNull();
    expect(scopeProblems("UPDATE links SET title = ? WHERE id = ? AND domain_id = ?")).toBeNull();
    // `+domain_id` (the column without its index, for a lookup by ID) is a filter too.
    expect(
      scopeProblems("UPDATE links SET title = ? WHERE +domain_id = ?1 AND id IN (1)"),
    ).toBeNull();
    expect(
      scopeProblems("SELECT COUNT(*) FROM link_tags y WHERE +y.domain_id = ?1 AND y.link_id = 2"),
    ).toBeNull();
    expect(
      scopeProblems("DELETE FROM settings WHERE settings.domain_id = ? AND key = ?"),
    ).toBeNull();
  });

  it("every statement in src/, in the import statements, and in the CLI filters by domain_id", () => {
    const problems: string[] = [];
    // The import statements are shared by the Worker and the CLI (docs/plan-phase-2.md).
    const importSql = join("shared", "importers", "sql.ts");
    const importStrings = sqlStrings(readFileSync(importSql, "utf8"));
    expect(importStrings.length).toBeGreaterThan(20);
    // Phase 5: the statements of link-only runs are read too (tags, tombstones, stop).
    for (const piece of [
      "INSERT INTO link_tags",
      "import_kind, imported_click_offset",
      "kind = 'yourls'",
    ]) {
      expect(
        importStrings.some((sql) => sql.includes(piece)),
        piece,
      ).toBe(true);
    }
    // The parts that the import commands share, and their D1 client, have a few statements of
    // their own (Phase 5, Task 7). The commands are read too.
    const own = [join("scripts", "lib", "import-run.mjs"), join("scripts", "lib", "d1-rest.mjs")];
    for (const file of own)
      expect(sqlStrings(readFileSync(file, "utf8")).length).toBeGreaterThan(0);
    const cli = [
      ...own,
      ...["import-yourls.mjs", "import-csv.mjs", "import-stop.mjs"].map((f) => join("scripts", f)),
    ];
    for (const file of [...files("src"), importSql, ...cli]) {
      for (const sql of sqlStrings(readFileSync(file, "utf8"))) {
        const p = scopeProblems(sql);
        if (p) problems.push(`${file}: ${p}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("has exactly three statements on the grants without a domain, each with its reason (Phase 6)", () => {
    // docs/plan-phase-6.md, section 1: the grant by the hash of its code, of its refresh
    // handle, and of its access handle. Every other statement on oauth_grants and
    // oauth_usage names one domain. A fourth exception fails here.
    const OAUTH_REF = /\b(FROM|JOIN|INTO|UPDATE)\s+(oauth_grants|oauth_usage)\b/i;
    const exceptions: { file: string; lookup: string; reason: string }[] = [];
    for (const file of files("src")) {
      for (const sql of sqlStrings(readFileSync(file, "utf8"))) {
        if (!OAUTH_REF.test(sql)) continue;
        const reason = /--\s*no-domain-filter:\s*(.+)$/m.exec(sql)?.[1]?.trim();
        if (reason === undefined) continue;
        const lookup = /WHERE\s+g\.(\w+)\s*=\s*\?1/.exec(sql)?.[1] ?? sql;
        exceptions.push({ file, lookup, reason });
      }
    }
    const file = join("src", "db", "oauth-grants.ts");
    expect(exceptions).toEqual([
      {
        file,
        lookup: "code_hash",
        reason:
          "the token endpoint is on the primary domain and gets no domain; the code names the grant",
      },
      {
        file,
        lookup: "refresh_handle_hash",
        reason:
          "the token endpoint is on the primary domain and gets no domain; the handle names the grant",
      },
      {
        file,
        lookup: "access_handle_hash",
        reason:
          "a token of another domain must be found to answer 403 on the REST API; the caller compares its domain with the host",
      },
    ]);
    // A fourth one is found: the same check on a made-up file.
    const extra = sqlStrings(
      "const q = `SELECT * FROM oauth_usage WHERE user_id = ?1 -- no-domain-filter: no reason to`;",
    );
    expect(
      extra.filter((sql) => OAUTH_REF.test(sql) && /no-domain-filter:/.test(sql)),
    ).toHaveLength(1);
  });
});
