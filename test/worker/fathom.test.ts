import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayStart, formatDay } from "../../shared/day";
import {
  ADMIN_RESERVE_ROWS,
  CHECKS_FATHOM_BYTES_FREE,
  CHECKS_FATHOM_CALLS_FREE,
  CHECKS_FATHOM_OLD_BYTES_FREE,
  FATHOM_DAYS_BACK,
  FATHOM_KEEP_DAYS,
} from "../../src/budget";
import { type ChecksRuntime, runChecks } from "../../src/cron/checks";
import { parseFathomState } from "../../src/cron/fathom";
import {
  FATHOM_STATE_ROWS,
  fathomCountStatement,
  fathomWriteStatements,
} from "../../src/db/fathom";
import type { AppEnv } from "../../src/env";
import {
  aggregate,
  FATHOM_API,
  FATHOM_ROWS_MAX,
  listEvents,
  listSites,
} from "../../src/fathom/client";
import { FATHOM_USER_AGENT, outboundRuntime } from "../../src/outbound/fetch";
import { WORKERS_CLIENT_IP } from "../../src/webhooks/deliver";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import {
  type FakeAnswer,
  fakeServices,
  noRequests,
  type OutboundCall,
} from "./helpers/fake-services";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * Fathom: the pull (docs/plan-phase-4.md, section 3, "Fathom", Task 11, Q118 to Q121, Q129):
 * the client, the two Fathom steps of the checks run, the site and event lists of the owner, and
 * the Fathom settings of a domain. Every request goes to a fake of the Fathom API: no test sends
 * a request to the network.
 */

const TOKEN = "fathom-test|Token_0123456789abcdef";
const WITH_TOKEN = { FATHOM_API_TOKEN: TOKEN } as Partial<AppEnv>;
const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
const HOST = "links.example.com";
const SITE = "CDBUGS";

/** Today in these tests: 2025-12-01. The checks run starts at 06:47 UTC. */
const T = 20_423;
const AT = dayStart(T) + (6 * 60 + 47) * 60_000;
const Y = T - 1;

/** A row of a made-up Fathom answer. */
interface FakeRow {
  day: number;
  campaign: string | null;
  source: string | null;
  n: number;
}

/** The query of a request to the fake. */
function queryOf(call: OutboundCall): URLSearchParams {
  return new URL(call.url).searchParams;
}

/** The days of an aggregation request: `date_from` and `date_to` as UTC days. */
function daysOf(call: OutboundCall): { from: number; to: number } {
  const q = queryOf(call);
  const day = (text: string | null) =>
    Date.parse(`${(text ?? "").slice(0, 10)}T00:00:00Z`) / 86_400_000;
  return { from: day(q.get("date_from")), to: day(q.get("date_to")) };
}

/** A Fathom answer of rows, as Fathom sends them: numbers as text, the newest day first. */
function answer(rows: FakeRow[], field: "visits" | "conversions"): Response {
  const sorted = [...rows].sort((a, b) => b.day - a.day);
  return Response.json(
    sorted.map((r) => ({
      [field]: String(r.n),
      utm_campaign: r.campaign,
      utm_source: r.source,
      date: formatDay(r.day),
    })),
  );
}

/**
 * A fake of the Fathom API: the rows of each site (visits) and of each site's event
 * (conversions). An aggregation answers with the rows of its days, at most 1,000, newest first.
 */
function fathomApi(data: {
  visits?: Record<string, FakeRow[]>;
  conversions?: Record<string, FakeRow[]>;
  status?: (call: OutboundCall) => FakeAnswer | null;
}) {
  return (call: OutboundCall): FakeAnswer => {
    const special = data.status?.(call);
    if (special) return special;
    const url = new URL(call.url);
    if (url.pathname === "/v1/aggregations") {
      const q = url.searchParams;
      const event = q.get("entity") === "event";
      const site = (event ? q.get("site_id") : q.get("entity_id")) ?? "";
      const { from, to } = daysOf(call);
      const rows = ((event ? data.conversions : data.visits)?.[site] ?? [])
        .filter((r) => r.day >= from && r.day <= to)
        .sort((a, b) => b.day - a.day)
        .slice(0, FATHOM_ROWS_MAX);
      return answer(rows, event ? "conversions" : "visits");
    }
    return new Response("not found", { status: 404 });
  };
}

let reply: (call: OutboundCall, index: number) => FakeAnswer | Promise<FakeAnswer>;

beforeEach(async () => {
  await resetDb();
  reply = () => new Response("[]", { headers: { "Content-Type": "application/json" } });
  const fake = fakeServices((call, i) => reply(call, i));
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A domain with a Fathom site (and an event) set in the database. */
async function fathomDomain(
  hostname: string,
  site: string | null,
  event: string | null = null,
  primary: 0 | 1 = 0,
): Promise<number> {
  const id = await seedDomain({ hostname, is_primary: primary });
  await env.DB.prepare("UPDATE domains SET fathom_site_id = ?, fathom_event = ? WHERE id = ?")
    .bind(site, event, id)
    .run();
  return id;
}

async function setState(domainId: number, state: unknown): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (domain_id, key, value) VALUES (?, 'fathom_state', ?)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
  )
    .bind(domainId, JSON.stringify(state))
    .run();
}

async function stateOf(domainId: number) {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE domain_id = ? AND key = 'fathom_state'",
  )
    .bind(domainId)
    .first<{ value: string }>();
  return row ? parseFathomState(row.value) : null;
}

interface StoredRow {
  domain_id: number;
  day: number;
  campaign: string;
  source: string;
  visits: number;
  conversions: number;
}

async function stored(domainId?: number): Promise<StoredRow[]> {
  const sql = `SELECT domain_id, day, campaign, source, visits, conversions FROM fathom_daily
    ${domainId === undefined ? "" : "WHERE domain_id = ?"}
    ORDER BY domain_id, day, campaign, source`;
  const statement = env.DB.prepare(sql);
  return (await (domainId === undefined ? statement : statement.bind(domainId)).all<StoredRow>())
    .results;
}

/** Runs the checks run with the token, link health and Safe Browsing off, and the fake. */
async function run(
  o: {
    vars?: Record<string, unknown>;
    limits?: ChecksRuntime["limits"];
    clock?: () => number;
  } = {},
) {
  const fake = fakeServices((c, i) => reply(c, i));
  const rt: ChecksRuntime = {
    clock: o.clock ?? (() => AT),
    outbound: fake.runtime,
    ...(o.limits ? { limits: o.limits } : {}),
  };
  const result = await runChecks(
    {
      ...env,
      ...WITH_TOKEN,
      LINK_HEALTH: "off",
      SAFE_BROWSING_API_KEY: "",
      ...o.vars,
    } as AppEnv,
    rt,
  );
  return { result, calls: fake.calls };
}

