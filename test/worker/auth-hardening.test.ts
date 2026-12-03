import { createExecutionContext, env } from "cloudflare:test";
import { Secret, TOTP } from "otpauth";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { readSignedChallenge, signChallenge } from "../../src/auth/challenges";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import {
  addPasskey,
  api,
  cookiesFrom,
  type Owner,
  PRIMARY,
  passkeySignIn,
  setupOwner,
} from "./helpers/request";
import type { SoftAuthenticator } from "./helpers/webauthn-authenticator";

const appEnv = env as AppEnv;
const PASSWORD = "a long enough password";
const EMAIL = "owner@example.com";

function code(secret: string, offsetSteps = 0): string {
  return new TOTP({
    secret: Secret.fromBase32(secret),
    digits: 6,
    period: 30,
    algorithm: "SHA1",
  }).generate({ timestamp: Date.now() + offsetSteps * 30_000 });
}

/** Sets up TOTP and a password for the owner. Returns the TOTP secret. */
async function withTotpAndPassword(owner: Owner): Promise<string> {
  const start = await api("/account/totp/start", { body: {}, cookie: owner.cookie });
  const { secret } = (await start.json()) as { secret: string };
  await api("/account/totp/confirm", { body: { code: code(secret) }, cookie: owner.cookie });
  const set = await api("/account/password", {
    method: "PUT",
    body: { password: PASSWORD },
    cookie: owner.cookie,
  });
  expect(set.status).toBe(200);
  return secret;
}

async function count(sql: string): Promise<number> {
  return (await env.DB.prepare(sql).first<number>("n")) ?? 0;
}

const failedEvents = () =>
  count("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'sign_in_failed'");

async function signInOptions() {
  const res = await api("/auth/passkey/options", { body: {} });
  return (await res.json()) as {
    challengeId: string;
    options: Parameters<SoftAuthenticator["authenticate"]>[0];
  };
}

describe("lockout with requests in parallel", () => {
  let owner: Owner;
  let secret: string;
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    secret = await withTotpAndPassword(owner);
  });

  it("checks at most 5 second-factor codes, and a right code after them does not sign in", async () => {
    const p = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    const { pendingId } = (await p.json()) as { pendingId: string };
    const right = code(secret, 1);
    const wrong = Array.from({ length: 20 }, (_, i) => String(100000 + i)).filter(
      (g) => g !== right,
    );
    const results = await Promise.all(
      [...wrong, right].map((g) => api("/auth/second-factor", { body: { pendingId, code: g } })),
    );
    expect(results.map((r) => r.status)).toEqual(results.map(() => 401));
    expect(cookiesFrom(results.at(-1) as Response)).not.toContain("__Host-clck_session=");
    expect(await failedEvents()).toBe(5);
    expect(await count("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
    // The account is locked now: the right code and the right password do not work.
    const after = await api("/auth/second-factor", { body: { pendingId, code: code(secret, 2) } });
    expect(after.status).toBe(401);
    const password = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    expect(password.status).toBe(401);
  });

  it("checks at most 5 passwords", async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api("/auth/password", { body: { email: EMAIL, password: `wrong password ${i}` } }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(results.map(() => 401));
    expect(await failedEvents()).toBe(5);
    const right = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    expect(right.status).toBe(401);
    expect(await right.json()).toEqual(await (results[0] as Response).json());
  });

  it("does not count a correct password as a failed attempt", async () => {
    for (let i = 0; i < 8; i++) {
      const res = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
      expect(res.status).toBe(200);
    }
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(0);
  });

  it("does not count a correct password of an account without an authenticator app", async () => {
    // That state should not exist: a password is set only after the app is confirmed.
    await env.DB.prepare("DELETE FROM totp").run();
    for (let i = 0; i < 8; i++) {
      const res = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
      expect(res.status).toBe(401);
    }
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE locked_until IS NOT NULL")).toBe(0);
  });

  it("does not give more second-factor attempts for a correct password", async () => {
    const first = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    const { pendingId } = (await first.json()) as { pendingId: string };
    for (let i = 0; i < 4; i++) {
      await api("/auth/second-factor", { body: { pendingId, code: "000000" } });
      await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    }
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(4);
    await api("/auth/second-factor", { body: { pendingId, code: "000000" } });
    const locked = await api("/auth/second-factor", { body: { pendingId, code: code(secret, 1) } });
    expect(locked.status).toBe(401);
  });

  it("runs the same number of database statements for an unknown email and a wrong password", async () => {
    async function statements(email: string): Promise<string[]> {
      const seen: string[] = [];
      const db = new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              seen.push(sql.trim().split(/\s+/)[0] as string);
              return target.prepare(sql);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const ctx = createExecutionContext();
      const waited: Promise<unknown>[] = [];
      const res = await handleRequest(
        new Request(`${PRIMARY}/admin/api/auth/password`, {
          method: "POST",
          headers: { Origin: PRIMARY, "Content-Type": "application/json" },
          body: JSON.stringify({ email, password: "wrong password here" }),
        }),
        { ...env, DB: db } as AppEnv,
        {
          ...ctx,
          waitUntil: (p: Promise<unknown>) => waited.push(p),
          passThroughOnException: () => {},
        } as unknown as ExecutionContext,
      );
      expect(res.status).toBe(401);
      // Statements that run before the answer. The audit row comes after it.
      const before = [...seen];
      await Promise.all(waited);
      return before.filter((s) => s !== "INSERT");
    }
    const unknown = await statements("nobody@example.com");
    const wrong = await statements(EMAIL);
    expect(unknown).toEqual(["SELECT", "UPDATE"]);
    expect(wrong).toEqual(unknown);
    expect(await failedEvents()).toBe(1);
  });
});

