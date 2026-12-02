import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { oauthHash } from "../../src/oauth/tokens";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain } from "./helpers/db";
import {
  authorizeQuery,
  CHALLENGE,
  redirectParams,
  seedClient,
  seedGrant,
  setSwitch,
} from "./helpers/oauth";
import { readMeter } from "./helpers/reports";
import { api, memberSession, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * The authorization request and the consent routes (docs/plan-phase-6.md, Task 6, "The
 * authorization request"): `checkAuthorizationRequest()` for the read, the approve, and the
 * deny, each row of its table, and what the approve writes.
 */

let owner: Owner;
let primaryId: number;
let twoId: number;
let appId: number;
let clientId: string;

const CALLBACK = "https://app.example/callback";
const ISS = PRIMARY;

let base: Record<string, string>;
const q = (over: Record<string, string | null | string[]> = {}) => authorizeQuery(base, over);

const read = (query: string, cookie = owner.cookie) =>
  api(`/oauth/authorization?${query}`, { cookie });
const approve = (
  query: string,
  scopes: unknown = ["links:read", "stats:read"],
  cookie = owner.cookie,
) => api("/oauth/authorization/approve", { body: { query, scopes }, cookie });
const deny = (query: string, cookie = owner.cookie) =>
  api("/oauth/authorization/deny", { body: { query }, cookie });

interface ErrorAnswer {
  error: { code: string; message: string };
  redirect_to?: string;
}

const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<number>("n")) ?? 0;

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

/** The rows that a request writes, through the router with a metered database. */
async function rowsWritten(method: string, path: string, body?: unknown, cookie = owner.cookie) {
  const meter = readMeter();
  const headers: Record<string, string> = { Cookie: cookie, Origin: PRIMARY };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  const res = await handleRequest(
    new Request(`${PRIMARY}/admin/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, DB: meter.db } as AppEnv,
    createExecutionContext(),
  );
  return { res, written: meter.rowsWritten, log: meter.log };
}

async function expectScreen(res: Response, status: number, code: string, label = code) {
  expect(res.status, label).toBe(status);
  const body = (await res.json()) as ErrorAnswer;
  expect(body.error.code, label).toBe(code);
  expect(body, label).not.toHaveProperty("redirect_to");
  return body;
}

async function expectRedirect(res: Response, error: string, label = error, state = "xyz") {
  expect(res.status, label).toBe(400);
  const body = (await res.json()) as ErrorAnswer;
  expect(body.error.code, label).toBe(error);
  const to = body.redirect_to as string;
  expect(to.startsWith(`${CALLBACK}?`), label).toBe(true);
  const params = redirectParams(to);
  expect(params.error, label).toBe(error);
  expect(params.iss, label).toBe(ISS);
  if (state === "") expect(params, label).not.toHaveProperty("state");
  else expect(params.state, label).toBe(state);
  expect(params, label).not.toHaveProperty("code");
}

async function expectDeny(res: Response, code: string, label = code) {
  expect(res.status, label).toBe(403);
  const body = (await res.json()) as ErrorAnswer;
  expect(body.error.code, label).toBe(code);
  const params = redirectParams(body.redirect_to as string);
  expect(params, label).toMatchObject({ error: "access_denied", state: "xyz", iss: ISS });
  return body;
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: "two.example.net" });
  clientId = "clck_app_AAAAAAAAAAAAAAAAAAAAAA";
  appId = await seedClient({
    client_id: clientId,
    name: "Claude",
    redirect_uris: [CALLBACK, "http://127.0.0.1/cb"],
    members: 1,
  });
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  base = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "links:read stats:read",
    state: "xyz",
    resource: `${PRIMARY}/api/mcp`,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
  };
});

describe("the read of the approval screen", () => {
  it("returns what the screen shows, and writes nothing", async () => {
    const { res, written } = await rowsWritten("GET", `/oauth/authorization?${q()}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      app: {
        name: "Claude",
        kind: "registered",
        clientId,
        public: true,
        documentHost: null,
      },
      domain: { id: primaryId, hostname: "links.example.com" },
      resource: "mcp",
      scopes: [
        { scope: "links:read", label: "Read links and UTM templates", allowed: true },
        { scope: "stats:read", label: "Read click numbers", allowed: true },
      ],
      redirectHost: "app.example",
      loopback: false,
      approvals: 0,
      replaces: null,
      user: { email: "owner@example.com" },
      fresh: true,
      grantDays: 90,
    });
    expect(written).toBe(0);
  });

  it("asks for links:read and stats:read without a scope, and names the REST resource", async () => {
    const res = await read(q({ scope: null, resource: `${PRIMARY}/api/v1` }));
    const body = (await res.json()) as {
      resource: string;
      scopes: { scope: string; label: string }[];
    };
    expect(body.resource).toBe("api");
    expect(body.scopes.map((s) => s.scope)).toEqual(["links:read", "stats:read"]);
    const write = (await (
      await read(q({ scope: "links:write", resource: `${PRIMARY}/api/v1` }))
    ).json()) as { scopes: { label: string }[] };
    expect(write.scopes[0]?.label).toBe("Make, change, and delete links");
    const mcp = (await (await read(q({ scope: "links:write" }))).json()) as {
      scopes: { label: string }[];
    };
    expect(mcp.scopes[0]?.label).toBe("Make links, and change titles, notes, and tags");
  });

  it("names a document app's host, a confidential app, and a loopback redirect", async () => {
    const doc = "https://client.example.com/oauth/client.json";
    await seedClient({
      client_id: doc,
      kind: "document",
      name: "Doc app",
      redirect_uris: ["http://localhost/callback"],
    });
    const res = await read(q({ client_id: doc, redirect_uri: "http://localhost:51234/callback" }));
    expect(await res.json()).toMatchObject({
      app: {
        name: "Doc app",
        kind: "document",
        clientId: doc,
        public: true,
        documentHost: "client.example.com",
      },
      redirectHost: "localhost",
      loopback: true,
    });
    const secret = "clck_app_BBBBBBBBBBBBBBBBBBBBBB";
    await seedClient({ client_id: secret, secret_hash: "x".repeat(64), redirect_uris: [CALLBACK] });
    expect(await (await read(q({ client_id: secret }))).json()).toMatchObject({
      app: { public: false },
    });
  });

  it("says when the session is too old to approve", async () => {
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const cookie = old.setCookie.split(";")[0] as string;
    expect(await (await read(q(), cookie)).json()).toMatchObject({ fresh: false });
  });

  it("names the oldest of five approvals of the app", async () => {
    const t0 = Date.now() - 10 * 86_400_000;
    for (let i = 0; i < 5; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: owner.userId,
        clientId: appId,
        name: `g${i}`,
        now: t0 + i * 1000,
      });
    }
    expect(await (await read(q())).json()).toMatchObject({
      approvals: 5,
      replaces: { approvedAt: t0 },
    });
  });
});

