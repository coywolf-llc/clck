import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dayOf, dayStart } from "../../shared/day";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import { JUMP_LIMIT, jumpLinks, type ListFilter, listLinksByClicks } from "../../src/db/links";
import {
  deleteEndedGrants,
  endedGrantTurn,
  JOB_GRANT_DOMAINS,
  JOB_GRANTS_PER_DOMAIN,
} from "../../src/db/oauth-grants";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { type ReadMeter, readMeter, setRollupDay } from "./helpers/reports";
import { api, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * The rows-read budget of the reports (docs/plan-phase-2.md, Task 5), of the command
 * palette (docs/plan-phase-3.md, Task 12), and of the daily job's delete of ended app grants
 * (docs/plan-phase-6.md, Task 14). The D1 read limit is for the whole account, and at
 * the limit every redirect fails (R10). So each call must read a bounded number of rows, not
 * the history of a domain.
 *
 * The seeded domain: 5,000 links, 90 days of totals (1,000 links with clicks each day,
 * five breakdown rows and two variant rows for each), `link_totals` for every link, the daily
 * job done up to yesterday, and 3,000 raw clicks today, two thirds with a variant. The first 11 links are one destination group: a
 * main link and 10 channel links (docs/plan-phase-3.md, Task 5). Each call is measured with
 * `meta.rows_read`.
 */

const LINKS = 5_000;
const CLICKS_TODAY = 3_000;
/**
 * A fixed clock at 12:00 UTC. The routes read `Date.now()`, so the seed and the routes see
 * the same "today", also when the suite runs at 00:00 UTC.
 */
const NOW = Date.UTC(2025, 5, 15, 12, 0, 0);
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
const T = dayOf(NOW);

/**
 * The caps for each call, from the plan. The order "Clicks, all time" walks the index
 * `link_totals_sort` (Q52, changed by the owner), so it has the cap of a page of the list:
 * its own query reads one index row and one link for each link of the page
 * (`SORT_QUERY`), however many links the domain has. Without the index it read 15,542 rows
 * at 5,000 links.
 */
const BUDGET = {
  listPage: 2_500,
  listByClicks: 2_500,
  dashboard: 3_500,
  linkAnalytics30: 2_500,
  /** Link analytics of a link in a group of 11 links, with the group part (Task 5). */
  linkGroup30: 3_500,
  /** One pause in typing in the command palette (Task 12): the session, the domain, 8 links. */
  jump: 20,
};

/** The links of the seeded group: the main link and its 10 channel links. */
const GROUP_SIZE = 11;
const GROUP_ID = 4_242;

/** The rows that the sorted query alone may read for a page of 50 (51 rows are read). */
const SORT_QUERY = 2 * 51 + 10;

let owner: Owner;
let domainId: number;
let firstLink: number;
/** The link with the most raw clicks today. */
let busyLink: number;

async function seed(): Promise<void> {
  const db = env.DB;
  const base = NOW - 10 * 86_400_000;
  await db
    .prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?3)
       INSERT INTO links (domain_id, slug, destination, status_code, query_mode, source,
         created_at, updated_at)
       SELECT ?1, 'link' || i, 'https://example.com/page/' || i, 301, 'pass', 'admin',
         ?2 + i, ?2 + i
       FROM seq`,
    )
    .bind(domainId, base, LINKS)
    .run();
  firstLink = (await db
    .prepare("SELECT MIN(id) AS id FROM links WHERE domain_id = ?")
    .bind(domainId)
    .first<number>("id")) as number;

  await db.batch([
    db
      .prepare(
        `INSERT INTO link_totals (domain_id, link_id, clicks, bots, sort_clicks)
         SELECT domain_id, id, (id * 7) % 500, id % 3, (id * 7) % 500 FROM links
         WHERE domain_id = ?1`,
      )
      .bind(domainId),
    db
      .prepare(
        `WITH RECURSIVE d (day) AS (SELECT ?2 UNION ALL SELECT day + 1 FROM d WHERE day < ?3)
         INSERT INTO daily_link_stats (domain_id, link_id, day, clicks, uniques, bots)
         SELECT ?1, l.id, d.day, 3, 2, 1
         FROM d JOIN links l ON l.domain_id = ?1 AND (l.id + d.day) % 5 = 0`,
      )
      .bind(domainId, T - 90, T - 1),
    db
      .prepare(
        `WITH RECURSIVE d (day) AS (SELECT ?2 UNION ALL SELECT day + 1 FROM d WHERE day < ?3),
         v (dim, value) AS (VALUES ('referrer_host', 'news.example'), ('country', 'US'),
           ('device', 'desktop'), ('browser', 'Chrome'), ('os', 'macOS'),
           ('variant', 's:a'), ('variant', 'r:de'))
         INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, clicks)
         SELECT ?1, l.id, d.day, v.dim, v.value, 3
         FROM d JOIN links l ON l.domain_id = ?1 AND (l.id + d.day) % 5 = 0 JOIN v`,
      )
      .bind(domainId, T - 90, T - 1),
    db
      .prepare(
        `WITH RECURSIVE d (day) AS (SELECT ?2 UNION ALL SELECT day + 1 FROM d WHERE day < ?3)
         INSERT INTO daily_domain_stats (domain_id, day, clicks, uniques, bots)
         SELECT ?1, day, 3000, 2000, 1000 FROM d`,
      )
      .bind(domainId, T - 90, T - 1),
    db
      .prepare(
        `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?4)
         INSERT INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host, country,
           device, browser, os, is_bot, visitor_hash, variant)
         SELECT ?1, ?2, ?3 + (i * i) % 2000, i, ?2 * 86400000 + i, 'https://news.example/a',
           'news.example', 'US', 'mobile', 'Safari', 'iOS', i % 10 = 0,
           CASE WHEN i % 10 = 0 THEN NULL ELSE randomblob(8) END,
           CASE i % 3 WHEN 0 THEN 's:a' WHEN 1 THEN 's:b' END
         FROM seq`,
      )
      .bind(domainId, T, firstLink, CLICKS_TODAY),
  ]);
  // The first 11 links are a group: the main link and 10 channel links, with one
  // destination, as the writers of src/db/groups.ts keep it.
  await db.batch([
    db
      .prepare(
        `INSERT INTO destination_groups (id, domain_id, name, destination, created_at, updated_at)
         VALUES (?2, ?1, 'link1', 'https://example.com/page/1', 1, 1)`,
      )
      .bind(domainId, GROUP_ID),
    db
      .prepare(
        `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?2)
         INSERT INTO channels (domain_id, key, name, source, suffix, created_at)
         SELECT ?1, 'c' || i, 'Channel ' || i, 's' || i, 'x' || i, 1 FROM seq`,
      )
      .bind(domainId, GROUP_SIZE - 1),
    db
      .prepare(
        `UPDATE links SET group_id = ?2, destination = 'https://example.com/page/1',
           channel = CASE WHEN id = ?3 THEN NULL ELSE 'c' || (id - ?3) END
         WHERE domain_id = ?1 AND id BETWEEN ?3 AND ?3 + ?4 - 1`,
      )
      .bind(domainId, GROUP_ID, firstLink, GROUP_SIZE),
  ]);
  await setRollupDay(domainId, T - 1);
  busyLink = (await db
    .prepare(
      `SELECT link_id FROM clicks WHERE domain_id = ? AND day = ?
       GROUP BY link_id ORDER BY COUNT(*) DESC LIMIT 1`,
    )
    .bind(domainId, T)
    .first<number>("link_id")) as number;
}

async function measure(
  path: string,
): Promise<{ rowsRead: number; body: unknown; log: ReadMeter["log"] }> {
  const meter = readMeter();
  const res = await api(path, { cookie: owner.cookie, env: { DB: meter.db } });
  expect(res.status).toBe(200);
  const body = await res.json();
  return { rowsRead: meter.rowsRead, body, log: meter.log };
}

describe("rows read by the reports", () => {
  beforeAll(async () => {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    await seed();
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE day = ?")
        .bind(T)
        .first<number>("n"),
    ).toBe(CLICKS_TODAY);
  }, 120_000);

  it("a page of the links list with numbers", async () => {
    const { rowsRead, body } = await measure(`/domains/${domainId}/links?stats=1`);
    const page = body as { links: { stats: { all_time: number } }[]; nextCursor: string };
    expect(page.links).toHaveLength(50);
    expect(rowsRead).toBeLessThan(BUDGET.listPage);
    const next = await measure(
      `/domains/${domainId}/links?stats=1&cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    expect(next.rowsRead).toBeLessThan(BUDGET.listPage);
  });

  it("the links list sorted by all-time clicks (Q52)", async () => {
    const sortQuery = (log: ReadMeter["log"]) =>
      log.filter((l) => l.sql.includes("FROM link_totals t CROSS JOIN links"));
    const { rowsRead, body, log } = await measure(`/domains/${domainId}/links?stats=1&sort=clicks`);
    const page = body as { links: { id: number }[]; nextCursor: string };
    expect(page.links).toHaveLength(50);
    expect(rowsRead).toBeLessThan(BUDGET.listByClicks);
    expect(sortQuery(log)).toHaveLength(1);
    expect(sortQuery(log)[0]?.rowsRead).toBeLessThanOrEqual(SORT_QUERY);
    const next = await measure(
      `/domains/${domainId}/links?stats=1&sort=clicks&cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    expect(next.rowsRead).toBeLessThan(BUDGET.listByClicks);
    expect(sortQuery(next.log)[0]?.rowsRead).toBeLessThanOrEqual(SORT_QUERY);
    // The second page goes on after the first, with no link twice.
    const second = next.body as { links: { id: number }[] };
    expect(new Set([...page.links, ...second.links].map((l) => l.id)).size).toBe(100);
  });

  it("the sorted page walks the index, with no temporary B-tree (Q52)", async () => {
    // The SQL and the values of listLinksByClicks(), without running it.
    let sql = "";
    let params: unknown[] = [];
    const capture = {
      prepare: (text: string) => ({
        bind: (...args: unknown[]) => ({
          all: async () => {
            sql = text;
            params = args;
            return { results: [] };
          },
        }),
      }),
    } as unknown as D1Database;
    const plan = async (filter: Partial<ListFilter>) => {
      await listLinksByClicks(capture, domainId, { limit: 50, ...filter });
      const rows = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...params)
        .all<{ detail: string }>();
      return rows.results.map((r) => r.detail);
    };
    for (const filter of [{}, { afterClicks: { clicks: 300, id: firstLink + 4000 } }]) {
      const steps = await plan(filter);
      expect(steps[0], JSON.stringify(steps)).toMatch(
        /^SEARCH t USING COVERING INDEX link_totals_sort/,
      );
      expect(steps.join("\n")).not.toMatch(/TEMP B-TREE/);
    }
    // The cursor is a search in the index, not a filter after a walk from the start.
    expect((await plan({ afterClicks: { clicks: 300, id: firstLink + 4000 } }))[0]).toMatch(
      /\(sort_clicks,link_id\)<\(\?,\?\)/,
    );
  });

  it("the dashboard totals, with the usage notes of the owner", async () => {
    const { rowsRead, body } = await measure(`/domains/${domainId}/stats`);
    const report = body as { totals: { clicks: number }; usage: unknown };
    expect(report.totals.clicks).toBe(29 * 3000 + CLICKS_TODAY * 0.9);
    expect(report.usage).toBeDefined();
    expect(rowsRead).toBeLessThan(BUDGET.dashboard);
  });

  it("link analytics for 30 days, and for 24 hours, with the variants (Phase 4)", async () => {
    const { rowsRead, body } = await measure(`/domains/${domainId}/links/${busyLink}/stats`);
    expect((body as { series: unknown[] }).series).toHaveLength(30);
    const variants = (body as { variants: { variant: string; clicks: number }[] }).variants;
    expect(variants.map((v) => v.variant).sort()).toEqual(["r:de", "s:a", "s:b"]);
    expect(rowsRead).toBeLessThan(BUDGET.linkAnalytics30);
    const hours = await measure(`/domains/${domainId}/links/${busyLink}/stats?range=24h`);
    expect(hours.rowsRead).toBeLessThan(BUDGET.linkAnalytics30);
    const year = await measure(
      `/domains/${domainId}/links/${busyLink}/stats?from=${new Date(dayStart(T - 365)).toISOString().slice(0, 10)}`,
    );
    expect(year.rowsRead).toBeLessThan(BUDGET.linkAnalytics30 * 2);
  });

  it("link analytics of a link in a group of 11 links, for 30 days (Task 5)", async () => {
    for (const link of [firstLink, firstLink + 5]) {
      const { rowsRead, body } = await measure(`/domains/${domainId}/links/${link}/stats`);
      const group = (body as { group: { links: { clicks: number }[]; total_clicks: number } })
        .group;
      expect(group.links).toHaveLength(GROUP_SIZE);
      expect(group.total_clicks).toBeGreaterThan(0);
      expect(rowsRead).toBeLessThan(BUDGET.linkGroup30);
    }
    const hours = await measure(`/domains/${domainId}/links/${firstLink}/stats?range=24h`);
    expect(hours.rowsRead).toBeLessThan(BUDGET.linkGroup30);
  });

  it("the jump read of the command palette (Task 12, Q89)", async () => {
    const jumpQuery = (log: ReadMeter["log"]) =>
      log.filter((l) => l.sql.includes("slug >= ? AND slug < ?"));
    // 111 links start with "link12" (link12, link120 to link129, link1200 to link1299).
    const { rowsRead, body, log } = await measure(`/domains/${domainId}/links/jump?q=link12`);
    expect((body as { links: { slug: string }[] }).links.map((l) => l.slug)).toEqual([
      "link12",
      "link120",
      "link1200",
      "link1201",
      "link1202",
      "link1203",
      "link1204",
      "link1205",
    ]);
    // One read of the index range: one row for each link of the answer.
    expect(jumpQuery(log)).toHaveLength(1);
    expect(jumpQuery(log)[0]?.rowsRead).toBeLessThanOrEqual(JUMP_LIMIT + 1);
    // The whole request, with the session and the domain: under 20 rows (measured: 11).
    expect(rowsRead).toBeLessThan(BUDGET.jump);
    // No link starts with the text: one row.
    const none = await measure(`/domains/${domainId}/links/jump?q=nothing`);
    expect((none.body as { links: unknown[] }).links).toEqual([]);
    expect(jumpQuery(none.log)[0]?.rowsRead).toBeLessThanOrEqual(1);
    expect(none.rowsRead).toBeLessThan(BUDGET.jump);
  });

  it("the jump read is a search on links_domain_slug, with no temporary B-tree", async () => {
    // The SQL and the values of jumpLinks(), without running it.
    let sql = "";
    let params: unknown[] = [];
    const capture = {
      prepare: (text: string) => ({
        bind: (...args: unknown[]) => ({
          all: async () => {
            sql = text;
            params = args;
            return { results: [] };
          },
        }),
      }),
    } as unknown as D1Database;
    await jumpLinks(capture, domainId, "link12");
    expect(params).toEqual([domainId, "link12", "link13", JUMP_LIMIT]);
    const rows = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    const steps = rows.results.map((r) => r.detail);
    expect(steps[0], JSON.stringify(steps)).toBe(
      "SEARCH links USING INDEX links_domain_slug (domain_id=? AND slug>? AND slug<?)",
    );
    expect(steps.join("\n")).not.toMatch(/TEMP B-TREE/);
  });

  it("the redirect lookup on a domain of 5,000 links: one query, 2 rows, 3 for a limited link (Phase 4, Task 3)", async () => {
    const db = env.DB;
    const link = (n: number) => firstLink + n - 1;
    // link2 has a limit, link3 has expired, and link1 is a plain link. Today has a usage row.
    await db.batch([
      db.prepare("UPDATE links SET max_clicks = 1000 WHERE id = ?").bind(link(2)),
      db.prepare("UPDATE links SET expires_at = ? WHERE id = ?").bind(NOW - 1, link(3)),
      db
        .prepare(
          `INSERT INTO write_usage (day, click_rows) VALUES (?, 100)
           ON CONFLICT (day) DO UPDATE SET click_rows = 100`,
        )
        .bind(T),
    ]);
    // No click is written, so the report tests do not change.
    const noClicks = { now: () => Date.now(), randomBucket: () => 0, record: async () => {} };
    const open = async (slug: string) => {
      const meter = readMeter();
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`${PRIMARY}/${slug}`, { headers: { "User-Agent": "Mozilla/5.0 Chrome/143" } }),
        { ...env, DB: meter.db } as AppEnv,
        ctx,
        noClicks,
      );
      await waitOnExecutionContext(ctx);
      await res.arrayBuffer();
      const lookups = meter.log.filter((l) => l.sql.startsWith("SELECT d.id AS d_id"));
      expect(lookups).toHaveLength(1);
      return { status: res.status, lookup: lookups[0]?.rowsRead, total: meter.rowsRead };
    };
    try {
      expect(await open("link1")).toEqual({ status: 301, lookup: 2, total: 2 });
      expect(await open("link2")).toEqual({ status: 301, lookup: 3, total: 3 });
      // The expired link: the lookup, then the 404 page reads at most 50 slugs to suggest.
      const expired = await open("link3");
      expect(expired).toMatchObject({ status: 404, lookup: 2 });
      expect(expired.total).toBeLessThanOrEqual(2 + 50);
      // A slug that is not a link: 1 row, then the suggestions.
      expect(await open("nothing")).toMatchObject({ status: 404, lookup: 1 });

      // The suggestions read stops after 50 slugs of the prefix, also when they no longer
      // redirect: 1,110 expired links start with "link1" (and every link with "lin").
      await db
        .prepare(
          `UPDATE links SET expires_at = ?2
           WHERE domain_id = ?1 AND slug >= 'link10' AND slug < 'link1~'`,
        )
        .bind(domainId, NOW - 1)
        .run();
      const meter = readMeter();
      const res = await handleRequest(
        new Request(`${PRIMARY}/link1x`),
        { ...env, DB: meter.db } as AppEnv,
        createExecutionContext(),
        noClicks,
      );
      expect(res.status).toBe(404);
      const suggest = meter.log.filter((l) => l.sql.startsWith("SELECT slug FROM ("));
      expect(suggest).toHaveLength(1);
      expect(suggest[0]?.rowsRead).toBeLessThanOrEqual(50);
    } finally {
      await db.batch([
        db
          .prepare("UPDATE links SET max_clicks = NULL, expires_at = NULL WHERE domain_id = ?")
          .bind(domainId),
        db.prepare("DELETE FROM write_usage WHERE day = ?").bind(T),
      ]);
    }
  });

  it("the REST stats routes", async () => {
    const { token } = await createApiToken(env.DB, domainId, {
      name: "stats",
      scopes: ["stats:read"],
      expiresAt: null,
      createdBy: null,
    });
    const rest = async (path: string) => {
      const meter = readMeter();
      const res = await handleRequest(
        new Request(`${PRIMARY}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }),
        { ...env, DB: meter.db } as AppEnv,
        createExecutionContext(),
      );
      expect(res.status).toBe(200);
      await res.arrayBuffer();
      return meter.rowsRead;
    };
    expect(await rest("/stats")).toBeLessThan(BUDGET.dashboard);
    expect(await rest(`/links/${busyLink}/stats`)).toBeLessThan(BUDGET.linkAnalytics30);
    expect(await rest(`/links/${firstLink}/stats`)).toBeLessThan(BUDGET.linkGroup30);
  });
});

