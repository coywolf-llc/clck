import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { OAUTH_SCOPES } from "../../shared/oauth";
import { generateToken, SCOPES, tokenHash } from "../../src/auth/api-tokens";
import { deleteDomainStatements, findDomainById } from "../../src/db/domains";
import {
  clientAuditStatement,
  deleteClientStatement,
  insertClient,
  listClients,
  MAX_APPS,
  updateClientStatement,
} from "../../src/db/oauth-clients";
import {
  approvalCounts,
  approveGrant,
  countGrantSet,
  endGrant,
  endGrantSetStatements,
  exchangeCode,
  findGrantByAccessHandle,
  findGrantByCode,
  findGrantByRefreshHandle,
  GRANT_DELETE_ROWS,
  GRANTS_PER_APP,
  GRANTS_PER_USER_DOMAIN,
  grantCountsByClient,
  listDomainGrants,
  listUserGrants,
  MAX_DAY_REFRESHES,
  type NewGrant,
  refreshGrant,
  revokeGrant,
} from "../../src/db/oauth-grants";
import {
  afterCountStatements,
  afterCountUnits,
  type CountedCall,
  callLimits,
  countCall,
} from "../../src/db/oauth-usage";
import { oauthHash, tokenKind } from "../../src/oauth/tokens";
import { resetDb, seedDomain } from "./helpers/db";
import {
  DAY_MS,
  oauthSnapshot,
  seedClient,
  seedGrant,
  seedMember,
  seedOwner,
  setSwitch,
} from "./helpers/oauth";

/**
 * The database layer of Phase 6 (docs/plan-phase-6.md, Task 2): apps, grants, and the call
 * limit. The routes that use it come in Tasks 4 to 8.
 */

const NOW = Date.UTC(2026, 11, 2, 12, 0, 30);
const DAY = dayOf(NOW);

let d1: number;
let d2: number;
let owner: number;
let editor: number;
let viewer: number;
let stranger: number;
let app: number;
let closed: number;

const count = async (table: string, where = "1 = 1") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).first<number>("n")) ??
  0;

const events = async (type: string) =>
  (
    await env.DB.prepare("SELECT user_id, target FROM auth_events WHERE type = ? ORDER BY id")
      .bind(type)
      .all<{ user_id: number | null; target: string }>()
  ).results;

function grant(over: Partial<NewGrant> = {}): NewGrant {
  return {
    domainId: d1,
    userId: owner,
    clientId: app,
    resource: "mcp",
    scopes: "links:read stats:read",
    redirectUri: "https://app.example/callback",
    codeHash: `code-${Math.random()}`,
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    codeExpiresAt: NOW + 60_000,
    expiresAt: NOW + 90 * DAY_MS,
    now: NOW,
    ua: "Firefox on macOS",
    ...over,
  };
}

beforeEach(async () => {
  await resetDb();
  d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  d2 = await seedDomain({ hostname: "two.example.net" });
  owner = await seedOwner();
  editor = await seedMember("editor@example.com", { [d1]: "editor", [d2]: "viewer" });
  viewer = await seedMember("viewer@example.com", { [d1]: "viewer" });
  stranger = await seedMember("stranger@example.com", {});
  app = await seedClient({ name: "Claude", members: 1 });
  closed = await seedClient({ name: "Closed", members: 0 });
  await setSwitch(0, "oauth", true);
  await setSwitch(d1, "mcp", true);
});

