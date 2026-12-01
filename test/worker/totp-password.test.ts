import { env } from "cloudflare:test";
import { Secret, TOTP } from "otpauth";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDb } from "./helpers/db";
import { addPasskey, api, cookiesFrom, type Owner, setupOwner } from "./helpers/request";

const PASSWORD = "a long enough password";

function code(secret: string, offsetSteps = 0): string {
  return new TOTP({
    secret: Secret.fromBase32(secret),
    digits: 6,
    period: 30,
    algorithm: "SHA1",
  }).generate({
    timestamp: Date.now() + offsetSteps * 30_000,
  });
}

/** Sets up TOTP and a password for the owner. Returns the TOTP secret. */
async function withTotpAndPassword(owner: Owner): Promise<string> {
  const start = await api("/account/totp/start", { body: {}, cookie: owner.cookie });
  expect(start.status).toBe(200);
  const { secret, uri } = (await start.json()) as { secret: string; uri: string };
  expect(uri).toMatch(/^otpauth:\/\/totp\/CLCK:/);
  const confirm = await api("/account/totp/confirm", {
    body: { code: code(secret) },
    cookie: owner.cookie,
  });
  expect(confirm.status).toBe(200);
  const set = await api("/account/password", {
    method: "PUT",
    body: { password: PASSWORD },
    cookie: owner.cookie,
  });
  expect(set.status).toBe(200);
  return secret;
}

async function passwordStep(email = "owner@example.com", password = PASSWORD, cookie?: string) {
  const res = await api("/auth/password", {
    body: { email, password },
    ...(cookie ? { cookie } : {}),
  });
  return {
    res,
    body: (await res.json()) as {
      secondFactor?: boolean;
      pendingId?: string;
      error?: { code: string; message: string };
    },
  };
}

