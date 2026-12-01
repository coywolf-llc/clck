import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { api, cookiesFrom, type Owner, PRIMARY, setupOwner } from "./helpers/request";

const EMAIL = "owner@example.com";
const WRONG = {
  error: {
    code: "invalid_credentials",
    message:
      "The email or recovery code is not correct. After 5 failed attempts, sign-in is locked for 15 minutes.",
  },
};

async function count(sql: string): Promise<number> {
  return (await env.DB.prepare(sql).first<number>("n")) ?? 0;
}
const failedEvents = () =>
  count("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'sign_in_failed'");
const unusedCodes = () => count("SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL");
const recover = (email: string, code: unknown) => api("/auth/recovery", { body: { email, code } });

describe("sign-in with a recovery code", () => {
  let owner: Owner;
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
  });

  it("makes a session for a passkey-only user and uses the code one time", async () => {
    const code = owner.recoveryCodes[0] as string;
    const res = await recover(" Owner@Example.com ", code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      user: { id: owner.userId, email: EMAIL, role: "owner" },
      recovered: true,
      recoveryCodesLeft: 9,
    });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^__Host-clck_session=/);
    expect(await count("SELECT COUNT(*) AS n FROM trusted_browsers")).toBe(0);
    expect(
      await count("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'recovery_code_used'"),
    ).toBe(1);

    // The new session is fresh, so the user can add a passkey with it.
    const me = await api("/me", { cookie: cookiesFrom(res) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      methods: { recoveryCodes: 9 },
      session: { fresh: true },
    });

    // The same code does not work again.
    const again = await recover(EMAIL, code);
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual(WRONG);
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(await unusedCodes()).toBe(9);
  });

  it("takes a code without hyphens and in uppercase", async () => {
    const code = (owner.recoveryCodes[1] as string).replaceAll("-", "").toUpperCase();
    expect((await recover(EMAIL, code)).status).toBe(200);
  });

  it("resets the failed attempts on success", async () => {
    for (let i = 0; i < 4; i++) await recover(EMAIL, `wrong-code-${i}`);
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(4);
    expect((await recover(EMAIL, owner.recoveryCodes[0])).status).toBe(200);
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(0);
  });

  it("gives the same answer for an unknown email, a wrong code, and no code", async () => {
    const unknown = await recover("nobody@example.com", owner.recoveryCodes[0]);
    const wrong = await recover(EMAIL, "aaaa-bbbb-cccc");
    const empty = await recover(EMAIL, "");
    const notText = await recover(EMAIL, 12345);
    for (const res of [unknown, wrong, empty, notText]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(WRONG);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect(await unusedCodes()).toBe(10);
    // Only the wrong code is a checked attempt.
    expect(await failedEvents()).toBe(1);
    expect(await count("SELECT failed_attempts AS n FROM users")).toBe(1);
  });

  it("does not take the code of another user", async () => {
    await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('viewer@example.com', 'v-handle', 'viewer', ?)",
    )
      .bind(Date.now())
      .run();
    const res = await recover("viewer@example.com", owner.recoveryCodes[0]);
    expect(res.status).toBe(401);
    expect(await unusedCodes()).toBe(10);
  });

  it("checks at most 5 codes in parallel, and a right code after them does not sign in", async () => {
    const right = owner.recoveryCodes[0] as string;
    const wrong = Array.from({ length: 20 }, (_, i) => `aaaa-bbbb-${1000 + i}`);
    const results = await Promise.all([...wrong, right].map((c) => recover(EMAIL, c)));
    expect(results.map((r) => r.status)).toEqual(results.map(() => 401));
    for (const r of results) expect(r.headers.getSetCookie()).toEqual([]);
    expect(await failedEvents()).toBe(5);
    expect(await count("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
    // The account is locked now: a right code gets the same answer and stays unused.
    const after = await recover(EMAIL, owner.recoveryCodes[1]);
    expect(after.status).toBe(401);
    expect(await after.json()).toEqual(WRONG);
    expect(await unusedCodes()).toBe(10);
    expect(await failedEvents()).toBe(5);
  });

  it("works again after the lock ends", async () => {
    for (let i = 0; i < 5; i++) await recover(EMAIL, `wrong-code-${i}`);
    expect((await recover(EMAIL, owner.recoveryCodes[0])).status).toBe(401);
    await env.DB.prepare("UPDATE users SET locked_until = ?")
      .bind(Date.now() - 1)
      .run();
    expect((await recover(EMAIL, owner.recoveryCodes[0])).status).toBe(200);
  });

  it("runs the same database statements for an unknown email and a wrong code", async () => {
    async function statements(email: string): Promise<string[]> {
      const seen: string[] = [];
      const db = new Proxy(env.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              seen.push(sql.trim().split(/\s+/).slice(0, 2).join(" "));
              return target.prepare(sql);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const ctx = createExecutionContext();
      const waited: Promise<unknown>[] = [];
      const res = await handleRequest(
        new Request(`${PRIMARY}/admin/api/auth/recovery`, {
          method: "POST",
          headers: { Origin: PRIMARY, "Content-Type": "application/json" },
          body: JSON.stringify({ email, code: "aaaa-bbbb-cccc" }),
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
      return before.filter((s) => !s.startsWith("INSERT"));
    }
    const unknown = await statements("nobody@example.com");
    const wrong = await statements(EMAIL);
    expect(unknown).toEqual(["SELECT *", "UPDATE users", "UPDATE recovery_codes"]);
    expect(wrong).toEqual(unknown);
    expect(await failedEvents()).toBe(1);
  });
});