describe("apps (oauth_clients)", () => {
  it("never lists a secret or its hash, and caps the install at 50 apps", async () => {
    await resetDb();
    owner = await seedOwner();
    const made = await insertClient(
      env.DB,
      {
        client_id: "clck_app_BBBBBBBBBBBBBBBBBBBBBB",
        kind: "registered",
        name: "API app",
        redirect_uris: '["https://app.example/cb"]',
        secret_hash: "the-secret-hash",
        members: 0,
        document_hash: null,
        document_read_at: null,
      },
      { userId: owner, ua: null, now: NOW, type: "oauth_app_registered" },
    );
    expect(made).toMatchObject({ name: "API app", confidential: 1, members: 0 });
    expect(JSON.stringify(made)).not.toContain("the-secret-hash");
    expect(JSON.stringify(await listClients(env.DB))).not.toContain("the-secret-hash");
    expect(await events("oauth_app_registered")).toEqual([{ user_id: owner, target: "API app" }]);
    // The same client ID again: nothing, and no audit row.
    const again = await insertClient(
      env.DB,
      {
        client_id: "clck_app_BBBBBBBBBBBBBBBBBBBBBB",
        kind: "registered",
        name: "Copy",
        redirect_uris: "[]",
        secret_hash: null,
        members: 0,
        document_hash: null,
        document_read_at: null,
      },
      { userId: owner, ua: null, now: NOW + 1, type: "oauth_app_registered" },
    );
    expect(again).toBeNull();
    for (let i = 1; i < MAX_APPS; i++) await seedClient({ name: `App ${i}` });
    const over = await insertClient(
      env.DB,
      {
        client_id: "clck_app_CCCCCCCCCCCCCCCCCCCCCC",
        kind: "registered",
        name: "51st",
        redirect_uris: "[]",
        secret_hash: null,
        members: 0,
        document_hash: null,
        document_read_at: null,
      },
      { userId: owner, ua: null, now: NOW + 2, type: "oauth_app_registered" },
    );
    expect(over).toBeNull();
    expect(await count("oauth_clients")).toBe(MAX_APPS);
    expect(await events("oauth_app_registered")).toHaveLength(1);
  });

  it("changes an app with its audit row, and deletes it only without grants", async () => {
    const change = updateClientStatement(env.DB, app, { name: "Claude 2", members: 0 }, NOW);
    expect(change).not.toBeNull();
    await env.DB.batch([
      clientAuditStatement(env.DB, app, "oauth_app_changed", { userId: owner, ua: null, now: NOW }),
      change as D1PreparedStatement,
    ]);
    expect(await events("oauth_app_changed")).toEqual([{ user_id: owner, target: "Claude" }]);
    expect((await listClients(env.DB)).find((c) => c.id === app)).toMatchObject({
      name: "Claude 2",
      members: 0,
      updated_at: NOW,
    });
    expect(updateClientStatement(env.DB, app, {}, NOW)).toBeNull();
    await seedGrant({ domainId: d2, userId: owner, clientId: app, name: "x" });
    expect((await deleteClientStatement(env.DB, app).run()).meta.changes).toBe(0);
    await env.DB.prepare("DELETE FROM oauth_grants").run();
    expect((await deleteClientStatement(env.DB, app).run()).meta.changes).toBe(1);
  });
});