describe("each row of the check table", () => {
  it("row 1: oauth off is the screen text, with no redirect", async () => {
    await setSwitch(0, "oauth", false);
    for (const res of [await read(q()), await approve(q()), await deny(q())]) {
      await expectScreen(res, 404, "oauth_off");
    }
  });

  it("row 2: a query over 4,096 characters, or a state over 1,024, is the screen text", async () => {
    const ok = q({ state: "s".repeat(1024) });
    expect((await read(ok)).status).toBe(200);
    await expectScreen(await read(q({ state: "s".repeat(1025) })), 400, "request_too_long");
    const pad = (n: number) => {
      const short = q({ pad: "" });
      return q({ pad: "p".repeat(n - short.length) });
    };
    expect(pad(4096).length).toBe(4096);
    expect((await read(pad(4096))).status).toBe(200);
    expect(pad(4097).length).toBe(4097);
    await expectScreen(await read(pad(4097)), 400, "request_too_long");
    await expectScreen(await approve(pad(4097)), 400, "request_too_long");
  });

  it("row 3: an unknown app, an unknown document URL, and a disabled app never give a redirect", async () => {
    const disabled = "clck_app_DDDDDDDDDDDDDDDDDDDDDD";
    await seedClient({ client_id: disabled, disabled_at: 1, redirect_uris: [CALLBACK] });
    const member = await memberSession("ed@example.com", { [primaryId]: "editor" });
    const bodies = new Set<string>();
    for (const client of [
      "clck_app_ZZZZZZZZZZZZZZZZZZZZZZ",
      "https://evil.example/client.json",
      disabled,
      null,
      [clientId, clientId],
      "",
    ]) {
      for (const cookie of [owner.cookie, member.cookie]) {
        for (const send of [read, (x: string, k: string) => approve(x, undefined, k), deny]) {
          const res = await send(q({ client_id: client }), cookie);
          const body = await expectScreen(res, 400, "app_not_allowed", String(client));
          const text = JSON.stringify(body);
          expect(text).not.toContain("clck_app_");
          expect(text).not.toContain("http");
          bodies.add(text);
        }
      }
    }
    // The same text for every user and every case.
    expect([...bodies]).toEqual([
      JSON.stringify({
        error: { code: "app_not_allowed", message: "This app is not allowed on this install." },
      }),
    ]);
  });

  it("row 4: a redirect URI that the app did not register is never redirected to", async () => {
    for (const uri of [
      "https://evil.example/callback",
      "https://app.example/callback/",
      "https://app.example/Callback",
      "https://app.example/callback?x=1",
      "https://APP.example/callback",
      "http://127.0.0.1/other",
      "http://localhost/cb",
      null,
      [CALLBACK, CALLBACK],
    ]) {
      for (const send of [read, (x: string) => approve(x), deny]) {
        await expectScreen(await send(q({ redirect_uri: uri })), 400, "redirect_not_registered");
      }
    }
    // A loopback URI may have any port (Q157).
    expect((await read(q({ redirect_uri: "http://127.0.0.1:49152/cb" }))).status).toBe(200);
  });

  it("row 5: the form of the request goes back to the app with its error", async () => {
    await expectRedirect(await read(q({ scope: ["links:read", "stats:read"] })), "invalid_request");
    await expectRedirect(
      await read(q({ code_challenge: [CHALLENGE, CHALLENGE] })),
      "invalid_request",
    );
    await expectRedirect(await read(q({ state: ["a", "b"] })), "invalid_request", "two states", "");
    await expectRedirect(await read(q({ response_type: null })), "invalid_request");
    await expectRedirect(await read(q({ response_type: "token" })), "unsupported_response_type");
    await expectRedirect(
      await read(q({ response_type: "code id_token" })),
      "unsupported_response_type",
    );
    await expectRedirect(await read(q({ response_mode: "fragment" })), "invalid_request");
    await expectRedirect(await read(q({ request: "eyJ" })), "invalid_request");
    await expectRedirect(await read(q({ request_uri: "urn:x" })), "invalid_request");
    await expectRedirect(
      await read(q({ resource: [`${PRIMARY}/api/mcp`, `${PRIMARY}/api/v1`] })),
      "invalid_target",
    );
    // `response_mode=query` and an unknown parameter are fine.
    expect((await read(q({ response_mode: "query", prompt: "consent" }))).status).toBe(200);
  });

  it("row 6: PKCE with S256 only", async () => {
    await expectRedirect(await read(q({ code_challenge_method: "plain" })), "invalid_request");
    await expectRedirect(await read(q({ code_challenge_method: null })), "invalid_request");
    await expectRedirect(await read(q({ code_challenge: null })), "invalid_request");
    await expectRedirect(await read(q({ code_challenge: CHALLENGE.slice(1) })), "invalid_request");
    await expectRedirect(
      await read(q({ code_challenge: `${CHALLENGE.slice(1)}=` })),
      "invalid_request",
    );
  });

  it("row 7: the resource must be the URI of a resource of a domain of the install", async () => {
    for (const resource of [
      null,
      `${PRIMARY}/api/mcp/`,
      `${PRIMARY}/api/mcp?x=1`,
      `${PRIMARY}/api/mcp#x`,
      `${PRIMARY}/api`,
      "http://links.example.com/api/mcp",
      "https://links.example.com:443/api/mcp",
      "https://unknown.example.org/api/mcp",
    ]) {
      await expectRedirect(await read(q({ resource })), "invalid_target", String(resource));
    }
    // The MCP resource needs the domain's `mcp` switch; the REST resource does not.
    await expectRedirect(
      await read(q({ resource: "https://two.example.net/api/mcp" })),
      "invalid_target",
    );
    expect((await read(q({ resource: "https://two.example.net/api/v1" }))).status).toBe(200);
    // The host without case.
    expect((await read(q({ resource: "HTTPS://LINKS.example.com/api/mcp" }))).status).toBe(200);
  });

  it("row 8: only known scopes", async () => {
    for (const scope of ["links:read admin", "openid", "links:read  stats:read", " links:read"]) {
      await expectRedirect(await read(q({ scope })), "invalid_scope", scope);
    }
  });

  it("rows 9 to 11 go back to the app with access_denied only", async () => {
    const stranger = await memberSession("stranger@example.com", { [twoId]: "editor" });
    await expectDeny(await read(q(), stranger.cookie), "no_access");
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(appId).run();
    const editor = await memberSession("ed@example.com", { [primaryId]: "editor" });
    await expectDeny(await read(q(), editor.cookie), "owner_only");
    // The owner may approve an app that is closed to members.
    expect((await read(q())).status).toBe(200);
  });

  it("row 11: the 21st grant of a user on a domain is refused, unless it replaces one", async () => {
    const other = await seedClient({ name: "Other", members: 1 });
    for (let i = 0; i < 20; i++) {
      await seedGrant({
        domainId: primaryId,
        userId: owner.userId,
        clientId: other,
        name: `o${i}`,
      });
    }
    const body = await expectDeny(await read(q()), "too_many_grants");
    expect(body.error.message).toBe("Revoke an app first.");
    await expectDeny(await approve(q()), "too_many_grants");
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(20);
    // On another domain, the count starts again.
    expect((await read(q({ resource: "https://two.example.net/api/v1" }))).status).toBe(200);
    // With five grants of this app among the 20, the approval ends one of them and passes.
    await env.DB.prepare(
      "UPDATE oauth_grants SET client_id = ? WHERE id IN (SELECT id FROM oauth_grants ORDER BY id LIMIT 5)",
    )
      .bind(appId)
      .run();
    expect((await read(q())).status).toBe(200);
    expect((await approve(q())).status).toBe(200);
    expect(
      await count("SELECT COUNT(*) AS n FROM oauth_grants WHERE domain_id = ?", primaryId),
    ).toBe(20);
  });
});

