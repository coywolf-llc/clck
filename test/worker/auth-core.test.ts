import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { createChallenge, useChallenge } from "../../src/auth/challenges";
import { decrypt, encrypt, signValue, verifySignedValue } from "../../src/auth/crypto";
import { logEvent } from "../../src/auth/events";
import { isLocked, LOCK_MS, recordSuccess, release, reserve } from "../../src/auth/lockout";
import {
  dummyVerify,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../../src/auth/password";
import { createSession, readSession, SESSION_COOKIE } from "../../src/auth/sessions";
import { uaSummary } from "../../src/auth/ua-summary";
import { findUserById } from "../../src/db/users";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";

const appEnv = env as AppEnv;

async function seedUser(email = "owner@example.com"): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES (?, ?, 'owner', ?) RETURNING id",
  )
    .bind(email, crypto.randomUUID(), Date.now())
    .first<{ id: number }>();
  return (row as { id: number }).id;
}

function cookieRequest(setCookie: string, headers: Record<string, string> = {}): Request {
  const value = setCookie.split(";")[0] as string;
  return new Request("https://links.example.com/admin/api/me", {
    headers: { Cookie: value, ...headers },
  });
}

describe("passwords", () => {
  it("hashes and verifies, and refuses a wrong password", async () => {
    const stored = await hashPassword(appEnv, "correct horse battery");
    expect(stored).toMatch(/^pbkdf2-sha256\$i=100000\$p=1\$/);
    expect(await verifyPassword(appEnv, "correct horse battery", stored)).toBe(true);
    expect(await verifyPassword(appEnv, "correct horse batterY", stored)).toBe(false);
  });

  it("reads the iteration count from the stored value", async () => {
    const stored = await hashPassword(appEnv, "correct horse battery");
    const changed = stored.replace("i=100000", "i=1000");
    // Same salt and hash with a different count: the result must not match.
    expect(await verifyPassword(appEnv, "correct horse battery", changed)).toBe(false);
    expect(await verifyPassword(appEnv, "x", "not-a-hash")).toBe(false);
    expect(await verifyPassword(appEnv, "x", stored.replace("i=100000", "i=900000"))).toBe(false);
  });

  it("depends on ENCRYPTION_KEY (the pepper)", async () => {
    const stored = await hashPassword(appEnv, "correct horse battery");
    const other = { ...appEnv, ENCRYPTION_KEY: "another-encryption-key-0123456789" };
    expect(await verifyPassword(other, "correct horse battery", stored)).toBe(false);
  });

  it("needs at least 12 characters", () => {
    expect(passwordProblem("short")).not.toBeNull();
    expect(passwordProblem("twelve chars")).toBeNull();
  });

  it("has a dummy verify for unknown accounts", async () => {
    await expect(dummyVerify(appEnv, "whatever")).resolves.toBeUndefined();
  });
});

describe("encryption", () => {
  it("encrypts and decrypts with a new IV each time", async () => {
    const a = await encrypt(appEnv, "JBSWY3DPEHPK3PXP", "totp:1");
    const b = await encrypt(appEnv, "JBSWY3DPEHPK3PXP", "totp:1");
    expect(a).not.toBe(b);
    expect(await decrypt(appEnv, a, "totp:1")).toBe("JBSWY3DPEHPK3PXP");
  });

  it("refuses a changed ciphertext and another context", async () => {
    const value = await encrypt(appEnv, "secret", "totp:1");
    const [v, iv, ct] = value.split(".") as [string, string, string];
    // Change the second-to-last character. It is always a full 6 bits of the ciphertext.
    const flipped = `${v}.${iv}.${ct.slice(0, -2)}${ct.at(-2) === "A" ? "B" : "A"}${ct.slice(-1)}`;
    expect(flipped).not.toBe(value);
    await expect(decrypt(appEnv, flipped, "totp:1")).rejects.toThrow();
    await expect(decrypt(appEnv, value, "totp:2")).rejects.toThrow();
  });

  it("fails with a clear error when the secret is missing", async () => {
    await expect(
      encrypt({ ...appEnv, ENCRYPTION_KEY: undefined } as unknown as AppEnv, "x", "y"),
    ).rejects.toThrow(/ENCRYPTION_KEY/);
  });
});

describe("signed values", () => {
  it("verifies its own signature and refuses a changed one", async () => {
    const value = await signValue(appEnv, "abc");
    expect(await verifySignedValue(appEnv, value)).toBe("abc");
    expect(await verifySignedValue(appEnv, value.replace(/^abc/, "abd"))).toBeNull();
    expect(await verifySignedValue(appEnv, "abc")).toBeNull();
    expect(
      await verifySignedValue({ ...appEnv, SESSION_SECRET: "other-session-secret-123456" }, value),
    ).toBeNull();
  });
});

