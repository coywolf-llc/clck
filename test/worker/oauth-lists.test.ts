import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { GRANT_PAGE, grantCountsByClient, listDomainGrants } from "../../src/db/oauth-grants";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain } from "./helpers/db";
import { countingDb } from "./helpers/groups";
import { seedClient, seedGrant, setSwitch } from "./helpers/oauth";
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
 * The lists and the steps of the Apps screen on an install with many grants and domains (Phase
 * 6 review, C5, C6, C7, and F5): no request makes a D1 call for each domain, the owner's list
 * has pages, the registry counts through an index, the removal of a user finds the usage rows
 * by an index, and a user's own approvals come in one request.
 */

let owner: Owner;
let primaryId: number;

const NOW = Date.now();
/** Makes the hashes of each call of `addGrants()` its own. */
let batch = 0;
/** The read of a list of grants in a log (`LIST_COLUMNS` of src/db/oauth-grants.ts). */
const isList = (l: { sql: string }) => l.sql.startsWith("SELECT g.id, g.domain_id, g.user_id");

/** Adds `n` grants of one app and one user on one domain, with one statement. */
async function addGrants(
  domainId: number,
  userId: number,
  clientId: number,
  n: number,
  redirectUri = "https://app.example/callback",
): Promise<void> {
  batch += 1;
  const tag = `${domainId}-${userId}-${clientId}-${batch}`;
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
     INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
       code_hash, code_used_at, access_handle_hash, access_hash, access_expires_at,
       refresh_handle_hash, refresh_hash, refresh_expires_at, created_at, expires_at)
     SELECT ?1, ?2, ?3, 'api', 'links:read', ?5, 'c-' || ?6 || '-' || i, ?7,
       'ah-' || ?6 || '-' || i, 'at', ?8, 'rh-' || ?6 || '-' || i, 'rt', ?8, ?7 + i, ?8 FROM n`,
  )
    .bind(domainId, userId, clientId, n, redirectUri, tag, NOW, NOW + 86_400_000)
    .run();
}

/** A request of the owner through the router, with the D1 calls and the rows counted. */
async function ownerRequest(method: string, path: string, body?: unknown) {
  const counted = countingDb();
  const meter = readMeter(counted.db);
  const res = await handleRequest(
    new Request(`${PRIMARY}/admin/api${path}`, {
      method,
      headers: { Origin: PRIMARY, "Content-Type": "application/json", Cookie: owner.cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, DB: meter.db } as AppEnv,
    createExecutionContext(),
  );
  return { res, calls: counted.calls(), rowsRead: meter.rowsRead, log: meter.log };
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  await setSwitch(0, "oauth", true);
});

describe("the removal of a redirect URI with grants on many domains (C5)", () => {
  it("makes a few D1 calls in each step with grants on 61 domains, and ends them all", async () => {
    const OLD = "https://app.example/old";
    const KEPT = "https://app.example/callback";
    const app = await seedClient({ name: "Wide", redirect_uris: [OLD, KEPT] });
    const domains = [primaryId];
    for (let i = 0; i < 60; i++) domains.push(await seedDomain({ hostname: `d${i}.example.org` }));
    for (const d of domains) {
      await addGrants(d, owner.userId, app, 2, OLD);
      await addGrants(d, owner.userId, app, 1, KEPT);
    }
    const change = () =>
      ownerRequest("PATCH", `/oauth/apps/${app}`, { redirect_uris: [KEPT], disabled: false });
    const first = await change();
    expect(first.res.status).toBe(202);
    // 61 domains with 2 grants each; the first step ends the 2 of the first domain.
    expect(await first.res.json()).toEqual({ done: false, grantsLeft: 120 });
    // The Workers Free plan gives a request 50 D1 calls. Before: one call for each domain (65).
    // Measured: 5 calls, and 1,065 rows read (the 183 grants of the app, two times).
    expect(first.calls, first.log.map((l) => l.sql).join("\n")).toBeLessThanOrEqual(10);
    let steps = 1;
    let last = first;
    while (last.res.status === 202 && steps < 80) {
      last = await change();
      expect(last.calls).toBeLessThanOrEqual(10);
      steps += 1;
    }
    expect(last.res.status).toBe(200);
    // One step for each domain, and the change itself.
    expect(steps).toBe(62);
    const left = await env.DB.prepare(
      "SELECT redirect_uri, COUNT(*) AS n FROM oauth_grants GROUP BY redirect_uri",
    ).all();
    expect(left.results).toEqual([{ redirect_uri: KEPT, n: 61 }]);
    expect(
      await env.DB.prepare("SELECT redirect_uris, disabled_at FROM oauth_clients WHERE id = ?")
        .bind(app)
        .first(),
    ).toEqual({ redirect_uris: JSON.stringify([KEPT]), disabled_at: null });
  }, 60_000);

  it("ends the grants of a loopback URI on any port, and keeps the others", async () => {
    const LOOP = "http://127.0.0.1/callback";
    const KEPT = "https://app.example/callback";
    const app = await seedClient({ name: "Local", redirect_uris: [LOOP, KEPT] });
    await addGrants(primaryId, owner.userId, app, 1, "http://127.0.0.1:51234/callback");
    await addGrants(primaryId, owner.userId, app, 1, "http://127.0.0.1:8080/callback");
    await addGrants(primaryId, owner.userId, app, 1, KEPT);
    const change = () =>
      ownerRequest("PATCH", `/oauth/apps/${app}`, { redirect_uris: [KEPT], disabled: false });
    expect(await (await change()).res.json()).toEqual({ done: false, grantsLeft: 0 });
    expect((await change()).res.status).toBe(200);
    const left = await env.DB.prepare("SELECT redirect_uri FROM oauth_grants").all();
    expect(left.results).toEqual([{ redirect_uri: KEPT }]);
  });
});

describe('the pages of "All connected apps" (C6)', () => {
  let app: number;
  let members: Member[];

  beforeEach(async () => {
    app = await seedClient({ name: "Claude", members: 1 });
    members = [];
    for (let i = 0; i < 13; i++) {
      members.push(await memberSession(`m${i}@example.com`, { [primaryId]: "viewer" }));
    }
    // 260 grants on the domain (20 for each of 13 users), and many on another domain.
    for (const m of members) await addGrants(primaryId, m.userId, app, 20);
    const other = await seedDomain({ hostname: "other.example.org" });
    await addGrants(other, owner.userId, app, 2_000);
  }, 60_000);

  it("gives 100 grants a page, each grant one time, and reads only the rows of the page", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    for (let page = 0; page < 5; page++) {
      const q: string = cursor === null ? "" : `?cursor=${cursor}`;
      const r = await ownerRequest("GET", `/domains/${primaryId}/oauth/grants${q}`);
      expect(r.res.status).toBe(200);
      const body = (await r.res.json()) as {
        grants: { id: number; userEmail: string }[];
        next_cursor: string | null;
      };
      sizes.push(body.grants.length);
      seen.push(...body.grants.map((g) => g.id));
      // A page reads its own grants with their app, user, and role: never the 260 of the
      // domain for each page, and never the 2,000 of the other domain. Measured: 404 for a page of 100.
      const list = r.log.find(isList);
      expect(
        list?.rowsRead ?? 0,
        r.log.map((l) => `${l.rowsRead} ${l.sql}`).join("\n"),
      ).toBeLessThan(5 * GRANT_PAGE);
      expect(body.grants.every((g) => g.userEmail.startsWith("m"))).toBe(true);
      expect(list?.rowsRead ?? 0).toBeGreaterThanOrEqual(body.grants.length);
      cursor = body.next_cursor;
      if (cursor === null) break;
    }
    expect(sizes).toEqual([100, 100, 60]);
    expect(new Set(seen).size).toBe(260);
    // The plan of the page: the index of the domain and the user, and no sort.
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT g.id FROM oauth_grants g INDEXED BY oauth_grants_domain_user
       WHERE g.domain_id = 1 AND (g.user_id, g.id) > (0, 0) ORDER BY g.user_id, g.id LIMIT 101`,
    ).all<{ detail: string }>();
    const detail = plan.results.map((p) => p.detail).join(" | ");
    expect(detail).toContain("oauth_grants_domain_user");
    expect(detail).not.toContain("TEMP B-TREE");
  });

  it("refuses a cursor that is not one, and the list of every user for a member", async () => {
    for (const cursor of ["x", "1", "1.2.3", "-1.2", "0.5", "1.0", "1e3.4"]) {
      const r = await ownerRequest("GET", `/domains/${primaryId}/oauth/grants?cursor=${cursor}`);
      expect(r.res.status, cursor).toBe(400);
    }
    const member = members[0] as Member;
    expect(
      (await api(`/domains/${primaryId}/oauth/grants?cursor=1.1`, { cookie: member.cookie }))
        .status,
    ).toBe(403);
    // The function takes at most 100, whatever the caller asks for.
    expect((await listDomainGrants(env.DB, primaryId, null, 5_000)).rows).toHaveLength(GRANT_PAGE);
  });

  it("counts the grants of each app through the covering index only", async () => {
    const other = await seedClient({ name: "Other" });
    await addGrants(primaryId, owner.userId, other, 3);
    const idle = await seedClient({ name: "Idle" });
    const meter = readMeter();
    const counts = await grantCountsByClient(meter.db);
    expect(counts.get(app)).toBe(2_260);
    expect(counts.get(other)).toBe(3);
    expect(counts.has(idle)).toBe(false);
    // One index row for each grant, the apps, and the domains. Before: two rows for each
    // grant (4,526 here).
    expect(meter.rowsRead, meter.log.map((l) => `${l.rowsRead} ${l.sql}`).join("\n")).toBeLessThan(
      2_263 + 100,
    );
    const r = await ownerRequest("GET", "/oauth/apps");
    const apps = ((await r.res.json()) as { apps: { name: string; grants: number }[] }).apps;
    expect(Object.fromEntries(apps.map((a) => [a.name, a.grants]))).toEqual({
      Claude: 2_260,
      Other: 3,
      Idle: 0,
    });
  });
});

