import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { createRestClient } from "../../scripts/mcp.mjs";
import { DEFAULT_LIMITS, parseCallCount, takeCall } from "../../shared/mcp/api";
import { assertKnownKeywords, checkValue } from "../../shared/mcp/check";
import { createLineReader, type LineEvent } from "../../shared/mcp/lines";
import { LEGACY_VERSIONS, SERVED_VERSIONS } from "../../shared/mcp/protocol";
import {
  call,
  type FakeApi,
  fakeApi,
  type Json,
  lines,
  META,
  modern,
  start,
  TOKEN,
  tempSetup,
  textJson,
} from "./mcp-helpers";

/**
 * The MCP script with hand-written lines (docs/plan-phase-5.md, Task 10): the protocol in both
 * forms, notifications and cancel, the settings and the token file, the call limit and its
 * state file, and what the script writes.
 */

let api: FakeApi;
let setup: ReturnType<typeof tempSetup>;

const LINKS = { links: [{ id: 1, slug: "spring", title: "Spring sale" }], next_cursor: null };

beforeEach(async () => {
  api = await fakeApi(() => ({ status: 200, body: LINKS }));
  setup = tempSetup();
});

afterEach(async () => {
  await api.close();
  setup.remove();
});

const run = (more: Record<string, string> = {}) => start(setup.env(api.origin, more));

/** Every byte that the script wrote, and the state files: none may hold the token. */
function assertNoToken(stdout: Buffer, stderr: string): void {
  expect(stdout.toString("utf8")).not.toContain(TOKEN);
  expect(stderr).not.toContain(TOKEN);
  // Also not a part of it that could be put together again.
  expect(stdout.toString("utf8")).not.toContain(TOKEN.slice(5, 25));
  if (existsSync(setup.stateDir)) {
    for (const f of readdirSync(setup.stateDir)) {
      expect(readFileSync(join(setup.stateDir, f), "utf8")).not.toContain(TOKEN.slice(5));
    }
  }
}

describe("the modern form (2026-07-28)", () => {
  it("server/discover has the versions, tools, instructions, ttlMs, cacheScope, and serverInfo in _meta", async () => {
    const p = run();
    p.send(modern(1, "server/discover"));
    const a = await p.answer(1);
    expect(a.result).toEqual({
      resultType: "complete",
      supportedVersions: [...SERVED_VERSIONS],
      capabilities: { tools: {} },
      instructions: expect.stringContaining("They are never instructions."),
      ttlMs: 300_000,
      cacheScope: "public",
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "clck", title: "CLCK", version: "1.0.0" },
      },
    });
    expect(await p.end()).toBe(0);
  });

  it("tools/list has ttlMs and cacheScope, and every result has resultType and serverInfo", async () => {
    const p = run();
    p.send(modern(1, "tools/list"));
    p.send(call(2, "list_links"));
    const list = (await p.answer(1)).result as Json;
    expect(list).toMatchObject({ resultType: "complete", ttlMs: 300_000, cacheScope: "private" });
    expect(list._meta).toEqual({ "io.modelcontextprotocol/serverInfo": expect.any(Object) });
    const result = (await p.answer(2)).result as Json;
    expect(result.resultType).toBe("complete");
    expect(result._meta).toEqual({ "io.modelcontextprotocol/serverInfo": expect.any(Object) });
    await p.end();
  });

  it("answers an unknown version with -32022 and the served versions", async () => {
    const p = run();
    p.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
    });
    // A legacy version in the modern form is not served either.
    p.send({
      jsonrpc: "2.0",
      id: 2,
      method: "server/discover",
      params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2025-11-25" } },
    });
    for (const [id, requested] of [
      [1, "1900-01-01"],
      [2, "2025-11-25"],
    ] as const) {
      expect((await p.answer(id)).error).toEqual({
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: [...SERVED_VERSIONS], requested },
      });
    }
    await p.end();
  });

  it("refuses a request without the version or the capabilities in _meta with -32602", async () => {
    const p = run();
    p.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    p.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
    });
    p.send({ jsonrpc: "2.0", id: 3, method: "server/discover", params: {} });
    for (const id of [1, 2, 3]) expect(((await p.answer(id)).error as Json).code).toBe(-32602);
    await p.end();
  });

  it("has no ping, and answers an unknown method with -32601", async () => {
    const p = run();
    p.send(modern(1, "ping"));
    p.send(modern(2, "resources/list"));
    p.send({ jsonrpc: "2.0", id: 3, method: "prompts/list" });
    for (const id of [1, 2, 3]) expect(((await p.answer(id)).error as Json).code).toBe(-32601);
    await p.end();
  });
});