describe("approve (Q176, section 3)", () => {
  it("makes the grant with its code, the usage row, and the audit row", async () => {
    const g = grant({ userId: editor, scopes: "links:read links:write" });
    const made = await approveGrant(env.DB, g);
    expect(made).toMatchObject({ replaced: false });
    const row = await findGrantByCode(env.DB, g.codeHash);
    expect(row).toMatchObject({
      id: made?.id,
      domain_id: d1,
      user_id: editor,
      client_id: app,
      resource: "mcp",
      scopes: "links:read links:write",
      code_used_at: null,
      access_handle_hash: null,
      app_name: "Claude",
      app_members: 1,
    });
    expect(await count("oauth_usage", `user_id = ${editor}`)).toBe(1);
    expect(await events("oauth_grant_approved")).toEqual([
      { user_id: editor, target: "Claude on links.example.com" },
    ]);
    // A second approval keeps the one usage row.
    await approveGrant(env.DB, grant({ userId: editor }));
    expect(await count("oauth_usage", `user_id = ${editor}`)).toBe(1);
  });

  it("refuses an approval that a check does not allow, and writes nothing", async () => {
    const before = await oauthSnapshot();
    const refused: [string, Partial<NewGrant>, () => Promise<void>][] = [
      ["a viewer with links:write", { userId: viewer, scopes: "links:read links:write" }, noop],
      ["a user with no role", { userId: stranger }, noop],
      ["a member on an app that is not open", { userId: editor, clientId: closed }, noop],
      ["a domain that does not exist", { domainId: 999 }, noop],
      ["mcp off on the domain", { domainId: d2 }, noop],
      [
        "oauth off",
        {},
        async () => {
          await setSwitch(0, "oauth", false);
        },
      ],
      [
        "a disabled app",
        {},
        async () => {
          await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?")
            .bind(app)
            .run();
        },
      ],
    ];
    for (const [label, over, setup] of refused) {
      await setup();
      const snapshot = await oauthSnapshot();
      expect(await approveGrant(env.DB, grant(over)), label).toBeNull();
      expect(await oauthSnapshot(), label).toBe(snapshot);
    }
    expect(before).toContain("Claude");
    // The REST resource needs no `mcp` switch, and a viewer may approve the read scopes.
    await setSwitch(0, "oauth", true);
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = NULL").run();
    expect(await approveGrant(env.DB, grant({ domainId: d2, resource: "api" }))).not.toBeNull();
    expect(await approveGrant(env.DB, grant({ userId: viewer }))).not.toBeNull();
  });

  it("ends the oldest of 5 grants for one app, domain, and resource", async () => {
    const ids: number[] = [];
    for (let i = 0; i < GRANTS_PER_APP; i++) {
      const made = await approveGrant(env.DB, grant({ now: NOW + i }));
      ids.push(made?.id as number);
    }
    expect(await approvalCounts(env.DB, d1, owner, app, "mcp")).toEqual({
      user_grants: 5,
      app_grants: 5,
      oldest_app_grant: NOW,
    });
    // Another resource or app does not count.
    await approveGrant(env.DB, grant({ resource: "api" }));
    const sixth = await approveGrant(env.DB, grant({ now: NOW + 10 }));
    expect(sixth).toMatchObject({ replaced: true });
    const left = await env.DB.prepare(
      "SELECT id FROM oauth_grants WHERE resource = 'mcp' ORDER BY id",
    ).all<{ id: number }>();
    expect(left.results.map((r) => r.id)).toEqual([...ids.slice(1), sixth?.id]);
    expect(await events("oauth_grant_replaced")).toEqual([
      { user_id: owner, target: "Claude on links.example.com" },
    ]);
  });

  it("refuses the 21st grant of a user on a domain, but not a replacement", async () => {
    // 20 grants: 4 apps with 5 each.
    const apps = [app];
    for (let i = 0; i < 3; i++) apps.push(await seedClient({ name: `A${i}`, members: 1 }));
    for (const clientId of apps) {
      for (let i = 0; i < GRANTS_PER_APP; i++) {
        expect(await approveGrant(env.DB, grant({ clientId, now: NOW + i }))).not.toBeNull();
      }
    }
    expect(await count("oauth_grants")).toBe(GRANTS_PER_USER_DOMAIN);
    const fifth = await seedClient({ name: "Fifth", members: 1 });
    const snapshot = await oauthSnapshot();
    expect(await approveGrant(env.DB, grant({ clientId: fifth }))).toBeNull();
    expect(await oauthSnapshot()).toBe(snapshot);
    // A sixth approval of an app with 5 grants replaces the oldest: still 20.
    expect(await approveGrant(env.DB, grant({ clientId: app }))).toMatchObject({ replaced: true });
    expect(await count("oauth_grants")).toBe(GRANTS_PER_USER_DOMAIN);
    // Another domain has its own cap.
    expect(await approveGrant(env.DB, grant({ domainId: d2, resource: "api" }))).not.toBeNull();
  });
});