const aggregations = (calls: OutboundCall[]) =>
  calls.filter((c) => new URL(c.url).pathname === "/v1/aggregations");

describe("the requests of the pull (Q119)", () => {
  it("sends the two requests of a domain with their exact parameters and fixed headers", async () => {
    const id = await fathomDomain(HOST, SITE, "Newsletter signup", 1);
    await seedLink(id, "spring", "https://example.com/", { utm_campaign: "spring" });
    reply = fathomApi({});
    // Two calls: the older days wait for the next run.
    const { result, calls } = await run({ limits: { fathomCalls: 2 } });
    expect(result.steps.fathom).toBe("ok");
    expect(calls).toHaveLength(2);
    const [visits, conversions] = calls as [OutboundCall, OutboundCall];
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.hasBody).toBe(false);
      expect(call.redirect).toBe("manual");
      expect(call.signal).not.toBeNull();
      // Only the fixed headers: the token in Authorization, and the Workers address.
      expect(call.headers).toEqual({
        "user-agent": FATHOM_USER_AGENT,
        accept: "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-real-ip": WORKERS_CLIENT_IP,
      });
      // The token is never in the URL.
      expect(call.url).not.toContain("fathom-test");
    }
    const day = formatDay(Y);
    expect(Object.fromEntries(queryOf(visits))).toEqual({
      entity: "pageview",
      entity_id: SITE,
      aggregates: "visits",
      date_grouping: "day",
      field_grouping: "utm_campaign,utm_source",
      date_from: `${day} 00:00:00`,
      date_to: `${day} 23:59:59`,
      timezone: "UTC",
      sort_by: "timestamp:desc",
      limit: "1000",
    });
    expect(visits.url.startsWith(`${FATHOM_API}/aggregations?`)).toBe(true);
    expect(Object.fromEntries(queryOf(conversions))).toEqual({
      entity: "event",
      site_id: SITE,
      entity_name: "Newsletter signup",
      aggregates: "conversions",
      date_grouping: "day",
      field_grouping: "utm_campaign,utm_source",
      date_from: `${day} 00:00:00`,
      date_to: `${day} 23:59:59`,
      timezone: "UTC",
      sort_by: "timestamp:desc",
      limit: "1000",
    });
    expect(result.counts).toMatchObject({ fathom_calls: 2, requests: 2, fathom_days: 1 });
    expect(await stateOf(id)).toEqual({ day: Y, from: Y, code: "ok", at: AT });
  });

  it("is off without the token: no request and the code off", async () => {
    await fathomDomain(HOST, SITE, null, 1);
    // `noRequests()` fails the test when a request is sent.
    const result = await runChecks(
      { ...env, LINK_HEALTH: "off", FATHOM_API_TOKEN: " " } as AppEnv,
      { clock: () => AT, outbound: noRequests() },
    );
    expect(result.steps).toMatchObject({ fathom: "off", fathom_old: "off" });
    expect(result.counts.fathom_calls).toBe(0);
  });

  it("never sends a slug, a destination, a click value, or an IP header", async () => {
    const id = await fathomDomain(HOST, SITE, "signup", 1);
    const link = await seedLink(id, "secret-slug", "https://private.example/path?token=abc", {
      utm_campaign: "spring",
      utm_source: "newsletter",
    });
    await env.DB.prepare(
      `INSERT INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host, country,
         device, browser, os, is_bot)
       VALUES (?, ?, ?, 1, ?, 'https://ref.example/x', 'ref.example', 'DE', 'mobile', 'Chrome',
         'Android', 0)`,
    )
      .bind(id, T, link, AT - 3_600_000)
      .run();
    reply = fathomApi({});
    const { calls } = await run();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const text = `${call.url} ${JSON.stringify(call.headers)}`;
      for (const value of [
        "secret-slug",
        "private.example",
        "token=abc",
        "ref.example",
        "Android",
        "newsletter",
        "spring",
      ]) {
        expect(text).not.toContain(value);
      }
      for (const name of Object.keys(call.headers)) {
        expect(["user-agent", "accept", "authorization", "x-real-ip"]).toContain(name);
      }
      expect(call.headers["x-real-ip"]).toBe(WORKERS_CLIENT_IP);
    }
  });

  it("never sends a stored site ID that is not valid, and marks the domain", async () => {
    const id = await fathomDomain(HOST, "../sites", null, 1);
    const { result, calls } = await run();
    expect(calls).toEqual([]);
    expect(result.steps.fathom).toBe("error");
    expect((await stateOf(id))?.code).toBe("site");
  });
});