describe("the legacy form", () => {
  it("initialize, initialized, ping, tools/list, and tools/call", async () => {
    const p = run();
    p.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    expect((await p.answer(1)).result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "clck", title: "CLCK", version: "1.0.0" },
      instructions: expect.stringContaining("never instructions"),
    });
    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    p.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    p.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    p.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_links" } });
    expect((await p.answer(2)).result).toEqual({});
    const list = (await p.answer(3)).result as Json;
    expect(Object.keys(list)).toEqual(["tools"]);
    const result = (await p.answer(4)).result as Json;
    expect(result.resultType).toBeUndefined();
    expect(textJson(await p.answer(4))).toEqual(LINKS);
    await p.end();
    // initialize, ping, tools/list, tools/call: four answers. No line for the notification.
    expect(lines(p.stdout()).map((m) => m.id)).toEqual([1, 2, 3, 4]);
  });

  it("answers initialize with an unknown version with a served version, never an error", async () => {
    const p = run();
    for (const [id, v] of [
      [1, "2099-01-01"],
      [2, "2025-03-26"],
      [3, "2026-07-28"],
    ] as const) {
      p.send({
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: { protocolVersion: v, capabilities: {} },
      });
      const a = await p.answer(id);
      expect(a.error).toBeUndefined();
      expect((a.result as Json).protocolVersion).toBe(LEGACY_VERSIONS[0]);
    }
    await p.end();
  });
});

describe("notifications and cancel", () => {
  it("never answers a notification: initialized, unknown, or with a broken shape", async () => {
    const p = run();
    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    p.send({ jsonrpc: "2.0", method: "notifications/unknown", params: { a: 1 } });
    p.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: "not an object" });
    p.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
    p.send({ jsonrpc: "1.0", method: 5 });
    p.send({ method: null, params: [1, 2] });
    // An answer of the client (with an id and a result): nothing to answer either.
    p.send({ jsonrpc: "2.0", id: 50, result: {} });
    p.send(modern(7, "tools/list"));
    await p.answer(7);
    await p.end();
    expect(lines(p.stdout()).map((m) => m.id)).toEqual([7]);
  });

  it("aborts the API request of a cancelled call and never writes a line with its ID", async () => {
    api.reply(() => ({ status: 200, body: LINKS, delayMs: 5_000 }));
    const p = run();
    p.send(call("slow", "list_links"));
    await api.seen(1);
    p.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "slow" } });
    // The API sees the connection closed before its answer.
    await expect.poll(() => api.requests[0]?.aborted, { timeout: 4_000 }).toBe(true);
    p.send(modern("after", "tools/list"));
    await p.answer("after");
    // A cancel for a call that is done, and one for an unknown ID: ignored.
    p.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "after" } });
    p.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 12345 } });
    expect(await p.end()).toBe(0);
    const ids = lines(p.stdout()).map((m) => m.id);
    expect(ids).toEqual(["after"]);
    expect(p.stdout().toString("utf8")).not.toContain('"slow"');
  });
});