describe("the code exchange and the refresh", () => {
  const tokens = (n: string, now = NOW) => ({
    accessHash: `at-${n}`,
    accessExpiresAt: now + 3_600_000,
    refreshHash: `rt-${n}`,
    refreshExpiresAt: now + 30 * DAY_MS,
  });

  async function approved(over: Partial<NewGrant> = {}) {
    const g = grant(over);
    const made = await approveGrant(env.DB, g);
    return { id: made?.id as number, codeHash: g.codeHash };
  }

  it("exchanges a code one time only", async () => {
    const { id, codeHash } = await approved();
    const exchange = (now = NOW + 1) =>
      exchangeCode(env.DB, {
        domainId: d1,
        id,
        codeHash,
        now,
        accessHandleHash: "ah-1",
        refreshHandleHash: "rh-1",
        tokens: tokens("1", now),
      });
    const [a, b] = await Promise.all([exchange(), exchange()]);
    expect([a, b].filter((x) => x !== null)).toHaveLength(1);
    expect(await exchange()).toBeNull();
    const row = await findGrantByCode(env.DB, codeHash);
    expect(row).toMatchObject({ code_used_at: NOW + 1, access_handle_hash: "ah-1" });
  });

  it("refuses an expired code, a disabled app, and oauth off", async () => {
    const exchange = (g: { id: number; codeHash: string }, now = NOW + 1) =>
      exchangeCode(env.DB, {
        domainId: d1,
        id: g.id,
        codeHash: g.codeHash,
        now,
        accessHandleHash: `ah-${g.id}`,
        refreshHandleHash: `rh-${g.id}`,
        tokens: tokens(String(g.id), now),
      });
    const expired = await approved();
    const disabled = await approved();
    const off = await approved();
    expect(await exchange(expired, NOW + 60_000)).toBeNull();
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?").bind(app).run();
    expect(await exchange(disabled)).toBeNull();
    await env.DB.prepare("UPDATE oauth_clients SET disabled_at = NULL").run();
    await setSwitch(0, "oauth", false);
    expect(await exchange(off)).toBeNull();
    await setSwitch(0, "oauth", true);
    // Nothing was used: each code still works.
    expect(await exchange(off)).not.toBeNull();
    expect(await exchange(disabled)).not.toBeNull();
  });

  it("caps the token ends at the end of the grant", async () => {
    const { id, codeHash } = await approved({ expiresAt: NOW + 1_000 });
    const done = await exchangeCode(env.DB, {
      domainId: d1,
      id,
      codeHash,
      now: NOW,
      accessHandleHash: "ah-c",
      refreshHandleHash: "rh-c",
      tokens: tokens("c"),
    });
    expect(done).toMatchObject({ access_expires_at: NOW + 1_000, refresh_expires_at: NOW + 1_000 });
  });

  it("refreshes with the old hash in its WHERE, keeps the access token of before, and limits a day", async () => {
    const id = await seedGrant({
      domainId: d1,
      userId: editor,
      clientId: app,
      name: "r",
      now: NOW,
    });
    const check = await findGrantByRefreshHandle(env.DB, "rh-r");
    expect(check).toMatchObject({
      id,
      refresh_hash: "rt-r",
      user_role: "viewer",
      member_role: "editor",
      oauth_on: 1,
      mcp_on: 1,
      app_members: 1,
    });
    const refresh = (old: string, n: string, now = NOW + 10, scopes = "links:read stats:read") =>
      refreshGrant(env.DB, {
        domainId: d1,
        id,
        oldRefreshHash: old,
        scopes,
        now,
        day: dayOf(now),
        tokens: tokens(n, now),
      });
    expect(await refresh("rt-r", "2", NOW + 10, "links:read")).toMatchObject({
      scopes: "links:read",
    });
    const row = await env.DB.prepare(
      "SELECT access_hash, prev_access_hash, prev_access_expires_at, code_hash, day_refreshes FROM oauth_grants WHERE id = ?",
    )
      .bind(id)
      .first();
    expect(row).toEqual({
      access_hash: "at-2",
      prev_access_hash: "at-r",
      prev_access_expires_at: NOW + 3_600_000,
      // The code still lives (60 seconds): a refresh keeps it (review O3).
      code_hash: "code-r",
      day_refreshes: 1,
    });
    // The old refresh token changes nothing.
    expect(await refresh("rt-r", "3")).toBeNull();
    // Two at the same time: one wins.
    const both = await Promise.all([refresh("rt-2", "4"), refresh("rt-2", "5")]);
    expect(both.filter((x) => x !== null)).toHaveLength(1);
    // The limit of a day, then the next day.
    await env.DB.prepare("UPDATE oauth_grants SET day_refreshes = ? WHERE id = ?")
      .bind(MAX_DAY_REFRESHES, id)
      .run();
    const current = (await env.DB.prepare("SELECT refresh_hash FROM oauth_grants WHERE id = ?")
      .bind(id)
      .first<string>("refresh_hash")) as string;
    expect(await refresh(current, "6")).toBeNull();
    expect(await refresh(current, "7", NOW + DAY_MS)).not.toBeNull();
    // The life of the code has passed: this refresh cleared it.
    expect(
      await env.DB.prepare("SELECT code_hash, code_challenge FROM oauth_grants WHERE id = ?")
        .bind(id)
        .first(),
    ).toEqual({ code_hash: null, code_challenge: null });
  });

  it("refuses a refresh for a member whose app was closed or whose role was removed", async () => {
    const id = await seedGrant({
      domainId: d1,
      userId: editor,
      clientId: app,
      name: "m",
      now: NOW,
    });
    const refresh = (old: string, n: string) =>
      refreshGrant(env.DB, {
        domainId: d1,
        id,
        oldRefreshHash: old,
        scopes: "links:read",
        now: NOW + 10,
        day: DAY,
        tokens: tokens(n),
      });
    await env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(app).run();
    expect(await refresh("rt-m", "1")).toBeNull();
    await env.DB.prepare("UPDATE oauth_clients SET members = 1 WHERE id = ?").bind(app).run();
    await env.DB.prepare("DELETE FROM user_domains WHERE user_id = ? AND domain_id = ?")
      .bind(editor, d1)
      .run();
    expect(await refresh("rt-m", "2")).toBeNull();
    // The role comes back with a new row: it is newer than the grant, so the grant stays
    // dead in the statement and in the read of the route (review O1).
    await env.DB.prepare(
      "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, 'editor', ?)",
    )
      .bind(editor, d1, NOW + 1)
      .run();
    expect(await refresh("rt-m", "3")).toBeNull();
    expect((await findGrantByRefreshHandle(env.DB, "rh-m"))?.member_role).toBeNull();
    // A role row as old as the grant covers it.
    await env.DB.prepare(
      "UPDATE user_domains SET created_at = ? WHERE user_id = ? AND domain_id = ?",
    )
      .bind(NOW, editor, d1)
      .run();
    expect((await findGrantByRefreshHandle(env.DB, "rh-m"))?.member_role).toBe("editor");
    expect(await refresh("rt-m", "4")).not.toBeNull();
    // The owner's grant of a closed app goes on.
    const own = await seedGrant({
      domainId: d1,
      userId: owner,
      clientId: closed,
      name: "o",
      now: NOW,
    });
    expect(
      await refreshGrant(env.DB, {
        domainId: d1,
        id: own,
        oldRefreshHash: "rt-o",
        scopes: "links:read",
        now: NOW + 10,
        day: DAY,
        tokens: tokens("o2"),
      }),
    ).not.toBeNull();
  });
});

