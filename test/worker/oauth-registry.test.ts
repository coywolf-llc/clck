import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf } from "../../shared/day";
import { createSession } from "../../src/auth/sessions";
import { GRANT_DELETE_ROWS } from "../../src/db/oauth-grants";
import type { AppEnv } from "../../src/env";
import { documentHash } from "../../src/oauth/document";
import { oauthHash } from "../../src/oauth/tokens";
import { CLIENT_DOCUMENT_USER_AGENT, outboundRuntime } from "../../src/outbound/fetch";
import { WORKERS_CLIENT_IP } from "../../src/webhooks/deliver";
import { resetDb, seedDomain } from "./helpers/db";
import { seedGrant } from "./helpers/oauth";
import { api, type Owner, setupOwner } from "./helpers/request";

/**
 * The app registry and the switches (docs/plan-phase-6.md, Task 4): the owner's routes for
 * registered apps, document apps, and the switches, the kind `client_document` of the outbound
 * sender, and the counted steps that end the grants of a removed app or redirect URI.
 */

let owner: Owner;
let primaryId: number;
let twoId: number;

const DOC_URL = "https://client.example.com/oauth/client.json";

interface AppView {
  id: number;
  clientId: string;
  kind: string;
  name: string;
  redirectUris: string[];
  redirectHosts: string[];
  confidential: boolean;
  members: boolean;
  disabled: boolean;
  grants: number;
}

async function register(
  body: Record<string, unknown> = {},
  cookie = owner.cookie,
): Promise<Response> {
  return api("/oauth/apps", {
    body: {
      name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      confidential: true,
      ...body,
    },
    cookie,
  });
}

async function registered(body: Record<string, unknown> = {}) {
  const res = await register(body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as { app: AppView; secret: string | null };
}

/** Every value of every row of every table, as one text. */
async function everyValue(): Promise<string> {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const out: unknown[] = [];
  for (const { name } of tables.results) {
    out.push((await env.DB.prepare(`SELECT * FROM ${name}`).all()).results);
  }
  return JSON.stringify(out);
}

const events = async (type: string) =>
  (
    await env.DB.prepare("SELECT user_id, target FROM auth_events WHERE type = ? ORDER BY id")
      .bind(type)
      .all<{ user_id: number | null; target: string | null }>()
  ).results;

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<number>("n")) ?? 0;

async function staleCookie(): Promise<string> {
  const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
  return old.setCookie.split(";")[0] as string;
}