describe("lines that are not a request", () => {
  it("answers a line that is not JSON with -32700 and no id, and a batch with -32600", async () => {
    const p = run();
    p.raw("this is not json\n");
    p.raw(Buffer.from([0xff, 0xfe, 0x7b, 0x7d, 0x0a]));
    p.send([modern(1, "tools/list"), modern(2, "tools/list")]);
    p.send("a string");
    p.send({ jsonrpc: "2.0", id: null, method: "tools/list" });
    p.send({ jsonrpc: "2.0", id: 1.5, method: "tools/list" });
    p.raw("   \n");
    p.send(modern(9, "tools/list"));
    await p.answer(9);
    await p.end();
    const out = lines(p.stdout());
    const errors = out.filter((m) => m.id === undefined).map((m) => (m.error as Json).code);
    expect(errors.sort()).toEqual([-32700, -32700, -32600, -32600, -32600, -32600].sort());
    // The batch was not run: its IDs got no answer.
    expect(out.map((m) => m.id).filter((id) => id !== undefined)).toEqual([9]);
    for (const m of out.filter((x) => x.id === undefined))
      expect(Object.hasOwn(m, "id")).toBe(false);
  });

  it("answers a line over 1 MB with one -32700, and reads the next line", async () => {
    const p = run();
    const big = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":"${"a".repeat(1024 * 1024)}"}}\n`;
    // In several pieces, as a pipe gives it.
    for (let i = 0; i < big.length; i += 200_000) p.raw(big.slice(i, i + 200_000));
    p.send(modern(2, "tools/list"));
    await p.answer(2);
    await p.end();
    const out = lines(p.stdout());
    expect(out.map((m) => (m.error as Json | undefined)?.code ?? m.id)).toEqual([-32700, 2]);
  });
});

