import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayStart } from "../../shared/day";
import { VERSION } from "../../shared/version";
import { createSession } from "../../src/auth/sessions";
import { type ChecksRuntime, runChecks } from "../../src/cron/checks";
import { RELEASE_URL } from "../../src/cron/release";
import type { ChecksStatus } from "../../src/cron/status";
import type { AppEnv } from "../../src/env";
import { outboundRuntime, RELEASE_USER_AGENT } from "../../src/outbound/fetch";
import { updateOf } from "../../src/routes/admin-api/auth";
import { resetDb, turnOnUpdateCheck } from "./helpers/db";
import { type FakeAnswer, fakeServices, noRequests, redirectTo } from "./helpers/fake-services";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * The update check (docs/spec.md sections 9, 12, and 13): one request a day from the checks run
 * to GitHub's page of the latest release, on for every install until the owner turns it off.
 */

/** Today in these tests: 2025-12-01. The checks run starts at 06:47 UTC. */
const T = 20_423;
const AT = dayStart(T) + (6 * 60 + 47) * 60_000;
const TAG = "https://github.com/coywolf-llc/clck/releases/tag/v";

function runtime(o: Partial<ChecksRuntime> = {}): ChecksRuntime {
  return { clock: () => AT, outbound: noRequests(), ...o };
}

/** One checks run with the answer of GitHub. Returns the result and the requests. */
async function run(answer: FakeAnswer, vars: Record<string, string> = {}) {
  const services = fakeServices(() => answer);
  const result = await runChecks(
    { ...env, ...vars } as AppEnv,
    runtime({ outbound: services.runtime }),
  );
  return { result, calls: services.calls };
}

async function setting(key: string): Promise<string | null> {
  return (
    (await env.DB.prepare("SELECT value FROM settings WHERE domain_id = 0 AND key = ?")
      .bind(key)
      .first<string>("value")) ?? null
  );
}

async function releaseStatus(): Promise<Record<string, unknown> | null> {
  const value = await setting("release_status");
  return value ? (JSON.parse(value) as Record<string, unknown>) : null;
}

async function checksStatus(): Promise<ChecksStatus | null> {
  const value = await setting("checks_status");
  return value ? (JSON.parse(value) as ChecksStatus) : null;
}

async function setReleaseStatus(value: unknown): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (domain_id, key, value) VALUES (0, 'release_status', ?)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
  )
    .bind(JSON.stringify(value))
    .run();
}

const count = async (sql: string) => (await env.DB.prepare(sql).first<number>("n")) ?? 0;

