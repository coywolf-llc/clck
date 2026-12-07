import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import * as perms from "../../scripts/lib/permissions.mjs";
// @ts-expect-error plain JavaScript module without types
import { PLAN_VARS, planCommands } from "../../scripts/setup.mjs";
import { ADMIN_TOKEN_PERMISSIONS } from "../../shared/cloudflare";

const setupDoc = readFileSync("docs/setup.md", "utf8");

/** The rows of the Markdown table that follows a heading. */
function tableAfter(heading: string): string[] {
  const start = setupDoc.indexOf(heading);
  expect(start).toBeGreaterThan(-1);
  const rest = setupDoc.slice(start).split("\n").slice(1);
  const rows = [];
  let inTable = false;
  for (const line of rest) {
    if (line.startsWith("|")) {
      inTable = true;
      rows.push(line);
    } else if (inTable) break;
  }
  return rows.slice(2).map((r) => (r.split("|")[1] ?? "").trim());
}

describe("docs/setup.md", () => {
  it("lists the exact admin token permissions", () => {
    expect(tableAfter("### The admin token")).toEqual(ADMIN_TOKEN_PERMISSIONS.map((p) => p.label));
  });

  it("lists the exact setup token permissions", () => {
    expect(tableAfter("### The setup token")).toEqual(
      perms.SETUP_TOKEN_PERMISSIONS.map((p: { label: string }) => p.label),
    );
  });

  it("lists the exact build token permissions, with no DNS or WAF permission", () => {
    expect(tableAfter("### 2. Make the build token")).toEqual(
      perms.BUILD_TOKEN_PERMISSIONS.map((p: { label: string }) => p.label),
    );
    for (const p of perms.BUILD_TOKEN_PERMISSIONS as { label: string }[]) {
      expect(p.label).not.toMatch(/DNS|WAF/);
    }
  });

  it("uses the new secret name only", () => {
    for (const file of [
      "docs/setup.md",
      "docs/spec.md",
      "README.md",
      "AGENTS.md",
      ".dev.vars.example",
      "package.json",
      ".claude/skills/deploy-to-cloudflare/SKILL.md",
    ]) {
      expect(readFileSync(file, "utf8")).not.toContain("CF_DOMAINS_API_TOKEN");
    }
  });

  /** The lines of every fenced code block of a file, block by block. */
  function codeBlocks(file: string): string[][] {
    const blocks: string[][] = [];
    let open: string[] | null = null;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim().startsWith("```")) {
        if (open) blocks.push(open);
        open = open ? null : [];
      } else if (open) open.push(line.trim());
    }
    return blocks;
  }

  it("gives the plan commands of the setup script, in every file that has them (C9)", () => {
    const starts = (plan: string) => planCommands(plan)[0] as string;
    const expected: Record<string, string[]> = {
      "README.md": [],
      "docs/setup.md": ["paid", "paid", "free"],
      ".claude/skills/deploy-to-cloudflare/SKILL.md": ["paid"],
    };
    for (const [file, plans] of Object.entries(expected)) {
      // Every block that sets a limit var is a whole block of planCommands().
      const blocks = codeBlocks(file).filter((b) =>
        b.some((line) =>
          /vars set (D1_WRITE_BUDGET|MAX_CLICKS_PER_DAY|STORAGE_GUARD_MB) \d+ --no-deploy/.test(
            line,
          ),
        ),
      );
      const found = blocks.map((b) =>
        b[0] === starts("paid") ? "paid" : b[0] === starts("free") ? "free" : "other",
      );
      expect(found, file).toEqual(plans);
      blocks.forEach((b, i) => {
        expect(b, `${file}, block ${i + 1}`).toEqual(planCommands(plans[i] as string));
      });
    }
    // The values in the text are the values of the script.
    const text = setupDoc;
    for (const [name, value] of Object.entries(PLAN_VARS.free as Record<string, string>)) {
      expect(text).toContain(`| \`vars.${name}\` | \`${value}\` |`);
    }
    const skill = readFileSync(".claude/skills/deploy-to-cloudflare/SKILL.md", "utf8");
    for (const plan of ["free", "paid"]) {
      for (const [name, value] of Object.entries(PLAN_VARS[plan] as Record<string, string>)) {
        expect(skill, `${plan} ${name}`).toMatch(
          new RegExp(`\`${name}\`[^\n]{0,12}\`"?${value}"?\``),
        );
      }
    }
  });

  it("an update never leaves the Free plan limits on a Paid plan install without a word (C1)", () => {
    const update = setupDoc.slice(
      setupDoc.indexOf("\n## Update"),
      setupDoc.indexOf("\n## Run it on your computer"),
    );
    // The pull adds the limit vars with the Free plan values. The docs say so, and give
    // the Paid plan commands in the section itself.
    expect(update).toMatch(
      /adds .*`D1_WRITE_BUDGET`, `MAX_CLICKS_PER_DAY`, and `STORAGE_GUARD_MB`.*Workers Free plan/s,
    );
    for (const line of planCommands("paid")) expect(update).toContain(line);
    expect(update).toContain("Daily limits:");
    expect(update).not.toContain("does not have yet uses its default");
    // The skill asks for the plan when the vars are missing or have the Free plan values.
    const skill = readFileSync(".claude/skills/deploy-to-cloudflare/SKILL.md", "utf8");
    const steps = skill.slice(skill.indexOf("\n## Update"), skill.indexOf("\n## Add a domain"));
    expect(steps).toMatch(/missing, or (they )?have the Free plan values/);
    expect(steps).toContain("git pull");
    expect(steps).toMatch(/Ask the user which Workers plan/);
    expect(steps).toContain("Daily limits:");
    expect(steps).not.toMatch(/If `wrangler.jsonc` has no `D1_WRITE_BUDGET`/);
  });

  it("says what to do when git pull stops at wrangler.jsonc (C4)", () => {
    const update = setupDoc.slice(
      setupDoc.indexOf("\n## Update"),
      setupDoc.indexOf("\n## Run it on your computer"),
    );
    expect(update).toContain('git commit -am "My settings"');
    const edit = setupDoc.slice(
      setupDoc.indexOf("\n## 4. Edit `wrangler.jsonc`"),
      setupDoc.indexOf("\n## 5. Add the secrets"),
    );
    expect(edit).toContain('git commit -am "My settings"');
  });

  it("says when the daily job deletes an invite, as the code does (C5)", () => {
    expect(setupDoc).toContain("deletes an invite 30 days after its 7 days are over");
    expect(setupDoc).not.toContain("30 days after it ended");
  });
});