describe("the call limit (Q167)", () => {
  function call(over: Partial<CountedCall> = {}): CountedCall {
    return {
      domainId: d1,
      handleHash: "ah-c",
      tokenHash: "at-c",
      resource: "mcp",
      scope: "links:read",
      writeSwitch: null,
      now: NOW,
      day: DAY,
      limits: callLimits(90_000, "mcp"),
      d1WriteBudget: 90_000,
      mark: `mark-${Math.random()}`,
      ...over,
    };
  }

  beforeEach(async () => {
    await seedGrant({
      domainId: d1,
      userId: editor,
      clientId: app,
      name: "c",
      scopes: "links:read stats:read links:write",
      now: NOW - 1_000,
    });
  });

  it("counts an allowed call in the usage row and in write_usage, with 2 rows", async () => {
    const res = await countCall(env.DB, call());
    expect(res.counted).toEqual({ user_id: editor, minute_calls: 1, day_units: 1 });
    expect(res.check).toMatchObject({
      domain_id: d1,
      user_id: editor,
      current_ok: 1,
      previous_ok: 0,
      member_role: "editor",
      oauth_on: 1,
      mcp_on: 1,
      minute_calls: 1,
      day_units: 1,
      install_units: 1,
    });
    const usage = await env.DB.prepare(
      "SELECT oauth_units, api_rows FROM write_usage WHERE day = ?",
    )
      .bind(DAY)
      .first();
    // 2 rows of the call, and the two `last_used_at` of the first call of the hour.
    expect(usage).toEqual({ oauth_units: 1, api_rows: 4 });
    expect(res.rowsWritten).toBe(4);
    // The first call of the hour also writes `last_used_at` of the grant and of the app.
    expect(await count("oauth_grants", `last_used_at = ${NOW}`)).toBe(1);
    expect(await count("oauth_clients", `last_used_at = ${NOW}`)).toBe(1);
    // A later call in the hour writes only the 2 counted rows.
    const second = await countCall(env.DB, call({ now: NOW + 1_000 }));
    expect(second.counted?.minute_calls).toBe(2);
    expect(second.rowsWritten).toBe(2);
    expect(
      await env.DB.prepare("SELECT oauth_units, api_rows FROM write_usage WHERE day = ?")
        .bind(DAY)
        .first(),
    ).toEqual({ oauth_units: 2, api_rows: 6 });
  });

  it("writes no row for a call that any check refuses", async () => {
    // Each case changes one thing, runs a call, and checks that no table changed.
    const cases: [string, Partial<CountedCall>, (() => Promise<unknown>) | null][] = [
      ["an unknown handle", { handleHash: "ah-none" }, null],
      ["a wrong token", { tokenHash: "at-wrong" }, null],
      ["an ended access token", { now: NOW + 3_600_000 }, null],
      ["another domain", { domainId: d2 }, null],
      ["another resource", { resource: "api" }, null],
      ["a scope that the grant does not have", { scope: "links:admin" }, null],
      ["a write switch that is off", { writeSwitch: "mcp_create", scope: "links:write" }, null],
      [
        "a role too low for the scope",
        { scope: "links:write" },
        () =>
          env.DB.prepare(
            "UPDATE user_domains SET role = 'viewer' WHERE user_id = ? AND domain_id = ?",
          )
            .bind(editor, d1)
            .run(),
      ],
      [
        "no role on the domain",
        {},
        () =>
          env.DB.prepare("DELETE FROM user_domains WHERE user_id = ? AND domain_id = ?")
            .bind(editor, d1)
            .run(),
      ],
      [
        "members off",
        {},
        () => env.DB.prepare("UPDATE oauth_clients SET members = 0 WHERE id = ?").bind(app).run(),
      ],
      [
        "a disabled app",
        {},
        () =>
          env.DB.prepare("UPDATE oauth_clients SET disabled_at = 1 WHERE id = ?").bind(app).run(),
      ],
      ["oauth off", {}, () => setSwitch(0, "oauth", false)],
      ["mcp off", {}, () => setSwitch(d1, "mcp", false)],
      [
        "the minute limit",
        {},
        () =>
          env.DB.prepare(
            "UPDATE oauth_usage SET minute_start = ?, minute_calls = 10 WHERE user_id = ?",
          )
            .bind(NOW - (NOW % 60_000), editor)
            .run(),
      ],
      [
        "the day limit",
        {},
        () =>
          env.DB.prepare("UPDATE oauth_usage SET usage_day = ?, day_units = 200 WHERE user_id = ?")
            .bind(DAY, editor)
            .run(),
      ],
      [
        "the install limit",
        {},
        () =>
          env.DB.prepare("INSERT INTO write_usage (day, oauth_units) VALUES (?, 1000)")
            .bind(DAY)
            .run(),
      ],
      [
        "the write budget",
        {},
        () =>
          env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 89999)")
            .bind(DAY)
            .run(),
      ],
      [
        "the grant ended",
        {},
        () =>
          env.DB.prepare("UPDATE oauth_grants SET expires_at = ? WHERE user_id = ?")
            .bind(NOW, editor)
            .run(),
      ],
    ];
    for (const [label, over, setup] of cases) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM write_usage"),
        env.DB.prepare(
          "UPDATE oauth_usage SET minute_start = 0, minute_calls = 0, usage_day = 0, day_units = 0",
        ),
        env.DB.prepare(
          "INSERT INTO user_domains (user_id, domain_id, role, created_at) VALUES (?, ?, 'editor', 1) ON CONFLICT DO UPDATE SET role = 'editor'",
        ).bind(editor, d1),
        env.DB.prepare("UPDATE oauth_clients SET members = 1, disabled_at = NULL"),
        env.DB.prepare(`UPDATE oauth_grants SET expires_at = ${NOW + 90 * DAY_MS}`),
      ]);
      await setSwitch(0, "oauth", true);
      await setSwitch(d1, "mcp", true);
      if (setup) await setup();
      const before = await oauthSnapshot();
      const res = await countCall(env.DB, call(over));
      expect(res.counted, label).toBeNull();
      expect(res.rowsWritten, label).toBe(0);
      expect(await oauthSnapshot(), label).toBe(before);
    }
  });

  it("uses the access token of before until its own end", async () => {
    await env.DB.prepare(
      `UPDATE oauth_grants SET prev_access_hash = access_hash, prev_access_expires_at = ?,
         access_hash = 'at-new' WHERE user_id = ?`,
    )
      .bind(NOW + 60_000, editor)
      .run();
    const old = await countCall(env.DB, call());
    expect(old.counted).not.toBeNull();
    expect(old.check).toMatchObject({ current_ok: 0, previous_ok: 1 });
    expect((await countCall(env.DB, call({ now: NOW + 60_000 }))).counted).toBeNull();
    expect((await countCall(env.DB, call({ tokenHash: "at-new" }))).counted).not.toBeNull();
  });

  it("finds a token of another domain for the answer, and writes nothing for it", async () => {
    const res = await countCall(env.DB, call({ domainId: d2 }));
    expect(res.counted).toBeNull();
    expect(res.check).toMatchObject({ domain_id: d1, current_ok: 1 });
    expect(
      await findGrantByAccessHandle(env.DB, {
        handleHash: "ah-c",
        tokenHash: "at-c",
        now: NOW,
        day: DAY,
      }),
    ).toMatchObject({ domain_id: d1, resource: "mcp" });
  });

  it("shares the row of a user, domain, and resource between grants, and allows writes by switch", async () => {
    await seedGrant({
      domainId: d1,
      userId: editor,
      clientId: closed,
      name: "c2",
      scopes: "links:write",
      now: NOW - 1_000,
    });
    await env.DB.prepare("UPDATE oauth_clients SET members = 1").run();
    await setSwitch(d1, "mcp_create", true);
    await countCall(env.DB, call());
    const second = await countCall(
      env.DB,
      call({
        handleHash: "ah-c2",
        tokenHash: "at-c2",
        scope: "links:write",
        writeSwitch: "mcp_create",
      }),
    );
    expect(second.counted).toEqual({ user_id: editor, minute_calls: 2, day_units: 2 });
    expect(await count("oauth_usage")).toBe(1);
  });

  it("adds the units of the after-count", async () => {
    expect([0, 1_000, 1_999, 2_000, 5_010, 6_000].map(afterCountUnits)).toEqual([0, 0, 0, 1, 4, 5]);
    await countCall(env.DB, call());
    await env.DB.batch(
      afterCountStatements(env.DB, {
        domainId: d1,
        userId: editor,
        resource: "mcp",
        day: DAY,
        units: 4,
      }),
    );
    expect(await env.DB.prepare("SELECT day_units FROM oauth_usage").first("day_units")).toBe(5);
    expect(
      await env.DB.prepare("SELECT oauth_units, api_rows FROM write_usage WHERE day = ?")
        .bind(DAY)
        .first(),
    ).toEqual({ oauth_units: 5, api_rows: 6 });
  });

  it("has the Free and the Paid plan values", () => {
    expect(callLimits(90_000, "mcp")).toEqual({ perMinute: 10, perDay: 200, install: 1_000 });
    expect(callLimits(90_000, "api")).toEqual({ perMinute: 30, perDay: 300, install: 1_000 });
    expect(callLimits(0, "mcp")).toEqual({ perMinute: 10, perDay: 200, install: 100_000 });
    expect(callLimits(0, "api")).toEqual({ perMinute: 60, perDay: 2_000, install: 100_000 });
  });
});