beforeEach(async () => {
  await resetDb();
  // No test may send a request to the network.
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the update check in the checks run", () => {
  it("is on for a new install: one GET to the constant address, with fixed headers and no body", async () => {
    await turnOnUpdateCheck();
    const { result, calls } = await run(redirectTo(`${TAG}1.4.2`));
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(RELEASE_URL);
    expect(RELEASE_URL).toBe("https://github.com/coywolf-llc/clck/releases/latest");
    expect(call?.method).toBe("GET");
    expect(call?.hasBody).toBe(false);
    expect(call?.redirect).toBe("manual");
    expect(call?.signal).not.toBeNull();
    expect(Object.keys(call?.headers ?? {}).sort()).toEqual(["accept", "user-agent", "x-real-ip"]);
    expect(call?.headers["user-agent"]).toBe(RELEASE_USER_AGENT);
    expect(call?.headers["user-agent"]).not.toContain(VERSION);
    expect(result.counts.requests).toBe(1);
    expect(await releaseStatus()).toEqual({
      checked_at: AT,
      code: "ok",
      ok_at: AT,
      major: 1,
      minor: 4,
      patch: 2,
    });
  });

  it("costs no D1 call: the result goes in the last call of the run", async () => {
    const off = await run(redirectTo(`${TAG}1.0.0`));
    expect(off.calls).toHaveLength(0);
    await resetDb();
    await turnOnUpdateCheck();
    const on = await run(redirectTo(`${TAG}1.0.0`));
    expect(on.calls).toHaveLength(1);
    expect(on.result.calls).toBe(off.result.calls);
  });

  it("sends nothing and stores nothing while the owner has it off", async () => {
    await setReleaseStatus({ checked_at: 1, code: "ok", ok_at: 1, major: 1, minor: 0, patch: 0 });
    const { result, calls } = await run(redirectTo(`${TAG}2.0.0`));
    expect(calls).toEqual([]);
    expect(result.counts.requests).toBe(0);
    // The last result stays as it was.
    expect((await releaseStatus())?.major).toBe(1);
  });

  it("stores none when the repository has no release", async () => {
    await turnOnUpdateCheck();
    await run(redirectTo("https://github.com/coywolf-llc/clck/releases"));
    expect(await releaseStatus()).toEqual({
      checked_at: AT,
      code: "none",
      ok_at: AT,
      major: null,
      minor: null,
      patch: null,
    });
  });

  it("keeps the last version and its time when GitHub limits or fails, with a fixed code", async () => {
    await turnOnUpdateCheck();
    const last = { checked_at: 5, code: "ok", ok_at: 5, major: 1, minor: 2, patch: 3 };
    const cases: [FakeAnswer, string][] = [
      [new Response("slow down", { status: 429 }), "rate"],
      [new Response("rate limit", { status: 403 }), "rate"],
      [new Response("oops", { status: 500 }), "error"],
      [new Response("<html>a page</html>", { status: 200 }), "error"],
      ["timeout", "timeout"],
      ["network", "network"],
      ["limit", "limit"],
      [redirectTo("https://evil.example/coywolf-llc/clck/releases/tag/v9.9.9"), "invalid"],
      [redirectTo(`${TAG}1.2`), "invalid"],
      [redirectTo(`${TAG}1.2.3-rc1`), "invalid"],
      [redirectTo(`${TAG}01.2.3`), "invalid"],
      [redirectTo(`${TAG}123456.0.0`), "invalid"],
      [redirectTo(`${TAG}1.2.3?x=1`), "invalid"],
      [redirectTo(`${TAG}1.2.3`.replace("coywolf-llc", "someone-else")), "invalid"],
      [new Response(null, { status: 302 }), "invalid"],
    ];
    for (const [answer, code] of cases) {
      await setReleaseStatus(last);
      const { result } = await run(answer);
      expect(await releaseStatus(), code).toEqual({ ...last, checked_at: AT, code });
      // A request that the sender refused before it left is not counted as a request.
      expect(result.counts.requests, code).toBe(code === "limit" ? 0 : 1);
    }
  });

  it("stores only six keys of numbers, codes, and times: never a header, a URL, or a body", async () => {
    await turnOnUpdateCheck();
    await run(redirectTo(`${TAG}3.2.1`, 302, { "Set-Cookie": "a=SECRET", "X-Body": "SECRET" }));
    const value = (await setting("release_status")) ?? "";
    expect(Object.keys(JSON.parse(value)).sort()).toEqual(
      ["checked_at", "code", "major", "minor", "ok_at", "patch"].sort(),
    );
    expect(value).not.toMatch(/github|http|SECRET|v3/i);
  });

  it("has no code in checks_status, so a failure changes no step and makes no warning", async () => {
    await turnOnUpdateCheck();
    const { result } = await run(new Response("slow down", { status: 429 }));
    expect(Object.keys(result.steps).sort()).toEqual(["fathom", "fathom_old", "health", "safety"]);
    const status = await checksStatus();
    expect(status?.last_ok_at).toBe(status?.ended_at);
    expect(JSON.stringify(status)).not.toMatch(/release|rate/);
  });

  it("sends no request when the write budget has no room for its result", async () => {
    await turnOnUpdateCheck();
    await env.DB.prepare("INSERT INTO write_usage (day, api_rows) VALUES (?, ?)")
      .bind(T, 6_000)
      .run();
    const { calls } = await run(redirectTo(`${TAG}1.0.0`), {
      D1_WRITE_BUDGET: "6000",
      MAX_CLICKS_PER_DAY: "1",
    });
    expect(calls).toEqual([]);
    expect(await releaseStatus()).toBeNull();
  });

  it("is a step of the checks run only: no route sends it", async () => {
    // A change of the switch and a read of /me send nothing (the spy fails on any request).
    const owner = await setupOwner();
    await turnOnUpdateCheck();
    expect((await api("/me", { cookie: owner.cookie })).status).toBe(200);
    const res = await api("/update-check", {
      method: "PUT",
      body: { on: true },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(200);
    expect(await releaseStatus()).toBeNull();
  });
});

describe("the owner's switch (PUT /admin/api/update-check)", () => {
  let owner: Owner;
  beforeEach(async () => {
    owner = await setupOwner();
    await turnOnUpdateCheck();
  });

  const events = () =>
    env.DB.prepare(
      "SELECT type, target FROM auth_events WHERE type LIKE 'update_check_%' ORDER BY id",
    ).all<{ type: string; target: string | null }>();

  it("turns the check off and on, with one audit row for each change", async () => {
    const put = (on: unknown) =>
      api("/update-check", { method: "PUT", body: { on }, cookie: owner.cookie });
    let res = await put(false);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ on: false, changed: true });
    expect(await setting("update_check")).toBe("off");
    // The same state again writes no audit row.
    expect(await (await put(false)).json()).toEqual({ on: false, changed: false });
    res = await put(true);
    expect(await res.json()).toEqual({ on: true, changed: true });
    expect(await setting("update_check")).toBeNull();
    expect((await events()).results).toEqual([
      { type: "update_check_turned_off", target: null },
      { type: "update_check_turned_on", target: null },
    ]);
  });

  it("refuses a field it does not know and a value that is not true or false", async () => {
    for (const body of [{ on: false, extra: 1 }, { on: "off" }, {}]) {
      const res = await api("/update-check", { method: "PUT", body, cookie: owner.cookie });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const unknown = await api("/update-check", {
      method: "PUT",
      body: { on: false, extra: 1 },
      cookie: owner.cookie,
    });
    expect(await unknown.json()).toMatchObject({ error: { code: "unknown_field" } });
    expect(await setting("update_check")).toBeNull();
  });

  it("needs a session younger than 15 minutes", async () => {
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    const res = await api("/update-check", {
      method: "PUT",
      body: { on: false },
      cookie: old.setCookie.split(";")[0] as string,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await setting("update_check")).toBeNull();
  });

  it("is for the owner only", async () => {
    const domainId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const editor = await memberSession("ed@example.com", { [domainId]: "editor" });
    const res = await api("/update-check", {
      method: "PUT",
      body: { on: false },
      cookie: editor.cookie,
    });
    expect(res.status).toBe(403);
    expect((await api("/update-check", { method: "PUT", body: { on: false } })).status).toBe(401);
    expect(await setting("update_check")).toBeNull();
    expect(
      await count("SELECT COUNT(*) AS n FROM auth_events WHERE type LIKE 'update_check_%'"),
    ).toBe(0);
  });
});

describe("/admin/api/me", () => {
  let owner: Owner;
  beforeEach(async () => {
    owner = await setupOwner();
    await turnOnUpdateCheck();
  });

  const me = async (cookie: string) =>
    (await (await api("/me", { cookie })).json()) as {
      version: string;
      update?: Record<string, unknown>;
    };

  it("has the version for every user, and the update check for the owner only", async () => {
    const domainId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const viewer = await memberSession("vi@example.com", { [domainId]: "viewer" });
    const member = await me(viewer.cookie);
    expect(member.version).toBe(VERSION);
    expect(member.update).toBeUndefined();
    expect(await me(owner.cookie)).toMatchObject({
      version: VERSION,
      update: { check: true, latest: null, newer: false, checkedAt: null, okAt: null, code: null },
    });
  });

  it("says when GitHub has a higher release than the Worker", async () => {
    await setReleaseStatus({
      checked_at: AT,
      code: "ok",
      ok_at: AT,
      major: 99,
      minor: 0,
      patch: 0,
    });
    expect((await me(owner.cookie)).update).toEqual({
      check: true,
      latest: "99.0.0",
      newer: true,
      checkedAt: new Date(AT).toISOString(),
      okAt: new Date(AT).toISOString(),
      code: "ok",
      repo: null,
    });
    await setReleaseStatus({ checked_at: AT, code: "ok", ok_at: AT, major: 0, minor: 0, patch: 1 });
    expect((await me(owner.cookie)).update).toMatchObject({ latest: "0.0.1", newer: false });
    // A failed check keeps the release that an earlier check found.
    await setReleaseStatus({
      checked_at: AT + 1,
      code: "rate",
      ok_at: AT,
      major: 99,
      minor: 1,
      patch: 0,
    });
    expect((await me(owner.cookie)).update).toMatchObject({
      latest: "99.1.0",
      newer: true,
      code: "rate",
    });
  });

  it("shows only the switch while the check is off, and ignores a stored value that is not valid", async () => {
    await setReleaseStatus({
      checked_at: AT,
      code: "ok",
      ok_at: AT,
      major: 99,
      minor: 0,
      patch: 0,
    });
    await api("/update-check", { method: "PUT", body: { on: false }, cookie: owner.cookie });
    expect((await me(owner.cookie)).update).toEqual({
      check: false,
      latest: null,
      newer: false,
      checkedAt: null,
      okAt: null,
      code: null,
      repo: null,
    });
    await api("/update-check", { method: "PUT", body: { on: true }, cookie: owner.cookie });
    for (const bad of [
      { checked_at: AT, code: "teapot", ok_at: AT, major: 1, minor: 0, patch: 0 },
      { checked_at: AT, code: "ok", ok_at: AT, major: 1, minor: null, patch: 0 },
      { checked_at: AT, code: "ok", ok_at: AT, major: -1, minor: 0, patch: 0 },
      "not an object",
    ]) {
      await setReleaseStatus(bad);
      expect((await me(owner.cookie)).update, JSON.stringify(bad)).toMatchObject({
        check: true,
        latest: null,
        newer: false,
        code: null,
      });
    }
  });

  it('names the owner\'s fork for "Update on GitHub" only when GITHUB_REPO is owner/name', () => {
    const status = {
      checked_at: AT,
      code: "ok" as const,
      ok_at: AT,
      major: 99,
      minor: 0,
      patch: 0,
    };
    // Also with the check off: the link needs no check, and the Worker sends nothing for it.
    expect(updateOf({ check: false, status }, "my-name/clck")).toMatchObject({
      check: false,
      latest: null,
      repo: "my-name/clck",
    });
    expect(updateOf({ check: true, status }, " my-name/clck ")).toMatchObject({
      latest: "99.0.0",
      newer: true,
      repo: "my-name/clck",
    });
    for (const bad of [
      undefined,
      "",
      "my-name",
      "https://github.com/my-name/clck",
      "my-name/clck/extra",
      "-me/clck",
      "me/..",
      "me/clck?x=1",
    ]) {
      expect(updateOf({ check: true, status }, bad).repo, String(bad)).toBeNull();
    }
  });
});