describe("files with the owner's links (Phase 5 review, F2)", () => {
  /** True when the ignore rules of the repository cover the path (tracked or not). */
  const ignored = (path: string): boolean => {
    try {
      execFileSync("git", ["check-ignore", "--no-index", "-q", path], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };

  it("are ignored by git when they land in the repository folder", () => {
    for (const name of [
      // The names that docs/setup.md and the admin use for an export and for a dry-run report.
      "bitly.csv",
      "bitly-export-2026-12-02.csv",
      "links.csv",
      "links-2.csv",
      "links-dry-run.csv",
      "csv-dry-run.csv",
      "bitly-dry-run.csv",
      "yourls-dry-run.csv",
      "scripts/links-dry-run.csv",
      "docs/bitly.csv",
      // Any CSV file in the top folder, whatever its name.
      "export.csv",
      "My Links (1).csv",
      // The YOURLS dump (Phase 2).
      "yourls.sql",
      "dump.sql",
    ]) {
      expect(ignored(name), name).toBe(true);
    }
    // The fixtures of the tests are made up, and stay in the repository.
    for (const name of [
      "test/fixtures/csv/generic.csv",
      "test/fixtures/bitly/current.csv",
      "test/fixtures/yourls/basic.sql",
      "migrations/0018_import_kind.sql",
    ]) {
      expect(ignored(name), name).toBe(false);
    }
    // No CSV file is committed outside the fixtures.
    const tracked = execFileSync("git", ["ls-files", "*.csv"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    expect(tracked.filter((f) => !f.startsWith("test/fixtures/"))).toEqual([]);
  });

  it("are outside the repository folder in every command of docs/setup.md", () => {
    // Each Bitly or CSV file that a command reads or writes: `--file`, `--report`, `head`.
    const paths = [
      ...setupDoc.matchAll(/(?:--file|--report|head -c 600|head -3)\s+(\S+\.csv)/g),
    ].map((m) => m[1] as string);
    const importCsv = paths.filter((p) => !p.includes("yourls"));
    expect(importCsv.length).toBeGreaterThanOrEqual(8);
    for (const p of importCsv) expect(p, p).toMatch(/^~\/Downloads\//);
    expect(setupDoc).toContain("Keep the export outside the folder of this repository");
  });
});