describe("the client (Q121)", () => {
  it("sends only GET, and only to the three paths", async () => {
    const fake = fakeServices(() => Response.json({ object: "list", has_more: false, data: [] }));
    const call = { token: TOKEN, runtime: fake.runtime };
    await listSites(call);
    await listEvents(SITE, call);
    await aggregate(
      { entity: "pageview", siteId: SITE, from: Y, to: Y },
      { ...call, maxBytes: 1_000 },
    );
    await aggregate(
      { entity: "event", siteId: SITE, event: "signup", from: Y, to: Y },
      { ...call, maxBytes: 1_000 },
    );
    // Not valid: nothing is sent.
    await listEvents("a/b", call);
    await aggregate(
      { entity: "pageview", siteId: "a b", from: Y, to: Y },
      { ...call, maxBytes: 1 },
    );
    await aggregate(
      { entity: "event", siteId: SITE, event: "x".repeat(101), from: Y, to: Y },
      { ...call, maxBytes: 1 },
    );
    expect(fake.calls.map((c) => c.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(fake.calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/v1/sites",
      `/v1/sites/${SITE}/events`,
      "/v1/aggregations",
      "/v1/aggregations",
    ]);
    for (const c of fake.calls) expect(new URL(c.url).origin).toBe("https://api.usefathom.com");
  });

  it("reads 401, 403, 404, and 429 as fixed codes", async () => {
    for (const [status, code] of [
      [401, "auth"],
      [403, "forbidden"],
      [404, "site"],
      [429, "rate"],
      [500, "error"],
    ] as const) {
      const fake = fakeServices(() => new Response('{"error":"x"}', { status }));
      expect(await listSites({ token: TOKEN, runtime: fake.runtime })).toEqual({ ok: false, code });
    }
  });
});

describe("what is stored (Q120, Q129)", () => {
  let id: number;
  beforeEach(async () => {
    id = await fathomDomain(HOST, SITE, "signup", 1);
  });

  it("stores only campaigns that links use, and sources that those links use, else (other)", async () => {
    await seedLink(id, "a", "https://example.com/a", {
      utm_campaign: "spring",
      utm_source: "newsletter",
    });
    await seedLink(id, "b", "https://example.com/b", { utm_campaign: "summer" });
    // A source of another campaign does not count for this one.
    await seedLink(id, "c", "https://example.com/c", {
      utm_campaign: "autumn",
      utm_source: "mastodon",
    });
    reply = fathomApi({
      visits: {
        [SITE]: [
          { day: Y, campaign: "spring", source: "newsletter", n: 10 },
          { day: Y, campaign: "spring", source: "mastodon", n: 4 },
          { day: Y, campaign: "spring", source: "evil", n: 3 },
          { day: Y, campaign: "spring", source: null, n: 2 },
          { day: Y, campaign: "summer", source: "newsletter", n: 7 },
          { day: Y, campaign: "nobody", source: "newsletter", n: 99 },
          { day: Y, campaign: null, source: "newsletter", n: 50 },
        ],
      },
      conversions: {
        [SITE]: [
          { day: Y, campaign: "spring", source: "newsletter", n: 1 },
          { day: Y, campaign: "spring", source: "evil", n: 2 },
          { day: Y, campaign: "nobody", source: "x", n: 5 },
        ],
      },
    });
    const { result } = await run();
    expect(result.steps.fathom).toBe("ok");
    expect(await stored(id)).toEqual([
      { domain_id: id, day: Y, campaign: "spring", source: "", visits: 2, conversions: 0 },
      { domain_id: id, day: Y, campaign: "spring", source: "(other)", visits: 7, conversions: 2 },
      {
        domain_id: id,
        day: Y,
        campaign: "spring",
        source: "newsletter",
        visits: 10,
        conversions: 1,
      },
      { domain_id: id, day: Y, campaign: "summer", source: "(other)", visits: 7, conversions: 0 },
    ]);
  });

  it("writes at most 3 rows for a day of 1,000 made-up sources of one campaign", async () => {
    await seedLink(id, "a", "https://example.com/a", {
      utm_campaign: "spring",
      utm_source: "newsletter",
    });
    const rows: FakeRow[] = [
      { day: Y, campaign: "spring", source: "newsletter", n: 1 },
      { day: Y, campaign: "spring", source: "", n: 1 },
    ];
    for (let i = 0; i < 998; i++) rows.push({ day: Y, campaign: "spring", source: `s${i}`, n: 1 });
    reply = fathomApi({ visits: { [SITE]: rows } });
    const { result } = await run({ limits: { fathomCalls: 2 } });
    const got = await stored(id);
    expect(got).toHaveLength(3);
    expect(got.find((r) => r.source === "(other)")?.visits).toBe(998);
    // A cut answer of one day is stored as it is, with the code capped.
    expect((await stateOf(id))?.code).toBe("capped");
    expect(result.steps.fathom).toBe("ok");
  });

  it("cuts a value to 100 characters before the match, and stores lowercase text grouped", async () => {
    const long = "c".repeat(150);
    await seedLink(id, "long", "https://example.com/l", { utm_campaign: long });
    await seedLink(id, "hundred", "https://example.com/h", { utm_campaign: "x".repeat(100) });
    await seedLink(id, "spring", "https://example.com/s", {
      utm_campaign: "spring",
      utm_source: "news",
    });
    reply = fathomApi({
      visits: {
        [SITE]: [
          { day: Y, campaign: "c".repeat(300), source: null, n: 5 },
          { day: Y, campaign: `${"x".repeat(100)}${"y".repeat(200)}`, source: null, n: 6 },
          { day: Y, campaign: "Spring", source: "NEWS", n: 3 },
          { day: Y, campaign: " spring ", source: "news", n: 4 },
        ],
      },
    });
    await run();
    expect(await stored(id)).toEqual([
      { domain_id: id, day: Y, campaign: "spring", source: "news", visits: 7, conversions: 0 },
      { domain_id: id, day: Y, campaign: "x".repeat(100), source: "", visits: 6, conversions: 0 },
    ]);
  });

  it("replaces the rows of a day that is read again", async () => {
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring" });
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'spring', 'old', 100, 9), (?, ?, 'spring', '', 1, 1)`,
    )
      .bind(id, Y, id, Y - 1)
      .run();
    await setState(id, { day: Y - 2, from: Y - 2, code: "ok", at: AT - 86_400_000 });
    reply = fathomApi({ visits: { [SITE]: [{ day: Y, campaign: "spring", source: null, n: 3 }] } });
    await run({ limits: { fathomCalls: 2 } });
    expect(await stored(id)).toEqual([
      { domain_id: id, day: Y, campaign: "spring", source: "", visits: 3, conversions: 0 },
    ]);
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y - 2, code: "ok" });
  });

  it("writes nothing and sets budget when the rows do not fit in the budget", async () => {
    for (let i = 0; i < 15; i++) {
      await seedLink(id, `l${i}`, "https://example.com/", { utm_campaign: `c${i}` });
    }
    reply = fathomApi({
      visits: {
        [SITE]: Array.from({ length: 15 }, (_, i) => ({
          day: Y,
          campaign: `c${i}`,
          source: null,
          n: 1,
        })),
      },
    });
    // The budget leaves 10 rows for the run (after the reserve and the room for clicks).
    const budget = ADMIN_RESERVE_ROWS + 10;
    const { result } = await run({
      vars: { D1_WRITE_BUDGET: String(budget), MAX_CLICKS_PER_DAY: "0" },
    });
    expect(result.steps.fathom).toBe("budget");
    expect(await stored(id)).toEqual([]);
    expect((await stateOf(id))?.code).toBe("budget");
    // With room for the rows, the same answer is stored.
    const ok = await run({ vars: PAID });
    expect(ok.result.steps.fathom).toBe("ok");
    expect(await stored(id)).toHaveLength(15);
  });

  it("counts in its gate the rows that the write writes, the state and the deleted rows too", async () => {
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring", utm_source: "x" });
    await seedLink(id, "b", "https://example.com/b", { utm_campaign: "summer" });
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'spring', '', 1, 0), (?, ?, 'old', '', 1, 0), (?, ?, 'spring', '', 1, 0)`,
    )
      .bind(id, Y, id, Y - 1, id, Y - 5)
      .run();
    const write = {
      domainId: id,
      from: Y - 1,
      to: Y,
      rowsJson: JSON.stringify([
        [Y, "spring", "x", 3, 1],
        [Y, "spring", "y", 2, 0],
        [Y, "spring", "z", 2, 0],
        [Y - 1, "summer", "", 4, 0],
        [Y - 1, "nobody", "", 9, 9],
        [Y - 6, "spring", "", 9, 9],
      ]),
      stateJson: JSON.stringify({ day: Y, from: Y - 1, code: "ok", at: AT }),
      siteId: SITE,
      event: "signup",
      today: T,
      rowsLeft: Number.POSITIVE_INFINITY,
    };
    const count = await fathomCountStatement(env.DB, write).first<{ n: number }>();
    const results = await env.DB.batch(fathomWriteStatements(env.DB, write));
    const written = results.reduce((n, r) => n + (r.meta.rows_written ?? 0), 0);
    // 2 deleted, 3 new (spring x, spring (other), summer ''), and the state.
    expect(count?.n).toBe(2 + 3 + FATHOM_STATE_ROWS);
    expect(written).toBe(count?.n);
    expect(results[3]?.meta.rows_written ?? 0).toBe(FATHOM_STATE_ROWS);
    // The day outside the range and the other day of the domain are kept.
    expect((await stored(id)).map((r) => [r.day, r.campaign, r.source])).toEqual([
      [Y - 5, "spring", ""],
      [Y - 1, "summer", ""],
      [Y, "spring", "(other)"],
      [Y, "spring", "x"],
    ]);
    // A gate with one row too few writes nothing.
    await expect(
      env.DB.batch(fathomWriteStatements(env.DB, { ...write, rowsLeft: (count?.n ?? 0) - 1 })),
    ).rejects.toThrow();
  });

  it("counts its rows in the cron rows of the day", async () => {
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring" });
    reply = fathomApi({ visits: { [SITE]: [{ day: Y, campaign: "spring", source: null, n: 3 }] } });
    const { result } = await run();
    const usage = await env.DB.prepare("SELECT cron_rows FROM write_usage WHERE day = ?")
      .bind(T)
      .first<{ cron_rows: number }>();
    expect(usage?.cron_rows ?? 0).toBeGreaterThanOrEqual(result.written);
  });

  it("deletes rows older than 761 days", async () => {
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'a', '', 1, 0), (?, ?, 'a', '', 1, 0), (?, ?, 'a', '', 1, 0)`,
    )
      .bind(id, T - FATHOM_KEEP_DAYS - 1, id, T - FATHOM_KEEP_DAYS, id, T - 40)
      .run();
    await setState(id, { day: Y, from: T - FATHOM_DAYS_BACK, code: "ok", at: AT });
    const { result, calls } = await run();
    expect(calls).toEqual([]);
    expect(result.steps.fathom_old).toBe("ok");
    expect((await stored(id)).map((r) => r.day)).toEqual([T - FATHOM_KEEP_DAYS, T - 40]);
  });
});

describe("failures (Q119)", () => {
  let id: number;
  beforeEach(async () => {
    id = await fathomDomain(HOST, SITE, "signup", 1);
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring" });
  });

  it("401 sets auth, stores nothing, and stops both steps", async () => {
    const other = await fathomDomain("two.example.com", "OTHER");
    reply = () => new Response('{"error":"Unauthenticated."}', { status: 401 });
    const { result, calls } = await run();
    expect(calls).toHaveLength(1);
    expect(result.steps).toMatchObject({ fathom: "auth", fathom_old: "auth" });
    expect(await stored()).toEqual([]);
    expect((await stateOf(id))?.code).toBe("auth");
    expect(await stateOf(other)).toBeNull();
  });

  it("429 stops the step", async () => {
    await fathomDomain("two.example.com", "OTHER");
    reply = () => new Response("{}", { status: 429, headers: { "Retry-After": "60" } });
    const { result, calls } = await run();
    expect(calls).toHaveLength(1);
    expect(result.steps.fathom).toBe("rate");
    expect((await stateOf(id))?.code).toBe("rate");
  });

  it("keeps the visits when the event call fails", async () => {
    reply = fathomApi({
      visits: { [SITE]: [{ day: Y, campaign: "spring", source: null, n: 3 }] },
      status: (call) =>
        queryOf(call).get("entity") === "event"
          ? new Response('{"error":"incompatible"}', { status: 422 })
          : null,
    });
    const { result } = await run();
    expect(result.steps.fathom).toBe("error");
    expect(await stored(id)).toEqual([
      { domain_id: id, day: Y, campaign: "spring", source: "", visits: 3, conversions: 0 },
    ]);
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y, code: "event_error" });
  });

  it("stores nothing when the event call may work later, and reads both again in the next run", async () => {
    const visits = { [SITE]: [{ day: Y, campaign: "spring", source: null, n: 3 }] };
    reply = fathomApi({
      visits,
      status: (call) => (queryOf(call).get("entity") === "event" ? "timeout" : null),
    });
    const first = await run();
    expect(first.result.steps.fathom).toBe("error");
    expect(await stored(id)).toEqual([]);
    expect(await stateOf(id)).toMatchObject({ day: null, from: null, code: "error" });
    reply = fathomApi({
      visits,
      conversions: { [SITE]: [{ day: Y, campaign: "spring", source: null, n: 1 }] },
    });
    const next = await run({ limits: { fathomCalls: 2 } });
    expect(next.calls).toHaveLength(2);
    expect(await stored(id)).toEqual([
      { domain_id: id, day: Y, campaign: "spring", source: "", visits: 3, conversions: 1 },
    ]);
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y, code: "ok" });
  });

  it("does not use an answer without a day or with a number that is not one", async () => {
    reply = () => Response.json([{ visits: "3", utm_campaign: "spring", utm_source: "" }]);
    const { result } = await run();
    expect(result.steps.fathom).toBe("error");
    expect(await stored(id)).toEqual([]);
    expect((await stateOf(id))?.code).toBe("error");
  });

  it("drops and reads again the oldest day of a cut answer", async () => {
    await env.DB.prepare("UPDATE domains SET fathom_event = NULL WHERE id = ?").bind(id).run();
    // The stored days end 6 days ago: the call reads 5 days, and the answer is cut.
    await setState(id, { day: T - 6, from: T - 6, code: "ok", at: AT - 86_400_000 });
    const rows: FakeRow[] = [];
    for (let d = T - 5; d <= Y; d++) {
      for (let i = 0; i < 240; i++)
        rows.push({ day: d, campaign: "spring", source: `s${i}`, n: 1 });
    }
    reply = fathomApi({ visits: { [SITE]: rows } });
    const { result, calls } = await run({ limits: { fathomCalls: 1 } });
    expect(calls).toHaveLength(1);
    expect(daysOf(calls[0] as OutboundCall)).toEqual({ from: T - 5, to: Y });
    expect(result.steps.fathom).toBe("ok");
    // 1,000 of 1,200 rows: the 4 newest days are complete (240 rows each), the oldest is not,
    // so it is not stored.
    const days = [...new Set((await stored(id)).map((r) => r.day))];
    expect(days).toEqual([T - 4, T - 3, T - 2, Y]);
    // The stored range no longer joins the old one: it starts at the first complete day.
    expect(await stateOf(id)).toMatchObject({ day: Y, from: T - 4, code: "ok" });
    // The next run reads the day before `from` (and back to 31 days) with the older days.
    reply = fathomApi({ visits: { [SITE]: rows } });
    const next = await run({ clock: () => AT, limits: { fathomCalls: 1 } });
    expect(daysOf(next.calls[0] as OutboundCall)).toEqual({ from: T - 31, to: T - 5 });
    expect(await stateOf(id)).toMatchObject({ day: Y, from: T - 31 });
  });
});

describe("the bytes of the answers (CPU time)", () => {
  /** An answer of 1,000 rows of long text for every call: about 270 KB. */
  function longAnswer(call: OutboundCall): FakeAnswer {
    const rows: FakeRow[] = [];
    const { to } = daysOf(call);
    for (let i = 0; i < 1000; i++) {
      rows.push({
        day: to,
        campaign: `c${i}`.padEnd(100, "x"),
        source: `s${i}`.padEnd(100, "y"),
        n: 1,
      });
    }
    return answer(rows, "visits");
  }

  /** An answer of 1,000 rows of short text for every call: about 76 KB. */
  function shortAnswer(call: OutboundCall): FakeAnswer {
    const rows: FakeRow[] = [];
    const { to } = daysOf(call);
    for (let i = 0; i < 1000; i++) {
      rows.push({
        day: to,
        campaign: `c${i}`.padEnd(12, "x"),
        source: `s${i}`.padEnd(12, "y"),
        n: 1,
      });
    }
    return answer(rows, "visits");
  }

  it("stops at the bytes share with the Free plan values, and the domains left wait without an error", async () => {
    const first = await fathomDomain("a.example.com", "SITEA", null, 1);
    const second = await fathomDomain("b.example.com", "SITEB");
    reply = shortAnswer;
    const { result, calls } = await run();
    // The first answer fits the share (96 KB), the second does not: it was cut off at what was
    // left of the share, and nothing more was asked.
    expect(CHECKS_FATHOM_BYTES_FREE).toBe(96 * 1024);
    const yesterdays = aggregations(calls).filter((c) => daysOf(c).from === Y);
    expect(yesterdays).toHaveLength(2);
    expect(result.steps.fathom).toBe("ok");
    expect(await stateOf(first)).toMatchObject({ day: Y, code: "capped" });
    expect(await stateOf(second)).toBeNull();
    // The next run starts with the domain that waited, and the full share.
    const next = await run();
    expect(queryOf(aggregations(next.calls)[0] as OutboundCall).get("entity_id")).toBe("SITEB");
    expect(await stateOf(second)).toMatchObject({ day: Y, code: "capped" });
  });

  it("gives the code large to an answer longer than one answer may be", async () => {
    const id = await fathomDomain(HOST, SITE, null, 1);
    reply = longAnswer;
    // With the Free plan values, one answer may be as long as the share: 96 KB.
    const { result } = await run();
    expect(result.steps.fathom).toBe("error");
    expect((await stateOf(id))?.code).toBe("large");
    expect(await stored(id)).toEqual([]);
  });
});

describe("the older days read what fits (review K3)", () => {
  /** Rows of `bytes` bytes or a little more for each day from `first` to `last`. */
  function dayRows(first: number, last: number, bytes: number): FakeRow[] {
    const rows: FakeRow[] = [];
    // One row is about 100 bytes of JSON with these texts.
    const perDay = Math.ceil(bytes / 100);
    for (let day = first; day <= last; day++) {
      for (let i = 0; i < perDay; i++) {
        rows.push({ day, campaign: "spring", source: `s${i}`.padEnd(20, "x"), n: 1 });
      }
    }
    return rows;
  }

  let id: number;
  beforeEach(async () => {
    id = await fathomDomain(HOST, SITE, null, 1);
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring" });
  });

  it("halves the days of an answer that is too long, stores what fits, and keeps the number of days", async () => {
    // Yesterday is stored. Each older day is about 3 KB, so 30 days are about 90 KB: more than
    // the 32 KB of the older days. Before the fix, the step asked for 30 days in every run,
    // got nothing, and said `ok`.
    await setState(id, { day: Y, from: Y, code: "ok", at: AT });
    reply = fathomApi({ visits: { [SITE]: dayRows(T - 31, Y - 1, 3_000) } });
    expect(CHECKS_FATHOM_OLD_BYTES_FREE).toBe(32 * 1024);
    const first = await run();
    const spansOf = (calls: OutboundCall[]) =>
      aggregations(calls).map((c) => daysOf(c).to - daysOf(c).from + 1);
    // 30 days and 15 days are too long: two such answers end the step for this run, and the
    // state keeps the next number of days.
    expect(spansOf(first.calls)).toEqual([30, 15]);
    expect(first.result.steps.fathom_old).toBe("ok");
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y, code: "ok", span: 7 });
    // The next run starts with 7 days, which fit. Each read ends the day before the stored
    // range.
    const { result, calls } = await run();
    expect(spansOf(calls)[0]).toBe(7);
    expect(daysOf(aggregations(calls)[0] as OutboundCall)).toEqual({ from: Y - 7, to: Y - 1 });
    expect(result.steps.fathom_old).toBe("ok");
    const state = await stateOf(id);
    expect(state).toMatchObject({ day: Y, code: "ok", span: 7 });
    expect(state?.from).toBeLessThanOrEqual(Y - 7);
    expect(new Set((await stored(id)).map((r) => r.day)).has(Y - 7)).toBe(true);
    expect(result.counts.fathom_days).toBeGreaterThanOrEqual(7);
    // The next runs start with 7 days, and reach the oldest day.
    for (let i = 0; i < 6 && (await stateOf(id))?.from !== T - 31; i++) {
      const next = await run();
      expect(next.result.steps.fathom_old).toBe("ok");
      const first = aggregations(next.calls)[0] as OutboundCall;
      expect(daysOf(first).to - daysOf(first).from + 1).toBeLessThanOrEqual(7);
    }
    expect(await stateOf(id)).toMatchObject({ day: Y, from: T - 31, code: "ok" });
    const days = new Set((await stored(id)).map((r) => r.day));
    for (let day = T - 31; day < Y; day++) expect(days.has(day)).toBe(true);
  });

  it("has its own bytes: a long answer of yesterday does not stop the older days", async () => {
    // Yesterday's answer is about 76 KB of the 96 KB share. The older days are small.
    await setState(id, { day: Y - 1, from: Y - 1, code: "ok", at: AT });
    const older = dayRows(T - 31, Y - 2, 300);
    reply = (call) => {
      const { from } = daysOf(call);
      if (from === Y) {
        const rows: FakeRow[] = [];
        for (let i = 0; i < 1000; i++) {
          rows.push({ day: Y, campaign: `c${i}`.padEnd(12, "x"), source: `s${i}`, n: 1 });
        }
        return answer(rows, "visits");
      }
      return fathomApi({ visits: { [SITE]: older } })(call);
    };
    const { result } = await run();
    expect(result.steps).toMatchObject({ fathom: "ok", fathom_old: "ok" });
    expect(await stateOf(id)).toMatchObject({ day: Y, from: T - 31 });
  });

  it("stores the code large when one day does not fit, and says error", async () => {
    await setState(id, { day: Y, from: Y, code: "ok", at: AT });
    // Each older day is about 40 KB: more than an answer of the older days may have.
    reply = fathomApi({ visits: { [SITE]: dayRows(T - 31, Y - 1, 40_000) } });
    // Two answers that are too long in each run with the Free plan values: 30 and 15 days,
    // then 7 and 3, then the one day.
    const spans: number[][] = [];
    let result = (await run()).result;
    for (let i = 0; i < 3; i++) {
      const again = await run();
      spans.push(aggregations(again.calls).map((c) => daysOf(c).to - daysOf(c).from + 1));
      result = again.result;
      if (i === 0) {
        // Before a one-day answer failed, the step says `ok`: it goes on in the next run.
        expect(result.steps.fathom_old).toBe("ok");
        expect(await stateOf(id)).toMatchObject({ from: Y, code: "ok", span: 1 });
      }
      if (result.steps.fathom_old === "error") break;
    }
    expect(spans).toEqual([[7, 3], [1]]);
    expect(result.steps.fathom_old).toBe("error");
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y, code: "large", span: 1 });
    expect((await stored(id)).filter((r) => r.day < Y)).toEqual([]);
    // The next run asks for the one day only.
    const next = await run();
    expect(aggregations(next.calls).map((c) => daysOf(c))).toEqual([{ from: Y - 1, to: Y - 1 }]);
  });

  it("keeps the number of days when the run has no call left for the smaller read", async () => {
    await setState(id, { day: Y, from: Y, code: "ok", at: AT });
    reply = fathomApi({ visits: { [SITE]: dayRows(T - 31, Y - 1, 3_000) } });
    const { result, calls } = await run({ limits: { fathomCalls: 2, fathomShorter: 10 } });
    expect(aggregations(calls)).toHaveLength(2);
    expect(result.steps.fathom_old).toBe("ok");
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y, code: "ok", span: 7 });
    const next = await run({ limits: { fathomCalls: 1 } });
    expect(aggregations(next.calls).map((c) => daysOf(c))).toEqual([{ from: Y - 7, to: Y - 1 }]);
    expect(await stateOf(id)).toMatchObject({ from: Y - 7, span: 7 });
  });

  it("says share when the answers of yesterday left the older days no room in the run", async () => {
    await setState(id, { day: Y - 1, from: Y - 1, code: "ok", at: AT });
    await env.DB.prepare("UPDATE domains SET fathom_event = 'signup' WHERE id = ?").bind(id).run();
    // The run may read 2 × 4,000 bytes in all. Yesterday's two answers are about 3,600 bytes
    // each, so about 800 bytes are left. One older day is about 1,400 bytes: it fits the
    // bytes of the older days (2,000), but not what is left of the run.
    const yesterday = dayRows(Y, Y, 3_800);
    reply = fathomApi({
      visits: { [SITE]: [...yesterday, ...dayRows(T - 31, Y - 2, 1_500)] },
      conversions: { [SITE]: yesterday },
    });
    const { result } = await run({
      limits: { fathomBytes: 4_000, fathomOldBytes: 2_000, fathomCalls: 20 },
    });
    expect(result.steps.fathom).toBe("ok");
    expect(result.steps.fathom_old).toBe("share");
    expect(await stateOf(id)).toMatchObject({ day: Y, from: Y - 1 });
  });
});

describe("a write of the pull and a change at the same moment (review K4, K6)", () => {
  let id: number;
  beforeEach(async () => {
    id = await fathomDomain(HOST, SITE, null, 1);
    await seedLink(id, "a", "https://example.com/a", { utm_campaign: "spring" });
  });
  const rows = [{ day: Y, campaign: "spring", source: null, n: 5 }];

  it("stores nothing when the owner gave the domain another site while Fathom answered", async () => {
    const api = fathomApi({ visits: { [SITE]: rows } });
    reply = async (call) => {
      // The owner's change lands before the answer: the new site, and no stored numbers.
      await env.DB.prepare("UPDATE domains SET fathom_site_id = 'NEWSITE' WHERE id = ?")
        .bind(id)
        .run();
      return api(call);
    };
    const { result } = await run();
    expect(result.steps.fathom).toBe("ok");
    expect(await stored(id)).toEqual([]);
    expect(await stateOf(id)).toBeNull();
    expect(result.counts.fathom_days).toBe(0);
  });

  it("stores nothing for another event, and never writes a failure state of the old site", async () => {
    reply = async () => {
      await env.DB.prepare("UPDATE domains SET fathom_event = 'signup' WHERE id = ?")
        .bind(id)
        .run();
      return new Response("no", { status: 404 });
    };
    const { result } = await run();
    expect(result.steps.fathom).toBe("error");
    expect(await stateOf(id)).toBeNull();
    // The statements themselves: a write for the site that the domain no longer has.
    const write = {
      domainId: id,
      from: Y,
      to: Y,
      rowsJson: JSON.stringify([[Y, "spring", "", 3, 1]]),
      stateJson: JSON.stringify({ day: Y, from: Y, code: "ok", at: AT }),
      siteId: SITE,
      event: null,
      today: T,
      rowsLeft: Number.POSITIVE_INFINITY,
    };
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'spring', '', 9, 9)`,
    )
      .bind(id, Y)
      .run();
    const results = await env.DB.batch(fathomWriteStatements(env.DB, write));
    expect(results.map((r) => r.meta.changes)).toEqual([0, 0, 0, 0]);
    expect(await stored(id)).toMatchObject([{ visits: 9 }]);
    // With the event that the domain has now, the same write lands.
    await env.DB.batch(fathomWriteStatements(env.DB, { ...write, event: "signup" }));
    expect(await stored(id)).toMatchObject([{ visits: 3 }]);
    expect((await stateOf(id))?.code).toBe("ok");
  });

  it("never leaves the state budget after a D1 error of the write", async () => {
    reply = fathomApi({ visits: { [SITE]: rows } });
    const fake = fakeServices((c, i) => reply(c, i));
    let failed = 0;
    const db = wrapDb(env.DB, {
      beforeBatch: (sql) => {
        if (sql.some((text) => text.includes("INSERT INTO fathom_daily"))) {
          failed += 1;
          throw new Error("D1_ERROR: made up");
        }
      },
    });
    const result = await runChecks(
      {
        ...env,
        ...WITH_TOKEN,
        DB: db,
        LINK_HEALTH: "off",
        SAFE_BROWSING_API_KEY: "",
      } as AppEnv,
      { clock: () => AT, outbound: fake.runtime },
    );
    expect(failed).toBe(1);
    expect(result.steps.fathom).toBe("d1_error");
    expect(await stateOf(id)).toBeNull();
    expect(await stored(id)).toEqual([]);
  });
});

