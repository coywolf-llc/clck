import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import {
  APPROVE_REPLACE_ROWS,
  APPROVE_ROWS,
  END_GRANT_ROWS,
  EXCHANGE_ROWS,
  findGrantByAccessHandle,
  MAX_DAY_REFRESHES,
  REFRESH_ROWS,
} from "../../src/db/oauth-grants";
import type { AppEnv } from "../../src/env";
import { hashSentToken, makeClientSecret, oauthHash } from "../../src/oauth/tokens";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain } from "./helpers/db";
import {
  authorizeQuery,
  CHALLENGE,
  everyValue,
  oauthPost,
  oauthSnapshot,
  redirectParams,
  seedClient,
  setSwitch,
  type TokenBody,
  VERIFIER,
} from "./helpers/oauth";
import { readMeter } from "./helpers/reports";
import {
  api,
  type Member,
  memberSession,
  type Owner,
  PRIMARY,
  setupOwner,
} from "./helpers/request";

/**
 * The token and revoke endpoints (docs/plan-phase-6.md, Task 7, "The token endpoint"): the
 * code exchange with PKCE, refresh token rotation with reuse detection, client
 * authentication, and RFC 7009 revoke. No answer and no D1 row has a token, a code, or a
 * secret as it is.
 */

const TOKEN = `${PRIMARY}/api/oauth/token`;
const REVOKE = `${PRIMARY}/api/oauth/revoke`;
const CALLBACK = "https://app.example/callback";
const PUBLIC_ID = "clck_app_PPPPPPPPPPPPPPPPPPPPPP";
const CONF_ID = "clck_app_CCCCCCCCCCCCCCCCCCCCCC";
const OTHER_ID = "clck_app_OOOOOOOOOOOOOOOOOOOOOO";

let owner: Owner;
let primaryId: number;
let publicApp: number;
let confApp: number;
let secret: string;
/** Every token, code, and secret that an answer gave out, to look for in D1. */
let given: string[];

const send = (r: Request) => exports.default.fetch(r);

function query(clientId: string, over: Record<string, string | null> = {}): string {
  return authorizeQuery(
    {
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      scope: "links:read stats:read links:write",
      state: "st",
      resource: `${PRIMARY}/api/v1`,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    },
    over,
  );
}

/** Approves a request as a person and returns the code. */
async function codeFor(
  clientId = PUBLIC_ID,
  o: { cookie?: string; over?: Record<string, string | null>; scopes?: string[] } = {},
): Promise<string> {
  const res = await api("/oauth/authorization/approve", {
    body: {
      query: query(clientId, o.over),
      scopes: o.scopes ?? ["links:read", "stats:read", "links:write"],
    },
    cookie: o.cookie ?? owner.cookie,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const code = redirectParams(((await res.json()) as { redirect_to: string }).redirect_to)
    .code as string;
  given.push(code);
  return code;
}

/** The body of a code exchange of the public app. */
const exchangeFields = (code: string, over: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  code,
  code_verifier: VERIFIER,
  client_id: PUBLIC_ID,
  redirect_uri: CALLBACK,
  resource: `${PRIMARY}/api/v1`,
  ...over,
});

async function tokens(res: Response): Promise<TokenBody> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Pragma")).toBe("no-cache");
  const body = JSON.parse(text) as TokenBody;
  given.push(body.access_token, body.refresh_token);
  return body;
}

async function exchanged(clientId = PUBLIC_ID, cookie?: string): Promise<TokenBody> {
  const code = await codeFor(clientId, { cookie });
  const fields = exchangeFields(code, { client_id: clientId });
  if (clientId === CONF_ID)
    return tokens(await send(oauthPost(TOKEN, fields, { basic: [CONF_ID, secret] })));
  return tokens(await send(oauthPost(TOKEN, fields)));
}

const refreshWith = (refreshToken: string, over: Record<string, string> = {}) =>
  send(
    oauthPost(TOKEN, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: PUBLIC_ID,
      ...over,
    }),
  );

async function expectError(res: Response, error: string, status = 400, label = error) {
  const text = await res.text();
  expect(res.status, `${label}: ${text}`).toBe(status);
  expect(JSON.parse(text).error, label).toBe(error);
  expect(res.headers.get("Cache-Control"), label).toBe("no-store");
}

/** The grant of an access token, as a call would read it now (null: no such grant). */
async function accessCheck(token: string) {
  const sent = await hashSentToken("access", token);
  if (!sent) return null;
  const now = Date.now();
  return findGrantByAccessHandle(env.DB, {
    handleHash: sent.handleHash,
    tokenHash: sent.hash,
    now,
    day: dayOf(now),
  });
}

/** True when an access token works now: its grant is there and the token matches. */
const works = async (token: string) => {
  const g = await accessCheck(token);
  return g !== null && (g.current_ok === 1 || g.previous_ok === 1);
};

const grantCount = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants").first<number>("n")) ?? 0;
const events = async (type: string) =>
  (
    await env.DB.prepare("SELECT user_id, target FROM auth_events WHERE type = ?")
      .bind(type)
      .all<{ user_id: number; target: string }>()
  ).results;

beforeEach(async () => {
  await resetDb();
  given = [];
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  await seedDomain({ hostname: "two.example.net" });
  const made = await makeClientSecret();
  secret = made.secret;
  given.push(secret);
  publicApp = await seedClient({
    client_id: PUBLIC_ID,
    name: "Public",
    members: 1,
    redirect_uris: [CALLBACK],
  });
  confApp = await seedClient({
    client_id: CONF_ID,
    name: "Confidential",
    members: 1,
    secret_hash: made.hash,
    redirect_uris: [CALLBACK],
  });
  await seedClient({ client_id: OTHER_ID, name: "Other", members: 1, redirect_uris: [CALLBACK] });
  await setSwitch(0, "oauth", true);
});