describe("authenticator app and password", () => {
  let owner: Owner;
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
  });

  it("does not allow a password before the authenticator app is confirmed", async () => {
    const res = await api("/account/password", {
      method: "PUT",
      body: { password: PASSWORD },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(409);
    await api("/account/totp/start", { body: {}, cookie: owner.cookie });
    const still = await api("/account/password", {
      method: "PUT",
      body: { password: PASSWORD },
      cookie: owner.cookie,
    });
    expect(still.status).toBe(409);
  });

  it("refuses a short password", async () => {
    await withTotpAndPassword(owner);
    const res = await api("/account/password", {
      method: "PUT",
      body: { password: "short" },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(400);
  });

  it("stores the authenticator secret encrypted", async () => {
    const secret = await withTotpAndPassword(owner);
    const row = await env.DB.prepare("SELECT secret_encrypted FROM totp").first<string>(
      "secret_encrypted",
    );
    expect(row).toMatch(/^v1\./);
    expect(row).not.toContain(secret);
  });

  it("makes no session after the password alone", async () => {
    await withTotpAndPassword(owner);
    const { res, body } = await passwordStep();
    expect(res.status).toBe(200);
    expect(body.secondFactor).toBe(true);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("accepts a TOTP code one time in its window", async () => {
    const secret = await withTotpAndPassword(owner);
    const next = code(secret, 1);
    const first = await passwordStep();
    const ok = await api("/auth/second-factor", {
      body: { pendingId: first.body.pendingId, code: next },
    });
    expect(ok.status).toBe(200);
    expect(cookiesFrom(ok)).toMatch(/__Host-clck_session=/);
    const second = await passwordStep();
    const again = await api("/auth/second-factor", {
      body: { pendingId: second.body.pendingId, code: next },
    });
    expect(again.status).toBe(401);
  });

  it("accepts a recovery code as the second factor, one time", async () => {
    await withTotpAndPassword(owner);
    const recovery = owner.recoveryCodes[3] as string;
    const first = await passwordStep();
    const ok = await api("/auth/second-factor", {
      body: { pendingId: first.body.pendingId, code: recovery.toUpperCase(), method: "recovery" },
    });
    expect(ok.status).toBe(200);
    const second = await passwordStep();
    const again = await api("/auth/second-factor", {
      body: { pendingId: second.body.pendingId, code: recovery, method: "recovery" },
    });
    expect(again.status).toBe(401);
  });

  it("counts wrong codes for the lock", async () => {
    const secret = await withTotpAndPassword(owner);
    const { body } = await passwordStep();
    for (let i = 0; i < 5; i++) {
      const res = await api("/auth/second-factor", {
        body: { pendingId: body.pendingId, code: "000000" },
      });
      expect(res.status).toBe(401);
    }
    const locked = await api("/auth/second-factor", {
      body: { pendingId: body.pendingId, code: code(secret, 1) },
    });
    expect(locked.status).toBe(401);
    expect((await passwordStep()).res.status).toBe(401);
  });

  it("gives the same answer for an unknown email and a wrong password", async () => {
    await withTotpAndPassword(owner);
    const unknown = await passwordStep("nobody@example.com", PASSWORD);
    const wrong = await passwordStep("owner@example.com", "wrong password here");
    expect(unknown.res.status).toBe(401);
    expect(wrong.res.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it("skips the second factor in a trusted browser", async () => {
    const secret = await withTotpAndPassword(owner);
    const first = await passwordStep();
    const ok = await api("/auth/second-factor", {
      body: { pendingId: first.body.pendingId, code: code(secret, 1), trust: true },
    });
    const trust = ok.headers.getSetCookie().find((c) => c.startsWith("__Host-clck_trust="));
    expect(trust).toBeDefined();
    const trustCookie = (trust as string).split(";")[0] as string;
    const { res } = await passwordStep("owner@example.com", PASSWORD, trustCookie);
    expect(res.status).toBe(200);
    expect(cookiesFrom(res)).toMatch(/__Host-clck_session=/);
  });

  it("removes the password with the authenticator app", async () => {
    await withTotpAndPassword(owner);
    const res = await api("/account/totp", { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(204);
    const user = await env.DB.prepare("SELECT password_hash FROM users").first<string | null>(
      "password_hash",
    );
    expect(user).toBeNull();
  });
});

describe("account", () => {
  let owner: Owner;
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
  });

  async function passkeyIds(): Promise<number[]> {
    const list = (await (await api("/account/passkeys", { cookie: owner.cookie })).json()) as {
      passkeys: { id: number }[];
    };
    return list.passkeys.map((p) => p.id);
  }

  it("does not remove the last passkey", async () => {
    const [id] = await passkeyIds();
    const res = await api(`/account/passkeys/${id}`, { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: "last_passkey",
        message: "This is your last passkey. Add another passkey first.",
      },
    });
  });

  it("does not remove the last passkey when a password and an authenticator app exist", async () => {
    await withTotpAndPassword(owner);
    const [id] = await passkeyIds();
    const res = await api(`/account/passkeys/${id}`, { method: "DELETE", cookie: owner.cookie });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "last_passkey" } });
    expect(await passkeyIds()).toEqual([id]);
  });

  it("removes a passkey while another one stays, and then keeps the last one", async () => {
    await addPasskey(owner.cookie);
    const [first, second] = await passkeyIds();
    const ok = await api(`/account/passkeys/${first}`, { method: "DELETE", cookie: owner.cookie });
    expect(ok.status).toBe(204);
    const last = await api(`/account/passkeys/${second}`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(last.status).toBe(409);
    expect(await passkeyIds()).toEqual([second]);
  });

  it("needs a recent sign-in for sensitive changes", async () => {
    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ?")
      .bind(16 * 60 * 1000)
      .run();
    const res = await api("/account/recovery-codes", { body: {}, cookie: owner.cookie });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "reauth_required" } });
    const rename = await api("/account/passkeys/1", {
      method: "PATCH",
      body: { name: "x" },
      cookie: owner.cookie,
    });
    expect(rename.status).not.toBe(403);
  });

  it("makes new recovery codes and the old ones stop working", async () => {
    const res = await api("/account/recovery-codes", { body: {}, cookie: owner.cookie });
    const { recoveryCodes } = (await res.json()) as { recoveryCodes: string[] };
    expect(recoveryCodes).toHaveLength(10);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM recovery_codes").first<number>(
      "n",
    );
    expect(rows).toBe(10);
    expect(recoveryCodes).not.toContain(owner.recoveryCodes[0]);
  });

  it("lists sessions and signs out another one", async () => {
    const list = (await (await api("/account/sessions", { cookie: owner.cookie })).json()) as {
      sessions: { id: string; current: boolean }[];
    };
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0]?.current).toBe(true);
    const res = await api(`/account/sessions/${list.sessions[0]?.id}`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(res.status).toBe(204);
    expect((await api("/me", { cookie: owner.cookie })).status).toBe(401);
  });

  it("needs a session", async () => {
    expect((await api("/account/passkeys")).status).toBe(401);
  });
});