describe("the removal of a user and the usage rows (C7)", () => {
  it("finds the usage rows of the user by an index, with 6,000 usage rows on the install", async () => {
    // 30 domains, 100 users, 2 resources.
    const domains: number[] = [];
    for (let i = 0; i < 30; i++) domains.push(await seedDomain({ hostname: `u${i}.example.org` }));
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
       INSERT INTO users (email, webauthn_user_id, role, created_at)
       SELECT 'u' || i || '@example.com', 'h' || i, 'viewer', 1 FROM n`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO oauth_usage (domain_id, user_id, resource)
       SELECT d.id, u.id, r.value FROM domains d, users u, json_each('["api","mcp"]') r
       WHERE d.is_primary = 0 AND u.role <> 'owner'`,
    ).run();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_usage").first("n")).toBe(6_000);
    const gone = (await env.DB.prepare(
      "SELECT id FROM users WHERE email = 'u50@example.com'",
    ).first<number>("id")) as number;
    const meter = readMeter();
    await meter.db.prepare("DELETE FROM users WHERE id = ?").bind(gone).run();
    // The user and the 60 usage rows that go with the user, with the checks of every table
    // that refers to a user. Measured: 338. Before the index: 22,045 (the review).
    expect(meter.rowsRead).toBeLessThan(400);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_usage WHERE user_id = ?")
        .bind(gone)
        .first("n"),
    ).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_usage").first("n")).toBe(5_940);
    const plan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN SELECT 1 FROM oauth_usage WHERE user_id = 5",
    ).all<{ detail: string }>();
    expect(plan.results.map((p) => p.detail).join(" ")).toContain("oauth_usage_user");
  }, 60_000);
});