describe("approve", () => {
  it("makes the grant with its code, and sends the code, the state, and iss back", async () => {
    const state = "a&b=c#d e+f%";
    const res = await approve(q({ state }));
    expect(res.status).toBe(200);
    const { redirect_to } = (await res.json()) as { redirect_to: string };
    expect(redirect_to.startsWith(`${CALLBACK}?code=clck_ac_`)).toBe(true);
    const params = redirectParams(redirect_to);
    expect(Object.keys(params)).toEqual(["code", "state", "iss"]);
    expect(params.state).toBe(state);
    expect(params.iss).toBe(ISS);
    expect(params.code).toMatch(/^clck_ac_[A-Za-z0-9]{43}$/);
    const code = params.code as string;
    const grant = await env.DB.prepare("SELECT * FROM oauth_grants").first<
      Record<string, unknown>
    >();
    expect(grant).toMatchObject({
      domain_id: primaryId,
      user_id: owner.userId,
      client_id: appId,
      resource: "mcp",
      scopes: "links:read stats:read",
      redirect_uri: CALLBACK,
      code_hash: await oauthHash("code", code),
      code_challenge: CHALLENGE,
      code_used_at: null,
      access_hash: null,
    });
    const now = Date.now();
    expect(grant?.code_expires_at as number).toBeGreaterThan(now + 50_000);
    expect(grant?.code_expires_at as number).toBeLessThanOrEqual(now + 60_000);
    expect(grant?.expires_at as number).toBeGreaterThan(now + 89 * 86_400_000);
    // The code is in no column as it is.
    expect(await everyValue()).not.toContain(code);
    expect(await everyValue()).not.toContain(code.slice(8));
    // The usage row and the audit row, in the batch of the grant.
    expect(
      await count("SELECT COUNT(*) AS n FROM oauth_usage WHERE user_id = ?", owner.userId),
    ).toBe(1);
    const audit = await env.DB.prepare(
      "SELECT user_id, target FROM auth_events WHERE type = 'oauth_grant_approved'",
    ).all();
    expect(audit.results).toEqual([
      { user_id: owner.userId, target: "Claude on links.example.com" },
    ]);
  });

  it("keeps the loopback redirect URI of the request, with its port", async () => {
    const uri = "http://127.0.0.1:61234/cb";
    const res = await approve(q({ redirect_uri: uri }));
    const { redirect_to } = (await res.json()) as { redirect_to: string };
    expect(redirect_to.startsWith(`${uri}?code=`)).toBe(true);
    expect(
      await env.DB.prepare("SELECT redirect_uri FROM oauth_grants").first("redirect_uri"),
    ).toBe(uri);
  });

  it("refuses without Origin, with another Origin, and with a form body", async () => {
    const body = JSON.stringify({ query: q(), scopes: ["links:read"] });
    for (const [headers, status] of [
      [{ "Content-Type": "application/json" }, 403],
      [{ "Content-Type": "application/json", Origin: "https://evil.example" }, 403],
      [{ "Content-Type": "application/x-www-form-urlencoded", Origin: PRIMARY }, 415],
      [{ "Content-Type": "text/plain", Origin: PRIMARY }, 415],
    ] as const) {
      const res = await handleRequest(
        new Request(`${PRIMARY}/admin/api/oauth/authorization/approve`, {
          method: "POST",
          headers: { ...headers, Cookie: owner.cookie },
          body,
        }),
        env as AppEnv,
        createExecutionContext(),
      );
      expect(res.status, JSON.stringify(headers)).toBe(status);
    }
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(0);
  });

  it("needs a session younger than 15 minutes", async () => {
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const res = await approve(q(), undefined, old.setCookie.split(";")[0] as string);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(0);
  });

  it("checks the request again: a redirect URI changed after the read is refused", async () => {
    expect((await read(q())).status).toBe(200);
    await expectScreen(
      await approve(q({ redirect_uri: "https://evil.example/callback" })),
      400,
      "redirect_not_registered",
    );
    // The app was disabled after the read.
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?").bind(appId).run();
    await expectScreen(await approve(q()), 400, "app_not_allowed");
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(0);
  });

  it("takes only scopes that the app asked for, at least one", async () => {
    for (const scopes of [
      [],
      ["links:write"],
      ["links:read", "links:read"],
      ["admin"],
      "links:read",
      null,
    ]) {
      const res = await approve(q(), scopes);
      expect(res.status, JSON.stringify(scopes)).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_scopes" } });
    }
    // A part of the asked scopes is fine: the user unchecked one.
    expect((await approve(q(), ["stats:read"])).status).toBe(200);
    expect(await env.DB.prepare("SELECT scopes FROM oauth_grants").first("scopes")).toBe(
      "stats:read",
    );
  });

  it("refuses an unknown field", async () => {
    const res = await api("/oauth/authorization/approve", {
      body: { query: q(), scopes: ["links:read"], code: "x" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "unknown_field" } });
  });

  it("ends the oldest of five grants and writes oauth_grant_replaced", async () => {
    const t0 = Date.now() - 10 * 86_400_000;
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        await seedGrant({
          domainId: primaryId,
          userId: owner.userId,
          clientId: appId,
          name: `g${i}`,
          now: t0 + i * 1000,
        }),
      );
    }
    expect((await approve(q())).status).toBe(200);
    const left = (
      await env.DB.prepare("SELECT id FROM oauth_grants ORDER BY id").all<{ id: number }>()
    ).results.map((r) => r.id);
    expect(left).toHaveLength(5);
    expect(left).not.toContain(ids[0]);
    expect(
      await count("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'oauth_grant_replaced'"),
    ).toBe(1);
  });

  it("answers 409 and writes nothing when a check changes before the batch", async () => {
    // The route's own checks pass; the switch goes off just before the batch of the grant.
    const db = wrapDb(env.DB, {
      beforeBatch: async (sqls) => {
        if (sqls.some((s) => s.includes("INSERT INTO oauth_grants"))) {
          await setSwitch(primaryId, "mcp", false);
        }
      },
    });
    const res = await handleRequest(
      new Request(`${PRIMARY}/admin/api/oauth/authorization/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: PRIMARY, Cookie: owner.cookie },
        body: JSON.stringify({ query: q(), scopes: ["links:read"] }),
      }),
      { ...env, DB: db } as AppEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "request_changed" } });
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_usage")).toBe(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM auth_events WHERE type LIKE 'oauth_grant%'"),
    ).toBe(0);
  });
});

describe("deny and the session", () => {
  it("sends the browser back with access_denied, the state, and iss, and writes nothing", async () => {
    const { res, written } = await rowsWritten("POST", "/oauth/authorization/deny", { query: q() });
    expect(res.status).toBe(200);
    const { redirect_to } = (await res.json()) as { redirect_to: string };
    expect(redirect_to.startsWith(`${CALLBACK}?`)).toBe(true);
    expect(redirectParams(redirect_to)).toEqual({
      error: "access_denied",
      error_description: "The user denied the request.",
      state: "xyz",
      iss: ISS,
    });
    expect(written).toBe(0);
    // A user with no access may deny too: the only way is back to the app.
    const stranger = await memberSession("stranger@example.com", {});
    const back = await deny(q(), stranger.cookie);
    expect(back.status).toBe(200);
    expect(
      redirectParams(((await back.json()) as { redirect_to: string }).redirect_to),
    ).toMatchObject({
      error: "access_denied",
    });
  });

  it("a request without a session gets 401 and writes nothing", async () => {
    for (const [method, path, body] of [
      ["GET", `/oauth/authorization?${q()}`, undefined],
      ["POST", "/oauth/authorization/approve", { query: q(), scopes: ["links:read"] }],
      ["POST", "/oauth/authorization/deny", { query: q() }],
    ] as const) {
      const { res, written } = await rowsWritten(method, path, body, "");
      expect(res.status, path).toBe(401);
      expect(written, path).toBe(0);
    }
    expect(await count("SELECT COUNT(*) AS n FROM oauth_grants")).toBe(0);
  });
});
