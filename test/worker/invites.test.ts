import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/auth/crypto";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain } from "./helpers/db";
import {
  api,
  cookiesFrom,
  memberSession,
  type Owner,
  PRIMARY,
  passkeySignIn,
  setupOwner,
} from "./helpers/request";
import { SoftAuthenticator } from "./helpers/webauthn-authenticator";

/**
 * Invites (docs/plan-phase-2.md, Task 9, Q45): a 32-byte token, only its SHA-256 in D1, the
 * link `https://<PRIMARY_DOMAIN>/admin/invite#<token>` shown one time, 7 days, one use, and
 * one email address. The accept step makes the user, the passkey, the roles, 10 recovery
 * codes, and a session in one batch.
 */

type Options = Parameters<SoftAuthenticator["register"]>[0];

let owner: Owner;
let a: number;
let b: number;

const DAY = 24 * 60 * 60 * 1000;

interface Made {
  token: string;
  link: string;
  id: number;
}

async function invite(
  email: string,
  domains: { id: number; role: string }[] = [{ id: a, role: "editor" }],
  cookie = owner.cookie,
): Promise<Made> {
  const res = await api("/invites", { body: { email, domains }, cookie });
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { link: string; invite: { id: number } };
  const token = body.link.split("#")[1] as string;
  return { token, link: body.link, id: body.invite.id };
}

async function options(token: string): Promise<Response> {
  return api("/auth/invite/options", { body: { token } });
}

async function accept(
  token: string,
  authenticator?: SoftAuthenticator,
): Promise<{ res: Response; authenticator: SoftAuthenticator }> {
  const auth = authenticator ?? (await SoftAuthenticator.create());
  const start = await options(token);
  if (start.status !== 200) return { res: start, authenticator: auth };
  const { options: opts } = (await start.json()) as { options: Options };
  const response = await auth.register(opts, PRIMARY);
  const res = await api("/auth/invite/verify", { body: { token, response, name: "My key" } });
  return { res, authenticator: auth };
}

async function count(sql: string, ...params: (string | number)[]): Promise<number> {
  return (
    (await env.DB.prepare(sql)
      .bind(...params)
      .first<number>("n")) ?? 0
  );
}

/** Every text value in every table, to look for a token in clear text. */
async function everyText(): Promise<string> {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
  ).all<{ name: string }>();
  const parts: string[] = [];
  for (const { name } of tables.results) {
    const rows = await env.DB.prepare(`SELECT * FROM ${name}`).all();
    parts.push(JSON.stringify(rows.results));
  }
  return parts.join("\n");
}

