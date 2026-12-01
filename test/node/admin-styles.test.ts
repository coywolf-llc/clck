import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("admin styles", () => {
  it("hides the skip link only while it does not have keyboard focus", () => {
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    expect(css).toMatch(/\.skip-link:not\(:focus-visible\)\s*\{[^}]*clip-path/);
    // The visible state has no rule that hides it.
    const visible = /\.skip-link\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(visible).toContain("position: fixed");
    expect(visible).not.toContain("clip-path");
    expect(readFileSync("admin/src/app.tsx", "utf8")).toContain('class="skip-link"');
  });
});
