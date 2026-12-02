import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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

/**
 * A call of the global `fetch(`: not a method such as `runtime.fetch(`, and not the signature
 * of a method named `fetch` in an interface (`fetch(url: string, …)`).
 */
const FETCH_CALL = /(^|[^\w.$])fetch\s*\((?!\s*\w+\??\s*:)/gm;

function callsFetch(source: string): boolean {
  return new RegExp(FETCH_CALL.source, "m").test(code(source));
}

/** The folders of Phase 4 whose requests to other hosts go through src/outbound/fetch.ts. */
const PHASE_4_DIRS = ["health", "safety", "fathom", "bio", "cron", "outbound"].map((d) =>
  join("src", d),
);

describe("requests to other hosts in the source", () => {
  it("finds a call of fetch(, and not a method of that name", () => {
    expect(callsFetch("const r = await fetch(url, init);")).toBe(true);
    expect(callsFetch("return fetch (url);")).toBe(true);
    expect(callsFetch("x = globalThis.fetch(url)")).toBe(false);
    expect(callsFetch("await runtime.fetch(url, init);")).toBe(false);
    expect(callsFetch("// fetch(url) in a comment")).toBe(false);
    expect(callsFetch("/* fetch(url) */ const a = 1;")).toBe(false);
    expect(callsFetch("prefetch(url)")).toBe(false);
    expect(callsFetch("  fetch(url: string, init: RequestInit): Promise<Response>;")).toBe(false);
  });

  it("only src/outbound/fetch.ts calls fetch( in src/health/, src/safety/, src/fathom/, src/bio/, src/cron/, and src/outbound/", () => {
    const callers = PHASE_4_DIRS.flatMap(files).filter((f) => callsFetch(readFileSync(f, "utf8")));
    expect(callers).toEqual([join("src", "outbound", "fetch.ts")]);
    // The one call is the default runtime, which the tests replace.
    const source = code(readFileSync(join("src", "outbound", "fetch.ts"), "utf8"));
    expect(source.match(FETCH_CALL)).toHaveLength(1);
    expect(source).toContain("fetch: (url, init) => fetch(url, init),");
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

  it("only files in src/cron/ import src/health/check.ts: no request to a destination runs in a user's request", () => {
    const importers: string[] = [];
    for (const file of [...files("src"), ...files("shared")]) {
      if (file === join("src", "health", "check.ts")) continue;
      const source = readFileSync(file, "utf8");
      // Any import or re-export of the file, a type import too, with or without `.ts`.
      if (
        /from\s+["'][^"']*health\/check(\.ts)?["']|import\(\s*["'][^"']*health\/check/.test(source)
      ) {
        importers.push(file);
      }
      // A file in src/health/ that names it as "./check".
      if (
        file.startsWith(join("src", "health")) &&
        /from\s+["']\.\/check(\.ts)?["']/.test(source)
      ) {
        importers.push(file);
      }
    }
    expect(importers.length).toBeGreaterThan(0);
    expect(importers.every((f) => f.startsWith(`${join("src", "cron")}/`))).toBe(true);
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
});