describe("invites", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    a = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    b = await seedDomain({ hostname: "b.example.net" });
  });

  it("makes a link with a 32-byte token after #, stores only its hash, and shows it one time", async () => {
    const made = await invite("New@Example.com", [
      { id: a, role: "editor" },
      { id: b, role: "viewer" },
    ]);
    expect(made.link).toMatch(/^https:\/\/links\.example\.com\/admin\/invite#[A-Za-z0-9_-]{43}$/);
    const row = await env.DB.prepare(
      "SELECT token_hash, email, created_at, expires_at FROM invites",
    ).first<{ token_hash: string; email: string; created_at: number; expires_at: number }>();
    expect(row?.token_hash).toBe(await sha256Hex(made.token));
    expect(row?.email).toBe("new@example.com");
    expect((row?.expires_at ?? 0) - (row?.created_at ?? 0)).toBe(7 * DAY);
    expect(await everyText()).not.toContain(made.token);

    const list = await api("/invites", { cookie: owner.cookie });
    const text = await list.text();
    expect(text).not.toContain(made.token);
    expect(JSON.parse(text)).toMatchObject({
      invites: [
        {
          id: made.id,
          email: "new@example.com",
          expired: false,
          domains: [
            { id: a, hostname: "links.example.com", role: "editor" },
            { id: b, hostname: "b.example.net", role: "viewer" },
          ],
        },
      ],
    });
    const event = await env.DB.prepare(
      "SELECT user_id, target FROM auth_events WHERE type = 'invite_created'",
    ).first();
    expect(event).toEqual({ user_id: owner.userId, target: "new@example.com" });
  });

  it("accepts an invite one time: user, passkey, roles, recovery codes, and a session", async () => {
    const made = await invite("new@example.com", [
      { id: a, role: "editor" },
      { id: b, role: "viewer" },
    ]);
    const start = await options(made.token);
    expect(start.status).toBe(200);
    expect(await start.clone().json()).toMatchObject({ email: "new@example.com" });

    const { res, authenticator } = await accept(made.token);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      user: { id: number; email: string; role: string };
      recoveryCodes: string[];
    };
    expect(body.user).toMatchObject({ email: "new@example.com", role: "viewer" });
    expect(body.recoveryCodes).toHaveLength(10);
    const cookie = cookiesFrom(res);
    expect(cookie).toMatch(/^__Host-clck_session=/);

    const me = (await (await api("/me", { cookie })).json()) as {
      domains: { id: number; role: string }[];
      methods: { passkeys: number; recoveryCodes: number };
      session: { fresh: boolean };
    };
    expect(me.domains.map((d) => [d.id, d.role])).toEqual([
      [a, "editor"],
      [b, "viewer"],
    ]);
    expect(me.methods).toMatchObject({ passkeys: 1, recoveryCodes: 10 });
    expect(me.session.fresh).toBe(true);
    expect(
      (await api(`/domains/${a}/links`, { body: { destination: "https://e.org/" }, cookie }))
        .status,
    ).toBe(201);

    // The passkey signs in.
    expect((await passkeySignIn(authenticator)).status).toBe(200);

    // One time only.
    expect((await options(made.token)).status).toBe(404);
    expect((await accept(made.token)).res.status).toBe(404);
    const row = await env.DB.prepare(
      "SELECT accepted_at IS NOT NULL AS accepted, user_id, challenge FROM invites",
    ).first();
    expect(row).toEqual({ accepted: 1, user_id: body.user.id, challenge: null });
    const event = await env.DB.prepare(
      "SELECT user_id, target FROM auth_events WHERE type = 'invite_accepted'",
    ).first();
    expect(event).toEqual({ user_id: body.user.id, target: "new@example.com" });
    expect(await everyText()).not.toContain(made.token);
    expect((await api("/invites", { cookie: owner.cookie })).status).toBe(200);
    expect(
      ((await (await api("/invites", { cookie: owner.cookie })).json()) as { invites: unknown[] })
        .invites,
    ).toEqual([]);
  });

  it("does not work after 7 days, after a revoke, or with a changed token", async () => {
    const expired = await invite("one@example.com");
    await env.DB.prepare("UPDATE invites SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1, expired.id)
      .run();
    expect((await options(expired.token)).status).toBe(404);
    const listed = (await (await api("/invites", { cookie: owner.cookie })).json()) as {
      invites: { expired: boolean }[];
    };
    expect(listed.invites[0]?.expired).toBe(true);

    const revoked = await invite("two@example.com");
    // Revoking needs no fresh session: it only takes access away.
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const stale = old.setCookie.split(";")[0] as string;
    const del = await api(`/invites/${revoked.id}`, { method: "DELETE", cookie: stale });
    expect(del.status).toBe(204);
    expect((await options(revoked.token)).status).toBe(404);
    expect((await api(`/invites/${revoked.id}`, { method: "DELETE", cookie: stale })).status).toBe(
      404,
    );
    expect(
      await env.DB.prepare("SELECT target FROM auth_events WHERE type = 'invite_revoked'").first(
        "target",
      ),
    ).toBe("two@example.com");

    const good = await invite("three@example.com");
    const last = good.token.at(-1) === "A" ? "B" : "A";
    const changed = `${good.token.slice(0, -1)}${last}`;
    for (const token of [changed, good.token.slice(0, -1), `${good.token}A`, "", 42, null]) {
      const res = await api("/auth/invite/options", { body: { token } });
      expect(res.status, String(token)).toBe(404);
      expect(await res.json()).toEqual({
        error: {
          code: "invite_invalid",
          message: "This invite link does not work. Ask the owner for a new one.",
        },
      });
      expect(
        (await api("/auth/invite/verify", { body: { token, response: {} } })).status,
        String(token),
      ).toBe(404);
    }
    // An expired invite with a challenge still gets 404 at verify.
    const late = await invite("four@example.com");
    const start = (await (await options(late.token)).json()) as { options: Options };
    const response = await (await SoftAuthenticator.create()).register(start.options, PRIMARY);
    await env.DB.prepare("UPDATE invites SET expires_at = ? WHERE id = ?")
      .bind(Date.now() - 1, late.id)
      .run();
    expect(
      (await api("/auth/invite/verify", { body: { token: late.token, response } })).status,
    ).toBe(404);
    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(1);
  });

  it("an invite that lost all its domains is revoked with the domain, and cannot be accepted (S3)", async () => {
    // One invite for domain b only, one for a and b.
    const only = await invite("only@example.com", [{ id: b, role: "editor" }]);
    const both = await invite("both@example.com", [
      { id: a, role: "viewer" },
      { id: b, role: "editor" },
    ]);
    // The accept step of the first invite has started: it has a challenge.
    const auth = await SoftAuthenticator.create();
    const start = await options(only.token);
    const { options: opts } = (await start.json()) as { options: Options };
    const response = await auth.register(opts, PRIMARY);

    const removed = await api(`/domains/${b}`, {
      method: "DELETE",
      body: { confirm: "b.example.net" },
      cookie: owner.cookie,
    });
    expect(removed.status).toBe(204);

    // The invite with no domain left is revoked, with an audit event of the owner.
    expect(
      await env.DB.prepare(
        "SELECT email, revoked_at IS NOT NULL AS revoked, challenge FROM invites ORDER BY email",
      ).all(),
    ).toMatchObject({
      results: [
        { email: "both@example.com", revoked: 0 },
        { email: "only@example.com", revoked: 1, challenge: null },
      ],
    });
    expect(
      (
        await env.DB.prepare(
          "SELECT user_id, target FROM auth_events WHERE type = 'invite_revoked'",
        ).all()
      ).results,
    ).toEqual([{ user_id: owner.userId, target: "only@example.com" }]);
    // It cannot be accepted, also not with the step that had started.
    const verify = await api("/auth/invite/verify", {
      body: { token: only.token, response, name: "My key" },
    });
    expect(verify.status).toBe(404);
    expect((await options(only.token)).status).toBe(404);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE email = 'only@example.com'")).toBe(0);
    // The other invite keeps its other domain and works.
    const ok = await accept(both.token);
    expect(ok.res.status).toBe(201);
    expect(
      (await env.DB.prepare("SELECT domain_id, role FROM user_domains WHERE role = 'viewer'").all())
        .results,
    ).toEqual([{ domain_id: a, role: "viewer" }]);
  });

  it("an open invite with no domain row cannot be accepted, whatever removed the rows (S3)", async () => {
    const made = await invite("gone@example.com", [{ id: b, role: "editor" }]);
    const auth = await SoftAuthenticator.create();
    const { options: opts } = (await (await options(made.token)).json()) as { options: Options };
    const response = await auth.register(opts, PRIMARY);
    // The rows go between the start of the accept step and its end, with no revoke.
    await env.DB.prepare("DELETE FROM invite_domains WHERE invite_id = ?").bind(made.id).run();
    const verify = await api("/auth/invite/verify", {
      body: { token: made.token, response, name: "My key" },
    });
    expect(verify.status).toBe(404);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE email = 'gone@example.com'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM passkeys")).toBe(1);
    expect((await options(made.token)).status).toBe(404);
  });

  it("revokes the open invite when a new one is made for the same address", async () => {
    const first = await invite("same@example.com", [{ id: a, role: "editor" }]);
    const second = await invite("SAME@example.com", [{ id: b, role: "viewer" }]);
    expect((await options(first.token)).status).toBe(404);
    const { res } = await accept(second.token);
    expect(res.status).toBe(201);
    const roles = await env.DB.prepare(
      "SELECT ud.domain_id, ud.role FROM user_domains ud JOIN users u ON u.id = ud.user_id WHERE u.email = 'same@example.com'",
    ).all();
    expect(roles.results).toEqual([{ domain_id: b, role: "viewer" }]);
    expect(await count("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'invite_revoked'")).toBe(
      1,
    );
  });

  it("refuses an address that has an account, also the owner's", async () => {
    await memberSession("member@example.com", { [a]: "viewer" });
    for (const email of ["owner@example.com", "Owner@Example.COM", "member@example.com"]) {
      const res = await api("/invites", {
        body: { email, domains: [{ id: a, role: "viewer" }] },
        cookie: owner.cookie,
      });
      expect(res.status, email).toBe(409);
    }
    expect(await count("SELECT COUNT(*) AS n FROM invites")).toBe(0);
  });

  it("gives 404 when an account with the address was made after the invite", async () => {
    const made = await invite("late@example.com");
    const start = (await (await options(made.token)).json()) as { options: Options };
    const response = await (await SoftAuthenticator.create()).register(start.options, PRIMARY);
    await memberSession("late@example.com", {});
    const res = await api("/auth/invite/verify", { body: { token: made.token, response } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "invite_invalid" } });
    expect(await count("SELECT COUNT(*) AS n FROM passkeys")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM invites WHERE accepted_at IS NULL")).toBe(1);
  });

  it("makes one user when two accepts run at the same time", async () => {
    const made = await invite("race@example.com");
    const start = (await (await options(made.token)).json()) as { options: Options };
    const one = await SoftAuthenticator.create();
    const two = await SoftAuthenticator.create();
    const [r1, r2] = await Promise.all([
      api("/auth/invite/verify", {
        body: { token: made.token, response: await one.register(start.options, PRIMARY) },
      }),
      api("/auth/invite/verify", {
        body: { token: made.token, response: await two.register(start.options, PRIMARY) },
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 404]);
    expect((r1.status === 404 ? r1 : r2).headers.getSetCookie()).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE email = 'race@example.com'")).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM passkeys p JOIN users u ON u.id = p.user_id WHERE u.email = 'race@example.com'",
      ),
    ).toBe(1);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM recovery_codes r JOIN users u ON u.id = r.user_id WHERE u.email = 'race@example.com'",
      ),
    ).toBe(10);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'race@example.com'",
      ),
    ).toBe(1);
  });

  it("fails with a wrong origin, RP ID, or challenge", async () => {
    const made = await invite("check@example.com");
    const start = (await (await options(made.token)).json()) as { options: Options };
    const auth = await SoftAuthenticator.create();

    const wrongOrigin = await api("/auth/invite/verify", {
      body: { token: made.token, response: await auth.register(start.options, PRIMARY) },
      origin: "https://evil.example",
    });
    expect(wrongOrigin.status).toBe(403);

    const otherOrigin = await api("/auth/invite/verify", {
      body: {
        token: made.token,
        response: await auth.register(start.options, "https://evil.example"),
      },
    });
    expect(otherOrigin.status).toBe(400);

    const wrongRp = await api("/auth/invite/verify", {
      body: {
        token: made.token,
        response: await auth.register(start.options, PRIMARY, { rpId: "evil.example" }),
      },
    });
    expect(wrongRp.status).toBe(400);

    const wrongChallenge = await api("/auth/invite/verify", {
      body: {
        token: made.token,
        response: await auth.register(start.options, PRIMARY, { challenge: "AAAAAAAAAAAAAAAA" }),
      },
    });
    expect(wrongChallenge.status).toBe(400);

    // A response for an older challenge: a new `options` call replaced it.
    const old = await auth.register(start.options, PRIMARY);
    await options(made.token);
    const replaced = await api("/auth/invite/verify", {
      body: { token: made.token, response: old },
    });
    expect(replaced.status).toBe(400);

    // An expired challenge.
    await env.DB.prepare("UPDATE invites SET challenge_expires_at = ?")
      .bind(Date.now() - 1)
      .run();
    const late = await api("/auth/invite/verify", { body: { token: made.token, response: old } });
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({ error: { code: "challenge_expired" } });

    expect(await count("SELECT COUNT(*) AS n FROM users")).toBe(1);
    expect((await accept(made.token)).res.status).toBe(201);
  });

  it("is for the owner: viewers and editors cannot make invites", async () => {
    const viewer = await memberSession("v@example.com", { [a]: "viewer" });
    const editor = await memberSession("e@example.com", { [a]: "editor" });
    for (const cookie of [viewer.cookie, editor.cookie]) {
      const res = await api("/invites", {
        body: { email: "x@example.com", domains: [{ id: a, role: "viewer" }] },
        cookie,
      });
      expect(res.status).toBe(403);
      expect((await api("/invites", { cookie })).status).toBe(403);
    }
    expect(await count("SELECT COUNT(*) AS n FROM invites")).toBe(0);
  });

  it("cannot give the owner role, and needs a domain, a valid address, and a fresh session", async () => {
    const bad: unknown[] = [
      { email: "x@example.com", domains: [{ id: a, role: "owner" }] },
      { email: "x@example.com", domains: [] },
      { email: "x@example.com", domains: [{ id: 999_999, role: "viewer" }] },
      { email: "x@example.com" },
      { email: "not an address", domains: [{ id: a, role: "viewer" }] },
    ];
    for (const body of bad) {
      const res = await api("/invites", { body, cookie: owner.cookie });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const stale = await api("/invites", {
      body: { email: "x@example.com", domains: [{ id: a, role: "viewer" }] },
      cookie: old.setCookie.split(";")[0] as string,
    });
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await count("SELECT COUNT(*) AS n FROM invites")).toBe(0);

    // An accepted invite makes a user with users.role = 'viewer', never the owner.
    const made = await invite("x@example.com", [{ id: a, role: "editor" }]);
    expect((await accept(made.token)).res.status).toBe(201);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'")).toBe(1);
  });

  it("serves /admin/invite on the primary domain and redirects it from another domain", async () => {
    const primary = await exports.default.fetch(`${PRIMARY}/admin/invite`, { redirect: "manual" });
    expect(primary.status).toBe(200);
    const other = await exports.default.fetch("https://b.example.net/admin/invite", {
      redirect: "manual",
    });
    expect(other.status).toBe(302);
    expect(other.headers.get("Location")).toBe(`${PRIMARY}/admin/invite`);
  });
});
