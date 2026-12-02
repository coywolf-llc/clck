import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import { CALL_LIMITS } from "../../src/db/oauth-usage";
import type { AppEnv } from "../../src/env";
import { clearRefusalCache } from "../../src/oauth/bearer";
import { resetDb, seedDomain } from "./helpers/db";
import {
  awayFromMinuteEnd,
  seedClient,
  seedMember,
  seedOwner,
  seedTokenGrant,
  setSwitch,
  type TokenGrant,
} from "./helpers/oauth";
import { readMeter } from "./helpers/reports";

/**
 * The call limit of app calls on the REST API (docs/plan-phase-6.md, "The call limit", Q167):
 * the limits of one user on one domain, which every grant of that user shares, the limit of the
 * install, the units that follow the rows a call read, and both plans.
 */

const HOST = "https://links.example.com";
const FREE = CALL_LIMITS.free.api;
const PAID = CALL_LIMITS.paid.api;

let domainId: number;
let ownerId: number;
let appId: number;
let linkId: number;

/** One REST call through the router, with a metered database. */
async function call(token: string, path = `/links/${linkId}`, vars: Partial<AppEnv> = {}) {
  const meter = readMeter();
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`${HOST}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }),
    { ...env, ...vars, DB: meter.db } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, rowsRead: meter.rowsRead, rowsWritten: meter.rowsWritten };
}

const today = () => dayOf(Date.now());

async function usage(userId: number) {
  return env.DB.prepare(
    "SELECT minute_calls, day_units FROM oauth_usage WHERE domain_id = ? AND user_id = ? AND resource = 'api'",
  )
    .bind(domainId, userId)
    .first<{ minute_calls: number; day_units: number }>();
}

async function install() {
  return (
    (await env.DB.prepare("SELECT oauth_units, api_rows FROM write_usage WHERE day = ?")
      .bind(today())
      .first<{ oauth_units: number; api_rows: number }>()) ?? { oauth_units: 0, api_rows: 0 }
  );
}

/** Sets the day's units of a user, as if the calls were made earlier today. */
async function usedToday(userId: number, units: number) {
  await env.DB.prepare(
    "UPDATE oauth_usage SET usage_day = ?, day_units = ? WHERE domain_id = ? AND user_id = ?",
  )
    .bind(today(), units, domainId, userId)
    .run();
}

async function seedLinks(n: number, prefix = "old") {
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO links (domain_id, slug, destination, title, status_code, created_at, updated_at)
     SELECT ?1, ?3 || i, 'https://example.com/old/' || i, 'Old link ' || i, 301, i, 1 FROM n`,
  )
    .bind(domainId, n, prefix)
    .run();
  await env.DB.prepare(
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT domain_id, id, 0 FROM links WHERE domain_id = ?
     ON CONFLICT DO NOTHING`,
  )
    .bind(domainId)
    .run();
}

async function expectLimit(res: Response, code: string) {
  const text = await res.text();
  expect(res.status, text).toBe(429);
  expect(JSON.parse(text).error.code).toBe(code);
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
}

beforeEach(async () => {
  await resetDb();
  domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  ownerId = await seedOwner();
  appId = await seedClient({ name: "App", members: 1 });
  await setSwitch(0, "oauth", true);
  linkId = (
    (await env.DB.prepare(
      `INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       VALUES (?, 'one', 'https://example.com/', 301, 1, 1) RETURNING id`,
    )
      .bind(domainId)
      .first<{ id: number }>()) as { id: number }
  ).id;
});

describe("the limits of one user on one domain (Free plan values)", () => {
  it("refuses the 31st request of a minute with 429", async () => {
    await awayFromMinuteEnd();
    const g = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId });
    for (let i = 0; i < FREE.perMinute; i++)
      expect((await call(g.accessToken)).res.status).toBe(200);
    const last = await call(g.accessToken);
    await expectLimit(last.res, "call_limit");
    expect(Number(last.res.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    expect(last.rowsWritten).toBe(0);
    expect((await usage(ownerId))?.minute_calls).toBe(FREE.perMinute);
  }, 60_000);

  it("refuses the request after 300 units with 429 until 00:00 UTC", async () => {
    const g = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId });
    await usedToday(ownerId, FREE.perDay - 1);
    expect((await call(g.accessToken)).res.status).toBe(200);
    const last = await call(g.accessToken);
    await expectLimit(last.res, "call_limit");
    expect(Number(last.res.headers.get("Retry-After"))).toBeLessThanOrEqual(86_400);
    // Yesterday's units do not count. (The isolate remembers a refusal until its limit ends:
    // the test changes the rows behind it, so it forgets.)
    await env.DB.prepare("UPDATE oauth_usage SET usage_day = usage_day - 1").run();
    clearRefusalCache();
    expect((await call(g.accessToken)).res.status).toBe(200);
  });

  it("shares the units among five grants of one user", async () => {
    await awayFromMinuteEnd();
    const grants: TokenGrant[] = [];
    for (let i = 0; i < 5; i++) {
      grants.push(await seedTokenGrant({ domainId, userId: ownerId, clientId: appId }));
    }
    await usedToday(ownerId, FREE.perDay - 10);
    for (let i = 0; i < 10; i++) {
      expect((await call((grants[i % 5] as TokenGrant).accessToken)).res.status, `call ${i}`).toBe(
        200,
      );
    }
    for (const g of grants) await expectLimit((await call(g.accessToken)).res, "call_limit");
    expect((await usage(ownerId))?.day_units).toBe(FREE.perDay);
  }, 60_000);

  it("stops every user at the install limit of 1,000 units", async () => {
    const users: number[] = [];
    const grants: TokenGrant[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await seedMember(`u${i}@example.com`, { [domainId]: "viewer" });
      users.push(id);
      grants.push(
        await seedTokenGrant({ domainId, userId: id, clientId: appId, scopes: "links:read" }),
      );
    }
    // Five users used 199 units each today, and the install 995.
    for (const id of users.slice(0, 5)) await usedToday(id, 199);
    await env.DB.prepare("INSERT INTO write_usage (day, oauth_units) VALUES (?, 995)")
      .bind(today())
      .run();
    for (const g of grants.slice(0, 5)) expect((await call(g.accessToken)).res.status).toBe(200);
    expect((await install()).oauth_units).toBe(FREE.install);
    // The sixth user has used nothing, and the install stops it.
    const sixth = await call((grants[5] as TokenGrant).accessToken);
    await expectLimit(sixth.res, "install_limit");
    expect(sixth.rowsWritten).toBe(0);
    expect((await usage(users[5] as number))?.day_units).toBe(0);
  });

  it("counts 2 rows in api_rows for a call, and 3 more for the first of an hour", async () => {
    const g = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId });
    // The first call of an hour: the 2 rows of the limit batch, and the count after the call
    // with `last_used_at` of the grant and of the app and its `write_usage` row.
    const first = await call(g.accessToken);
    expect(first.res.status).toBe(200);
    expect(first.rowsWritten).toBe(5);
    expect(await install()).toEqual({ oauth_units: 1, api_rows: 5 });
    const second = await call(g.accessToken);
    expect(second.res.status).toBe(200);
    expect(second.rowsWritten).toBe(2);
    expect(await install()).toEqual({ oauth_units: 2, api_rows: 7 });
  });
});

describe("the Paid plan values (D1_WRITE_BUDGET=0)", () => {
  it("allows 60 requests a minute and 2,000 units a day", async () => {
    await awayFromMinuteEnd();
    const paid = { D1_WRITE_BUDGET: "0" } as Partial<AppEnv>;
    const g = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId });
    for (let i = 0; i < PAID.perMinute; i++) {
      expect((await call(g.accessToken, `/links/${linkId}`, paid)).res.status, `call ${i}`).toBe(
        200,
      );
    }
    await expectLimit((await call(g.accessToken, `/links/${linkId}`, paid)).res, "call_limit");
    // The Free plan values refuse the 31st already.
    await env.DB.prepare("UPDATE oauth_usage SET minute_calls = 30").run();
    await expectLimit((await call(g.accessToken)).res, "call_limit");
    await env.DB.prepare("UPDATE oauth_usage SET minute_calls = 0").run();
    clearRefusalCache();
    await usedToday(ownerId, PAID.perDay - 1);
    expect((await call(g.accessToken, `/links/${linkId}`, paid)).res.status).toBe(200);
    await expectLimit((await call(g.accessToken, `/links/${linkId}`, paid)).res, "call_limit");
    // The install limit of the Paid plan values.
    await env.DB.prepare("UPDATE oauth_usage SET day_units = 0").run();
    clearRefusalCache();
    await env.DB.prepare("UPDATE write_usage SET oauth_units = ?").bind(PAID.install).run();
    await expectLimit((await call(g.accessToken, `/links/${linkId}`, paid)).res, "install_limit");
  }, 60_000);
});

describe("units follow the rows that a call read", () => {
  it("adds units for a search on a large domain, and 1 on a small one", async () => {
    const g = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId });
    await seedLinks(199);
    const small = await call(g.accessToken, "/links?q=nothing-matches");
    expect(small.res.status).toBe(200);
    expect((await usage(ownerId))?.day_units).toBe(1);
    await seedLinks(4_800, "more");
    const before = (await usage(ownerId))?.day_units ?? 0;
    const large = await call(g.accessToken, "/links?q=nothing-matches");
    expect(large.res.status).toBe(200);
    const units = ((await usage(ownerId))?.day_units ?? 0) - before;
    // 1 unit when the call starts, and 1 for each 1,000 rows after the first 1,000 that the
    // search read (every link of the domain: measured 5,029 rows for the whole request, and
    // 229 at 200 links).
    expect(units, `rows read ${large.rowsRead}`).toBe(5);
    expect((await install()).oauth_units).toBe(6);
  });

  it("reads under 1.2 million rows a day until the install limit, with 5,000 links", async () => {
    await seedLinks(4_999);
    const grants: TokenGrant[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await seedMember(`r${i}@example.com`, { [domainId]: "viewer" });
      grants.push(
        await seedTokenGrant({ domainId, userId: id, clientId: appId, scopes: "links:read" }),
      );
    }
    let rows = 0;
    let calls = 0;
    let refused: Response | null = null;
    for (let i = 0; i < 600 && refused === null; i++) {
      // A new minute for every user, as the day goes on.
      if (i % 25 === 0) await env.DB.prepare("UPDATE oauth_usage SET minute_calls = 0").run();
      const g = grants[i % grants.length] as TokenGrant;
      const r = await call(g.accessToken, "/links?q=nothing-matches");
      rows += r.rowsRead;
      if (r.res.status === 429) refused = r.res;
      else {
        expect(r.res.status).toBe(200);
        calls += 1;
      }
    }
    // Measured: 200 calls and about 1,006,000 rows read before the install limit.
    expect(refused).not.toBeNull();
    await expectLimit(refused as Response, "install_limit");
    expect(rows, `${calls} calls`).toBeLessThan(1_200_000);
    expect((await install()).oauth_units).toBeGreaterThanOrEqual(FREE.install);
  });
});
