import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, CallLimiter } from "../../shared/mcp/api";
import { checkValue } from "../../shared/mcp/check";
import { createToolHost, type ToolHost, type ToolResult } from "../../shared/mcp/tools";
import { handleRequest } from "../../src/app";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import type { AppEnv } from "../../src/env";
import { outboundRuntime } from "../../src/outbound/fetch";
import { answerFor, type Listed, MALWARE, prefixesOf } from "../fixtures/safe-browsing";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { fakeServices } from "./helpers/fake-services";
import { seedChannels, seedTemplate } from "./helpers/groups";

/**
 * The tools of the MCP script (shared/mcp/tools.ts) against the real Worker of the tests, with
 * real tokens (docs/plan-phase-5.md, Task 11). The REST client here sends each request to the
 * Worker in the test runtime, in place of `fetch` to the network. This also shows that the
 * tools run in the Worker's runtime, for a hosted endpoint later.
 */

const A = "https://a.example.net";
const B = "https://b.example.net";
const KEY = "AIzaTest-key_0123456789abcdefghijklmnopq";
const EVIL = "https://evil.example/landing";
const LIST: Listed[] = [{ expression: "evil.example/", threat: MALWARE }];

let aId: number;
let bId: number;

const open: CallLimiter = { take: async () => ({ ok: true }) };

/** A REST client of the tools that sends each request to the Worker of the tests. */
function workerClient(origin: string, token: string, vars: Partial<AppEnv> = {}): ApiClient {
  return {
    async request(req, signal) {
      const url = new URL(`${origin}/api/v1${req.path}`);
      for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (req.body !== undefined) headers["Content-Type"] = "application/json";
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(url, {
          method: req.method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          redirect: "manual",
          signal,
        }),
        { ...env, ...vars } as AppEnv,
        ctx,
      );
      const text = await res.text();
      await waitOnExecutionContext(ctx);
      return { status: res.status, body: text ? JSON.parse(text) : null };
    },
  };
}

function host(origin: string, token: string, vars: Partial<AppEnv> = {}): ToolHost {
  return createToolHost({
    api: workerClient(origin, token, vars),
    limiter: open,
    switches: { write: true, update: true },
    secrets: [token],
  });
}

async function token(domainId: number, scopes: Scope[]): Promise<string> {
  return (
    await createApiToken(env.DB, domainId, {
      name: "mcp",
      scopes,
      expiresAt: null,
      createdBy: null,
    })
  ).token;
}

const never = () => new AbortController().signal;

function run(h: ToolHost, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return h.call(name, args, never());
}

/** The `error` of a result with isError. */
function errorOf(r: ToolResult): Record<string, unknown> {
  expect(r.isError).toBe(true);
  return (JSON.parse(r.content[0]?.text ?? "{}") as { error: Record<string, unknown> }).error;
}

/** The structured content of a result that worked, checked against the tool's outputSchema. */
function data(h: ToolHost, name: string, r: ToolResult): Record<string, unknown> {
  expect(r.isError, r.content[0]?.text).toBeUndefined();
  const schema = h.tools.find((t) => t.name === name)?.outputSchema;
  if (!schema || !r.structuredContent) throw new Error(`no output for ${name}`);
  expect(checkValue(schema, r.structuredContent, name)).toBeNull();
  expect(JSON.parse(r.content[0]?.text ?? "null")).toEqual(r.structuredContent);
  return r.structuredContent;
}

async function linkCount(domainId: number): Promise<number> {
  return (
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?")
      .bind(domainId)
      .first<number>("n")) ?? 0
  );
}