describe("the whole flow", () => {
  it("works for a public app: exchange, refresh, revoke", async () => {
    const first = await exchanged();
    expect(first).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "links:read stats:read links:write",
    });
    expect(first.access_token).toMatch(/^clck_at_[A-Za-z0-9]{62}$/);
    expect(first.refresh_token).toMatch(/^clck_rt_[A-Za-z0-9]{62}$/);
    expect(Object.keys(first).sort()).toEqual([
      "access_token",
      "expires_in",
      "refresh_token",
      "scope",
      "token_type",
    ]);
    expect(await works(first.access_token)).toBe(true);
    const second = await tokens(await refreshWith(first.refresh_token));
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.access_token).not.toBe(first.access_token);
    // The handles stay: the same row, no indexed column changes.
    expect(second.access_token.slice(0, 30)).toBe(first.access_token.slice(0, 30));
    expect(second.refresh_token.slice(0, 30)).toBe(first.refresh_token.slice(0, 30));
    // The access handle is not the refresh handle.
    expect(first.access_token.slice(8, 30)).not.toBe(first.refresh_token.slice(8, 30));
    expect(await works(second.access_token)).toBe(true);
    const revoked = await send(
      oauthPost(REVOKE, { token: second.access_token, client_id: PUBLIC_ID }),
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.text()).toBe("");
    expect(await grantCount()).toBe(0);
    expect(await events("oauth_grant_revoked_by_app")).toEqual([
      { user_id: owner.userId, target: "Public on links.example.com" },
    ]);
    expect(await everyValue()).not.toMatch(new RegExp(given.join("|")));
  });

  it("works for a confidential app with HTTP Basic and with the secret in the body", async () => {
    const basic = await exchanged(CONF_ID);
    const refreshed = await tokens(
      await send(
        oauthPost(
          TOKEN,
          { grant_type: "refresh_token", refresh_token: basic.refresh_token },
          { basic: [CONF_ID, secret] },
        ),
      ),
    );
    const code = await codeFor(CONF_ID);
    const post = await tokens(
      await send(
        oauthPost(TOKEN, exchangeFields(code, { client_id: CONF_ID, client_secret: secret })),
      ),
    );
    expect(await works(refreshed.access_token)).toBe(true);
    expect(await works(post.access_token)).toBe(true);
    // Revoke with the secret in the body.
    expect(
      (
        await send(
          oauthPost(REVOKE, {
            token: post.refresh_token,
            client_id: CONF_ID,
            client_secret: secret,
          }),
        )
      ).status,
    ).toBe(200);
    expect(await works(post.access_token)).toBe(false);
    expect(await works(refreshed.access_token)).toBe(true);
    expect(await everyValue()).not.toMatch(new RegExp(given.join("|")));
  });
});

describe("client authentication", () => {
  it("refuses a wrong secret, a missing secret, and a public app with a secret, writing nothing", async () => {
    const code = await codeFor(CONF_ID);
    const before = await oauthSnapshot();
    const fields = exchangeFields(code, { client_id: CONF_ID });
    const wrong = await send(
      oauthPost(TOKEN, fields, {
        basic: [CONF_ID, `${secret.slice(0, -1)}${secret.endsWith("x") ? "y" : "x"}`],
      }),
    );
    await expectError(wrong, "invalid_client", 401, "wrong secret");
    expect(wrong.headers.get("WWW-Authenticate")).toContain("Basic");
    await expectError(await send(oauthPost(TOKEN, fields)), "invalid_client", 401, "no secret");
    await expectError(
      await send(oauthPost(TOKEN, { ...fields, client_secret: "clck_cs_x" })),
      "invalid_client",
      401,
      "wrong body secret",
    );
    await expectError(
      await send(
        oauthPost(TOKEN, { ...fields, client_secret: secret }, { basic: [CONF_ID, secret] }),
      ),
      "invalid_request",
      400,
      "both ways",
    );
    // A public app that sends a secret.
    const pub = await codeFor();
    const before2 = await oauthSnapshot();
    await expectError(
      await send(oauthPost(TOKEN, { ...exchangeFields(pub), client_secret: "anything" })),
      "invalid_client",
      401,
      "public with secret",
    );
    await expectError(
      await send(
        oauthPost(TOKEN, exchangeFields(pub, { client_id: "clck_app_NNNNNNNNNNNNNNNNNNNNNN" })),
      ),
      "invalid_client",
      401,
      "unknown app",
    );
    expect(await oauthSnapshot()).toBe(before2);
    expect(before2.length).toBeGreaterThan(before.length);
  });
});