describe("passkey sign-in challenge", () => {
  beforeEach(resetDb);

  it("writes nothing to the database for sign-in options", async () => {
    await setupOwner();
    const rows = () => count("SELECT COUNT(*) AS n FROM auth_challenges");
    const before = await rows();
    for (let i = 0; i < 5; i++) await signInOptions();
    expect(await rows()).toBe(before);
  });

  it("refuses a second passkey answer for the same challenge", async () => {
    const { authenticator } = await setupOwner();
    const { challengeId, options } = await signInOptions();
    const first = await authenticator.authenticate(options, PRIMARY);
    const ok = await api("/auth/passkey/verify", { body: { challengeId, response: first } });
    expect(ok.status).toBe(200);
    // A new, valid signature for the same challenge: only the "used" row stops it.
    const second = await authenticator.authenticate(options, PRIMARY);
    const replay = await api("/auth/passkey/verify", { body: { challengeId, response: second } });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: { code: "challenge_expired" } });
    expect(replay.headers.get("Set-Cookie")).toBeNull();
    // The same answer again is refused too.
    const same = await api("/auth/passkey/verify", { body: { challengeId, response: first } });
    expect(same.status).toBe(400);
  });

  it("refuses a changed or forged challenge ID", async () => {
    const { authenticator } = await setupOwner();
    const { challengeId, options } = await signInOptions();
    const response = await authenticator.authenticate(options, PRIMARY);
    const [payload, signature] = challengeId.split(".") as [string, string];
    const other = await signChallenge(
      { ...appEnv, SESSION_SECRET: "another-session-secret-0123456789" },
      "passkey_auth",
      options.challenge,
    );
    const forged = btoa(
      JSON.stringify({ k: "passkey_auth", c: options.challenge, e: Date.now() + 60_000 }),
    ).replace(/=+$/, "");
    // The last character holds 2 unused bits, so change the one before it.
    const changed = `${payload}.${signature.slice(0, -2)}${signature.at(-2) === "A" ? "B" : "A"}${signature.slice(-1)}`;
    expect(changed).not.toBe(challengeId);
    for (const bad of [changed, `${forged}.${signature}`, other, payload, "", "x".repeat(2000)]) {
      const res = await api("/auth/passkey/verify", { body: { challengeId: bad, response } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "challenge_expired" } });
    }
  });

  it("refuses an expired challenge ID and one of another kind", async () => {
    const { authenticator } = await setupOwner();
    const { options } = await signInOptions();
    const response = await authenticator.authenticate(options, PRIMARY);
    const expired = await signChallenge(appEnv, "passkey_auth", options.challenge, -1000);
    const setupKind = await signChallenge(appEnv, "setup", options.challenge);
    for (const challengeId of [expired, setupKind]) {
      const res = await api("/auth/passkey/verify", { body: { challengeId, response } });
      expect(res.status).toBe(400);
    }
    const now = Date.now();
    const id = await signChallenge(appEnv, "passkey_auth", "abc", 1000, now);
    expect(await readSignedChallenge(appEnv, id, "passkey_auth", now + 999)).toEqual({
      challenge: "abc",
      expiresAt: now + 1000,
    });
    expect(await readSignedChallenge(appEnv, id, "passkey_auth", now + 1000)).toBeNull();
  });

  it("does not take a session cookie as a challenge ID", async () => {
    const owner = await setupOwner();
    const value = owner.cookie.split("=")[1] as string;
    expect(await readSignedChallenge(appEnv, value, "passkey_auth")).toBeNull();
  });
});