describe("ending grants", () => {
  it("ends one grant with its audit row, for the app's own events", async () => {
    const id = await seedGrant({ domainId: d1, userId: editor, clientId: app, name: "e" });
    expect(
      await endGrant(env.DB, d1, id, "oauth_refresh_reused", { userId: null, ua: null, now: NOW }),
    ).toBe(true);
    expect(await events("oauth_refresh_reused")).toEqual([
      { user_id: editor, target: "Claude on links.example.com" },
    ]);
    // Another domain's ID names nothing.
    const other = await seedGrant({ domainId: d2, userId: owner, clientId: app, name: "f" });
    expect(
      await endGrant(env.DB, d1, other, "oauth_code_reused", { userId: null, ua: null, now: NOW }),
    ).toBe(false);
    expect(await count("oauth_grants")).toBe(1);
  });

  it("lets the user and the owner revoke a grant, and nobody else", async () => {
    const id = await seedGrant({ domainId: d1, userId: editor, clientId: app, name: "v" });
    const actor = (userId: number) => ({ userId, ua: null, now: NOW });
    expect(await revokeGrant(env.DB, d1, id, actor(viewer))).toBe(false);
    expect(await revokeGrant(env.DB, d2, id, actor(owner))).toBe(false);
    expect(await events("oauth_grant_revoked")).toEqual([]);
    expect(await revokeGrant(env.DB, d1, id, actor(editor))).toBe(true);
    const two = await seedGrant({ domainId: d1, userId: editor, clientId: app, name: "w" });
    expect(await revokeGrant(env.DB, d1, two, actor(owner))).toBe(true);
    expect((await events("oauth_grant_revoked")).map((e) => e.user_id)).toEqual([editor, owner]);
  });

  it("lists grants without a hash", async () => {
    await seedGrant({ domainId: d1, userId: editor, clientId: app, name: "l" });
    await seedGrant({ domainId: d1, userId: owner, clientId: app, name: "k", exchanged: false });
    const mine = await listUserGrants(env.DB, d1, editor);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ app_name: "Claude", exchanged: 1, user_email: null });
    const all = (await listDomainGrants(env.DB, d1)).rows;
    expect(all.map((g) => g.user_email).sort()).toEqual([
      "editor@example.com",
      "owner@example.com",
    ]);
    const text = JSON.stringify(all);
    for (const part of ["code-", "ah-", "at-", "rh-", "rt-", "callback", "challenge"]) {
      expect(text).not.toContain(part);
    }
    expect(await grantCountsByClient(env.DB)).toEqual(new Map([[app, 2]]));
  });

  it("ends a set of grants in counted steps of at most 100, behind the budget gate", async () => {
    const users = [owner, editor];
    for (let i = 0; i < 150; i++) {
      await seedGrant({
        domainId: d1,
        userId: users[i % 2] as number,
        clientId: app,
        name: `s${i}`,
      });
    }
    await seedGrant({ domainId: d2, userId: owner, clientId: app, name: "other" });
    const set = { kind: "client" as const, clientId: app };
    expect(await countGrantSet(env.DB, d1, set)).toBe(150);
    const audit = { userId: owner, ua: null, now: NOW, target: "Claude on links.example.com" };
    // No room in the budget: the gate rolls back the batch, and nothing changes.
    await env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 89500)")
      .bind(DAY)
      .run();
    const before = await oauthSnapshot();
    await expect(
      env.DB.batch(
        endGrantSetStatements(env.DB, d1, set, 100, { day: DAY, d1WriteBudget: 90_000 }, audit),
      ),
    ).rejects.toThrow();
    expect(await oauthSnapshot()).toBe(before);
    await env.DB.prepare("DELETE FROM write_usage").run();
    // Two steps: 100, then 50. Each counts its rows and writes one audit row.
    for (const expected of [100, 50]) {
      const n = Math.min(await countGrantSet(env.DB, d1, set), 100);
      expect(n).toBe(expected);
      const results = await env.DB.batch(
        endGrantSetStatements(env.DB, d1, set, n, { day: DAY, d1WriteBudget: 90_000 }, audit),
      );
      expect(results[2]?.meta.changes).toBe(expected);
    }
    expect(await countGrantSet(env.DB, d1, set)).toBe(0);
    expect(await count("oauth_grants")).toBe(1);
    expect(
      await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
        .bind(DAY)
        .first("api_rows"),
    ).toBe(150 * GRANT_DELETE_ROWS);
    expect(await events("oauth_grants_ended")).toHaveLength(2);
    // The other sets name their own grants only.
    const a = await seedGrant({ domainId: d1, userId: viewer, clientId: closed, name: "a" });
    const b = await seedGrant({ domainId: d1, userId: editor, clientId: closed, name: "b" });
    expect(await countGrantSet(env.DB, d1, { kind: "user", userId: viewer })).toBe(1);
    expect(await countGrantSet(env.DB, d1, { kind: "ids", ids: [a, b, 999] })).toBe(2);
    expect(await countGrantSet(env.DB, d2, { kind: "ids", ids: [a, b] })).toBe(0);
    expect(await countGrantSet(env.DB, d1, { kind: "domain" })).toBe(2);
    // A step of 0 grants writes no audit row.
    await env.DB.batch(
      endGrantSetStatements(
        env.DB,
        d1,
        { kind: "user", userId: stranger },
        0,
        { day: DAY, d1WriteBudget: 0 },
        audit,
      ),
    );
    expect(await events("oauth_grants_ended")).toHaveLength(2);
  });
});