beforeEach(async () => {
  await resetDb();
  aId = await seedDomain({ hostname: "a.example.net" });
  bId = await seedDomain({ hostname: "b.example.net" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the MCP tools against the Worker", () => {
  it("a token of another domain gets 403 through a read tool and a write tool (section 17)", async () => {
    const tokA = await token(aId, ["links:read", "links:write", "stats:read"]);
    const onB = host(B, tokA);
    for (const [name, args] of [
      ["list_links", {}],
      ["get_domain_stats", {}],
      ["create_link", { destination: "https://example.com/" }],
    ] as const) {
      expect(errorOf(await run(onB, name, args))).toMatchObject({ status: 403 });
    }
    expect(await linkCount(bId)).toBe(0);
    // The same token on its own domain works.
    const onA = host(A, tokA);
    data(onA, "list_links", await run(onA, "list_links"));
  });

  it("a token without the scope gets 403, and the result has isError", async () => {
    const readOnly = host(A, await token(aId, ["links:read"]));
    expect(
      errorOf(await run(readOnly, "create_link", { destination: "https://example.com/" })),
    ).toMatchObject({ status: 403 });
    expect(errorOf(await run(readOnly, "get_domain_stats"))).toMatchObject({ status: 403 });
    const id = await seedLink(aId, "spring", "https://example.com/spring");
    expect(errorOf(await run(readOnly, "update_link", { id, title: "x" }))).toMatchObject({
      status: 403,
    });
    expect(await linkCount(aId)).toBe(1);
  });

  it("every tool works on its own domain, and its result fits its output schema", async () => {
    const h = host(A, await token(aId, ["links:read", "links:write", "stats:read"]));
    await seedChannels(aId, [{ key: "bsky", source: "bluesky", medium: "social", suffix: "b" }]);
    const template = await seedTemplate(aId, "Launch", { campaign: "launch", source: "news" });

    const templates = data(h, "list_utm_templates", await run(h, "list_utm_templates"));
    expect(templates).toMatchObject({
      templates: [{ id: template, name: "Launch" }],
      channels: [{ key: "bsky", source: "bluesky" }],
    });

    const made = data(
      h,
      "create_link",
      await run(h, "create_link", {
        destination: "https://example.com/spring",
        slug: "spring",
        title: "Spring",
        tags: ["news"],
        template,
        channels: ["bsky"],
        note: "private",
        utm: { extra: { ref: "mcp" } },
      }),
    );
    const links = made.links as { id: number; slug: string; created: boolean }[];
    expect(links.map((l) => [l.slug, l.created])).toEqual([
      ["spring", true],
      ["spring-b", true],
    ]);
    const id = links[0]?.id as number;

    const one = data(h, "get_link", await run(h, "get_link", { id }));
    expect(one.link).toMatchObject({ id, slug: "spring", title: "Spring", tags: ["news"] });

    const page = data(h, "list_links", await run(h, "list_links", { q: "spring" }));
    expect((page.links as unknown[]).length).toBe(2);
    expect(page.next_cursor).toBeNull();

    data(
      h,
      "get_link_stats",
      await run(h, "get_link_stats", { id, from: "2026-11-01", to: "2026-11-30" }),
    );
    data(h, "get_domain_stats", await run(h, "get_domain_stats"));

    const changed = data(
      h,
      "update_link",
      await run(h, "update_link", { id, title: "Summer", note: null, tags: ["a", "b"] }),
    );
    expect(changed.link).toMatchObject({ title: "Summer", note: null, tags: ["a", "b"] });
    const row = await env.DB.prepare("SELECT destination, title, note FROM links WHERE id = ?")
      .bind(id)
      .first();
    expect(row).toEqual({ destination: "https://example.com/spring", title: "Summer", note: null });
  });

  it("re-posting the same external_key returns the same link (section 17)", async () => {
    const h = host(A, await token(aId, ["links:read", "links:write"]));
    const args = { destination: "https://example.com/post", external_key: "mcp:1" };
    const first = data(h, "create_link", await run(h, "create_link", args));
    const again = data(h, "create_link", await run(h, "create_link", args));
    const [a] = first.links as { id: number; created: boolean }[];
    const [b] = again.links as { id: number; created: boolean }[];
    expect(a?.created).toBe(true);
    expect(b).toMatchObject({ id: a?.id, created: false });
    expect(await linkCount(aId)).toBe(1);
  });

  it("create_link keeps the server's Safe Browsing check: a flagged destination is an error, and no link is made", async () => {
    const fake = fakeServices(async (call) => {
      const body = await answerFor(prefixesOf(call.url), LIST);
      return new Response(body, { headers: { "Content-Type": "application/x-protobuf" } });
    });
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
    const h = host(A, await token(aId, ["links:write"]), { SAFE_BROWSING_API_KEY: KEY });
    const r = await run(h, "create_link", { destination: EVIL, slug: "evil" });
    expect(errorOf(r)).toMatchObject({
      status: 422,
      code: "unsafe_destination",
      field: "destination",
      threat: "MALWARE",
    });
    expect(r.structuredContent).toBeUndefined();
    expect(await linkCount(aId)).toBe(0);
    expect(fake.calls.length).toBeGreaterThan(0);
  });

  it("update_link changes only the title, the note, and the tags", async () => {
    const tok = await token(aId, ["links:read", "links:write"]);
    const h = host(A, tok);
    const id = await seedLink(aId, "keep", "https://example.com/keep");
    for (const field of ["destination", "slug", "expires_at", "max_clicks", "password"]) {
      expect(
        errorOf(await run(h, "update_link", { id, [field]: "https://evil.example/" })),
      ).toMatchObject({ code: "invalid_arguments" });
    }
    const row = await env.DB.prepare("SELECT destination, slug, title FROM links WHERE id = ?")
      .bind(id)
      .first();
    expect(row).toEqual({ destination: "https://example.com/keep", slug: "keep", title: null });
  });
});