describe("sessions", () => {
  beforeEach(resetDb);

  it("sets a host-only, Secure, HttpOnly, SameSite=Lax cookie for 30 days", async () => {
    const userId = await seedUser();
    const { setCookie } = await createSession(appEnv, userId, "Chrome on macOS");
    expect(setCookie).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
    expect(setCookie).toContain("; Path=/");
    expect(setCookie).toContain("; HttpOnly");
    expect(setCookie).toContain("; Secure");
    expect(setCookie).toContain("; SameSite=Lax");
    expect(setCookie).toContain(`; Max-Age=${30 * 24 * 60 * 60}`);
    expect(setCookie).not.toMatch(/Domain=/i);
  });

  it("reads a session from its cookie, and refuses a changed or expired one", async () => {
    const userId = await seedUser();
    const now = Date.now();
    const { setCookie } = await createSession(appEnv, userId, null, now);
    const session = await readSession(appEnv, cookieRequest(setCookie), now + 1000);
    expect(session?.user.email).toBe("owner@example.com");
    const changed = setCookie.replace(/=(.)/, (_m, c: string) => `=${c === "a" ? "b" : "a"}`);
    expect(await readSession(appEnv, cookieRequest(changed), now)).toBeNull();
    const later = now + 31 * 24 * 60 * 60 * 1000;
    expect(await readSession(appEnv, cookieRequest(setCookie), later)).toBeNull();
  });

  it("stores only a hash of the session ID", async () => {
    const userId = await seedUser();
    const { setCookie } = await createSession(appEnv, userId, null);
    const id = (setCookie.split(";")[0] as string).split("=")[1]?.split(".")[0] as string;
    const rows = await env.DB.prepare("SELECT id_hash FROM sessions").all<{ id_hash: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]?.id_hash).not.toContain(id);
  });

  it("stores no IP address in sessions or audit events", async () => {
    const userId = await seedUser();
    const ip = "203.0.113.77";
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Chrome/140 Safari/605.1.15";
    await createSession(appEnv, userId, uaSummary(ua));
    await logEvent(env.DB, userId, "sign_in_passkey", uaSummary(ua));
    for (const table of ["sessions", "auth_events", "users"]) {
      const rows = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
      for (const row of rows.results) {
        for (const value of Object.values(row)) expect(String(value)).not.toContain(ip);
      }
    }
  });
});

describe("challenges", () => {
  beforeEach(resetDb);

  it("works one time", async () => {
    const id = await createChallenge(env.DB, "passkey_auth", { challenge: "abc" });
    expect((await useChallenge(env.DB, id, "passkey_auth"))?.challenge).toBe("abc");
    expect(await useChallenge(env.DB, id, "passkey_auth")).toBeNull();
  });

  it("does not work for another kind or after it expires", async () => {
    const now = Date.now();
    const id = await createChallenge(env.DB, "setup", { challenge: "x" }, 1000, now);
    expect(await useChallenge(env.DB, id, "passkey_auth", now)).toBeNull();
    expect(await useChallenge(env.DB, id, "setup", now + 2000)).toBeNull();
    expect(await useChallenge(env.DB, 42, "setup", now)).toBeNull();
  });
});

describe("lockout", () => {
  beforeEach(resetDb);

  it("locks at the fifth attempt, for 15 minutes", async () => {
    const userId = await seedUser();
    const now = Date.now();
    for (let i = 0; i < 4; i++) expect(await reserve(env.DB, userId, now)).toBe(true);
    let user = await findUserById(env.DB, userId);
    expect(user && isLocked(user, now)).toBe(false);
    // The fifth attempt is still checked, and it locks the account.
    expect(await reserve(env.DB, userId, now)).toBe(true);
    user = await findUserById(env.DB, userId);
    expect(user && isLocked(user, now)).toBe(true);
    expect(await reserve(env.DB, userId, now)).toBe(false);
    expect(user && isLocked(user, now + LOCK_MS + 1)).toBe(false);
    await recordSuccess(env.DB, userId);
    user = await findUserById(env.DB, userId);
    expect(user?.failed_attempts).toBe(0);
    expect(user?.locked_until).toBeNull();
  });

  it("starts the count again after the lock ends", async () => {
    const userId = await seedUser();
    const now = Date.now();
    for (let i = 0; i < 5; i++) await reserve(env.DB, userId, now);
    expect(await reserve(env.DB, userId, now + LOCK_MS - 1)).toBe(false);
    expect(await reserve(env.DB, userId, now + LOCK_MS + 1)).toBe(true);
    const user = await findUserById(env.DB, userId);
    expect(user?.failed_attempts).toBe(1);
    expect(user?.locked_until).toBeNull();
  });

  it("gives at most 5 attempts to requests in parallel", async () => {
    const userId = await seedUser();
    const results = await Promise.all(Array.from({ length: 25 }, () => reserve(env.DB, userId)));
    expect(results.filter(Boolean)).toHaveLength(5);
  });

  it("gives an attempt back, also the one that made the lock", async () => {
    const userId = await seedUser();
    const now = Date.now();
    for (let i = 0; i < 5; i++) await reserve(env.DB, userId, now);
    await release(env.DB, userId);
    const user = await findUserById(env.DB, userId);
    expect(user?.failed_attempts).toBe(4);
    expect(user?.locked_until).toBeNull();
  });

  it("changes nothing for an unknown user", async () => {
    expect(await reserve(env.DB, 0)).toBe(false);
  });
});

describe("Origin check on the admin API", () => {
  const url = "https://links.example.com/admin/api/anything";

  it("refuses a change with a wrong or missing Origin", async () => {
    const wrong = await exports.default.fetch(url, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(wrong.status).toBe(403);
    const missing = await exports.default.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missing.status).toBe(403);
  });

  it("refuses a change that is not JSON", async () => {
    const res = await exports.default.fetch(url, {
      method: "POST",
      headers: { Origin: "https://links.example.com", "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(res.status).toBe(415);
  });

  it("lets a correct request through to the router", async () => {
    const res = await exports.default.fetch(url, {
      method: "POST",
      headers: { Origin: "https://links.example.com", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });
});

describe("user-agent summary", () => {
  it("keeps the browser and OS only", () => {
    expect(
      uaSummary(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iOS");
    expect(
      uaSummary(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      ),
    ).toBe("Edge on Windows");
    expect(uaSummary(null)).toBeNull();
  });
});
