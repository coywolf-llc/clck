import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * "Ask before links are deleted" (docs/spec.md section 12): a choice of each user, on every
 * device, in `users.confirm_delete` (migrations/0024_confirm_delete.sql). The admin reads it in
 * `/admin/api/me` and changes it with `PUT /admin/api/account/confirm-delete`. It changes only
 * the screens of the user: the server checks each delete the same way.
 */

let owner: Owner;
let domainId: number;

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
});

const me = async (cookie: string) =>
  (await (await api("/me", { cookie })).json()) as { confirmDelete?: boolean };

const put = (cookie: string | undefined, body: unknown) =>
  api("/account/confirm-delete", { method: "PUT", body, cookie });

const stored = async (userId: number) =>
  env.DB.prepare("SELECT confirm_delete FROM users WHERE id = ?")
    .bind(userId)
    .first<number>("confirm_delete");

describe("PUT /admin/api/account/confirm-delete", () => {
  it("asks by default, and turns the question off and on for the user's own account", async () => {
    expect(await me(owner.cookie)).toMatchObject({ confirmDelete: true });
    expect(await stored(owner.userId)).toBe(1);

    let res = await put(owner.cookie, { on: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ on: false });
    expect(await stored(owner.userId)).toBe(0);
    expect(await me(owner.cookie)).toMatchObject({ confirmDelete: false });

    res = await put(owner.cookie, { on: true });
    expect(await res.json()).toEqual({ on: true });
    expect(await stored(owner.userId)).toBe(1);
    expect(await me(owner.cookie)).toMatchObject({ confirmDelete: true });
  });

  it("is for every role, and changes only the row of the user who asks", async () => {
    const editor = await memberSession("ed@example.com", { [domainId]: "editor" });
    const viewer = await memberSession("vi@example.com", { [domainId]: "viewer" });
    expect((await put(editor.cookie, { on: false })).status).toBe(200);
    expect((await put(viewer.cookie, { on: false })).status).toBe(200);
    expect(await stored(editor.userId)).toBe(0);
    expect(await stored(viewer.userId)).toBe(0);
    expect(await stored(owner.userId)).toBe(1);
    expect(await me(editor.cookie)).toMatchObject({ confirmDelete: false });
    expect(await me(owner.cookie)).toMatchObject({ confirmDelete: true });
  });

  it("works with a session older than 15 minutes, and writes no audit row", async () => {
    const events = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_events").first<number>("n")) ?? 0;
    const before = await events();
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const res = await put(old.setCookie.split(";")[0] as string, { on: false });
    expect(res.status).toBe(200);
    expect(await stored(owner.userId)).toBe(0);
    expect(await events()).toBe(before);
  });

  it("refuses a field it does not know and a value that is not true or false", async () => {
    for (const body of [{ on: false, extra: 1 }, { on: "off" }, { on: 0 }, {}, []]) {
      const res = await put(owner.cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await (await put(owner.cookie, { on: false, extra: 1 })).json()).toMatchObject({
      error: { code: "unknown_field" },
    });
    expect(await (await put(owner.cookie, { on: "off" })).json()).toMatchObject({
      error: { code: "invalid_request", field: "on" },
    });
    expect(await stored(owner.userId)).toBe(1);
  });

  it("needs a session and the admin's own origin", async () => {
    expect((await put(undefined, { on: false })).status).toBe(401);
    const foreign = await api("/account/confirm-delete", {
      method: "PUT",
      body: { on: false },
      cookie: owner.cookie,
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    expect(await stored(owner.userId)).toBe(1);
  });
});