describe("a domain with grants (section 2)", () => {
  it("cannot be deleted until its grants are gone; then its usage rows go too", async () => {
    await seedGrant({ domainId: d2, userId: editor, clientId: app, name: "d", resource: "api" });
    const actor = { userId: owner, now: NOW, ua: null };
    await env.DB.batch(deleteDomainStatements(env.DB, d2, actor));
    expect(await findDomainById(env.DB, d2)).not.toBeNull();
    expect(await count("oauth_usage", `domain_id = ${d2}`)).toBe(1);
    expect(await count("user_domains", `domain_id = ${d2}`)).toBe(1);
    await env.DB.prepare("DELETE FROM oauth_grants WHERE domain_id = ?").bind(d2).run();
    await env.DB.batch(deleteDomainStatements(env.DB, d2, actor));
    expect(await findDomainById(env.DB, d2)).toBeNull();
    expect(await count("oauth_usage", `domain_id = ${d2}`)).toBe(0);
  });
});

describe("API tokens and OAuth tokens (Task 3)", () => {
  it("have the same scopes, and a made API token is never an OAuth token", async () => {
    expect([...OAUTH_SCOPES].sort()).toEqual([...SCOPES].sort());
    for (let i = 0; i < 20; i++) expect(tokenKind(generateToken())).toBe("api");
    const text = "clck_same_text";
    expect(await tokenHash(text)).not.toBe(await oauthHash("access", text));
    expect(await tokenHash(text)).not.toBe(await oauthHash("client_secret", text));
  });
});

async function noop(): Promise<void> {}