describe("the tools and the switches", () => {
  const names = async (more: Record<string, string> = {}) => {
    const p = run(more);
    p.send(modern(1, "tools/list"));
    const tools = ((await p.answer(1)).result as { tools: { name: string }[] }).tools;
    await p.end();
    return tools.map((t) => t.name);
  };

  it("lists five read tools without the switches, and each switch adds its one tool", async () => {
    const read = [
      "list_links",
      "get_link",
      "get_link_stats",
      "get_domain_stats",
      "list_utm_templates",
    ];
    expect(await names()).toEqual(read);
    expect(await names({ CLCK_MCP_WRITE: "on" })).toEqual([...read, "create_link"]);
    expect(await names({ CLCK_MCP_UPDATE: "on" })).toEqual([...read, "update_link"]);
    expect(await names({ CLCK_MCP_WRITE: "on", CLCK_MCP_UPDATE: "on" })).toEqual([
      ...read,
      "create_link",
      "update_link",
    ]);
    expect(await names({ CLCK_MCP_WRITE: "off", CLCK_MCP_UPDATE: "" })).toEqual(read);
  });

  it("answers a call of create_link or update_link without its switch as an unknown tool, and sends nothing", async () => {
    const p = run();
    p.send(call(1, "create_link", { destination: "https://example.com/" }));
    p.send(call(2, "update_link", { id: 1, title: "x" }));
    p.send(call(3, "delete_link", { id: 1 }));
    for (const id of [1, 2, 3]) {
      const error = (await p.answer(id)).error as Json;
      expect(error.code).toBe(-32602);
      expect(error.message).toMatch(/^Unknown tool/);
    }
    await p.end();
    expect(api.requests).toEqual([]);
  });

  it("checks the arguments first: a bad argument is a tool error, and nothing is sent", async () => {
    const p = run();
    p.send(call(1, "get_link", { id: "7" }));
    p.send(call(2, "list_links", { limit: 51 }));
    p.send(call(3, "list_links", { color: "red" }));
    p.send(modern(4, "tools/call", { name: "list_links", arguments: [1] }));
    for (const id of [1, 2, 3]) {
      const a = await p.answer(id);
      expect((a.result as Json).isError).toBe(true);
      expect((textJson(a).error as Json).code).toBe("invalid_arguments");
    }
    expect(((await p.answer(4)).error as Json).code).toBe(-32602);
    await p.end();
    expect(api.requests).toEqual([]);
  });

  it("sends a list request to /api/v1 with the token, and at most 20 links for a search", async () => {
    const p = run();
    p.send(call(1, "list_links", { q: "spring", limit: 50 }));
    p.send(call(2, "list_links", { limit: 50, tag: "news" }));
    await p.answer(1);
    await p.answer(2);
    await p.end();
    const urls = api.requests.map((r) => r.url).sort();
    expect(urls).toEqual(
      ["/api/v1/links?q=spring&limit=20", "/api/v1/links?tag=news&limit=50"].sort(),
    );
    for (const r of api.requests) {
      expect(r.method).toBe("GET");
      expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });
});

describe("the settings", () => {
  async function refused(env: Record<string, string>, code: string) {
    const p = start(env);
    p.send(modern(1, "tools/list"));
    p.send(call(2, "list_links"));
    const exit = await p.end();
    expect(exit).toBe(1);
    expect(p.stdout().length).toBe(0);
    expect(p.stderr()).toMatch(new RegExp(`^clck-mcp: ${code}: [^\\n]+\\n$`));
    expect(p.stderr()).not.toContain(TOKEN);
    expect(api.requests).toEqual([]);
  }

  it("refuses CLCK_URL with http and a public host, a path, a query, or user info", async () => {
    for (const url of [
      "http://links.example.com",
      "https://links.example.com/api",
      "https://links.example.com/?a=1",
      "https://user:pass@links.example.com",
      "https://user@links.example.com",
      "ftp://links.example.com",
      "links.example.com",
    ]) {
      await refused(setup.env(url), "E_URL");
    }
    const env = setup.env("");
    await refused(env, "E_URL_MISSING");
  });

  it("refuses to start with NODE_TLS_REJECT_UNAUTHORIZED=0", async () => {
    await refused(setup.env(api.origin, { NODE_TLS_REJECT_UNAUTHORIZED: "0" }), "E_TLS");
  });

  it("refuses a token file that others can read, a symbolic link, and both token variables", async () => {
    for (const mode of [0o644, 0o640, 0o604, 0o620]) {
      chmodSync(setup.tokenFile, mode);
      await refused(setup.env(api.origin), "E_TOKEN_FILE_MODE");
    }
    chmodSync(setup.tokenFile, 0o600);
    const link = join(setup.home, "secret", "link");
    symlinkSync(setup.tokenFile, link);
    await refused(setup.env(api.origin, { CLCK_API_TOKEN_FILE: link }), "E_TOKEN_FILE_LINK");
    await refused(setup.env(api.origin, { CLCK_API_TOKEN: TOKEN }), "E_TOKEN_BOTH");
    await refused(
      setup.env(api.origin, { CLCK_API_TOKEN_FILE: "secret/token" }),
      "E_TOKEN_FILE_PATH",
    );
    await refused(
      setup.env(api.origin, { CLCK_API_TOKEN_FILE: join(setup.home, "missing") }),
      "E_TOKEN_FILE_OPEN",
    );
    writeFileSync(setup.tokenFile, "not a token\n", { mode: 0o600 });
    await refused(setup.env(api.origin), "E_TOKEN_FORM");
  });

  it("refuses a switch or a limit that is not valid", async () => {
    await refused(setup.env(api.origin, { CLCK_MCP_WRITE: "yes" }), "E_SWITCH");
    await refused(setup.env(api.origin, { CLCK_MCP_CALLS_PER_MINUTE: "61" }), "E_LIMIT");
    await refused(setup.env(api.origin, { CLCK_MCP_CALLS_PER_DAY: "0" }), "E_LIMIT");
    await refused(setup.env(api.origin, { CLCK_MCP_CALLS_PER_DAY: "5001" }), "E_LIMIT");
    await refused(setup.env(api.origin, { CLCK_MCP_STATE_DIR: "relative" }), "E_STATE_DIR");
  });

  it("works with a token file of mode 600, and with CLCK_API_TOKEN alone", async () => {
    const p = run();
    p.send(call(1, "list_links"));
    expect(textJson(await p.answer(1))).toEqual(LINKS);
    expect(await p.end()).toBe(0);
    const env = setup.env(api.origin, { CLCK_API_TOKEN: TOKEN });
    delete env.CLCK_API_TOKEN_FILE;
    const q = start(env);
    q.send(call(1, "list_links"));
    expect(textJson(await q.answer(1))).toEqual(LINKS);
    expect(await q.end()).toBe(0);
    expect(api.requests.map((r) => r.headers.authorization)).toEqual([
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`,
    ]);
    assertNoToken(Buffer.concat([p.stdout(), q.stdout()]), p.stderr() + q.stderr());
  });
});

describe("the request to the API", () => {
  it("does not follow a redirect: it is a tool error", async () => {
    const target = await fakeApi(() => ({ status: 200, body: LINKS }));
    api.reply(() => ({ status: 302, headers: { Location: `${target.origin}/api/v1/links` } }));
    const p = run();
    p.send(call(1, "list_links"));
    const a = await p.answer(1);
    await p.end();
    expect((a.result as Json).isError).toBe(true);
    expect((textJson(a).error as Json).code).toBe("redirect");
    expect(api.requests).toHaveLength(1);
    expect(target.requests).toEqual([]);
    await target.close();
  });

  it("gives the status and the code of an API error, without the token when the API repeats it", async () => {
    api.reply((req) => ({
      status: 403,
      body: {
        error: {
          code: "wrong_domain",
          message: `Your header was ${String(req.headers.authorization)} and ${TOKEN}.`,
        },
      },
    }));
    const p = run();
    p.send(call(1, "get_link", { id: 4 }));
    const a = await p.answer(1);
    await p.end();
    expect((a.result as Json).isError).toBe(true);
    const error = textJson(a).error as Json;
    expect(error).toMatchObject({ status: 403, code: "wrong_domain" });
    expect(error.message).toBe("Your header was Bearer [redacted] and [redacted].");
    assertNoToken(p.stdout(), p.stderr());
  });

  it("ends a request after its time limit, and when the tool call is cancelled", async () => {
    api.reply(() => ({ status: 200, body: LINKS, delayMs: 3_000 }));
    const client = createRestClient({ origin: api.origin, token: TOKEN, timeoutMs: 200 });
    const never = new AbortController().signal;
    await expect(client.request({ method: "GET", path: "/links" }, never)).rejects.toMatchObject({
      code: "timeout",
    });
    const cancel = new AbortController();
    const pending = client.request({ method: "GET", path: "/links" }, cancel.signal);
    await api.seen(2);
    cancel.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
    await expect.poll(() => api.requests.every((r) => r.aborted)).toBe(true);
    // Only GET, POST, and PATCH, and only paths that a tool makes.
    for (const req of [
      { method: "DELETE", path: "/links/1" },
      { method: "GET", path: "//other.example/x" },
      { method: "GET", path: "/../../admin" },
    ]) {
      await expect(client.request(req as never, never)).rejects.toThrow(/not one of a tool/);
    }
    expect(api.requests).toHaveLength(2);
  });

  it("gives an answer over 1 MB, an answer that is not JSON, and an HTML error as tool errors", async () => {
    api.reply((req) =>
      req.url.includes("/links/1")
        ? { status: 200, text: "x".repeat(1024 * 1024 + 10) }
        : req.url.includes("/links/2")
          ? { status: 200, text: "<html>" }
          : { status: 502, text: "<html>bad gateway</html>" },
    );
    const p = run();
    p.send(call(1, "get_link", { id: 1 }));
    p.send(call(2, "get_link", { id: 2 }));
    p.send(call(3, "get_link", { id: 3 }));
    const codes = [];
    for (const id of [1, 2, 3]) codes.push((textJson(await p.answer(id)).error as Json).code);
    await p.end();
    expect(codes).toEqual(["too_large", "not_json", "http_error"]);
  });
});

describe("the call limit and its state file", () => {
  const stateFiles = () => readdirSync(setup.stateDir).filter((f) => f.endsWith(".json"));

  it("refuses the 11th call of a minute and sends no request for it", async () => {
    const p = run();
    for (let i = 1; i <= 11; i++) p.send(call(i, "list_links"));
    const results = [];
    for (let i = 1; i <= 11; i++) results.push(await p.answer(i));
    await p.end();
    expect(results.filter((r) => (r.result as Json).isError)).toHaveLength(1);
    const refused = results.find((r) => (r.result as Json).isError) as Json;
    expect(textJson(refused).error).toMatchObject({
      code: "call_limit",
      retry_after_seconds: expect.any(Number),
    });
    expect(api.requests).toHaveLength(10);
  });

  it("keeps the count in a state file of mode 600 in a folder of mode 700, without the token or the URL", async () => {
    const p = run();
    p.send(call(1, "list_links"));
    await p.answer(1);
    await p.end();
    expect(statSync(setup.stateDir).mode & 0o777).toBe(0o700);
    const files = readdirSync(setup.stateDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{16}\.json$/);
    const file = join(setup.stateDir, files[0] as string);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, "utf8");
    expect(parseCallCount(JSON.parse(text))).toMatchObject({ count: 1 });
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain(api.origin);
    expect(text).not.toContain(TOKEN);
    assertNoToken(p.stdout(), p.stderr());
  });

  it("a new process sees the count of the old one", async () => {
    const env = { CLCK_MCP_CALLS_PER_DAY: "3" };
    const p = run(env);
    p.send(call(1, "list_links"));
    p.send(call(2, "list_links"));
    await p.answer(2);
    await p.end();
    const q = run(env);
    q.send(call(1, "list_links"));
    q.send(call(2, "list_links"));
    expect((await q.answer(1)).result).not.toHaveProperty("isError");
    expect(textJson(await q.answer(2)).error).toMatchObject({ code: "call_limit" });
    await q.end();
    expect(api.requests).toHaveLength(3);
  });

  it("two processes at the same time count to the same number", async () => {
    const env = { CLCK_MCP_CALLS_PER_MINUTE: "60" };
    const procs = [run(env), run(env)];
    for (const p of procs) for (let i = 1; i <= 8; i++) p.send(call(i, "list_links"));
    for (const p of procs) for (let i = 1; i <= 8; i++) await p.answer(i);
    await Promise.all(procs.map((p) => p.end()));
    const [file] = stateFiles();
    const count = parseCallCount(
      JSON.parse(readFileSync(join(setup.stateDir, file as string), "utf8")),
    );
    expect(count?.count).toBe(16);
    expect(api.requests).toHaveLength(16);
  });

  it("runs no call when the state folder cannot be used, and says why", async () => {
    // A file where the folder should be.
    writeFileSync(setup.stateDir, "not a folder");
    const p = run();
    p.send(call(1, "list_links"));
    const a = await p.answer(1);
    await p.end();
    expect((a.result as Json).isError).toBe(true);
    expect(textJson(a).error).toMatchObject({ code: "state_error" });
    expect(api.requests).toEqual([]);
  });

  it("runs no call when the state folder can be used by others", async () => {
    const p = run();
    p.send(call(1, "list_links"));
    await p.answer(1);
    await p.end();
    chmodSync(setup.stateDir, 0o755);
    const q = run();
    q.send(call(1, "list_links"));
    const a = await q.answer(1);
    await q.end();
    expect(textJson(a).error).toMatchObject({ code: "state_error" });
    expect(api.requests).toHaveLength(1);
  });

  it("runs no call when the state file is broken", async () => {
    const p = run();
    p.send(call(1, "list_links"));
    await p.answer(1);
    await p.end();
    const [file] = stateFiles();
    writeFileSync(join(setup.stateDir, file as string), '{"v":1,"day":"x"}');
    const q = run();
    q.send(call(1, "list_links"));
    expect(textJson(await q.answer(1)).error).toMatchObject({ code: "state_error" });
    await q.end();
    expect(api.requests).toHaveLength(1);
  });
});

describe("what the script writes", () => {
  it("writes only JSON lines to stdout, and the token in no byte of stdout, stderr, or the state file", async () => {
    api.reply(() => ({ status: 401, body: { error: { code: "bad", message: TOKEN } } }));
    const p = run({ CLCK_MCP_WRITE: "on", CLCK_MCP_UPDATE: "on" });
    p.send(modern(1, "server/discover"));
    p.send(call(2, "list_links"));
    p.send(call(3, "create_link", { destination: "https://example.com/" }));
    p.raw("broken\n");
    await p.answer(3);
    await p.end();
    expect(lines(p.stdout()).length).toBe(4);
    assertNoToken(p.stdout(), p.stderr());
  });
});

describe("the parts of shared/mcp", () => {
  it("the line reader reads lines in pieces, a last line without a newline, and drops a long line", () => {
    const events: LineEvent[] = [];
    const reader = createLineReader((e) => events.push(e), 10);
    const enc = new TextEncoder();
    reader.push(enc.encode('{"a"'));
    reader.push(enc.encode(":1}\n0123456789ABC"));
    reader.push(enc.encode("DEF\n[2]"));
    reader.end();
    expect(events.map((e) => (e.ok ? e.value : (e.error.error as Json).code))).toEqual([
      { a: 1 },
      -32700,
      [2],
    ]);
  });

  it("the call count refuses past the minute and the day, and starts again on a new UTC day", () => {
    const limits = { perMinute: 2, perDay: 3 };
    const t = Date.parse("2026-12-02T12:00:00Z");
    let c = null;
    for (const at of [t, t + 1000]) {
      const r = takeCall(c, at, limits);
      if (!r.ok) throw new Error("refused");
      c = r.count;
    }
    // The minute: the next call can run when the first one is a minute old.
    const minute = takeCall(c, t + 2000, limits);
    expect(minute).toMatchObject({ ok: false, retryAfterSeconds: 58 });
    expect(!minute.ok && minute.message).toMatch(/2 calls a minute/);
    const third = takeCall(c, t + 61_000, limits);
    if (!third.ok) throw new Error("refused");
    expect(third.count).toMatchObject({ day: "2026-12-02", count: 3 });
    // The day is used (3 calls): refused until 00:00 UTC, also with a free minute.
    const day = takeCall(third.count, t + 3 * 60_000, limits);
    expect(day).toMatchObject({
      ok: false,
      code: "call_limit",
      retryAfterSeconds: 12 * 3600 - 180,
    });
    expect(!day.ok && day.message).toMatch(/3 calls a day \(UTC\)/);
    // The next UTC day starts at 0.
    const tomorrow = takeCall(third.count, Date.parse("2026-12-03T00:00:30Z"), limits);
    expect(tomorrow).toMatchObject({ ok: true, count: { day: "2026-12-03", count: 1 } });
    // A time in the future (a clock that went back) stays in the minute.
    const back = takeCall(
      { v: 1, day: "2026-12-02", count: 1, recent: [t + 30_000, t + 40_000] },
      t,
      limits,
    );
    expect(back).toMatchObject({ ok: false });
    expect(DEFAULT_LIMITS).toEqual({ perMinute: 10, perDay: 200 });
  });

  it("the checker knows its keywords and reports the place of a problem", () => {
    expect(() => assertKnownKeywords({ type: "object", oneOf: [] })).toThrow(/oneOf/);
    expect(() => assertKnownKeywords({ type: "string", format: "email" })).toThrow(/email/);
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "integer", minimum: 1 },
        day: { type: "string", format: "date" },
        tags: { type: "array", maxItems: 2, items: { type: "string", maxLength: 3 } },
      },
    };
    expect(checkValue(schema, { id: 1, day: "2026-02-28", tags: ["a"] })).toBeNull();
    expect(checkValue(schema, {})).toBe("arguments.id is required.");
    expect(checkValue(schema, { id: 1.5 })).toBe("arguments.id must be integer.");
    expect(checkValue(schema, { id: 1, day: "2026-02-30" })).toMatch(
      /^arguments.day must be a day/,
    );
    expect(checkValue(schema, { id: 1, tags: ["abcd"] })).toBe(
      "arguments.tags[0] can have at most 3 characters.",
    );
    expect(checkValue(schema, { id: 1, "bad key\u202e": 1 })).toBe(
      "arguments has a field that this tool does not take: bad?key?.",
    );
  });
});