describe("sign-out", () => {
  beforeEach(resetDb);

  it("does not send Clear-Site-Data, so the trust cookie stays", async () => {
    const owner = await setupOwner();
    const out = await api("/auth/sign-out", { body: {}, cookie: owner.cookie });
    expect(out.status).toBe(204);
    expect(out.headers.get("Clear-Site-Data")).toBeNull();
    const cookies = out.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^__Host-clck_session=;.*Max-Age=0/);
  });
});

describe("credential changes end trust and other sessions", () => {
  let owner: Owner;
  let secret: string;
  let other: string;
  let trust: string;

  /** A trusted browser and a second session, like another device of the same user. */
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    secret = await withTotpAndPassword(owner);
    const p = await api("/auth/password", { body: { email: EMAIL, password: PASSWORD } });
    const { pendingId } = (await p.json()) as { pendingId: string };
    const done = await api("/auth/second-factor", {
      body: { pendingId, code: code(secret, 1), trust: true },
    });
    expect(done.status).toBe(200);
    const cookies = cookiesFrom(done).split("; ");
    other = cookies.find((c) => c.startsWith("__Host-clck_session=")) as string;
    trust = cookies.find((c) => c.startsWith("__Host-clck_trust=")) as string;
    expect((await api("/me", { cookie: other })).status).toBe(200);
  });

  const trusted = () => count("SELECT COUNT(*) AS n FROM trusted_browsers");

  async function expectRevoked(): Promise<void> {
    expect((await api("/me", { cookie: other })).status).toBe(401);
    expect((await api("/me", { cookie: owner.cookie })).status).toBe(200);
    expect(await trusted()).toBe(0);
  }

  it("when a password is set", async () => {
    const res = await api("/account/password", {
      method: "PUT",
      body: { password: "another long password" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(200);
    await expectRevoked();
    // The old trust cookie no longer skips the second factor.
    const again = await api("/auth/password", {
      body: { email: EMAIL, password: "another long password" },
      cookie: trust,
    });
    expect(await again.json()).toMatchObject({ secondFactor: true });
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("when the password is removed", async () => {
    const res = await api("/account/password", { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(204);
    await expectRevoked();
  });

  it("when the authenticator app is removed", async () => {
    const res = await api("/account/totp", { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(204);
    await expectRevoked();
  });

  it("ends other sessions, and keeps trust, when a passkey is removed", async () => {
    // A user always keeps one passkey, so a second one is added first.
    await addPasskey(owner.cookie);
    const id = await env.DB.prepare("SELECT id FROM passkeys ORDER BY id").first<number>("id");
    const res = await api(`/account/passkeys/${id}`, { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(204);
    expect((await api("/me", { cookie: other })).status).toBe(401);
    expect((await api("/me", { cookie: owner.cookie })).status).toBe(200);
    expect(await trusted()).toBe(1);
  });

  it("keeps the sessions of other users", async () => {
    const row = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('viewer@example.com', 'v-handle', 'viewer', ?) RETURNING id",
    )
      .bind(Date.now())
      .first<{ id: number }>();
    const { setCookie } = await createSession(appEnv, (row as { id: number }).id, null);
    await api("/account/password", { method: "DELETE", cookie: owner.cookie });
    expect((await api("/me", { cookie: setCookie.split(";")[0] as string })).status).toBe(200);
  });
});

describe("setup token", () => {
  beforeEach(resetDb);

  it("refuses a SETUP_TOKEN shorter than 16 characters with a config error", async () => {
    for (const path of ["/setup/options", "/setup/verify"]) {
      const res = await api(path, {
        body: { token: "short", email: EMAIL },
        env: { SETUP_TOKEN: "short" },
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("config");
      expect(body.error.message).toMatch(/SETUP_TOKEN.*at least 16 characters/);
    }
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(0);
  });

  it("still signs in with a passkey after setup", async () => {
    const owner = await setupOwner();
    expect((await passkeySignIn(owner.authenticator)).status).toBe(200);
  });
});

describe("body limits of the routes without a session", () => {
  beforeEach(resetDb);

  const KB = 1024;
  /** A JSON body of `bytes` bytes. */
  const padded = (bytes: number) => ({ pad: "x".repeat(bytes - '{"pad":""}'.length) });

  const SIGN_IN: [path: string, max: number][] = [
    ["/auth/passkey/verify", 16 * KB],
    ["/auth/password", 16 * KB],
    ["/auth/second-factor", 16 * KB],
    ["/auth/recovery", 16 * KB],
    ["/auth/invite/options", 16 * KB],
    // A new passkey: the attestation of an authenticator gets more room.
    ["/auth/invite/verify", 64 * KB],
  ];
  const SETUP: [path: string, max: number][] = [
    ["/setup/options", 16 * KB],
    ["/setup/verify", 64 * KB],
  ];

  async function expectLimit(path: string, max: number): Promise<void> {
    const over = await api(path, { body: padded(max + 1) });
    expect(over.status, path).toBe(413);
    expect(await over.json(), path).toMatchObject({ error: { code: "too_large" } });
    // A body of exactly the limit is read: the route answers for its content.
    const fits = await api(path, { body: padded(max) });
    expect(fits.status, path).not.toBe(413);
    expect(fits.status, path).toBeGreaterThanOrEqual(400);
    expect(fits.status, path).toBeLessThan(500);
  }

  it("answer 413 to a body over the limit, with an account", async () => {
    await setupOwner();
    const before = await count("SELECT COUNT(*) AS n FROM auth_events");
    const challenges = await count("SELECT COUNT(*) AS n FROM auth_challenges");
    for (const [path, max] of SIGN_IN) await expectLimit(path, max);
    // Nothing was written or counted for the refused bodies.
    expect(await count("SELECT COUNT(*) AS n FROM auth_events")).toBe(before);
    expect(await count("SELECT COUNT(*) AS n FROM auth_challenges")).toBe(challenges);
    expect(await count("SELECT COALESCE(SUM(failed_attempts), 0) AS n FROM users")).toBe(0);
  });

  it("answer 413 to a body over the limit, at the first run", async () => {
    for (const [path, max] of SETUP) await expectLimit(path, max);
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM auth_challenges")).toBe(0);
    // A real setup and a real sign-in fit.
    const owner = await setupOwner();
    expect((await passkeySignIn(owner.authenticator)).status).toBe(200);
  });

  it("stop the read at the limit when the body has no Content-Length", async () => {
    await setupOwner();
    for (const [path, max] of [...SIGN_IN, ...SETUP]) {
      let pulled = 0;
      const piece = new TextEncoder().encode(" ".repeat(8 * KB));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += piece.byteLength;
          if (pulled > 16 * KB * KB) controller.close();
          else controller.enqueue(piece);
        },
      });
      const res = await handleRequest(
        new Request(`${PRIMARY}/admin/api${path}`, {
          method: "POST",
          headers: { Origin: PRIMARY, "Content-Type": "application/json" },
          body: stream,
          duplex: "half",
        } as RequestInit),
        appEnv,
        createExecutionContext(),
      );
      // The setup routes are closed after the first run, before a body is read.
      if (path.startsWith("/setup/")) {
        expect(res.status, path).not.toBe(413);
        expect(pulled, path).toBeLessThan(max + 64 * KB);
        continue;
      }
      expect(res.status, path).toBe(413);
      expect(pulled, path).toBeLessThan(max + 64 * KB);
    }
  });
});
