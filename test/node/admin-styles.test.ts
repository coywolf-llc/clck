import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The custom properties of `:root` in tokens.css, with `var(--x)` replaced by its value. */
function tokens(): Map<string, string> {
  const css = readFileSync("admin/src/styles/tokens.css", "utf8");
  const raw = new Map<string, string>();
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    raw.set(m[1] as string, (m[2] as string).trim());
  }
  const resolve = (value: string, depth = 0): string => {
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value);
    if (!ref || depth > 5) return value;
    return resolve(raw.get(ref[1] as string) ?? value, depth + 1);
  };
  return new Map([...raw].map(([k, v]) => [k, resolve(v)]));
}

/** WCAG 2 relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb color: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((c) => {
    const s = Number.parseInt(c as string, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe("admin styles", () => {
  it("every scrolling table box is the focusable TableWrap, with a visible focus ring (K3)", () => {
    // Only the component writes the class, so no screen can make a box without keyboard focus.
    const files = readdirSync("admin/src", { recursive: true, encoding: "utf8" }).filter((f) =>
      /\.tsx?$/.test(f),
    );
    const users = files.filter((f) =>
      readFileSync(`admin/src/${f}`, "utf8").includes("table-wrap"),
    );
    expect(users).toEqual(["components/table.tsx"]);
    const component = readFileSync("admin/src/components/table.tsx", "utf8");
    // A section with a name has the role "region".
    expect(component).toMatch(/<section\s+class="table-wrap"/);
    expect(component).toContain("aria-label={props.label}");
    expect(component).toContain("tabIndex={0}");
    // Every use names its table.
    let uses = 0;
    for (const f of files) {
      const text = readFileSync(`admin/src/${f}`, "utf8");
      for (const tag of text.match(/<TableWrap\b[^>]*>/g) ?? []) {
        uses += 1;
        expect(tag, f).toMatch(/\blabel=/);
      }
    }
    expect(uses).toBeGreaterThanOrEqual(13);
    // The focus ring: the global outline, which the scroll box does not clip or remove.
    const base = readFileSync("admin/src/styles/base.css", "utf8");
    expect(base).toMatch(/:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--accent\)/);
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    const rule = /\.table-wrap:focus-visible\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("outline-offset: 2px");
    expect(css).not.toMatch(/\.table-wrap[^{]*\{[^}]*outline:\s*(none|0)/);
  });

  it("hides the skip link only while it does not have keyboard focus", () => {
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    expect(css).toMatch(/\.skip-link:not\(:focus-visible\)\s*\{[^}]*clip-path/);
    // The visible state has no rule that hides it.
    const visible = /\.skip-link\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(visible).toContain("position: fixed");
    expect(visible).not.toContain("clip-path");
    expect(readFileSync("admin/src/app.tsx", "utf8")).toContain('class="skip-link"');
  });

  it("gives every chart mark 3:1 on each background it sits on (WCAG 1.4.11)", () => {
    const t = tokens();
    // Cards and table cells are the surface. The page is the background. A hovered column
    // of the bar chart and the track of a breakdown bar are the chart track.
    const backgrounds = ["--surface", "--bg", "--chart-track"];
    const marks = ["--chart-current", "--chart-soft", "--chart-previous", "--chart-zero"];
    for (const mark of marks) {
      for (const bg of backgrounds) {
        const ratio = contrast(t.get(mark) ?? "", t.get(bg) ?? "");
        expect(ratio, `${mark} on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    }

    // Each mark of the charts takes its color from one of these tokens.
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    const first = css.slice(0, css.indexOf("@media (forced-colors: active)"));
    for (const [selector, property] of [
      [".spark-bar", "fill"],
      [".spark-bar.today", "fill"],
      [".spark-bar.zero", "fill"],
      [".bars .bar.current", "fill"],
      [".bars .bar.previous", "fill"],
      [".key.current", "background"],
      [".key.previous", "background"],
      [".breakdown-bar", "background"],
    ] as const) {
      const escaped = selector.replace(/[.]/g, "\\.");
      const body = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(first)?.[1] ?? "";
      const value = new RegExp(`${property}:\\s*var\\((--[a-z-]+)\\)`).exec(body)?.[1];
      expect(marks, `${selector} ${property}`).toContain(value);
    }
  });
  it("gives the border of a field 3:1 on the surface and on the page (WCAG 1.4.11)", () => {
    const t = tokens();
    for (const bg of ["--surface", "--bg"]) {
      const ratio = contrast(t.get("--border-control") ?? "", t.get(bg) ?? "");
      expect(ratio, `--border-control on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    // The border is the only edge of these controls, so each takes the token.
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    for (const selector of [".input,\n  .select,\n  .textarea", ".input-group"]) {
      const start = css.indexOf(`\n  ${selector} {`);
      expect(start, selector).toBeGreaterThan(-1);
      const body = css.slice(start, css.indexOf("}", start));
      expect(body, selector).toContain("border: 1px solid var(--border-control);");
    }
    // An invalid field keeps a border of its own color, with 3:1 too.
    expect(css).toMatch(/\.input\[aria-invalid="true"\],[^{]*\{\s*border-color: var\(--danger\);/);
    expect(contrast(t.get("--danger") ?? "", t.get("--surface") ?? "")).toBeGreaterThanOrEqual(3);
  });

  it("makes room at the end of the page for the bulk bar and for an error message (WCAG 2.4.11)", () => {
    const css = readFileSync("admin/src/styles/components.css", "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    const room =
      "calc( var(--bulk-bar-room, 0px) + var(--error-toast-room, 0px) + var(--space-4) )";
    // Each box gives its room only while it is on the page, so both at once add up.
    expect(css).toContain(
      ":root[data-bulk-bar] { --bulk-bar-room: calc(var(--bulk-bar-size, 5rem) + var(--space-4)); }",
    );
    expect(css).toContain(
      ":root[data-error-toast] { --error-toast-room: calc(var(--error-toast-size, 5rem) + var(--space-2)); }",
    );
    // The page ends above the boxes, and a focused control scrolls to above them.
    expect(css).toContain(
      `:where(:root:is([data-bulk-bar], [data-error-toast])) .main { padding-block-end: ${room}; }`,
    );
    expect(css).toContain(
      `:root:is([data-bulk-bar], [data-error-toast]) { scroll-padding-block-end: ${room}; }`,
    );
    // The app sets both attributes and both sizes.
    expect(readFileSync("admin/src/app.tsx", "utf8")).toContain("root.dataset.errorToast");
    expect(readFileSync("admin/src/app.tsx", "utf8")).toContain('"--error-toast-size"');
    expect(readFileSync("admin/src/screens/Links.tsx", "utf8")).toContain("root.dataset.bulkBar");
  });

  it("keeps the sidebar in view from 48rem, with the version line at its bottom, above the bulk bar", () => {
    const read = (path: string) =>
      readFileSync(path, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\s+/g, " ");
    const layout = read("admin/src/styles/layout.css");
    const components = read("admin/src/styles/components.css");
    // The height of the window, not `vh` (Safari's bars), with its own scroll when taller.
    expect(layout).toContain(
      "@media (width >= 48rem) { .app { flex-wrap: nowrap; } .sidebar { position: sticky; inset-block-start: 0; align-self: flex-start; block-size: 100dvh; overflow-y: auto; scrollbar-gutter: stable; } .sidebar-panel { flex: 1 0 auto; } }",
    );
    expect(components).toContain(
      "@media (width >= 48rem) { .sidebar-version { margin-block-start: auto; } }",
    );
    // Below 78rem the bulk bar reaches into the sidebar column: the version line and its
    // "Update" stay above it (WCAG 2.4.11). An error message never reaches the sidebar.
    const room = "calc(var(--bulk-bar-room, 0px) + var(--space-4))";
    expect(components).toContain(
      `@media (48rem <= width < 78rem) { :where(:root[data-bulk-bar]) .sidebar { padding-block-end: ${room}; scroll-padding-block-end: ${room}; } }`,
    );
    // At phone width the sidebar is a bar at the top: nothing of this applies there.
    expect(layout).not.toMatch(/@media \(width < 48rem\) \{[^}]*position: sticky/);
    // The "Update" bar is above the sidebar: the sidebar is shorter by its measured height,
    // and grows back as it scrolls away where the browser has scroll-driven animations.
    expect(components).toContain(
      ":where(:root[data-update-bar]) .sidebar { block-size: calc(100dvh - var(--update-bar-size, 3rem)); }",
    );
    expect(components).toContain(
      "@supports ((animation-timeline: scroll()) and (animation-range: 0 1px)) { :where(:root[data-update-bar]) .sidebar { animation: sidebar-under-update-bar linear both; animation-timeline: scroll(root block); animation-range: 0 var(--update-bar-size, 3rem); } }",
    );
    expect(components).toContain(
      "@keyframes sidebar-under-update-bar { to { block-size: 100dvh; } }",
    );
    expect(readFileSync("admin/src/pwa/UpdatePrompt.tsx", "utf8")).toContain('"--update-bar-size"');
  });

  it("prints only the document part of a report view, on the owner's paper (Q142)", () => {
    expect(readFileSync("admin/src/main.tsx", "utf8")).toContain('import "./styles/print.css";');
    const css = readFileSync("admin/src/styles/print.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // 14 mm margins and no page size: the paper of the print settings (A4 or Letter).
    const page = /@page\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(page).toMatch(/margin:\s*14mm/);
    expect(css).not.toMatch(/(?<![\w-])size\s*:/);
    // Nothing from another host, and no rule that hides a part of the document with !important.
    expect(css).not.toMatch(/url\(|@import|https?:/);
    expect(css).not.toContain("!important");
    const print = css.slice(css.indexOf("@media print"));
    expect(print.length).toBeGreaterThan(100);
    const hidden = /([^{}]+)\{\s*display:\s*none;\s*\}/.exec(print)?.[1] ?? "";
    for (const part of [".sidebar", ".skip-link", ".toast", ".report-toolbar"]) {
      expect(hidden.split(",").map((x) => x.trim())).toContain(part);
    }
    // The header row repeats on each page, a row is not cut, and the bars keep their colors.
    expect(print).toMatch(/thead\s*\{\s*display:\s*table-header-group;/);
    expect(print).toMatch(/tr,[^{]*\{\s*break-inside:\s*avoid;/);
    expect(print).toMatch(/\.bars,\s*\.key\s*\{[^}]*print-color-adjust:\s*exact/);
    // Black on white, and the gray text of the screen gets darker on paper.
    const vars = new Map(
      [...print.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]),
    );
    expect(vars.get("--text")).toBe("#000000");
    expect(vars.get("--surface")).toBe("#ffffff");
    expect(contrast(vars.get("--text-muted") ?? "", "#ffffff")).toBeGreaterThanOrEqual(7);
    // The print layer comes after every layer of the screen.
    expect(print).toBe(css.slice(css.indexOf("@media print")));
    expect(css).toMatch(/@layer utilities\s*\{\s*@media print/);
    const base = readFileSync("admin/src/styles/base.css", "utf8");
    expect(base).toMatch(/@layer reset, tokens, base, layout, components, utilities;/);
  });
});