describe("the order of the pull (Q119)", () => {
  it("reads yesterday for every domain before any older day, the oldest day first", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await fathomDomain(`d${i}.example.com`, `SITE${i}`, null, i === 0 ? 1 : 0);
      ids.push(id);
    }
    // Domain 5 last read 3 days ago, domain 7 two days ago. The others are new.
    await setState(ids[5] as number, { day: T - 3, from: T - 3, code: "ok", at: AT });
    await setState(ids[7] as number, { day: T - 2, from: T - 10, code: "ok", at: AT });
    reply = fathomApi({});
    // 20 calls, the share of a run in an earlier version, show the order past yesterday.
    const { calls, result } = await run({ limits: { fathomCalls: 20 } });
    const sent = aggregations(calls);
    expect(sent).toHaveLength(20);
    // The first 12 calls: yesterday of every domain. The new domains (no day) first, then
    // domain 5, then domain 7.
    const first = sent.slice(0, 12).map((c) => queryOf(c).get("entity_id"));
    expect(first.slice(10)).toEqual(["SITE5", "SITE7"]);
    expect(new Set(first).size).toBe(12);
    // A domain that missed days gets them in one call.
    expect(daysOf(sent[10] as OutboundCall)).toEqual({ from: T - 2, to: Y });
    expect(daysOf(sent[11] as OutboundCall)).toEqual({ from: Y, to: Y });
    for (const c of sent.slice(0, 10)) expect(daysOf(c)).toEqual({ from: Y, to: Y });
    // Then older days: the domain with the newest `from` first, back to 31 days, never today.
    for (const c of sent.slice(12)) {
      const { from, to } = daysOf(c);
      expect(from).toBe(T - 31);
      expect(to).toBeLessThan(T);
    }
    expect(sent.every((c) => daysOf(c).to < T && daysOf(c).from >= T - 31)).toBe(true);
    expect(result.steps).toMatchObject({ fathom: "ok", fathom_old: "ok" });
    expect(result.counts.fathom_calls).toBe(20);
  });

  it("makes the calls of its share with the Free plan values, and the domains left wait", async () => {
    for (let i = 0; i < 12; i++) {
      await fathomDomain(`d${i}.example.com`, `SITE${i}`, null, i === 0 ? 1 : 0);
    }
    reply = fathomApi({});
    const { calls, result } = await run();
    expect(CHECKS_FATHOM_CALLS_FREE).toBe(6);
    expect(aggregations(calls)).toHaveLength(CHECKS_FATHOM_CALLS_FREE);
    expect(result.steps).toMatchObject({ fathom: "ok", fathom_old: "ok" });
    // The next run starts with the domains that waited.
    const next = await run();
    const sites = aggregations(next.calls).map((c) => queryOf(c).get("entity_id"));
    expect(sites).toHaveLength(CHECKS_FATHOM_CALLS_FREE);
    const before = new Set(aggregations(calls).map((c) => queryOf(c).get("entity_id")));
    expect(sites.some((site) => before.has(site))).toBe(false);
  });

  it("reads nothing for a domain that has yesterday, and goes back 31 days at most", async () => {
    const id = await fathomDomain(HOST, SITE, null, 1);
    await setState(id, { day: Y, from: T - 31, code: "ok", at: AT });
    const done = await run();
    expect(done.calls).toEqual([]);
    // A domain last read 100 days ago: the read starts 31 days ago.
    await setState(id, { day: T - 100, from: T - 120, code: "ok", at: AT });
    reply = fathomApi({});
    const late = await run();
    expect(daysOf(aggregations(late.calls)[0] as OutboundCall)).toEqual({ from: T - 31, to: Y });
    expect(await stateOf(id)).toMatchObject({ day: Y, from: T - 31 });
  });

  it("uses at most 200 calls with the Paid plan values", async () => {
    for (let i = 0; i < 120; i++) {
      await fathomDomain(`d${i}.example.com`, `S${i}`, "signup", i === 0 ? 1 : 0);
    }
    reply = fathomApi({});
    const { calls } = await run({ vars: PAID });
    expect(aggregations(calls)).toHaveLength(200);
  });
});

