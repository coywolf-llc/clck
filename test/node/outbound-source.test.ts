import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The layout rules of Phase 4 for requests to other hosts (docs/plan-phase-4.md, section 1,
 * AGENTS.md). The tests read the source.
 */

/** Every .ts file under a folder, or none when the folder does not exist yet. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** A source text without its comments (and without the rest of a line after `//`). */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** A source text without its string literals in quotes (an import path can end with `fetch`). */
function withoutStrings(source: string): string {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
}

/**
 * Every reference to the global `fetch` in a source text (Phase 4 review, F2 and S5): a call, a
 * value (`const f = fetch`, `fetch.bind(…)`), and the same through the global object
 * (`globalThis.fetch`, `self.fetch`, `window.fetch`, `globalThis["fetch"]`, or any other use of
 * `globalThis`, which could hide one). Not a reference: a method of another object
 * (`runtime.fetch(`), a property key (`fetch: (url, init) => …`), and the signature of a method
 * named `fetch` in an interface (`fetch(url: string, …)`).
 */
function fetchReferences(source: string): string[] {
  const text = withoutStrings(code(source));
  const found: string[] = [];
  // The bare name: not a property of something, not a key, and not a typed signature.
  const bare = /(^|[^\w.$])fetch\b(?!\s*\??\s*:)(?!\s*\(\s*(\w+\??\s*:|\)\s*:))/gm;
  for (const m of text.matchAll(bare)) found.push(text.slice(m.index, m.index + 40).trim());
  // The global object: every use of `globalThis`, and `fetch` as a property of `self` or `window`.
  const viaGlobal = /\bglobalThis\b|\b(self|window)\s*(\?\.|\.)\s*fetch\b/g;
  for (const m of text.matchAll(viaGlobal)) found.push(text.slice(m.index, m.index + 40).trim());
  // A computed property of the global object, in the code with its strings: `self["fetch"]`.
  const computed = /\b(globalThis|self|window)\s*(\?\.)?\s*\[/g;
  for (const m of code(source).matchAll(computed)) found.push(m[0]);
  return found;
}

function callsFetch(source: string): boolean {
  return fetchReferences(source).length > 0;
}

/** The folders of Phase 4 whose requests to other hosts go through src/outbound/fetch.ts. */
const PHASE_4_DIRS = ["health", "safety", "fathom", "bio", "cron", "outbound", "oauth"].map((d) =>
  join("src", d),
);

/** The only files of src/ that name the global `fetch`: one sender each, one time each. */
const SENDERS = [
  join("src", "cloudflare", "client.ts"),
  join("src", "outbound", "fetch.ts"),
  join("src", "webhooks", "deliver.ts"),
];

/**
 * The files that a source file imports or re-exports, as paths (Phase 4 review, S5). An import
 * of types only (`import type …`, `export type … from`) loads no code and is left out; an
 * import that has a value among its names counts. Only relative paths: packages are not files
 * of this repository.
 */
function importsOf(file: string, source: string, exists: (path: string) => boolean): string[] {
  const text = code(source);
  const out: string[] = [];
  const patterns = [
    /\b(import|export)\s+(type\s+)?(?:[\w*${}\s,]+?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const [i, pattern] of patterns.entries()) {
    for (const m of text.matchAll(pattern)) {
      if (i === 0 && m[2]) continue;
      const spec = (i === 0 ? m[3] : m[1]) as string;
      if (!spec.startsWith(".")) continue;
      const base = normalize(join(dirname(file), spec));
      const hit = [base, `${base}.ts`, join(base, "index.ts")].find(
        (p) => p.endsWith(".ts") && exists(p),
      );
      if (hit) out.push(hit);
    }
  }
  return out;
}

/** Every file that the entries load, through any number of imports and re-exports. */
function reachable(
  entries: string[],
  read: (path: string) => string | null,
): Map<string, string | null> {
  /** Each file that was reached, with the file that imports it (null for an entry). */
  const from = new Map<string, string | null>();
  const queue = [...entries];
  for (const e of entries) from.set(e, null);
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const source = read(file);
    if (source === null) continue;
    for (const next of importsOf(file, source, (p) => read(p) !== null)) {
      if (!from.has(next)) {
        from.set(next, file);
        queue.push(next);
      }
    }
  }
  return from;
}

/** The chain of imports from an entry to a file, for the message of a failed test. */
function chain(from: Map<string, string | null>, file: string): string[] {
  const out = [file];
  for (let at = from.get(file); at; at = from.get(at)) out.unshift(at);
  return out;
}

const readSource = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
const HEALTH_CHECK = join("src", "health", "check.ts");

describe("requests to other hosts in the source", () => {
  it("finds a reference to the global fetch, and not a method of that name", () => {
    expect(callsFetch("const r = await fetch(url, init);")).toBe(true);
    expect(callsFetch("return fetch (url);")).toBe(true);
    expect(callsFetch("await runtime.fetch(url, init);")).toBe(false);
    expect(callsFetch("// fetch(url) in a comment")).toBe(false);
    expect(callsFetch("/* fetch(url) */ const a = 1;")).toBe(false);
    expect(callsFetch("prefetch(url)")).toBe(false);
    expect(callsFetch("  fetch(url: string, init: RequestInit): Promise<Response>;")).toBe(false);
    expect(callsFetch("const x = { fetch: (url, init) => base.fetch(url, init) };")).toBe(false);
    expect(callsFetch('import { sendOutbound } from "../outbound/fetch";')).toBe(false);
    expect(callsFetch("return apiV1.fetch(request, env, ctx);")).toBe(false);
  });

  it("finds the global fetch behind the global object, as a value, and under another name (review F2, S5)", () => {
    // Each of these was not found before the fix.
    for (const hidden of [
      "x = globalThis.fetch(url)",
      "x = await self.fetch(url);",
      "x = await window.fetch(url);",
      "x = globalThis?.fetch(url)",
      'x = globalThis["fetch"](url)',
      "x = self['fetch'](url)",
      "const send = fetch;\nawait send(url);",
      "const send = fetch.bind(null);",
      "const { fetch: send } = globalThis;",
      "const g = globalThis;",
      "run(url, fetch);",
      "const senders = [fetch];",
      "const o = { fetch };\no.fetch(url);",
    ]) {
      expect(callsFetch(hidden), hidden).toBe(true);
    }
  });

  it("only the three senders name the global fetch in all of src/, one time each (review S5)", () => {
    const all = files("src");
    expect(all.length).toBeGreaterThan(100);
    const callers = all.filter((f) => callsFetch(readFileSync(f, "utf8"))).sort();
    expect(callers).toEqual(SENDERS);
    for (const file of SENDERS) {
      expect(fetchReferences(readFileSync(file, "utf8")), file).toHaveLength(1);
    }
    // The one of Phase 4 is the default runtime, which the tests replace.
    const source = code(readFileSync(join("src", "outbound", "fetch.ts"), "utf8"));
    expect(source).toContain("fetch: (url, init) => fetch(url, init),");
    // In the folders of Phase 4, `.fetch` is only the `fetch` of a runtime that was passed in.
    for (const file of PHASE_4_DIRS.flatMap(files)) {
      const text = withoutStrings(code(readFileSync(file, "utf8")));
      for (const m of text.matchAll(/([\w$\])]+)\s*(\?\.|\.)\s*fetch\b/g)) {
        expect(["runtime", "base"], `${file}: ${m[0]}`).toContain(m[1]);
      }
    }
  });

  it("the outbound sender sends GET only, with redirect manual and a time limit", () => {
    const source = code(readFileSync(join("src", "outbound", "fetch.ts"), "utf8"));
    expect(source).toContain('method: "GET",');
    expect(source).toContain('redirect: "manual",');
    expect(source).toContain("signal: AbortSignal.timeout(request.timeoutMs),");
    expect(source).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
    // The init of the request has no body.
    const init = source.slice(source.indexOf("runtime.fetch(request.url, {"));
    expect(init.slice(0, init.indexOf("});"))).not.toMatch(/\bbody\b/);
    expect(source).not.toMatch(/console\./);
  });

  it("reads imports, re-exports, and dynamic imports, and leaves out imports of types only", () => {
    const virtual: Record<string, string> = {
      "src/a.ts": `import { b } from "./b";\nimport type { T } from "./types";\nimport "./side";`,
      "src/b.ts": `export * from "./dir";\nexport { type X, y } from "./mixed.ts";`,
      "src/dir/index.ts": `const later = () => import("../lazy");`,
      "src/lazy.ts": `import { type Only } from "./types";\n// import "./comment";`,
      "src/mixed.ts": "export const y = 1;",
      "src/side.ts": "",
      "src/types.ts": `import "./never";`,
      "src/never.ts": "",
      "src/comment.ts": "",
    };
    const read = (p: string) => virtual[p.split("\\").join("/")] ?? null;
    const reached = [...reachable(["src/a.ts"], read).keys()].map((p) => p.split("\\").join("/"));
    // `types.ts` is reached through `lazy.ts`, which imports a value list with a type in it.
    expect(reached.sort()).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/dir/index.ts",
      "src/lazy.ts",
      "src/mixed.ts",
      "src/never.ts",
      "src/side.ts",
      "src/types.ts",
    ]);
  });

  it("no code of a request reaches src/health/check.ts, through any import or re-export (review S5)", () => {
    // Every route, and the handler of all requests.
    const entries = [join("src", "app.ts"), ...files(join("src", "routes"))];
    expect(entries.length).toBeGreaterThan(5);
    const reached = reachable(entries, readSource);
    expect(reached.size).toBeGreaterThan(50);
    const hit = reached.has(HEALTH_CHECK) ? chain(reached, HEALTH_CHECK) : [];
    expect(hit).toEqual([]);
    // Nor the step that calls it, nor the run of the steps.
    for (const file of [join("src", "cron", "health.ts"), join("src", "cron", "checks.ts")]) {
      expect(reached.has(file) ? chain(reached, file) : [], file).toEqual([]);
    }
    // The walk does find it from the Worker's entry, which has the scheduled handler.
    const fromWorker = reachable([join("src", "index.ts")], readSource);
    expect(chain(fromWorker, HEALTH_CHECK)).toEqual([
      join("src", "index.ts"),
      join("src", "cron", "index.ts"),
      join("src", "cron", "checks.ts"),
      join("src", "cron", "health.ts"),
      HEALTH_CHECK,
    ]);
  });

  it("finds src/health/check.ts behind a re-export in src/cron/ (review S5)", () => {
    // The case of the review: a route imports a file of src/cron/ that loads the check.
    const real = readSource;
    const mutated = (path: string) =>
      path === join("src", "routes", "admin-api", "reports.ts")
        ? `${real(path)}\nexport { runChecks } from "../../cron/checks";\n`
        : real(path);
    const reached = reachable([join("src", "app.ts")], mutated);
    expect(chain(reached, HEALTH_CHECK).slice(-3)).toEqual([
      join("src", "cron", "checks.ts"),
      join("src", "cron", "health.ts"),
      HEALTH_CHECK,
    ]);
  });

  it("only src/cron/health.ts imports src/health/check.ts", () => {
    const importers = [...files("src"), ...files("shared")].filter(
      (file) =>
        file !== HEALTH_CHECK &&
        importsOf(file, readFileSync(file, "utf8"), existsSync).includes(HEALTH_CHECK),
    );
    expect(importers).toEqual([join("src", "cron", "health.ts")]);
  });

  it("the health check sends GET requests through sendOutbound() only", () => {
    const source = code(readFileSync(join("src", "health", "check.ts"), "utf8"));
    expect(source).toContain('kind: "health"');
    expect(callsFetch(source)).toBe(false);
    expect(source).not.toMatch(/console\.|\.prepare\(|\.batch\(|env\.DB/);
  });

  it("the Fathom client has one function that sends, through sendOutbound(), and names no other method than GET", () => {
    const source = code(readFileSync(join("src", "fathom", "client.ts"), "utf8"));
    expect(callsFetch(source)).toBe(false);
    // One call of sendOutbound(), in the one function that sends a request.
    expect(source.match(/sendOutbound\(/g)).toHaveLength(1);
    expect(source.match(/fathomGet\(/g)?.length).toBeGreaterThanOrEqual(4);
    expect(source).toContain('kind: "fathom"');
    // No other method name, in any case, anywhere in the code of the client.
    expect(source).not.toMatch(/\b(POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/i);
    expect(source).not.toMatch(/method\s*:/);
    expect(source).not.toMatch(/console\./);
    // Only the three paths of the plan.
    const paths = [...source.matchAll(/path = [`"](\/[^`"]*)[`"]/g)].map((m) => m[1]);
    expect(paths).toEqual([
      "/sites",
      ["/sites/$", "{encodeURIComponent(target.siteId)}/events"].join(""),
      "/aggregations",
    ]);
    // The pull and its step neither send nor log.
    for (const file of [join("src", "fathom", "pull.ts"), join("src", "cron", "fathom.ts")]) {
      const text = code(readFileSync(file, "utf8"));
      expect(callsFetch(text)).toBe(false);
      expect(text).not.toMatch(/console\.|sendOutbound\(/);
    }
  });

  it("reads an app's metadata document from one place, which only the owner's routes call (Phase 6, Q155)", () => {
    const all = files("src");
    const kind = all.filter((f) => code(readFileSync(f, "utf8")).includes('"client_document"'));
    // The kind is named by its sender and in the one call site.
    expect(kind.sort()).toEqual([
      join("src", "oauth", "document.ts"),
      join("src", "outbound", "fetch.ts"),
    ]);
    const reader = code(readFileSync(join("src", "oauth", "document.ts"), "utf8"));
    expect(reader.match(/sendOutbound\(/g)).toHaveLength(1);
    expect(reader.match(/kind: "client_document"/g)).toHaveLength(1);
    expect(reader).not.toMatch(/\bkey:/);
    // Only the owner's admin routes start a read: no route of an authorization request, of the
    // token endpoint, of the MCP endpoint, of a visitor, and no job.
    const callers = all
      .filter((f) => f !== join("src", "oauth", "document.ts"))
      .filter((f) => /\breadClientDocument\s*\(/.test(code(readFileSync(f, "utf8"))));
    expect(callers).toEqual([join("src", "routes", "admin-api", "oauth.ts")]);
    const routes = code(readFileSync(join("src", "routes", "admin-api", "oauth.ts"), "utf8"));
    expect(routes).toContain('app.use(path, requireSession("owner"));');
    for (const path of [
      '"/oauth/apps/document/read", requireFresh',
      '"/oauth/apps/document", requireFresh',
    ]) {
      expect(routes, path).toContain(path);
    }
  });

  it("sends the update check from the checks run only, to one constant address with no value of the install", () => {
    const all = files("src");
    const kind = all.filter((f) => code(readFileSync(f, "utf8")).includes('"release"'));
    expect(kind.sort()).toEqual([
      join("src", "cron", "release.ts"),
      join("src", "outbound", "fetch.ts"),
    ]);
    const step = code(readFileSync(join("src", "cron", "release.ts"), "utf8"));
    expect(callsFetch(step)).toBe(false);
    expect(step.match(/sendOutbound\(/g)).toHaveLength(1);
    expect(step.match(/kind: "release"/g)).toHaveLength(1);
    expect(step).not.toMatch(/\bkey:|console\.|\.prepare\(|env\.DB/);
    // The address: a constant with the repository only, and no query.
    const url = /export const RELEASE_URL = `([^`]*)`;/.exec(step)?.[1];
    expect(url).toBe(["https://github.com/$", "{UPSTREAM_REPO}/releases/latest"].join(""));
    // Only the checks run starts it.
    const callers = all
      .filter((f) => f !== join("src", "cron", "release.ts"))
      .filter((f) => /\breleaseStep\s*\(/.test(code(readFileSync(f, "utf8"))));
    expect(callers).toEqual([join("src", "cron", "checks.ts")]);
    // No route, and nothing that a route imports, reaches it.
    const entries = [join("src", "app.ts"), ...files(join("src", "routes"))];
    const reached = reachable(entries, readSource);
    const file = join("src", "cron", "release.ts");
    expect(reached.has(file) ? chain(reached, file) : []).toEqual([]);
  });
});