describe("rows read by the daily job's delete of ended app grants (Phase 6, Task 14)", () => {
  /** A day whose turn starts at the first domain: `day * 50` is a multiple of 60. */
  const DAY = 6;
  let domains: number[];

  /** `n` grants on one domain, made in SQL: ended long ago, or live. */
  async function addGrants(domainId: number, n: number, ended: boolean): Promise<void> {
    const end = ended ? 1_000 : NOW + 86_400_000;
    await env.DB.prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?2)
       INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
         code_expires_at, code_used_at, access_handle_hash, access_hash, access_expires_at,
         refresh_handle_hash, refresh_hash, refresh_expires_at, created_at, expires_at)
       SELECT ?1, 1, 1, 'api', 'links:read', 'https://app.example/callback', 0, 0,
         hex(randomblob(16)), 'a', 0, hex(randomblob(16)), 'r', ?3, 0, ?3 + 86400000
       FROM seq`,
    )
      .bind(domainId, n, end)
      .run();
  }

  beforeAll(async () => {
    await resetDb();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, email, webauthn_user_id, role, created_at) VALUES (1, 'o@example.com', 'h', 'owner', 0)",
      ),
      env.DB.prepare(
        `INSERT INTO oauth_clients (id, client_id, kind, name, redirect_uris, members, created_at,
           updated_at)
         VALUES (1, 'clck_app_AAAAAAAAAAAAAAAAAAAAAA', 'registered', 'A', '[]', 1, 0, 0)`,
      ),
      env.DB.prepare(
        `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 60)
         INSERT INTO domains (hostname, is_primary, created_at)
         SELECT 'd' || i || '.example.com', i = 1, 0 FROM seq`,
      ),
    ]);
    domains = (
      await env.DB.prepare("SELECT id FROM domains ORDER BY id").all<{ id: number }>()
    ).results.map((r) => r.id);
    // In the turn of DAY: the first 50 domains. Outside it: the last 10.
    await addGrants(domains[0] as number, 150, true);
    await addGrants(domains[0] as number, 100, false);
    await addGrants(domains[1] as number, 300, false);
    await addGrants(domains[55] as number, 3_000, true);
  }, 60_000);

  it("the turn read reads the domains and the grants of the domains in the turn only", async () => {
    const meter = readMeter();
    const result = await endedGrantTurn(meter.db, NOW, DAY).all<{ domain_id: number; n: number }>();
    const counts = result.results.filter((r) => r.n > 0);
    expect(counts).toEqual([{ domain_id: domains[0], n: 150, codes: 0 }]);
    expect(result.results).toHaveLength(JOB_GRANT_DOMAINS);
    // About 7 rows for each domain (the order of the turn: measured 412 at 60 domains and 1,252
    // at 200 domains with no grant), and 1 for each grant of a domain in the turn: the 550 of
    // the first two. Never the 3,000 of a domain outside the turn.
    expect(meter.rowsRead).toBeGreaterThanOrEqual(550);
    expect(meter.rowsRead).toBeLessThan(7 * 60 + 550 + 50);
  });

  it("the delete of one domain reads the grants of that domain only", async () => {
    const meter = readMeter();
    const result = await deleteEndedGrants(
      meter.db,
      domains[0] as number,
      NOW,
      JOB_GRANTS_PER_DOMAIN,
    ).run();
    expect(result.meta.changes).toBe(JOB_GRANTS_PER_DOMAIN);
    // The 250 grants of the domain, and the 100 rows that it deletes, with their indexes.
    expect(meter.rowsRead).toBeLessThan(250 + 8 * JOB_GRANTS_PER_DOMAIN);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE domain_id = ?")
        .bind(domains[55] as number)
        .first<number>("n"),
    ).toBe(3_000);
  });
});