/** The fake answers of other hosts, and every request that was sent. */
function fakeHost(answer: (url: string) => Response | "timeout") {
  const sent: { url: string; init: RequestInit }[] = [];
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(async (url, init) => {
    sent.push({ url, init });
    const a = answer(url);
    if (a === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    return a;
  });
  return sent;
}

function documentBytes(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    client_id: DOC_URL,
    client_name: "Example Client",
    redirect_uris: ["https://client.example.com/callback", "http://localhost/callback"],
    token_endpoint_auth_method: "none",
    ...over,
  });
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("registered apps", () => {
  it("makes an app with members off, and shows its secret in one answer only", async () => {
    const made = await registered();
    expect(made.app).toMatchObject({
      kind: "registered",
      name: "Claude",
      confidential: true,
      members: false,
      disabled: false,
      grants: 0,
      redirectHosts: ["claude.ai"],
    });
    expect(made.app.clientId).toMatch(/^clck_app_[A-Za-z0-9]{22}$/);
    expect(made.secret).toMatch(/^clck_cs_[A-Za-z0-9]{40}$/);
    const secret = made.secret as string;
    // D1 has no byte of the secret: only its hash.
    const stored = await everyValue();
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(secret.slice("clck_cs_".length));
    expect(stored).toContain(await oauthHash("client_secret", secret));
    // The list has neither the secret nor its hash.
    const list = await (await api("/oauth/apps", { cookie: owner.cookie })).text();
    expect(list).not.toContain(secret.slice(8));
    expect(list).not.toContain(await oauthHash("client_secret", secret));
    expect(list).not.toContain("secret_hash");
    expect(await events("oauth_app_registered")).toEqual([
      { user_id: owner.userId, target: "Claude" },
    ]);
    // A public app has no secret.
    const open = await registered({ confidential: false, name: "Public" });
    expect([open.app.confidential, open.secret]).toEqual([false, null]);
  });

  it("makes a new secret that replaces the old one at once, in one answer", async () => {
    const made = await registered();
    const res = await api(`/oauth/apps/${made.app.id}/secret`, { body: {}, cookie: owner.cookie });
    expect(res.status).toBe(200);
    const { secret } = (await res.json()) as { secret: string };
    expect(secret).not.toBe(made.secret);
    const hash = await env.DB.prepare("SELECT secret_hash FROM oauth_clients WHERE id = ?")
      .bind(made.app.id)
      .first<string>("secret_hash");
    expect(hash).toBe(await oauthHash("client_secret", secret));
    expect(await everyValue()).not.toContain(secret);
    expect(await events("oauth_app_secret_made")).toHaveLength(1);
    // A public app gets none, and a field in the body is refused.
    const open = await registered({ confidential: false, name: "Public" });
    expect(
      (await api(`/oauth/apps/${open.app.id}/secret`, { body: {}, cookie: owner.cookie })).status,
    ).toBe(409);
    const field = await api(`/oauth/apps/${made.app.id}/secret`, {
      body: { secret: "mine" },
      cookie: owner.cookie,
    });
    expect(field.status).toBe(400);
    expect(await field.json()).toMatchObject({ error: { code: "unknown_field" } });
  });

  it("checks the name and the redirect URIs, and refuses an unknown field", async () => {
    const bad: [Record<string, unknown>, string][] = [
      [{ name: "" }, "invalid_name"],
      [{ name: "Claude‮" }, "invalid_name"],
      [{ redirect_uris: [] }, "invalid_redirect_uris"],
      [{ redirect_uris: ["http://app.example.com/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["https://app.example.com/cb#x"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["myapp://cb"] }, "invalid_redirect_uri"],
      [
        { redirect_uris: ["https://a.example.com/1", "https://a.example.com/1"] },
        "invalid_redirect_uris",
      ],
      [
        { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example.com/${i}`) },
        "invalid_redirect_uris",
      ],
      [{ confidential: "yes" }, "invalid_request"],
      [{ extra: 1 }, "unknown_field"],
    ];
    for (const [body, code] of bad) {
      const res = await register(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json(), JSON.stringify(body)).toMatchObject({ error: { code } });
    }
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients")).toBe(0);
    // The loopback forms are allowed.
    const loop = await registered({
      name: "CLI",
      confidential: false,
      redirect_uris: ["http://127.0.0.1/callback", "http://[::1]/callback", "http://localhost/cb"],
    });
    expect(loop.app.redirectHosts).toEqual(["127.0.0.1", "[::1]", "localhost"]);
  });

  it("refuses the 51st app", async () => {
    const now = Date.now();
    for (let i = 0; i < 50; i++) {
      await env.DB.prepare(
        `INSERT INTO oauth_clients (client_id, kind, name, redirect_uris, created_at, updated_at)
         VALUES (?, 'registered', ?, '["https://a.example.com/cb"]', ?, ?)`,
      )
        .bind(`clck_app_${String(i).padStart(22, "A")}`, `App ${i}`, now, now)
        .run();
    }
    const res = await register();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "too_many_apps" } });
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients")).toBe(50);
  });

  it("refuses every change without a fresh session", async () => {
    const made = await registered();
    const stale = await staleCookie();
    const changes: [string, string, unknown][] = [
      [
        "POST",
        "/oauth/apps",
        { name: "X", redirect_uris: ["https://a.example.com/x"], confidential: true },
      ],
      ["PATCH", `/oauth/apps/${made.app.id}`, { members: true }],
      ["POST", `/oauth/apps/${made.app.id}/secret`, {}],
      ["DELETE", `/oauth/apps/${made.app.id}`, { confirm: "Claude" }],
      ["POST", "/oauth/apps/document/read", { url: DOC_URL }],
      [
        "POST",
        "/oauth/apps/document",
        { url: DOC_URL, hash: "0".repeat(64), confirm: "client.example.com" },
      ],
      ["PUT", "/oauth/settings", { key: "oauth", on: true }],
    ];
    const sent = fakeHost(() => new Response(documentBytes()));
    for (const [method, path, body] of changes) {
      const res = await api(path, { method, body, cookie: stale });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: "reauth_required" } });
    }
    expect(sent).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM settings WHERE key = 'oauth'")).toBe(0);
    // The reads work with an old session.
    expect((await api("/oauth/apps", { cookie: stale })).status).toBe(200);
    expect((await api("/oauth/settings", { cookie: stale })).status).toBe(200);
  });

  it("changes the name and members, disables and enables, with their audit rows", async () => {
    const made = await registered();
    const patch = (body: unknown) =>
      api(`/oauth/apps/${made.app.id}`, { method: "PATCH", body, cookie: owner.cookie });
    const one = await patch({ name: "Claude 2", members: true });
    expect(one.status).toBe(200);
    expect(((await one.json()) as { app: AppView }).app).toMatchObject({
      name: "Claude 2",
      members: true,
    });
    expect((await patch({ disabled: true })).status).toBe(200);
    expect((await patch({ disabled: false })).status).toBe(200);
    expect((await events("oauth_app_changed")).map((e) => e.target)).toEqual(["Claude"]);
    expect(await events("oauth_app_disabled")).toHaveLength(1);
    expect(await events("oauth_app_enabled")).toHaveLength(1);
    // redirect_uris needs the state of the app when the change is done.
    const missing = await patch({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    expect(missing.status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ secret_hash: "x" })).status).toBe(400);
    expect(
      (
        await api("/oauth/apps/999", {
          method: "PATCH",
          body: { members: true },
          cookie: owner.cookie,
        })
      ).status,
    ).toBe(404);
  });
});

describe("the removal of an app", () => {
  it("refuses a missing, wrong, or empty name, and changes nothing", async () => {
    const made = await registered();
    await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: made.app.id,
      name: "g",
    });
    for (const body of [
      {},
      { confirm: "claude" },
      { confirm: "" },
      { confirm: "   " },
      { confirm: 1 },
    ]) {
      const res = await api(`/oauth/apps/${made.app.id}`, {
        method: "DELETE",
        body,
        cookie: owner.cookie,
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients WHERE disabled_at IS NULL")).toBe(
      1,
    );
    expect(await events("oauth_app_removed")).toEqual([]);
  });

  it("ends 150 grants on two domains in counted steps, then removes the app", async () => {
    const made = await registered();
    const other = await registered({ name: "Other" });
    for (let i = 0; i < 150; i++) {
      await seedGrant({
        domainId: i < 120 ? primaryId : twoId,
        userId: owner.userId,
        clientId: made.app.id,
        name: `g${i}`,
      });
    }
    await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: other.app.id,
      name: "keep",
    });
    const remove = () =>
      api(`/oauth/apps/${made.app.id}`, {
        method: "DELETE",
        body: { confirm: "Claude" },
        cookie: owner.cookie,
      });
    const first = await remove();
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ done: false, grantsLeft: 50 });
    // The audit row is there, and the app is disabled: no token of it works between the steps.
    expect(await events("oauth_app_removed")).toEqual([
      { user_id: owner.userId, target: "Claude" },
    ]);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM oauth_clients WHERE id = ? AND disabled_at IS NOT NULL",
        made.app.id,
      ),
    ).toBe(1);
    expect(
      await count("SELECT COUNT(*) AS n FROM oauth_grants WHERE client_id = ?", made.app.id),
    ).toBe(50);
    const day = dayOf(Date.now());
    expect(
      await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(day)
        .first("api_rows"),
    ).toBe(100 * GRANT_DELETE_ROWS);
    const second = await remove();
    expect(second.status).toBe(202);
    expect(await second.json()).toEqual({ done: false, grantsLeft: 30 });
    const third = await remove();
    expect(third.status).toBe(204);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients WHERE id = ?", made.app.id)).toBe(
      0,
    );
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(1);
    expect(
      await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(day)
        .first("api_rows"),
    ).toBe(150 * GRANT_DELETE_ROWS);
    expect((await events("oauth_grants_ended")).map((e) => e.target)).toEqual([
      "Claude on links.example.com",
      "Claude on links.example.com",
      "Claude on two.example.net",
    ]);
    // Another request finds no app.
    expect((await remove()).status).toBe(404);
  });

  it("answers 429 and changes nothing when the rows do not fit in the budget", async () => {
    const made = await registered();
    for (let i = 0; i < 3; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: owner.userId,
        clientId: made.app.id,
        name: `b${i}`,
      });
    }
    // 90,000 is the budget of the test config: 20 rows left, 24 needed.
    await env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 89980)")
      .bind(dayOf(Date.now()))
      .run();
    const before = await everyValue();
    const res = await api(`/oauth/apps/${made.app.id}`, {
      method: "DELETE",
      body: { confirm: "Claude" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(await everyValue()).toBe(before);
  });

  it("removes an app without grants in one request", async () => {
    const made = await registered();
    const res = await api(`/oauth/apps/${made.app.id}`, {
      method: "DELETE",
      body: { confirm: " Claude " },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients")).toBe(0);
    expect(await events("oauth_app_removed")).toHaveLength(1);
  });
});

describe("the removal of a redirect URI", () => {
  it("ends only the grants of that URI, in counted steps, and then changes the app", async () => {
    const made = await registered({
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "https://app.example.com/cb"],
    });
    for (let i = 0; i < 105; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: owner.userId,
        clientId: made.app.id,
        name: `a${i}`,
      });
    }
    await env.DB.prepare(
      "UPDATE oauth_grants SET redirect_uri = 'https://app.example.com/cb'",
    ).run();
    const kept: number[] = [];
    for (let i = 0; i < 3; i++) {
      kept.push(
        await seedGrant({
          domainId: twoId,
          userId: owner.userId,
          clientId: made.app.id,
          name: `k${i}`,
        }),
      );
    }
    await env.DB.prepare(
      "UPDATE oauth_grants SET redirect_uri = 'https://claude.ai/api/mcp/auth_callback' WHERE domain_id = ?",
    )
      .bind(twoId)
      .run();
    const patch = () =>
      api(`/oauth/apps/${made.app.id}`, {
        method: "PATCH",
        body: { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], disabled: false },
        cookie: owner.cookie,
      });
    const first = await patch();
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ done: false, grantsLeft: 5 });
    // Disabled during the steps; the stored URIs are the old ones until the end.
    const mid = await env.DB.prepare(
      "SELECT disabled_at, redirect_uris FROM oauth_clients WHERE id = ?",
    )
      .bind(made.app.id)
      .first<{ disabled_at: number | null; redirect_uris: string }>();
    expect(mid?.disabled_at).not.toBeNull();
    expect(JSON.parse(mid?.redirect_uris ?? "[]")).toHaveLength(2);
    expect((await patch()).status).toBe(202);
    const done = await patch();
    expect(done.status).toBe(200);
    expect(((await done.json()) as { app: AppView }).app).toMatchObject({
      redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
      disabled: false,
      grants: 3,
    });
    const left = await env.DB.prepare("SELECT id FROM oauth_grants ORDER BY id").all<{
      id: number;
    }>();
    expect(left.results.map((r) => r.id)).toEqual(kept);
    expect(await events("oauth_app_disabled")).toHaveLength(1);
    expect(await events("oauth_app_enabled")).toHaveLength(1);
    expect(await events("oauth_app_changed")).toHaveLength(1);
    expect(await events("oauth_grants_ended")).toHaveLength(2);
  });

  it("matches a loopback grant with any port, and keeps the app off when asked", async () => {
    const made = await registered({
      confidential: false,
      name: "CLI",
      redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    });
    const g1 = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: made.app.id,
      name: "l1",
    });
    const g2 = await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: made.app.id,
      name: "l2",
    });
    await env.DB.prepare(
      "UPDATE oauth_grants SET redirect_uri = 'http://127.0.0.1:53682/callback' WHERE id = ?",
    )
      .bind(g1)
      .run();
    await env.DB.prepare(
      "UPDATE oauth_grants SET redirect_uri = 'http://localhost:9000/callback' WHERE id = ?",
    )
      .bind(g2)
      .run();
    const patch = () =>
      api(`/oauth/apps/${made.app.id}`, {
        method: "PATCH",
        body: { redirect_uris: ["http://localhost/callback"], disabled: true },
        cookie: owner.cookie,
      });
    expect((await patch()).status).toBe(202);
    const done = await patch();
    expect(done.status).toBe(200);
    expect(((await done.json()) as { app: AppView }).app).toMatchObject({
      disabled: true,
      grants: 1,
    });
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants WHERE id = ?", g2)).toBe(1);
  });

  it("answers 429 and changes nothing when the rows do not fit", async () => {
    const made = await registered({
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "https://app.example.com/cb"],
    });
    await seedGrant({
      domainId: primaryId,
      userId: owner.userId,
      clientId: made.app.id,
      name: "x",
    });
    await env.DB.prepare(
      "UPDATE oauth_grants SET redirect_uri = 'https://app.example.com/cb'",
    ).run();
    await env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 89995)")
      .bind(dayOf(Date.now()))
      .run();
    const before = await everyValue();
    const res = await api(`/oauth/apps/${made.app.id}`, {
      method: "PATCH",
      body: { redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], disabled: false },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(429);
    expect(await everyValue()).toBe(before);
  });
});

describe("document apps (Q154, Q155)", () => {
  it("reads a document that the owner typed, with fixed headers, no redirect, and stores nothing", async () => {
    const sent = fakeHost(() => new Response(documentBytes(), { status: 200 }));
    const before = await everyValue();
    const res = await api("/oauth/apps/document/read", {
      body: { url: DOC_URL },
      cookie: owner.cookie,
      headers: { Authorization: "Bearer clck_should_not_pass" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      clientId: DOC_URL,
      host: "client.example.com",
      name: "Example Client",
      redirectHosts: ["client.example.com", "localhost"],
      hash: await documentHash(new TextEncoder().encode(documentBytes())),
      appId: null,
    });
    expect(await everyValue()).toBe(before);
    expect(sent).toHaveLength(1);
    const call = sent[0] as { url: string; init: RequestInit };
    expect(call.url).toBe(DOC_URL);
    expect(call.init.method).toBe("GET");
    expect(call.init.redirect).toBe("manual");
    expect(call.init.body ?? null).toBeNull();
    expect(call.init.headers).toEqual({
      "User-Agent": CLIENT_DOCUMENT_USER_AGENT,
      Accept: "application/json",
      "X-Real-IP": WORKERS_CLIENT_IP,
    });
    // The read needs the URL in the body: no other way to start it.
    for (const body of [{}, { url: 1 }, { url: DOC_URL, extra: 1 }]) {
      expect((await api("/oauth/apps/document/read", { body, cookie: owner.cookie })).status).toBe(
        400,
      );
    }
    expect(sent).toHaveLength(1);
  });

  it("sends no request for a URL with an IP address, a local name, a host of the install, a query, or http", async () => {
    const sent = fakeHost(() => new Response(documentBytes()));
    for (const url of [
      "https://203.0.113.9/c.json",
      "https://[2001:db8::1]/c.json",
      "https://localhost/c.json",
      "https://links.example.com/c.json",
      "https://two.example.net/c.json",
      "https://client.example.com/c.json?x=1",
      "http://client.example.com/c.json",
      "https://client.example.com/",
      "https://client.example.com:8443/c.json",
    ]) {
      const res = await api("/oauth/apps/document/read", { body: { url }, cookie: owner.cookie });
      expect(res.status, url).toBe(400);
      expect(await res.json(), url).toMatchObject({ error: { code: "invalid_url" } });
    }
    expect(sent).toEqual([]);
  });

  it("follows no redirect, and refuses a document that breaks the rules", async () => {
    // Each answer is made inside the request of the route (workerd keeps a Response to the
    // request that made it).
    const cases: [() => Response | "timeout", number, string][] = [
      [
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example.com/c.json" },
          }),
        502,
        "document_unavailable",
      ],
      [() => new Response("x", { status: 404 }), 502, "document_unavailable"],
      [() => "timeout", 502, "document_unavailable"],
      [() => new Response(documentBytes({ client_secret: "s" })), 422, "invalid_document"],
      [
        () => new Response(documentBytes({ client_id: "https://client.example.com/other.json" })),
        422,
        "invalid_document",
      ],
      [() => new Response(documentBytes({ redirect_uris: [] })), 422, "invalid_document"],
      [() => new Response("x".repeat(6000)), 502, "document_unavailable"],
    ];
    for (const [answer, status, code] of cases) {
      vi.restoreAllMocks();
      const sent = fakeHost(answer);
      const res = await api("/oauth/apps/document/read", {
        body: { url: DOC_URL },
        cookie: owner.cookie,
      });
      expect(res.status, `${code} ${await res.clone().text()}`).toBe(status);
      expect(await res.json(), code).toMatchObject({ error: { code } });
      // One request only: a redirect is never followed.
      expect(sent).toHaveLength(1);
    }
  });

  async function readHash(): Promise<string> {
    const res = await api("/oauth/apps/document/read", {
      body: { url: DOC_URL },
      cookie: owner.cookie,
    });
    return ((await res.json()) as { hash: string }).hash;
  }

  it("allows a document app only with the typed host and the same hash, with the audit row first", async () => {
    let doc = documentBytes();
    fakeHost(() => new Response(doc));
    const hash = await readHash();
    const allow = (body: Record<string, unknown>) =>
      api("/oauth/apps/document", { body: { url: DOC_URL, hash, ...body }, cookie: owner.cookie });
    for (const confirm of [undefined, "", "  ", "evil.example.com", "client.example"]) {
      const res = await allow(confirm === undefined ? {} : { confirm });
      expect(res.status, String(confirm)).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    }
    expect(await events("oauth_app_allowed")).toEqual([]);
    // The document changed between the read and the allow: nothing is stored.
    doc = documentBytes({ redirect_uris: ["https://evil.example.com/cb"] });
    const changed = await allow({ confirm: "client.example.com" });
    expect(changed.status).toBe(409);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_clients")).toBe(0);
    // The audit row was written before the read, so the attempt is in the log.
    expect(await events("oauth_app_allowed")).toHaveLength(1);
    doc = documentBytes();
    const res = await allow({ confirm: "Client.Example.com" });
    expect(res.status).toBe(201);
    const app = ((await res.json()) as { app: AppView }).app;
    expect(app).toMatchObject({
      clientId: DOC_URL,
      kind: "document",
      name: "Example Client",
      confidential: false,
      members: false,
      redirectUris: ["https://client.example.com/callback", "http://localhost/callback"],
    });
    expect(
      await env.DB.prepare("SELECT document_hash FROM oauth_clients WHERE id = ?")
        .bind(app.id)
        .first("document_hash"),
    ).toBe(hash);
    expect((await events("oauth_app_allowed")).map((e) => e.target)).toEqual([
      "client.example.com",
      "client.example.com",
    ]);
    // A second allow of the same address: refused.
    expect((await allow({ confirm: "client.example.com" })).status).toBe(409);
    // A document app takes its name and URIs from its document only.
    const patch = await api(`/oauth/apps/${app.id}`, {
      method: "PATCH",
      body: { name: "Mine" },
      cookie: owner.cookie,
    });
    expect(patch.status).toBe(409);
  });

  it("changes the stored redirect URIs on Read again only after the typed host", async () => {
    let doc = documentBytes();
    fakeHost(() => new Response(doc));
    const hash = await readHash();
    const made = await api("/oauth/apps/document", {
      body: { url: DOC_URL, hash, confirm: "client.example.com" },
      cookie: owner.cookie,
    });
    const app = ((await made.json()) as { app: AppView }).app;
    // The app changes its document: the stored copy stays as it is.
    doc = documentBytes({ redirect_uris: ["https://client.example.com/new-callback"] });
    const read = await api("/oauth/apps/document/read", {
      body: { url: DOC_URL },
      cookie: owner.cookie,
    });
    const fresh = (await read.json()) as { hash: string; redirectHosts: string[]; appId: number };
    expect(fresh.appId).toBe(app.id);
    expect(fresh.redirectHosts).toEqual(["client.example.com"]);
    const stored = async () =>
      JSON.parse(
        (await env.DB.prepare("SELECT redirect_uris FROM oauth_clients WHERE id = ?")
          .bind(app.id)
          .first<string>("redirect_uris")) as string,
      );
    expect(await stored()).toEqual(app.redirectUris);
    const again = (body: Record<string, unknown>) =>
      api("/oauth/apps/document", {
        body: { url: DOC_URL, hash: fresh.hash, id: app.id, disabled: false, ...body },
        cookie: owner.cookie,
      });
    for (const confirm of ["", "other.example.com"]) {
      expect((await again({ confirm })).status).toBe(400);
    }
    expect((await again({ confirm: "client.example.com", disabled: undefined })).status).toBe(400);
    expect(await stored()).toEqual(app.redirectUris);
    const ok = await again({ confirm: "client.example.com" });
    expect(ok.status).toBe(200);
    expect(await stored()).toEqual(["https://client.example.com/new-callback"]);
    expect(await events("oauth_app_document_read")).toHaveLength(1);
  });
});

describe("the switches (Q153)", () => {
  it("are off after the update, and each change writes its audit row", async () => {
    const read = async () =>
      (await (await api("/oauth/settings", { cookie: owner.cookie })).json()) as {
        oauth: boolean;
        domains: {
          id: number;
          hostname: string;
          mcp: boolean;
          mcpCreate: boolean;
          mcpUpdate: boolean;
        }[];
      };
    expect(await read()).toEqual({
      oauth: false,
      domains: [
        {
          id: primaryId,
          hostname: "links.example.com",
          mcp: false,
          mcpCreate: false,
          mcpUpdate: false,
        },
        { id: twoId, hostname: "two.example.net", mcp: false, mcpCreate: false, mcpUpdate: false },
      ],
    });
    const put = (body: unknown) =>
      api("/oauth/settings", { method: "PUT", body, cookie: owner.cookie });
    expect((await put({ key: "oauth", on: true })).status).toBe(200);
    for (const key of ["mcp", "mcp_create", "mcp_update"]) {
      expect((await put({ key, on: true, domainId: twoId })).status, key).toBe(200);
    }
    // The same state again writes no row.
    expect(await (await put({ key: "mcp", on: true, domainId: twoId })).json()).toMatchObject({
      changed: false,
    });
    expect((await put({ key: "mcp", on: false, domainId: twoId })).status).toBe(200);
    expect((await put({ key: "oauth", on: false })).status).toBe(200);
    const state = await read();
    expect(state.oauth).toBe(false);
    expect(state.domains[1]).toEqual({
      id: twoId,
      hostname: "two.example.net",
      mcp: false,
      mcpCreate: true,
      mcpUpdate: true,
    });
    for (const [type, target] of [
      ["oauth_turned_on", null],
      ["oauth_turned_off", null],
      ["mcp_turned_on", "two.example.net"],
      ["mcp_turned_off", "two.example.net"],
      ["mcp_create_turned_on", "two.example.net"],
      ["mcp_update_turned_on", "two.example.net"],
    ] as const) {
      expect(await events(type), type).toEqual([{ user_id: owner.userId, target }]);
    }
    // Bad bodies.
    for (const [body, status] of [
      [{ key: "nope", on: true }, 400],
      [{ key: "oauth", on: "yes" }, 400],
      [{ key: "oauth", on: true, domainId: twoId }, 400],
      [{ key: "mcp", on: true }, 400],
      [{ key: "mcp", on: true, domainId: 999 }, 404],
      [{ key: "mcp", on: true, domainId: twoId, extra: 1 }, 400],
    ] as const) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(status);
    }
  });
});