describe("the code exchange", () => {
  it("refuses another app, another redirect_uri, another resource, and an expired code, writing nothing", async () => {
    const code = await codeFor();
    const before = await oauthSnapshot();
    for (const [over, label] of [
      [{ client_id: OTHER_ID }, "other app"],
      [{ redirect_uri: "https://app.example/other" }, "other redirect_uri"],
      [{ resource: `${PRIMARY}/api/mcp` }, "other resource"],
      [{ resource: "https://two.example.net/api/v1" }, "other domain"],
      [{ resource: `${PRIMARY}/api/v1/` }, "resource with a slash"],
      [{ code: `${code.slice(0, -1)}${code.endsWith("x") ? "y" : "x"}` }, "unknown code"],
      [{ code: "nonsense" }, "no code form"],
    ] as const) {
      await expectError(
        await send(oauthPost(TOKEN, exchangeFields(code, over))),
        "invalid_grant",
        400,
        label,
      );
    }
    expect(await oauthSnapshot()).toBe(before);
    // Without redirect_uri and resource (OAuth 2.1), the exchange works.
    const { redirect_uri: _r, resource: _s, ...plain } = exchangeFields(code);
    await env.DB.prepare("UPDATE oauth_grants SET code_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    const expired = await oauthSnapshot();
    await expectError(await send(oauthPost(TOKEN, plain)), "invalid_grant", 400, "expired");
    expect(await oauthSnapshot()).toBe(expired);
    const fresh = await codeFor();
    const { redirect_uri: _a, resource: _b, ...plain2 } = exchangeFields(fresh);
    await tokens(await send(oauthPost(TOKEN, plain2)));
  });

  it("refuses a wrong verifier, writes nothing, and keeps the code for the real app (Q183)", async () => {
    const code = await codeFor();
    const before = await oauthSnapshot();
    // A wrong verifier, then a missing one: invalid_grant, and no row changes (no grant delete,
    // no audit row). OAuth 2.1 draft 17, section 7.5.3.
    await expectError(
      await send(
        oauthPost(TOKEN, exchangeFields(code, { code_verifier: `${VERIFIER.slice(0, -1)}B` })),
      ),
      "invalid_grant",
    );
    const { code_verifier: _v, ...noVerifier } = exchangeFields(code);
    await expectError(await send(oauthPost(TOKEN, noVerifier)), "invalid_grant");
    expect(await oauthSnapshot()).toBe(before);
    expect(await grantCount()).toBe(1);
    // The real app, with the right verifier, still gets its tokens.
    const body = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    expect(await works(body.access_token)).toBe(true);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM auth_events WHERE type LIKE 'oauth_code_%'",
      ).first<{ n: number }>("n"),
    ).toBe(0);
  });

  it("ends the grant when a code is used a second time by a valid request", async () => {
    const code = await codeFor();
    const first = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    expect(await works(first.access_token)).toBe(true);
    // A second use with a wrong verifier, or by another app, ends nothing (draft 17, 7.5.3).
    const before = await oauthSnapshot();
    await expectError(
      await send(oauthPost(TOKEN, exchangeFields(code, { code_verifier: "x".repeat(43) }))),
      "invalid_grant",
    );
    await expectError(
      await send(oauthPost(TOKEN, exchangeFields(code, { client_id: OTHER_ID }))),
      "invalid_grant",
    );
    expect(await oauthSnapshot()).toBe(before);
    // A valid second use ends the grant, and the first access token with it.
    await expectError(await send(oauthPost(TOKEN, exchangeFields(code))), "invalid_grant");
    expect(await grantCount()).toBe(0);
    expect(await works(first.access_token)).toBe(false);
    expect(await events("oauth_code_reused")).toHaveLength(1);
    await expectError(await refreshWith(first.refresh_token), "invalid_grant");
  });

  it("ends the grant when a code is used again after a refresh, within the life of the code (O3)", async () => {
    const code = await codeFor();
    // Someone with the code and the verifier exchanges and refreshes at once.
    const first = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    const second = await tokens(await refreshWith(first.refresh_token));
    expect(await works(second.access_token)).toBe(true);
    // The refresh kept the code, because it still lives.
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM oauth_grants WHERE code_hash IS NOT NULL AND code_challenge IS NOT NULL",
      ).first("n"),
    ).toBe(1);
    // The real app sends the same code: the grant ends, with its tokens.
    await expectError(await send(oauthPost(TOKEN, exchangeFields(code))), "invalid_grant");
    expect(await grantCount()).toBe(0);
    expect(await events("oauth_code_reused")).toHaveLength(1);
    expect(await works(second.access_token)).toBe(false);
    await expectError(await refreshWith(second.refresh_token), "invalid_grant");
  });

  it("clears the code in the first refresh after its life has passed", async () => {
    const code = await codeFor();
    const first = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    await env.DB.prepare("UPDATE oauth_grants SET code_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    await tokens(await refreshWith(first.refresh_token));
    expect(
      await env.DB.prepare("SELECT code_hash, code_challenge FROM oauth_grants").first(),
    ).toEqual({ code_hash: null, code_challenge: null });
    // The code is unknown now: nothing ends.
    await expectError(await send(oauthPost(TOKEN, exchangeFields(code))), "invalid_grant");
    expect(await grantCount()).toBe(1);
  });

  it("lets one of two exchanges at the same time win", async () => {
    const code = await codeFor();
    const answers = await Promise.all([
      send(oauthPost(TOKEN, exchangeFields(code))),
      send(oauthPost(TOKEN, exchangeFields(code))),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    // The other one was a second use of the code: the grant ends.
    expect(await grantCount()).toBe(0);
    expect(await events("oauth_code_reused")).toHaveLength(1);
  });

  it("gives nothing to a disabled app and ends nothing", async () => {
    const code = await codeFor();
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?")
      .bind(publicApp)
      .run();
    const before = await oauthSnapshot();
    await expectError(await send(oauthPost(TOKEN, exchangeFields(code))), "invalid_grant");
    await expectError(
      await send(oauthPost(TOKEN, exchangeFields(code, { code_verifier: "y".repeat(43) }))),
      "invalid_grant",
    );
    expect(await oauthSnapshot()).toBe(before);
  });
});

describe("refresh", () => {
  it("ends the grant when an old refresh token is used (reuse detection)", async () => {
    const first = await exchanged();
    const second = await tokens(await refreshWith(first.refresh_token));
    await expectError(await refreshWith(first.refresh_token), "invalid_grant");
    expect(await grantCount()).toBe(0);
    expect(await events("oauth_refresh_reused")).toEqual([
      { user_id: owner.userId, target: "Public on links.example.com" },
    ]);
    await expectError(await refreshWith(second.refresh_token), "invalid_grant");
    expect(await works(first.access_token)).toBe(false);
    expect(await works(second.access_token)).toBe(false);
  });

  it("ends nothing for an old refresh token sent by another app", async () => {
    const first = await exchanged();
    await tokens(await refreshWith(first.refresh_token));
    const before = await oauthSnapshot();
    await expectError(
      await refreshWith(first.refresh_token, { client_id: OTHER_ID }),
      "invalid_grant",
    );
    expect(await oauthSnapshot()).toBe(before);
  });

  it("ends the grant on a token with the right handle and a wrong secret", async () => {
    const first = await exchanged();
    const forged = `${first.refresh_token.slice(0, 30)}${"Z".repeat(39)}${first.refresh_token.endsWith("Y") ? "X" : "Y"}`;
    await expectError(await refreshWith(forged), "invalid_grant");
    expect(await grantCount()).toBe(0);
    // The handle of the refresh token is not in the access token: an access token holder
    // cannot make such a token.
    const again = await exchanged();
    expect(again.access_token.slice(8, 30)).not.toBe(again.refresh_token.slice(8, 30));
  });

  it("keeps the access token of before until its own expiry, and only one", async () => {
    const first = await exchanged();
    const second = await tokens(await refreshWith(first.refresh_token));
    expect(await works(first.access_token)).toBe(true);
    expect((await accessCheck(first.access_token))?.previous_ok).toBe(1);
    // Its own expiry, not the new one.
    await env.DB.prepare("UPDATE oauth_grants SET prev_access_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    expect(await works(first.access_token)).toBe(false);
    expect(await works(second.access_token)).toBe(true);
    // After a second refresh, the first access token is dead and the second is the one before.
    await env.DB.prepare("UPDATE oauth_grants SET prev_access_expires_at = ?")
      .bind(Date.now() + 9e5)
      .run();
    const third = await tokens(await refreshWith(second.refresh_token));
    expect(await works(first.access_token)).toBe(false);
    expect(await works(second.access_token)).toBe(true);
    expect(await works(third.access_token)).toBe(true);
  });

  it("lets one of two refreshes at the same time win, and the other ends the grant", async () => {
    const first = await exchanged();
    const answers = await Promise.all([
      refreshWith(first.refresh_token),
      refreshWith(first.refresh_token),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await grantCount()).toBe(0);
    expect(await events("oauth_refresh_reused")).toHaveLength(1);
  });

  it("refuses after 30 days without a refresh and after the 90 days of the grant", async () => {
    const first = await exchanged();
    await env.DB.prepare("UPDATE oauth_grants SET refresh_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    let before = await oauthSnapshot();
    await expectError(await refreshWith(first.refresh_token), "invalid_grant", 400, "30 days");
    expect(await oauthSnapshot()).toBe(before);
    await env.DB.prepare("UPDATE oauth_grants SET refresh_expires_at = ?, expires_at = ?")
      .bind(Date.now() + 9e8, Date.now() - 1)
      .run();
    before = await oauthSnapshot();
    await expectError(await refreshWith(first.refresh_token), "invalid_grant", 400, "90 days");
    expect(await oauthSnapshot()).toBe(before);
    expect(await grantCount()).toBe(1);
  });

  it("refuses a wider scope, and keeps a narrower one for good (Q178)", async () => {
    const code = await codeFor(PUBLIC_ID, { scopes: ["links:read", "stats:read"] });
    const first = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    const before = await oauthSnapshot();
    await expectError(
      await refreshWith(first.refresh_token, { scope: "links:read links:write" }),
      "invalid_scope",
    );
    await expectError(await refreshWith(first.refresh_token, { scope: "admin" }), "invalid_scope");
    expect(await oauthSnapshot()).toBe(before);
    const narrow = await tokens(await refreshWith(first.refresh_token, { scope: "stats:read" }));
    expect(narrow.scope).toBe("stats:read");
    const after = await tokens(await refreshWith(narrow.refresh_token));
    expect(after.scope).toBe("stats:read");
    await expectError(
      await refreshWith(after.refresh_token, { scope: "links:read" }),
      "invalid_scope",
    );
  });

  it("refuses a member's refresh while the app is closed to members; the owner's works", async () => {
    const member: Member = await memberSession("ed@example.com", { [primaryId]: "editor" });
    const mine = await exchanged(PUBLIC_ID, member.cookie);
    const own = await exchanged();
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(publicApp).run();
    const before = await oauthSnapshot();
    await expectError(await refreshWith(mine.refresh_token), "invalid_grant");
    expect(await oauthSnapshot()).toBe(before);
    await tokens(await refreshWith(own.refresh_token));
    // Open again: the member's grant refreshes again.
    await env.DB.prepare("UPDATE oauth_clients SET members = 1 WHERE id = ?").bind(publicApp).run();
    const again = await tokens(await refreshWith(mine.refresh_token));
    // A member without a role on the domain now (the role read from D1 at each refresh).
    await env.DB.prepare("DELETE FROM user_domains WHERE user_id = ?").bind(member.userId).run();
    const noRole = await oauthSnapshot();
    await expectError(await refreshWith(again.refresh_token), "invalid_grant");
    expect(await oauthSnapshot()).toBe(noRole);
  });

  it("answers 429 for the 101st refresh of a day and changes nothing", async () => {
    const first = await exchanged();
    await env.DB.prepare("UPDATE oauth_grants SET refresh_day = ?, day_refreshes = ?")
      .bind(dayOf(Date.now()), MAX_DAY_REFRESHES)
      .run();
    const before = await oauthSnapshot();
    const res = await refreshWith(first.refresh_token);
    await expectError(res, "invalid_request", 429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(res.headers.get("Retry-After"))).toBeLessThanOrEqual(86_400);
    expect(await oauthSnapshot()).toBe(before);
    // Yesterday's count does not count.
    await env.DB.prepare("UPDATE oauth_grants SET refresh_day = ?")
      .bind(dayOf(Date.now()) - 1)
      .run();
    await tokens(await refreshWith(first.refresh_token));
    expect(
      await env.DB.prepare("SELECT day_refreshes FROM oauth_grants").first("day_refreshes"),
    ).toBe(1);
  });

  it("refuses a refresh of a disabled app", async () => {
    const first = await exchanged();
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?")
      .bind(publicApp)
      .run();
    const before = await oauthSnapshot();
    await expectError(await refreshWith(first.refresh_token), "invalid_grant");
    expect(await oauthSnapshot()).toBe(before);
  });
});

describe("the request", () => {
  it("refuses other grant types, a JSON body, a GET, and a field sent two times", async () => {
    for (const grantType of ["password", "client_credentials", "implicit", "urn:x"]) {
      await expectError(
        await send(oauthPost(TOKEN, { grant_type: grantType, client_id: PUBLIC_ID })),
        "unsupported_grant_type",
        400,
        grantType,
      );
    }
    await expectError(await send(oauthPost(TOKEN, { client_id: PUBLIC_ID })), "invalid_request");
    const json = await send(
      new Request(TOKEN, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token" }),
      }),
    );
    await expectError(json, "invalid_request", 400, "json");
    for (const url of [TOKEN, REVOKE]) {
      const get = await send(new Request(url));
      expect(get.status).toBe(405);
      expect(get.headers.get("Allow")).toBe("POST");
    }
    const twice = await send(
      new Request(TOKEN, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&refresh_token=a&refresh_token=b&client_id=${PUBLIC_ID}`,
      }),
    );
    await expectError(twice, "invalid_request");
    const large = await send(
      oauthPost(TOKEN, { grant_type: "refresh_token", x: "y".repeat(9000) }),
    );
    await expectError(large, "invalid_request", 413);
  });

  it("answers invalid_client first for client authentication that is not served, and reads no app", async () => {
    const first = await exchanged();
    const theirs = await exchanged(CONF_ID);
    const code = await codeFor();
    const assertion = {
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.c2ln",
    };
    const bearer = { headers: { Authorization: `Bearer ${first.access_token}` } };
    const cases: [string, () => Request, boolean][] = [
      // Before the grant_type check: a grant type that is not served, and no grant type.
      [
        "client_credentials with an assertion",
        () =>
          oauthPost(TOKEN, {
            grant_type: "client_credentials",
            client_id: PUBLIC_ID,
            ...assertion,
          }),
        false,
      ],
      [
        "client_credentials with an assertion and no client_id",
        () => oauthPost(TOKEN, { grant_type: "client_credentials", ...assertion }),
        false,
      ],
      [
        "an assertion and no grant_type",
        () => oauthPost(TOKEN, { client_id: PUBLIC_ID, ...assertion }),
        false,
      ],
      [
        "an assertion and grant_type two times",
        () =>
          new Request(TOKEN, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: `grant_type=a&grant_type=b&client_id=${PUBLIC_ID}&client_assertion=x`,
          }),
        false,
      ],
      [
        "an assertion with HTTP Basic",
        () =>
          oauthPost(
            TOKEN,
            { grant_type: "client_credentials", ...assertion },
            { basic: [CONF_ID, secret] },
          ),
        true,
      ],
      // Before the token check of the revoke endpoint.
      [
        "a revoke with an assertion and no token",
        () => oauthPost(REVOKE, { client_id: PUBLIC_ID, ...assertion }),
        false,
      ],
      [
        "a revoke with an assertion and a token",
        () => oauthPost(REVOKE, { token: first.refresh_token, client_id: PUBLIC_ID, ...assertion }),
        false,
      ],
      // Another scheme than Basic in Authorization.
      ["Bearer with a valid exchange", () => oauthPost(TOKEN, exchangeFields(code), bearer), false],
      [
        "Bearer with a valid refresh",
        () =>
          oauthPost(
            TOKEN,
            {
              grant_type: "refresh_token",
              refresh_token: first.refresh_token,
              client_id: PUBLIC_ID,
            },
            bearer,
          ),
        false,
      ],
      [
        "Bearer with client_credentials",
        () => oauthPost(TOKEN, { grant_type: "client_credentials", client_id: PUBLIC_ID }, bearer),
        false,
      ],
      [
        "Bearer with no grant_type",
        () => oauthPost(TOKEN, { client_id: PUBLIC_ID }, bearer),
        false,
      ],
      [
        "Bearer with a field two times",
        () =>
          new Request(TOKEN, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded", ...bearer.headers },
            body: `grant_type=refresh_token&client_id=${PUBLIC_ID}&client_id=${CONF_ID}`,
          }),
        false,
      ],
      [
        "Bearer on a revoke with a valid token",
        () => oauthPost(REVOKE, { token: first.refresh_token, client_id: PUBLIC_ID }, bearer),
        false,
      ],
      [
        "Bearer on a revoke with no token",
        () => oauthPost(REVOKE, { client_id: PUBLIC_ID }, bearer),
        false,
      ],
      [
        "another scheme",
        () =>
          oauthPost(
            TOKEN,
            { grant_type: "client_credentials", client_id: PUBLIC_ID },
            { headers: { Authorization: "DPoP abc" } },
          ),
        false,
      ],
    ];
    const before = await oauthSnapshot();
    const meter = readMeter();
    for (const [label, make, basic] of cases) {
      meter.reset();
      const res = await handleRequest(
        make(),
        { ...env, DB: meter.db } as AppEnv,
        createExecutionContext(),
      );
      await expectError(res, "invalid_client", 401, label);
      // RFC 6749 section 5.2: the Basic scheme is named only for a client that sent Basic.
      expect(res.headers.get("WWW-Authenticate"), label).toBe(
        basic ? 'Basic realm="clck", charset="UTF-8"' : null,
      );
      // Writes nothing, and reads no app and no grant.
      expect(meter.rowsWritten, label).toBe(0);
      expect(
        meter.log.filter((q) => /oauth_(clients|grants|usage)/.test(q.sql)),
        label,
      ).toEqual([]);
    }
    expect(await oauthSnapshot()).toBe(before);
    // Without the client authentication, the errors of before, in the order of before.
    await expectError(
      await send(oauthPost(TOKEN, { grant_type: "client_credentials", client_id: PUBLIC_ID })),
      "unsupported_grant_type",
    );
    await expectError(await send(oauthPost(REVOKE, { client_id: PUBLIC_ID })), "invalid_request");
    // A request with no client at all is invalid_client on both endpoints, whatever it asks for.
    for (const req of [
      oauthPost(TOKEN, { grant_type: "client_credentials" }),
      oauthPost(TOKEN, {}),
      oauthPost(REVOKE, {}),
    ]) {
      await expectError(await send(req), "invalid_client", 401);
    }
    expect(await oauthSnapshot()).toBe(before);
    // The public app and the confidential app (Basic and the body) work exactly as before: the
    // code, a refresh, and a revoke.
    await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    await tokens(await refreshWith(first.refresh_token));
    const again = await tokens(
      await send(
        oauthPost(
          TOKEN,
          { grant_type: "refresh_token", refresh_token: theirs.refresh_token },
          { basic: [CONF_ID, secret] },
        ),
      ),
    );
    const post = await tokens(
      await send(
        oauthPost(TOKEN, {
          grant_type: "refresh_token",
          refresh_token: again.refresh_token,
          client_id: CONF_ID,
          client_secret: secret,
        }),
      ),
    );
    expect(await works(post.access_token)).toBe(true);
    expect(
      (await send(oauthPost(REVOKE, { token: post.access_token }, { basic: [CONF_ID, secret] })))
        .status,
    ).toBe(200);
    expect(await works(post.access_token)).toBe(false);
  });

  it("refuses an Origin of another site on both endpoints, before the body is read", async () => {
    const first = await exchanged();
    for (const url of [TOKEN, REVOKE]) {
      const res = await send(
        oauthPost(
          url,
          {
            grant_type: "refresh_token",
            refresh_token: first.refresh_token,
            token: first.refresh_token,
            client_id: PUBLIC_ID,
          },
          { headers: { Origin: "https://evil.example" } },
        ),
      );
      await expectError(res, "invalid_request", 403, url);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    expect(await grantCount()).toBe(1);
    // The primary origin goes on.
    await tokens(
      await send(
        oauthPost(
          TOKEN,
          { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: PUBLIC_ID },
          { headers: { Origin: PRIMARY } },
        ),
      ),
    );
  });

  it("answers 404 on another domain, with oauth off, and on other paths", async () => {
    const first = await exchanged();
    const fields = {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
      client_id: PUBLIC_ID,
    };
    for (const url of [
      "https://two.example.net/api/oauth/token",
      "https://two.example.net/api/oauth/revoke",
      `${PRIMARY}/api/oauth/authorize`,
      `${PRIMARY}/api/oauth`,
      `${PRIMARY}/api/oauth/token/`,
    ]) {
      expect((await send(oauthPost(url, fields))).status, url).toBe(404);
    }
    expect(
      (await send(oauthPost("https://unknown.example.org/api/oauth/token", fields))).status,
    ).toBe(404);
    await setSwitch(0, "oauth", false);
    for (const url of [TOKEN, REVOKE]) {
      expect((await send(oauthPost(url, fields))).status, url).toBe(404);
      expect((await send(new Request(url))).status, url).toBe(404);
    }
    expect(await grantCount()).toBe(1);
  });
});

describe("the write budget of the day (Phase 6 review, C2)", () => {
  const day = () => dayOf(Date.now());
  const usedRows = async () =>
    (await env.DB.prepare(
      "SELECT click_rows + import_rows + cron_rows + api_rows AS n FROM write_usage WHERE day = ?",
    )
      .bind(day())
      .first<number>("n")) ?? 0;
  /** Sets today's used rows, as if clicks and other writers used them. */
  const setUsed = (rows: number) =>
    env.DB.prepare(
      `INSERT INTO write_usage (day, click_rows) VALUES (?1, ?2)
       ON CONFLICT (day) DO UPDATE SET click_rows = ?2, api_rows = 0`,
    )
      .bind(day(), rows)
      .run();
  async function expectBudget(res: Response) {
    await expectError(res, "temporarily_unavailable", 503);
    const wait = Number(res.headers.get("Retry-After"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(86_400);
  }

  it("counts the rows of an approval, an exchange, a refresh, and a revoke in api_rows", async () => {
    const meter = readMeter();
    const run = async (make: () => Request | Promise<Request>) => {
      const before = await usedRows();
      meter.reset();
      const res = await handleRequest(
        await make(),
        { ...env, DB: meter.db } as AppEnv,
        createExecutionContext(),
      );
      return { res, written: meter.rowsWritten, counted: (await usedRows()) - before };
    };
    // The approval: its batch counts its own rows. The first one of a user on a domain and a
    // resource makes the usage row with its index row (migration 0021).
    const approve = () =>
      new Request(`${PRIMARY}/admin/api/oauth/authorization/approve`, {
        method: "POST",
        headers: { Cookie: owner.cookie, Origin: PRIMARY, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: query(PUBLIC_ID),
          scopes: ["links:read", "stats:read", "links:write"],
        }),
      });
    const ap = await run(approve);
    expect(ap.res.status).toBe(200);
    expect(ap.counted).toBe(APPROVE_ROWS);
    expect(ap.written).toBeLessThanOrEqual(ap.counted);
    const code = redirectParams(((await ap.res.json()) as { redirect_to: string }).redirect_to)
      .code as string;
    const ex = await run(() => oauthPost(TOKEN, exchangeFields(code)));
    const first = await tokens(ex.res);
    expect(ex.counted).toBe(EXCHANGE_ROWS);
    expect(ex.written).toBeLessThanOrEqual(ex.counted);
    // A refresh while the code lives, and one after its end (the code is cleared).
    const rf = await run(() =>
      oauthPost(TOKEN, {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: PUBLIC_ID,
      }),
    );
    const second = await tokens(rf.res);
    expect(rf.counted).toBe(REFRESH_ROWS);
    expect(rf.written).toBeLessThanOrEqual(rf.counted);
    await env.DB.prepare("UPDATE oauth_grants SET code_expires_at = 1").run();
    const rf2 = await run(() =>
      oauthPost(TOKEN, {
        grant_type: "refresh_token",
        refresh_token: second.refresh_token,
        client_id: PUBLIC_ID,
      }),
    );
    const third = await tokens(rf2.res);
    expect(rf2.written).toBeLessThanOrEqual(rf2.counted);
    // The sixth approval of the app ends the oldest grant: more rows, all counted.
    for (let i = 0; i < 4; i++) expect((await run(approve)).res.status).toBe(200);
    const sixth = await run(approve);
    expect(sixth.res.status).toBe(200);
    expect(await grantCount()).toBe(5);
    expect(sixth.counted).toBe(APPROVE_ROWS + APPROVE_REPLACE_ROWS);
    expect(sixth.written).toBeLessThanOrEqual(sixth.counted);
    // A request that is refused counts nothing.
    const bad = await run(() => oauthPost(TOKEN, exchangeFields(`clck_ac_${"Q".repeat(43)}`)));
    expect(bad.res.status).toBe(400);
    expect(bad.counted).toBe(0);
    expect(bad.written).toBe(0);
    // A revoke of the app.
    const left = await exchanged();
    const rv = await run(() =>
      oauthPost(REVOKE, { token: left.access_token, client_id: PUBLIC_ID }),
    );
    expect(rv.res.status).toBe(200);
    expect(rv.counted).toBe(END_GRANT_ROWS);
    expect(rv.written).toBeLessThanOrEqual(rv.counted);
    expect(third.access_token).not.toBe(second.access_token);
  });

  it("answers 503 temporarily_unavailable at the budget, and writes nothing", async () => {
    const code = await codeFor();
    const first = await exchanged();
    // No room for the rows of an exchange or of a refresh.
    await setUsed(90_000 - EXCHANGE_ROWS + 1);
    let before = await oauthSnapshot();
    await expectBudget(await send(oauthPost(TOKEN, exchangeFields(code))));
    expect(await oauthSnapshot()).toBe(before);
    await setUsed(90_000 - REFRESH_ROWS + 1);
    before = await oauthSnapshot();
    await expectBudget(await refreshWith(first.refresh_token));
    expect(await oauthSnapshot()).toBe(before);
    // The approval answers as the admin API does: 429 budget_reached, and no grant is made.
    await setUsed(90_000 - APPROVE_ROWS);
    before = await oauthSnapshot();
    const approval = await api("/oauth/authorization/approve", {
      body: { query: query(PUBLIC_ID), scopes: ["links:read"] },
      cookie: owner.cookie,
    });
    expect(approval.status).toBe(429);
    expect(((await approval.json()) as { error: { code: string } }).error.code).toBe(
      "budget_reached",
    );
    expect(Number(approval.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await oauthSnapshot()).toBe(before);
    // With room, the same code and the same refresh token still work: nothing ended.
    await setUsed(90_000 - EXCHANGE_ROWS);
    await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    expect(await usedRows()).toBe(90_000);
    await setUsed(90_000 - REFRESH_ROWS);
    await tokens(await refreshWith(first.refresh_token));
    expect(await usedRows()).toBe(90_000);
  });

  it("never refuses a revoke, or the end of a grant after a reuse, at the budget", async () => {
    const mine = await exchanged();
    const other = await exchanged();
    const next = await tokens(await refreshWith(other.refresh_token));
    await setUsed(90_000);
    expect(await grantCount()).toBe(2);
    // Taking access away always works. Its rows are counted.
    const res = await send(oauthPost(REVOKE, { token: mine.refresh_token, client_id: PUBLIC_ID }));
    expect(res.status).toBe(200);
    expect(await grantCount()).toBe(1);
    expect(await usedRows()).toBe(90_000 + END_GRANT_ROWS);
    // An old refresh token ends its grant, also with no room.
    await expectError(await refreshWith(other.refresh_token), "invalid_grant");
    expect(await grantCount()).toBe(0);
    expect(await works(next.access_token)).toBe(false);
    expect(await usedRows()).toBe(90_000 + 2 * END_GRANT_ROWS);
  });

  it("has no budget with D1_WRITE_BUDGET=0 (the Workers Paid plan values)", async () => {
    const code = await codeFor();
    await setUsed(10_000_000);
    const paid = { ...env, D1_WRITE_BUDGET: "0" } as AppEnv;
    const ex = await handleRequest(
      oauthPost(TOKEN, exchangeFields(code)),
      paid,
      createExecutionContext(),
    );
    const first = await tokens(ex);
    const rf = await handleRequest(
      oauthPost(TOKEN, {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: PUBLIC_ID,
      }),
      paid,
      createExecutionContext(),
    );
    await tokens(rf);
  });
});

describe("a failed D1 call", () => {
  it("answers server_error with no value of the request", async () => {
    const first = await exchanged();
    const db = wrapDb(env.DB, {
      // The refresh is one batch: the budget gate, the grant, and its rows (review C2).
      beforeBatch: (sqls) => {
        if (sqls.some((sql) => sql.includes("UPDATE oauth_grants")))
          throw new Error(`D1_ERROR: ${first.refresh_token}`);
      },
    });
    const res = await handleRequest(
      oauthPost(TOKEN, {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: PUBLIC_ID,
      }),
      { ...env, DB: db } as AppEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: "server_error",
      error_description: "Something went wrong. Try again.",
    });
    expect(text).not.toContain(first.refresh_token.slice(8));
  });
});

describe("revoke", () => {
  it("ends a grant only for a valid token of the app, and answers 200 for any token", async () => {
    const mine = await exchanged();
    const theirs = await exchanged(CONF_ID);
    const before = await oauthSnapshot();
    for (const token of [
      theirs.access_token,
      theirs.refresh_token,
      "clck_at_unknown",
      `clck_at_${"A".repeat(62)}`,
      `clck_rt_${"A".repeat(62)}`,
      "anything",
    ]) {
      const res = await send(oauthPost(REVOKE, { token, client_id: PUBLIC_ID }));
      expect(res.status, token).toBe(200);
      expect(await res.text()).toBe("");
    }
    expect(await oauthSnapshot()).toBe(before);
    // An old refresh token of the app does not revoke, and does not end the grant.
    const next = await tokens(await refreshWith(mine.refresh_token));
    const middle = await oauthSnapshot();
    expect(
      (await send(oauthPost(REVOKE, { token: mine.refresh_token, client_id: PUBLIC_ID }))).status,
    ).toBe(200);
    expect(await oauthSnapshot()).toBe(middle);
    // The access token of before still revokes (it works).
    expect(
      (await send(oauthPost(REVOKE, { token: mine.access_token, client_id: PUBLIC_ID }))).status,
    ).toBe(200);
    expect(await works(next.access_token)).toBe(false);
    expect(await works(theirs.access_token)).toBe(true);
    // The other app needs its secret to revoke.
    await expectError(
      await send(oauthPost(REVOKE, { token: theirs.access_token, client_id: CONF_ID })),
      "invalid_client",
      401,
    );
    expect(await works(theirs.access_token)).toBe(true);
    expect(await everyValue()).not.toMatch(new RegExp(given.join("|")));
  });
});

describe("secrets", () => {
  it("keeps no token, code, or secret as it is in D1, and hashes each kind", async () => {
    const a = await exchanged();
    await tokens(await refreshWith(a.refresh_token));
    await exchanged(CONF_ID);
    const all = await everyValue();
    for (const value of given) {
      expect(all).not.toContain(value);
      // Not the secret part either.
      expect(all).not.toContain(value.slice(-30));
    }
    const grant = await env.DB.prepare(
      "SELECT access_hash, refresh_hash FROM oauth_grants ORDER BY id LIMIT 1",
    ).first<{
      access_hash: string;
      refresh_hash: string;
    }>();
    expect(grant?.access_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(grant?.refresh_hash).not.toBe(await oauthHash("access", a.refresh_token));
    expect(confApp).toBeGreaterThan(0);
  });
});

describe("the rows of a request (Free plan)", () => {
  it("reads and writes a few rows for each request, with 300 grants on the install", async () => {
    // Many grants of another user: no statement walks them.
    const other = await memberSession("many@example.com", { [primaryId]: "editor" });
    for (let i = 0; i < 300; i++) {
      await env.DB.prepare(
        `INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
           code_hash, refresh_handle_hash, refresh_hash, access_handle_hash, access_hash,
           created_at, expires_at)
         VALUES (?, ?, ?, 'api', 'links:read', 'x', ?, ?, ?, ?, ?, 1, 9e15)`,
      )
        .bind(primaryId, other.userId, confApp, `c${i}`, `rh${i}`, `r${i}`, `ah${i}`, `a${i}`)
        .run();
    }
    const run = async (request: Request) => {
      const meter = readMeter();
      const res = await handleRequest(
        request,
        { ...env, DB: meter.db } as AppEnv,
        createExecutionContext(),
      );
      return { res, read: meter.rowsRead, written: meter.rowsWritten, log: meter.log };
    };
    const code = await codeFor();
    const ex = await run(oauthPost(TOKEN, exchangeFields(code)));
    const body = await tokens(ex.res);
    const rf = await run(
      oauthPost(TOKEN, {
        grant_type: "refresh_token",
        refresh_token: body.refresh_token,
        client_id: PUBLIC_ID,
      }),
    );
    const next = await tokens(rf.res);
    const bad = await run(oauthPost(TOKEN, exchangeFields(`clck_ac_${"Q".repeat(43)}`)));
    expect(bad.res.status).toBe(400);
    const rv = await run(oauthPost(REVOKE, { token: next.access_token, client_id: PUBLIC_ID }));
    expect(rv.res.status).toBe(200);
    const rows = { ex, rf, bad, rv };
    const report = Object.entries(rows)
      .map(
        ([k, v]) =>
          `${k}: read ${v.read}, written ${v.written}\n${v.log.map((l) => `  ${l.rowsRead}/${l.rowsWritten} ${l.sql}`).join("\n")}`,
      )
      .join("\n");
    // Measured: exchange 15 read and 4 written, refresh 17 and 2, an unknown code 3 and 0,
    // revoke 16 and 4. Each is the domain of the host, the switch, the app, the grant, the
    // budget gate, the write, and its rows in `write_usage` (review C2: 4 rows read and 1
    // written more than before), through indexes.
    expect(ex.read, report).toBeLessThanOrEqual(16);
    expect(ex.written, report).toBeLessThanOrEqual(4);
    expect(rf.read, report).toBeLessThanOrEqual(18);
    expect(rf.written, report).toBeLessThanOrEqual(2);
    expect(bad.read, report).toBeLessThanOrEqual(4);
    expect(bad.written, report).toBe(0);
    expect(rv.read, report).toBeLessThanOrEqual(18);
    expect(rv.written, report).toBeLessThanOrEqual(4);
  });
});