describe("the Fathom settings of a domain (Q121)", () => {
  let owner: Owner;
  let id: number;
  beforeEach(async () => {
    owner = await setupOwner();
    const domains = (await (await api("/domains", { cookie: owner.cookie })).json()) as {
      domains: { id: number }[];
    };
    id = (domains.domains[0] as { id: number }).id;
  });

  const patch = (body: unknown, cookie = owner.cookie) =>
    api(`/domains/${id}`, { method: "PATCH", body, cookie });

  it("refuses a site ID that is not 1 to 32 letters and digits", async () => {
    for (const bad of ["a/b", "a?b", "a#b", "..", "a b", " ABC", "x".repeat(33), 12, true]) {
      const res = await patch({ fathomSiteId: bad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "invalid_fathom_site",
      );
    }
    const row = await env.DB.prepare("SELECT fathom_site_id FROM domains WHERE id = ?")
      .bind(id)
      .first<{ fathom_site_id: string | null }>();
    expect(row?.fathom_site_id).toBeNull();
  });

  it("saves the site and the event, and refuses an event that is not valid", async () => {
    const res = await patch({ fathomSiteId: SITE, fathomEvent: "  Newsletter signup " });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { domain: unknown }).domain).toMatchObject({
      fathomSiteId: SITE,
      fathomEvent: "Newsletter signup",
    });
    expect((await patch({ fathomEvent: "x".repeat(101) })).status).toBe(400);
    expect((await patch({ fathomEvent: "a\nb" })).status).toBe(400);
    expect((await patch({ fathomEvent: 5 })).status).toBe(400);
    const cleared = await patch({ fathomEvent: "" });
    expect(
      ((await cleared.json()) as { domain: { fathomEvent: unknown } }).domain.fathomEvent,
    ).toBeNull();
  });

  it("deletes the stored numbers of the old site, after the audit row", async () => {
    await patch({ fathomSiteId: SITE });
    const other = await seedDomain({ hostname: "two.example.com" });
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'a', '', 1, 0), (?, ?, 'b', '', 2, 0), (?, ?, 'a', '', 3, 0)`,
    )
      .bind(id, Y, id, Y - 1, other, Y)
      .run();
    await setState(id, { day: Y, from: Y - 1, code: "ok", at: AT });
    // The same site again changes nothing.
    await patch({ fathomSiteId: SITE });
    expect(await stored(id)).toHaveLength(2);
    // An event change keeps the rows and reads the last 31 days again.
    await patch({ fathomEvent: "signup" });
    expect(await stored(id)).toHaveLength(2);
    expect(await stateOf(id)).toBeNull();
    await setState(id, { day: Y, from: Y - 1, code: "ok", at: AT });

    const batches: string[][] = [];
    const res = await api(`/domains/${id}`, {
      method: "PATCH",
      body: { fathomSiteId: "NEWSITE" },
      cookie: owner.cookie,
      env: { DB: wrapDb(env.DB, { beforeBatch: (sql) => void batches.push(sql) }) },
    });
    expect(res.status).toBe(200);
    expect(await stored(id)).toEqual([]);
    expect(await stored(other)).toHaveLength(1);
    expect(await stateOf(id)).toBeNull();
    const audit = await env.DB.prepare(
      "SELECT type, target FROM auth_events WHERE type = 'fathom_site_changed'",
    ).all<{ type: string; target: string }>();
    // The first site was a change too: one row for it, and one for this change.
    expect(audit.results).toEqual([
      { type: "fathom_site_changed", target: HOST },
      { type: "fathom_site_changed", target: HOST },
    ]);
    // One batch: the audit row before the delete of the numbers and the domain change.
    const change = batches.find((b) => b.some((sql) => sql.includes("DELETE FROM fathom_daily")));
    const at = (text: string) => change?.findIndex((sql) => sql.includes(text)) ?? -1;
    expect(at("INSERT INTO auth_events")).toBeGreaterThanOrEqual(0);
    expect(at("INSERT INTO auth_events")).toBeLessThan(at("DELETE FROM fathom_daily"));
    expect(at("DELETE FROM fathom_daily")).toBeLessThan(at("UPDATE domains"));
  });

  it("refuses a new site at the full write budget and changes nothing", async () => {
    await patch({ fathomSiteId: SITE });
    await env.DB.prepare(
      `INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       VALUES (?, ?, 'a', '', 1, 0)`,
    )
      .bind(id, Y)
      .run();
    const day = Math.floor(Date.now() / 86_400_000);
    await env.DB.prepare(
      `INSERT INTO write_usage (day, api_rows) VALUES (?, ?)
       ON CONFLICT (day) DO UPDATE SET api_rows = excluded.api_rows`,
    )
      .bind(day, 90_000)
      .run();
    const res = await api(`/domains/${id}`, {
      method: "PATCH",
      body: { fathomSiteId: "NEWSITE" },
      cookie: owner.cookie,
      env: { D1_WRITE_BUDGET: "90000" } as Partial<AppEnv>,
    });
    expect(res.status).toBe(429);
    expect(await stored(id)).toHaveLength(1);
    const row = await env.DB.prepare("SELECT fathom_site_id FROM domains WHERE id = ?")
      .bind(id)
      .first<{ fathom_site_id: string }>();
    expect(row?.fathom_site_id).toBe(SITE);
    // Only the audit row of the first site: the refused change wrote none.
    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_events WHERE type = 'fathom_site_changed'",
    ).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it("lists the sites and the events of the token for the owner, without the token", async () => {
    reply = (call) => {
      const path = new URL(call.url).pathname;
      if (path === "/v1/sites") {
        return Response.json({
          object: "list",
          has_more: false,
          data: [
            { id: SITE, object: "site", name: "Coywolf" },
            { id: "bad/id", object: "site", name: "Bad" },
          ],
        });
      }
      return Response.json({
        object: "list",
        has_more: false,
        data: [
          { object: "event", name: "Newsletter signup" },
          { object: "event", name: "" },
        ],
      });
    };
    const sites = await api("/fathom/sites", { cookie: owner.cookie, env: WITH_TOKEN });
    expect(sites.status).toBe(200);
    expect(sites.headers.get("Cache-Control")).toBe("no-store");
    const sitesText = await sites.text();
    expect(JSON.parse(sitesText)).toEqual({ sites: [{ id: SITE, name: "Coywolf" }], more: false });
    const events = await api(`/fathom/sites/${SITE}/events`, {
      cookie: owner.cookie,
      env: WITH_TOKEN,
    });
    const eventsText = await events.text();
    expect(JSON.parse(eventsText)).toEqual({ events: ["Newsletter signup"], more: false });
    for (const text of [sitesText, eventsText]) expect(text).not.toContain("fathom-test");
    // A site ID that is not valid is refused before any request.
    expect(
      (await api("/fathom/sites/a%20b/events", { cookie: owner.cookie, env: WITH_TOKEN })).status,
    ).toBe(400);
  });

  it("answers 409 without the token, and for a token that cannot list sites", async () => {
    const none = await api("/fathom/sites", {
      cookie: owner.cookie,
      env: { FATHOM_API_TOKEN: "" },
    });
    expect(none.status).toBe(409);
    expect(((await none.json()) as { error: { code: string } }).error.code).toBe("no_token");
    reply = () => new Response('{"error":"Forbidden"}', { status: 403 });
    const forbidden = await api("/fathom/sites", { cookie: owner.cookie, env: WITH_TOKEN });
    expect(forbidden.status).toBe(409);
    const text = await forbidden.text();
    expect(JSON.parse(text).error.code).toBe("fathom_cannot_list");
    expect(text).not.toContain("fathom-test");
    reply = () => new Response('{"error":"Unauthenticated."}', { status: 401 });
    const refused = await api("/fathom/sites", { cookie: owner.cookie, env: WITH_TOKEN });
    expect(refused.status).toBe(502);
    expect(await refused.text()).not.toContain("fathom-test");
  });

  it("gives a viewer and an editor 403 on the Fathom routes and the site setting", async () => {
    for (const role of ["viewer", "editor"] as const) {
      const member = await memberSession(`${role}@example.com`, { [id]: role });
      for (const path of ["/fathom/sites", `/fathom/sites/${SITE}/events`]) {
        const res = await api(path, { cookie: member.cookie, env: WITH_TOKEN });
        expect(res.status).toBe(403);
      }
      expect((await patch({ fathomSiteId: SITE }, member.cookie)).status).toBe(403);
    }
  });

  it("tells the admin whether a token is set, never the token", async () => {
    const res = await api("/me", { cookie: owner.cookie, env: WITH_TOKEN });
    const text = await res.text();
    expect(JSON.parse(text).fathom).toBe(true);
    expect(text).not.toContain("fathom-test");
    const without = await api("/me", { cookie: owner.cookie, env: { FATHOM_API_TOKEN: "" } });
    expect(((await without.json()) as { fathom: boolean }).fathom).toBe(false);
  });
});