describe('a user\'s own approvals in one request (F5: "Connected apps")', () => {
  interface Mine {
    grants: { id: number; domainId: number; hostname: string; userEmail: string | null }[];
    oauth: boolean;
  }
  const mine = async (cookie?: string) => {
    const res = await api("/oauth/grants/mine", cookie ? { cookie } : {});
    return { res, body: res.status === 200 ? ((await res.json()) as Mine) : null };
  };

  it("lists only the user's own grants, on the domains that the user can open", async () => {
    const two = await seedDomain({ hostname: "two.example.net" });
    const three = await seedDomain({ hostname: "three.example.net" });
    const app = await seedClient({ name: "Claude", members: 1 });
    const member = await memberSession("m@example.com", { [primaryId]: "editor", [two]: "viewer" });
    const other = await memberSession("o@example.com", {
      [primaryId]: "editor",
      [three]: "viewer",
    });
    const a = await seedGrant({
      domainId: primaryId,
      userId: member.userId,
      clientId: app,
      name: "a",
    });
    const b = await seedGrant({ domainId: two, userId: member.userId, clientId: app, name: "b" });
    // A grant on a domain that the member lost, and grants of other users.
    await seedGrant({ domainId: three, userId: member.userId, clientId: app, name: "lost" });
    const o = await seedGrant({ domainId: three, userId: other.userId, clientId: app, name: "o" });
    const own = await seedGrant({
      domainId: three,
      userId: owner.userId,
      clientId: app,
      name: "w",
    });

    const m = await mine(member.cookie);
    expect(m.res.status).toBe(200);
    expect(m.body?.oauth).toBe(true);
    expect(m.body?.grants.map((g) => [g.id, g.hostname, g.userEmail]).sort()).toEqual(
      [
        [a, "links.example.com", null],
        [b, "two.example.net", null],
      ].sort(),
    );
    expect((await mine(other.cookie)).body?.grants.map((g) => g.id)).toEqual([o]);
    // The owner has every domain, and sees the owner's own approvals only.
    expect((await mine(owner.cookie)).body?.grants.map((g) => [g.id, g.hostname])).toEqual([
      [own, "three.example.net"],
    ]);
    // No session: 401. No token or hash in the answer.
    expect((await mine()).res.status).toBe(401);
    const text = JSON.stringify(m.body);
    for (const secret of ["code-a", "at-a", "rt-a", "ah-a", "rh-a"]) {
      expect(text).not.toContain(secret);
    }
    await setSwitch(0, "oauth", false);
    expect((await mine(member.cookie)).body?.oauth).toBe(false);
  });

  it("is one read of the user's own grants with 60 domains and many grants of other users", async () => {
    const app = await seedClient({ name: "Claude", members: 1 });
    const domains = [primaryId];
    for (let i = 0; i < 59; i++) domains.push(await seedDomain({ hostname: `d${i}.example.org` }));
    const roles = Object.fromEntries(domains.map((d) => [d, "viewer"])) as Record<number, "viewer">;
    const member = await memberSession("m@example.com", roles);
    const crowd = await memberSession("crowd@example.com", roles);
    for (const d of domains) {
      await addGrants(d, crowd.userId, app, 20);
      await addGrants(d, member.userId, app, 2);
    }
    const counted = countingDb();
    const meter = readMeter(counted.db);
    const res = await handleRequest(
      new Request(`${PRIMARY}/admin/api/oauth/grants/mine`, {
        headers: { Origin: PRIMARY, Cookie: member.cookie },
      }),
      { ...env, DB: meter.db } as AppEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as Mine).grants).toHaveLength(120);
    // The session, the list, and the switch: no call for each domain.
    expect(counted.calls()).toBeLessThanOrEqual(4);
    const list = meter.log.find(isList);
    // The 60 domains and the 120 grants with their app, user, and role. Never the 1,200 grants
    // of the other user. Measured: 722.
    expect(
      list?.rowsRead ?? 0,
      meter.log.map((l) => `${l.rowsRead} ${l.sql}`).join("\n"),
    ).toBeLessThan(1_000);
    expect(list?.rowsRead ?? 0).toBeGreaterThan(0);
  }, 60_000);
});
