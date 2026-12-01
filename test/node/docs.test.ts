import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import * as perms from "../../scripts/lib/permissions.mjs";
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
});
