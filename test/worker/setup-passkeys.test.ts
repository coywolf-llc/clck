import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { hashRecoveryCode } from "../../src/auth/recovery-codes";
import { resetDb } from "./helpers/db";
import {
  api,
  cookiesFrom,
  PRIMARY,
  passkeySignIn,
  SETUP_TOKEN,
  setupOwner,
} from "./helpers/request";
import { SoftAuthenticator } from "./helpers/webauthn-authenticator";

type Options = Parameters<SoftAuthenticator["authenticate"]>[0];

async function signInOptions(): Promise<{ challengeId: string; options: Options }> {
  return (await (await api("/auth/passkey/options", { body: {} })).json()) as {
    challengeId: string;
    options: Options;
  };
}

describe("setup", () => {
  beforeEach(resetDb);

  it("works one time, then says Not available", async () => {
    expect(await (await api("/setup/status")).json()).toEqual({ available: true });
    const owner = await setupOwner();
    expect(owner.recoveryCodes).toHaveLength(10);
    expect(owner.cookie).toMatch(/^__Host-clck_session=/);
    expect(await (await api("/setup/status")).json()).toEqual({ available: false });
    const again = await api("/setup/options", {
      body: { token: SETUP_TOKEN, email: "x@example.com" },
    });
    expect(again.status).toBe(404);
  });

  it("makes the owner, the passkey, and the primary domain row", async () => {
    await setupOwner();
    const user = await env.DB.prepare("SELECT email, role FROM users").first();
    expect(user).toEqual({ email: "owner@example.com", role: "owner" });
    const domain = await env.DB.prepare("SELECT hostname, is_primary FROM domains").first();
    expect(domain).toEqual({ hostname: "links.example.com", is_primary: 1 });
    const passkey = await env.DB.prepare("SELECT name FROM passkeys").first();
    expect(passkey).toEqual({ name: "Test key" });
  });

  it("is not available when SETUP_TOKEN is not set", async () => {
    const res = await api("/setup/status", { env: { SETUP_TOKEN: undefined } });
    expect(await res.json()).toEqual({ available: false });
    const opt = await api("/setup/options", {
      body: { token: "", email: "x@example.com" },
      env: { SETUP_TOKEN: undefined },
    });
    expect(opt.status).toBe(404);
  });

  it("refuses a wrong token", async () => {
    const res = await api("/setup/options", { body: { token: "wrong", email: "x@example.com" } });
    expect(res.status).toBe(403);
  });

  it("lets only one of two setups at the same time win", async () => {
    const a = await SoftAuthenticator.create();
    const b = await SoftAuthenticator.create();
    const startA = (await (
      await api("/setup/options", { body: { token: SETUP_TOKEN, email: "a@example.com" } })
    ).json()) as { challengeId: string; options: Parameters<SoftAuthenticator["register"]>[0] };
    const startB = (await (
      await api("/setup/options", { body: { token: SETUP_TOKEN, email: "b@example.com" } })
    ).json()) as typeof startA;
    const [ra, rb] = await Promise.all([
      api("/setup/verify", {
        body: {
          token: SETUP_TOKEN,
          challengeId: startA.challengeId,
          response: await a.register(startA.options, PRIMARY),
        },
      }),
      api("/setup/verify", {
        body: {
          token: SETUP_TOKEN,
          challengeId: startB.challengeId,
          response: await b.register(startB.options, PRIMARY),
        },
      }),
    ]);
    expect([ra.status, rb.status].sort()).toEqual([201, 404]);
    const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n");
    expect(users).toBe(1);
    const passkeys = await env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys").first<number>("n");
    expect(passkeys).toBe(1);
  });

  it("stores recovery codes as hashes", async () => {
    const owner = await setupOwner();
    const rows = await env.DB.prepare("SELECT code_hash FROM recovery_codes").all<{
      code_hash: string;
    }>();
    expect(rows.results).toHaveLength(10);
    const plain = owner.recoveryCodes[0] as string;
    for (const r of rows.results) expect(r.code_hash).not.toContain(plain.replace(/-/g, ""));
    expect(rows.results.map((r) => r.code_hash)).toContain(await hashRecoveryCode(plain));
  });

  it("refuses a passkey without user verification", async () => {
    const authenticator = await SoftAuthenticator.create();
    const start = (await (
      await api("/setup/options", { body: { token: SETUP_TOKEN, email: "x@example.com" } })
    ).json()) as { challengeId: string; options: Parameters<SoftAuthenticator["register"]>[0] };
    const response = await authenticator.register(start.options, PRIMARY, { uv: false });
    const res = await api("/setup/verify", {
      body: { token: SETUP_TOKEN, challengeId: start.challengeId, response },
    });
    expect(res.status).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<number>("n")).toBe(0);
  });
});

describe("passkey sign-in", () => {
  beforeEach(resetDb);

  it("makes a session", async () => {
    const owner = await setupOwner();
    const res = await passkeySignIn(owner.authenticator);
    expect(res.status).toBe(200);
    const cookie = cookiesFrom(res);
    const me = await api("/me", { cookie });
    expect(me.status).toBe(200);
    const body = (await me.json()) as { user: { email: string }; methods: { passkeys: number } };
    expect(body.user.email).toBe("owner@example.com");
    expect(body.methods.passkeys).toBe(1);
  });

  it("fails with a wrong challenge, origin, RP ID, or without user verification", async () => {
    const { authenticator } = await setupOwner();
    const cases: Parameters<SoftAuthenticator["authenticate"]>[2][] = [
      { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      { rpId: "evil.example" },
      { uv: false },
    ];
    for (const overrides of cases) {
      const { challengeId, options } = await signInOptions();
      const response = await authenticator.authenticate(options, PRIMARY, overrides);
      const res = await api("/auth/passkey/verify", { body: { challengeId, response } });
      expect(res.status).toBe(400);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
    const { challengeId, options } = await signInOptions();
    const response = await authenticator.authenticate(options, "https://evil.example");
    expect((await api("/auth/passkey/verify", { body: { challengeId, response } })).status).toBe(
      400,
    );
  });

  it("returns 404 for an unknown credential", async () => {
    await setupOwner();
    const stranger = await SoftAuthenticator.create();
    const { challengeId, options } = await signInOptions();
    const response = await stranger.authenticate(options, PRIMARY);
    const res = await api("/auth/passkey/verify", { body: { challengeId, response } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "unknown_credential" } });
  });

  it("does not accept the same challenge two times", async () => {
    const { authenticator } = await setupOwner();
    const { challengeId, options } = await signInOptions();
    const response = await authenticator.authenticate(options, PRIMARY);
    expect((await api("/auth/passkey/verify", { body: { challengeId, response } })).status).toBe(
      200,
    );
    const again = await authenticator.authenticate(options, PRIMARY);
    expect(
      (await api("/auth/passkey/verify", { body: { challengeId, response: again } })).status,
    ).toBe(400);
  });

  it("signs out", async () => {
    const owner = await setupOwner();
    const out = await api("/auth/sign-out", { body: {}, cookie: owner.cookie });
    expect(out.status).toBe(204);
    expect(out.headers.getSetCookie()[0]).toMatch(/Max-Age=0/);
    expect((await api("/me", { cookie: owner.cookie })).status).toBe(401);
  });

  it("needs a session for /me", async () => {
    expect((await api("/me")).status).toBe(401);
  });
});
