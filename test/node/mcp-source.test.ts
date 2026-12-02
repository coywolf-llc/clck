import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The layout rules of the MCP script (docs/plan-phase-5.md, section 1, Q143 to Q146). The
 * tests read the source.
 */

const SCRIPT = join("scripts", "mcp.mjs");
const CORE = join("shared", "mcp");

function files(dir: string, ext: RegExp): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist") return [];
    return statSync(path).isDirectory() ? files(path, ext) : ext.test(name) ? [path] : [];
  });
}

/** A source text without its comments. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** The module names of every `import … from "x"` and `import("x")` of a source. */
function imports(source: string): string[] {
  const text = code(source);
  const out: string[] = [];
  for (const m of text.matchAll(/\bfrom\s+["']([^"']+)["']/g)) out.push(m[1] as string);
  for (const m of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1] as string);
  for (const m of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push(m[1] as string);
  for (const m of text.matchAll(/\brequire\s*\(/g)) out.push(`require at ${m.index}`);
  return out;
}

const coreFiles = files(CORE, /\.ts$/);

describe("the MCP script in the source", () => {
  it("finds the imports of a source", () => {
    expect(
      imports(
        'import { a } from "node:fs";\nimport "./x.ts";\nconst m = await import("pkg");\n// import { b } from "c";',
      ),
    ).toEqual(["node:fs", "pkg", "./x.ts"]);
  });

  it("scripts/mcp.mjs imports only node: modules and shared/mcp/", () => {
    const found = imports(readFileSync(SCRIPT, "utf8"));
    expect(found.length).toBeGreaterThan(0);
    const other = found.filter(
      (m) => !m.startsWith("node:") && !/^\.\.\/shared\/mcp\/[a-z-]+\.ts$/.test(m),
    );
    expect(other).toEqual([]);
  });

  it("shared/mcp/ imports only its own files, and uses no runtime API", () => {
    expect(coreFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of coreFiles) {
      const source = readFileSync(file, "utf8");
      expect(
        imports(source).filter((m) => !/^\.\/[a-z-]+\.ts$/.test(m)),
        file,
      ).toEqual([]);
      // No Node.js API, no network, no clock or random of its own: those are injected.
      expect(code(source), file).not.toMatch(
        /\bprocess\.|\bBuffer\b|\bfetch\s*\(|\bconsole\.|\bDeno\b|\bBun\b|\bcrypto\./,
      );
    }
  });

  it("no file of the Worker, the admin, the scripts, or shared/ imports the outside clients", () => {
    // The official MCP packages (Q145) and oauth4webapi (docs/plan-phase-6.md, Q173) are dev
    // packages for the tests with outside clients only.
    const outside = /@modelcontextprotocol\/|\boauth4webapi\b/;
    const sources = ["src", "admin/src", "scripts", "shared"].flatMap((d) =>
      files(d, /\.(ts|tsx|mjs|js)$/),
    );
    const users = sources.filter((f) => outside.test(readFileSync(f, "utf8")));
    expect(users).toEqual([]);
    const tests = files("test", /\.(ts|tsx)$/).filter((f) =>
      imports(readFileSync(f, "utf8")).some((m) => outside.test(m)),
    );
    expect(tests.sort()).toEqual(
      [
        join("test", "node", "mcp-sdk-client.test.ts"),
        join("test", "worker", "mcp-sdk-http.test.ts"),
        join("test", "worker", "oauth-client-flow.test.ts"),
      ].sort(),
    );
    // Dev packages only, each pinned to one version.
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    for (const name of ["@modelcontextprotocol/client", "oauth4webapi"]) {
      expect(pkg.dependencies[name], name).toBeUndefined();
      expect(pkg.devDependencies[name], name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it("sends no DELETE: there is no tool that deletes a link (Q144)", () => {
    for (const file of [SCRIPT, ...coreFiles]) {
      const source = code(readFileSync(file, "utf8"));
      expect(source, file).not.toMatch(/DELETE/);
      expect(source, file).not.toMatch(/method\s*:\s*["'`]delete/i);
      expect(source, file).not.toMatch(/delete_link|remove_link/);
    }
    // The client of the script refuses every other method too.
    expect(readFileSync(SCRIPT, "utf8")).toContain(
      'const ALLOWED_METHODS = new Set(["GET", "POST", "PATCH"]);',
    );
  });

  it("builds a PATCH body in one place, from the title, the note, and the tags only (Q144)", () => {
    const tools = code(readFileSync(join(CORE, "tools.ts"), "utf8"));
    expect(tools.match(/"PATCH"/g)).toHaveLength(1);
    expect(tools).toContain(
      [
        'method: "PATCH",',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source.
        "      path: `/links/${Number(args.id)}`,",
        "      body: pick(args, UPDATE_FIELDS),",
      ].join("\n"),
    );
    expect(tools).toContain('export const UPDATE_FIELDS = ["title", "note", "tags"] as const;');
    // The other files only name the method: the type of a request, and the client's list.
    for (const file of [SCRIPT, ...coreFiles]) {
      if (file.endsWith("tools.ts")) continue;
      const lines = code(readFileSync(file, "utf8"))
        .split("\n")
        .filter((l) => l.includes("PATCH"));
      for (const line of lines) {
        expect(line.trim(), file).toMatch(
          /^(method: "GET" \| "POST" \| "PATCH";|const ALLOWED_METHODS = new Set\(\["GET", "POST", "PATCH"\]\);)$/,
        );
      }
    }
    // create_link has no password field, and no tool takes many links.
    expect(tools).not.toMatch(/\bpassword\s*:/);
    expect(tools).not.toMatch(/\/links\/bulk/);
  });

  it("escapes every line that it writes (Q146)", () => {
    const lines = code(readFileSync(join(CORE, "lines.ts"), "utf8"));
    expect(lines).toContain("return escapeJsonText(redact(JSON.stringify(message), secrets));");
    expect(code(readFileSync(SCRIPT, "utf8"))).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source.
      "output.write(`${encodeMessage(message, secrets)}\\n`)",
    );
  });

  it("sends requests to CLCK_URL only, with redirect error, from one call of fetch", () => {
    const source = code(readFileSync(SCRIPT, "utf8"));
    expect(source.match(/fetchImpl\s*\(/g)).toHaveLength(1);
    expect(source.match(/[^.\w]fetch\s*\(/g)).toBeNull();
    expect(source).toContain('redirect: "error",');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source.
    expect(source).toContain("const url = new URL(`${origin}/api/v1${req.path}`);");
    expect(source).toContain("if (url.origin !== origin)");
  });

  it("writes to stdout only through the line writer, and never logs with console", () => {
    const source = code(readFileSync(SCRIPT, "utf8"));
    expect(source).not.toMatch(/\bconsole\./);
    // The writer of the messages, and the empty write that waits for them before the end.
    expect(source.match(/output\.write\(/g)).toHaveLength(1);
    expect(source.match(/process\.stdout\.write\(/g)).toEqual(["process.stdout.write("]);
    expect(source).toContain('process.stdout.write("", () => process.exit(0))');
    // stderr: one line with a code and a fixed text.
    expect(source.match(/process\.stderr\.write\(/g)).toHaveLength(1);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of the source.
    expect(source).toContain("process.stderr.write(`clck-mcp: ${code}: ${text}\\n`);");
  });

  it("the docs name every setting of the script, and never put a token on a command line", () => {
    const setup = readFileSync(join("docs", "setup.md"), "utf8");
    const start = setup.indexOf("## Connect an AI tool (MCP)");
    const section = setup.slice(start, setup.indexOf("\n## ", start + 10));
    expect(start).toBeGreaterThan(0);
    const read = new Set(
      [...code(readFileSync(SCRIPT, "utf8")).matchAll(/\b(CLCK_[A-Z_]+)\b/g)].map((m) => m[1]),
    );
    const documented = new Set([...section.matchAll(/`(CLCK_[A-Z_]+)`/g)].map((m) => m[1]));
    expect([...read].sort()).toEqual([...documented].sort());
    for (const file of ["docs/setup.md", "README.md", "AGENTS.md"]) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/clck_[A-Za-z0-9]{40}/);
      expect(text, file).not.toMatch(/CLCK_API_TOKEN=\S/);
    }
    // Every command that adds the server reads the token from the file, and starts node itself.
    const adds = section.split("claude mcp add").slice(1);
    expect(adds.length).toBeGreaterThan(0);
    for (const block of adds) {
      expect(block).toContain("CLCK_API_TOKEN_FILE=$HOME/.clck-mcp/token");
      expect(block).toContain("-- node --experimental-strip-types /path/to/clck/scripts/mcp.mjs");
    }
  });

  it("the docs name every start code of the script, the sign of an old Node.js, and the real limits (M4, M5, M6, F5)", () => {
    const setup = readFileSync(join("docs", "setup.md"), "utf8");
    const start = setup.indexOf("## Connect an AI tool (MCP)");
    const section = setup.slice(start, setup.indexOf("\n## ", start + 10));
    // Every code that the script can write to stderr has a row in the table of codes.
    const codes = new Set(
      [...code(readFileSync(SCRIPT, "utf8")).matchAll(/["'](E_[A-Z_]+)["']/g)].map((m) => m[1]),
    );
    expect(codes).toContain("E_TOKEN_FILE_SIZE");
    expect(codes).toContain("E_START");
    const table = section.slice(section.indexOf("| Code | What to do |"));
    const rows = new Set([...table.matchAll(/`(E_[A-Z_]+)`/g)].map((m) => m[1]));
    expect([...rows].sort()).toEqual([...codes].sort());
    // The line of a Node.js older than 22.12 is not a line of the script.
    expect(section).toContain("`node: bad option: --experimental-strip-types`");
    expect(section).toMatch(/Node\.js older than 22\.12/);
    // The limits of the code, and the filters that read like a search.
    const text = readFileSync(join(CORE, "text.ts"), "utf8");
    expect(text).toContain("export const TEXT_FIELD_MAX = 2_048;");
    expect(text).toContain("export const KEY_MAX = 200;");
    expect(text).toContain("export const RESULT_MAX_BYTES = 256 * 1024;");
    expect(section).toContain("A text is cut at 2,048 characters, a name of a field at 200");
    expect(section).toContain("always under 1 MB");
    expect(section).not.toContain("2,000 characters");
    expect(section).not.toContain("A list without `q` reads only");
    expect(section).toContain(
      "A list with `tag`, `campaign`, `source`, `state`, or `health` can read every link of the domain too",
    );
    const tools = readFileSync(join(CORE, "tools.ts"), "utf8");
    expect(tools).toContain(
      "A call with q, tag, campaign, source, state, or health (but not health broken) can read every link of the domain",
    );
    // The owner checks write nothing: no step is a test import.
    const checks = setup.slice(
      setup.indexOf("### Checks after the update with Bitly and CSV import"),
    );
    expect(checks).toContain("Nothing in them writes to your database.");
    expect(setup).not.toContain("except the test import");
  });

  it("src/mcp/ has no tool list, schema, escape, or PATCH body builder of its own (Phase 6, Task 9)", () => {
    // The hosted endpoint (src/mcp/) uses the one core in shared/mcp/: a second copy of the
    // tools, of the escape, or of the update body would let the two drift apart.
    const endpoint = files(join("src", "mcp"), /\.(ts|tsx|mjs|js)$/);
    for (const file of endpoint) {
      const source = code(readFileSync(file, "utf8"));
      expect(source, file).not.toMatch(/\b(inputSchema|outputSchema|annotations)\s*:/);
      expect(source, file).not.toMatch(/readOnlyHint|destructiveHint/);
      // The characters of the escape (shared/mcp/text.ts) and a JSON-RPC line writer.
      expect(source, file).not.toMatch(/\\p\{C[cf]\}|Default_Ignorable|\\u202[a-e]|\\u200[b-f]/i);
      expect(source, file).not.toMatch(/function\s+(escape|cut|shape|project)/i);
      // No update body of its own, and no delete of a link.
      expect(source, file).not.toMatch(/["'`]PATCH["'`]/);
      expect(source, file).not.toMatch(/UPDATE_FIELDS\s*=|\bremoveLink\b/);
      expect((source.match(/\bchangeLink\s*\(/g) ?? []).length, file).toBeLessThanOrEqual(1);
      // No request to another host, and none to the REST API: the tools call the services.
      expect(source, file).not.toMatch(/\bfetch\s*\(|sendOutbound|\/api\/v1/);
      // Only the core of shared/mcp/, never the official packages.
      expect(source, file).not.toMatch(/@modelcontextprotocol\//);
    }
    // The endpoint has its files, and updates a link in exactly one place (Task 11).
    expect(endpoint.map((f) => f.split(/[\\/]/).pop()).sort()).toEqual(["http.ts", "tools.ts"]);
    const all = endpoint.map((f) => code(readFileSync(f, "utf8"))).join("\n");
    expect(all.match(/\bchangeLink\s*\(/g)).toHaveLength(1);
    expect(all).not.toMatch(/\bremoveLink\b|\bcreateBulk\b/);
    // The core files that the endpoint needs are there.
    for (const name of ["api.ts", "check.ts", "http.ts", "protocol.ts", "text.ts", "tools.ts"]) {
      expect(coreFiles, name).toContain(join(CORE, name));
    }
  });

  it("removes CLCK_API_TOKEN from its environment after it read it", () => {
    expect(code(readFileSync(SCRIPT, "utf8"))).toContain("delete env.CLCK_API_TOKEN;");
  });
});
