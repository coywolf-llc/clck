import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_CRON } from "../../shared/crons.mjs";
import { DAY_MS, dayStart } from "../../shared/day";
import {
  ADMIN_RESERVE_ROWS,
  attemptRowsPerDay,
  JOB_SENDS_PER_WEBHOOK,
  JOB_WEBHOOK_SENDS,
  JOB_WEBHOOK_SENDS_FREE,
  ROLLUP_ESTIMATE_PER_CLICK,
  ROLLUP_ROWS_PER_CLICK,
  ROLLUP_ROWS_PER_DAY,
  rollupEstimate,
} from "../../src/budget";
import { planGrantDeletes } from "../../src/cron/housekeeping";
import { runClock, runDailyJob } from "../../src/cron/index";
import {
  GRANT_DELETE_ROWS,
  JOB_GRANT_DOMAINS,
  JOB_GRANTS_PER_DOMAIN,
  JOB_GRANTS_PER_RUN,
} from "../../src/db/oauth-grants";
import { DOMAIN_TABLES } from "../../src/db/query";
import { exactRollupRows, rollupStatements } from "../../src/db/stats";
import type { AppEnv } from "../../src/env";
import worker from "../../src/index";
import { webhookRuntime } from "../../src/webhooks/deliver";
import { thresholdDeliveryId } from "../../src/webhooks/events";
import {
  blobBytes,
  CHROME_UA,
  fixedSource,
  hex,
  isolate,
  openLink,
  writeUsage,
} from "./helpers/clicks";
import {
  orphanRows,
  resetDb,
  seedDomain,
  seedLink,
  setLinkTotals,
  sortClicksErrors,
} from "./helpers/db";
import { seedClient, seedGrant, seedOwner } from "./helpers/oauth";
import { makeWebhook, receiver } from "./helpers/webhooks";

/**
 * The daily job (docs/plan-phase-2.md, Task 4). Every run goes through the `scheduled`
 * handler with `createScheduledController()`, so the day of a run is set by the test.
 */

/** Today in these tests: 2025-12-01. The job runs at 06:17 UTC. */
const T = 20_423;
const at = (day: number) => dayStart(day) + (6 * 60 + 17) * 60_000;

const HASH_A = new Uint8Array(8).fill(0xa1);
const HASH_B = new Uint8Array(8).fill(0xb2);

interface ClickSeed {
  domainId: number;
  linkId: number;
  day: number;
  referrerHost?: string | null;
  country?: string | null;
  device?: string | null;
  browser?: string | null;
  os?: string | null;
  isBot?: boolean;
  hash?: Uint8Array | null;
  /** The targeting rule or A/B variant of the click (Phase 4). Default: none. */
  variant?: string | null;
}

let nextClickId = 1;

/** Inserts click rows as the click path stores them. */
async function addClicks(clicks: ClickSeed[]): Promise<void> {
  const statements = clicks.map((c) => {
    const id = nextClickId++;
    return env.DB.prepare(
      `INSERT INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host, country,
         device, browser, os, is_bot, visitor_hash, variant)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      c.domainId,
      c.day,
      c.linkId,
      id,
      dayStart(c.day) + (id % DAY_MS),
      c.referrerHost ? `https://${c.referrerHost}/page` : null,
      c.referrerHost ?? null,
      c.country === undefined ? "US" : c.country,
      c.device === undefined ? "desktop" : c.device,
      c.browser === undefined ? "Chrome" : c.browser,
      c.os === undefined ? "macOS" : c.os,
      c.isBot ? 1 : 0,
      c.hash === undefined ? (c.isBot ? null : HASH_A) : c.hash,
      c.variant ?? null,
    );
  });
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
}

/** `n` clicks on one link and day, made in SQL. Each click has its own hash (its ID as 8 bytes). */
async function addManyClicks(
  domainId: number,
  linkId: number,
  day: number,
  n: number,
): Promise<void> {
  const first = nextClickId;
  nextClickId += n;
  await env.DB.prepare(
    `WITH RECURSIVE seq (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?4)
     INSERT INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host, country,
       device, browser, os, is_bot, visitor_hash)
     SELECT ?1, ?2, ?3, ?5 + i, ?2 * 86400000 + i, NULL, NULL, 'US', 'desktop', 'Chrome',
       'macOS', 0, unhex(printf('%016x', ?5 + i))
     FROM seq`,
  )
    .bind(domainId, day, linkId, n, first)
    .run();
}

interface Spy {
  db: D1Database;
  /** D1 calls: each `batch()` and each statement run alone. */
  calls: number;
  /** Every SQL text that the job prepared. */
  sql: string[];
  /** The SQL texts of each batch, in order. */
  batches: string[][];
}

/**
 * A D1 binding for the job that counts calls and records SQL. `size` replaces
 * `meta.size_after`. `failLast` adds a statement that fails at the end of a matching batch,
 * so the batch runs and then rolls back. `throwOn` makes a matching batch throw before it
 * runs. `inject` puts one more statement into a batch, after the statement at `after`.
 */
function spyDb(
  o: {
    size?: number;
    failLast?: (sql: string[]) => boolean;
    throwOn?: (sql: string[]) => Error | null;
    inject?: (sql: string[]) => { after: number; sql: string } | null;
  } = {},
): Spy {
  const real = env.DB;
  const sqlOf = new WeakMap<object, string>();
  const unwrap = new WeakMap<object, D1PreparedStatement>();
  const spy: Spy = { db: real, calls: 0, sql: [], batches: [] };

  const track = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const bind = s.bind.bind(s);
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") {
          return (...args: unknown[]) => track(bind(...args), sql);
        }
        if (prop === "first" || prop === "run" || prop === "all" || prop === "raw") {
          spy.calls += 1;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    sqlOf.set(proxy, sql);
    unwrap.set(proxy, s);
    return proxy;
  };

  spy.db = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          spy.sql.push(sql);
          return track(target.prepare(sql), sql);
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          spy.calls += 1;
          const sql = statements.map((s) => sqlOf.get(s) ?? "");
          spy.batches.push(sql);
          const error = o.throwOn?.(sql);
          if (error) throw error;
          const list = statements.map((s) => unwrap.get(s) ?? s);
          const extra = o.inject?.(sql);
          if (extra) list.splice(extra.after + 1, 0, target.prepare(extra.sql));
          if (o.failLast?.(sql)) {
            list.push(
              target.prepare(
                "INSERT INTO settings (domain_id, key, value) VALUES (0, 'fail', NULL)",
              ),
            );
          }
          const results = await target.batch(list);
          if (o.size !== undefined) {
            for (const r of results) r.meta.size_after = o.size;
          }
          if (extra) results.splice(extra.after + 1, 1);
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return spy;
}

/** Runs the job through the `scheduled` handler at 06:17 UTC of `day`. */
async function runJob(day: number, vars: Record<string, unknown> = {}, db?: D1Database) {
  const ctx = createExecutionContext();
  const testEnv = { ...env, ...vars, ...(db ? { DB: db } : {}) } as AppEnv;
  await worker.scheduled(
    createScheduledController({ scheduledTime: at(day), cron: MAIN_CRON }),
    testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

interface StatusValue {
  started_at: number;
  ended_at: number;
  last_ok_at: number | null;
  lag_days: number;
  steps: Record<string, string>;
  webhooks_due: number;
  webhooks_failed: number;
  thresholds_capped: number;
}

async function cronStatus(): Promise<StatusValue | null> {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE domain_id = 0 AND key = 'cron_status'",
  ).first<{ value: string }>();
  return row ? (JSON.parse(row.value) as StatusValue) : null;
}

async function setting(domainId: number, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE domain_id = ? AND key = ?")
    .bind(domainId, key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

async function rows<T>(sql: string, ...params: (string | number)[]): Promise<T[]> {
  const r = await env.DB.prepare(sql)
    .bind(...params)
    .all<T>();
  return r.results;
}

/** Every row of the rollup tables, for "nothing changed" checks. */
async function snapshot() {
  return {
    link: await rows("SELECT * FROM daily_link_stats ORDER BY domain_id, link_id, day"),
    dim: await rows("SELECT * FROM daily_dim_stats ORDER BY domain_id, link_id, day, dim, value"),
    domain: await rows("SELECT * FROM daily_domain_stats ORDER BY domain_id, day"),
    totals: await rows("SELECT * FROM link_totals ORDER BY domain_id, link_id"),
    rollupDays: await rows(
      "SELECT domain_id, value FROM settings WHERE key = 'rollup_day' ORDER BY domain_id",
    ),
  };
}

async function rawDays(domainId: number): Promise<number[]> {
  const r = await rows<{ day: number }>(
    "SELECT DISTINCT day FROM clicks WHERE domain_id = ? ORDER BY day",
    domainId,
  );
  return r.map((x) => x.day);
}

const ALL_OK = {
  salts: "ok",
  rollup: "ok",
  prune: "ok",
  storage: "ok",
  webhooks: "ok",
  housekeeping: "ok",
};

describe("daily job: rollup", () => {
  let domainId: number;
  let l1: number;
  let l2: number;

  beforeEach(async () => {
    await resetDb();
    domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    l1 = await seedLink(domainId, "one", "https://example.org/1");
    l2 = await seedLink(domainId, "two", "https://example.org/2");
  });

  it("rolls up clicks, uniques, bots, and each breakdown, and clears the hashes", async () => {
    const y = T - 1;
    await addClicks([
      { domainId, linkId: l1, day: y, referrerHost: "a.example", hash: HASH_A },
      {
        domainId,
        linkId: l1,
        day: y,
        referrerHost: "a.example",
        country: "DE",
        device: "mobile",
        browser: "Safari",
        os: "iOS",
        hash: HASH_A,
      },
      { domainId, linkId: l1, day: y, hash: HASH_B },
      { domainId, linkId: l1, day: y, isBot: true, referrerHost: "bot.example" },
      {
        domainId,
        linkId: l2,
        day: y,
        country: null,
        device: null,
        browser: null,
        os: null,
        hash: null,
      },
      // Today is not rolled up.
      { domainId, linkId: l1, day: T, hash: HASH_B },
    ]);

    await runJob(T);

    expect(
      await rows("SELECT link_id, day, clicks, uniques, bots, imported FROM daily_link_stats"),
    ).toEqual(
      expect.arrayContaining([
        { link_id: l1, day: y, clicks: 3, uniques: 2, bots: 1, imported: 0 },
        { link_id: l2, day: y, clicks: 1, uniques: 0, bots: 0, imported: 0 },
      ]),
    );
    expect(await rows("SELECT * FROM daily_link_stats")).toHaveLength(2);

    const dims = await rows<{ link_id: number; dim: string; value: string; clicks: number }>(
      "SELECT link_id, dim, value, clicks FROM daily_dim_stats WHERE day = ? ORDER BY link_id, dim, value",
      y,
    );
    expect(dims).toEqual([
      { link_id: l1, dim: "browser", value: "Chrome", clicks: 2 },
      { link_id: l1, dim: "browser", value: "Safari", clicks: 1 },
      { link_id: l1, dim: "country", value: "DE", clicks: 1 },
      { link_id: l1, dim: "country", value: "US", clicks: 2 },
      { link_id: l1, dim: "device", value: "desktop", clicks: 2 },
      { link_id: l1, dim: "device", value: "mobile", clicks: 1 },
      { link_id: l1, dim: "os", value: "iOS", clicks: 1 },
      { link_id: l1, dim: "os", value: "macOS", clicks: 2 },
      { link_id: l1, dim: "referrer_host", value: "", clicks: 1 },
      { link_id: l1, dim: "referrer_host", value: "a.example", clicks: 2 },
      { link_id: l2, dim: "browser", value: "", clicks: 1 },
      { link_id: l2, dim: "country", value: "", clicks: 1 },
      { link_id: l2, dim: "device", value: "", clicks: 1 },
      { link_id: l2, dim: "os", value: "", clicks: 1 },
      { link_id: l2, dim: "referrer_host", value: "", clicks: 1 },
    ]);

    expect(
      await rows("SELECT day, clicks, uniques, bots, imported FROM daily_domain_stats"),
    ).toEqual([{ day: y, clicks: 4, uniques: 2, bots: 1, imported: 0 }]);
    expect(
      await rows(
        "SELECT link_id, clicks, bots, imported, sort_clicks FROM link_totals ORDER BY link_id",
      ),
    ).toEqual([
      { link_id: l1, clicks: 3, bots: 1, imported: 0, sort_clicks: 3 },
      { link_id: l2, clicks: 1, bots: 0, imported: 0, sort_clicks: 1 },
    ]);

    // Q70: no raw click of the rolled-up day has a hash. Today's click keeps its hash.
    const hashes = await rows<{ day: number; visitor_hash: unknown }>(
      "SELECT day, visitor_hash FROM clicks ORDER BY day",
    );
    expect(hashes.filter((h) => h.day === y).every((h) => h.visitor_hash === null)).toBe(true);
    const today = hashes.find((h) => h.day === T);
    expect(hex(blobBytes(today?.visitor_hash) ?? new Uint8Array())).toBe(hex(HASH_B));

    expect(await setting(domainId, "rollup_day")).toBe(String(y));
    const status = await cronStatus();
    expect(status).toMatchObject({ steps: ALL_OK, lag_days: 0, started_at: at(T) });
    expect(status?.last_ok_at).toBe(status?.ended_at);
    expect(status?.ended_at).toBeGreaterThanOrEqual(at(T));
    expect(await orphanRows()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("keeps the 20 referrer hosts with the most clicks and puts the rest in (other)", async () => {
    const y = T - 1;
    const clicks: ClickSeed[] = [];
    // Host h01 has 1 click, h02 has 2, ... h25 has 25. Plus 3 clicks with no referrer.
    for (let h = 1; h <= 25; h++) {
      const host = `h${String(h).padStart(2, "0")}.example`;
      for (let i = 0; i < h; i++) clicks.push({ domainId, linkId: l1, day: y, referrerHost: host });
    }
    for (let i = 0; i < 3; i++) clicks.push({ domainId, linkId: l1, day: y });
    await addClicks(clicks);

    await runJob(T);

    const hosts = await rows<{ value: string; clicks: number }>(
      "SELECT value, clicks FROM daily_dim_stats WHERE dim = 'referrer_host' ORDER BY clicks DESC, value",
    );
    expect(hosts).toHaveLength(22);
    const named = hosts.filter((r) => r.value.endsWith(".example"));
    expect(named.map((r) => r.clicks)).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
    // h01 to h05: 1 + 2 + 3 + 4 + 5.
    expect(hosts.find((r) => r.value === "(other)")?.clicks).toBe(15);
    expect(hosts.find((r) => r.value === "")?.clicks).toBe(3);
    const total = hosts.reduce((sum, r) => sum + r.clicks, 0);
    expect(total).toBe(clicks.length);
  });

  it("changes no number on a second run, and a missed day is rolled up by the next run", async () => {
    // The job did not run on T - 1, so T - 2 and T - 1 both wait.
    await addClicks([
      { domainId, linkId: l1, day: T - 2 },
      { domainId, linkId: l1, day: T - 2, isBot: true },
      { domainId, linkId: l2, day: T - 1, hash: HASH_B },
    ]);
    await runJob(T);
    const first = await snapshot();
    expect(first.domain).toHaveLength(2);
    expect(first.totals).toEqual([
      expect.objectContaining({ link_id: l1, clicks: 1, bots: 1 }),
      expect.objectContaining({ link_id: l2, clicks: 1, bots: 0 }),
    ]);

    await runJob(T);
    expect(await snapshot()).toEqual(first);
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
  });

  it("starts at the earliest click day when there is no rollup_day, and skips a domain with no clicks", async () => {
    const empty = await seedDomain({ hostname: "two.example.com" });
    await addClicks([
      { domainId, linkId: l1, day: T - 5 },
      { domainId, linkId: l1, day: T - 3 },
    ]);
    expect(await setting(domainId, "rollup_day")).toBeNull();

    await runJob(T);

    expect(await setting(domainId, "rollup_day")).toBe(String(T - 3));
    expect(await setting(empty, "rollup_day")).toBeNull();
    expect(
      await rows("SELECT domain_id, day, clicks FROM daily_domain_stats ORDER BY day"),
    ).toEqual([
      { domain_id: domainId, day: T - 5, clicks: 1 },
      { domain_id: domainId, day: T - 3, clicks: 1 },
    ]);
  });

  it("never writes an imported column", async () => {
    const y = T - 1;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO daily_link_stats (domain_id, link_id, day, imported, imported_bots) VALUES (?, ?, ?, 7, 2)",
      ).bind(domainId, l1, y),
      env.DB.prepare(
        "INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, imported) VALUES (?, ?, ?, 'country', 'US', 5)",
      ).bind(domainId, l1, y),
      env.DB.prepare(
        "INSERT INTO daily_domain_stats (domain_id, day, imported, imported_bots) VALUES (?, ?, 7, 2)",
      ).bind(domainId, y),
      setLinkTotals(domainId, l1, { imported: 40, imported_bots: 3 }),
    ]);
    await addClicks([{ domainId, linkId: l1, day: y }]);

    await runJob(T);

    expect(await rows("SELECT clicks, imported, imported_bots FROM daily_link_stats")).toEqual([
      { clicks: 1, imported: 7, imported_bots: 2 },
    ]);
    expect(
      await rows(
        "SELECT clicks, imported FROM daily_dim_stats WHERE dim = 'country' AND value = 'US'",
      ),
    ).toEqual([{ clicks: 1, imported: 5 }]);
    expect(await rows("SELECT clicks, imported, imported_bots FROM daily_domain_stats")).toEqual([
      { clicks: 1, imported: 7, imported_bots: 2 },
    ]);
    expect(
      await rows(
        "SELECT link_id, clicks, imported, imported_bots, sort_clicks FROM link_totals ORDER BY link_id",
      ),
    ).toEqual([
      { link_id: l1, clicks: 1, imported: 40, imported_bots: 3, sort_clicks: 41 },
      { link_id: l2, clicks: 0, imported: 0, imported_bots: 0, sort_clicks: 0 },
    ]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("leaves no totals and no new rollup_day when a batch fails in its last statement", async () => {
    await addClicks([
      { domainId, linkId: l1, day: T - 1 },
      { domainId, linkId: l1, day: T - 1, isBot: true },
    ]);
    const spy = spyDb({ failLast: (sql) => sql.some((s) => s.includes("INTO daily_link_stats")) });
    const before = await snapshot();

    await runJob(T, {}, spy.db);

    const after = await snapshot();
    expect(after).toEqual({ ...before, link: [], dim: [], domain: [], rollupDays: [] });
    // The links have their rows from the start, with 0 clicks.
    expect(after.totals).toHaveLength(2);
    expect(after.totals.every((t) => (t as { clicks: number }).clicks === 0)).toBe(true);
    // The hash clear was rolled back too.
    const hashes = await rows<{ visitor_hash: unknown }>(
      "SELECT visitor_hash FROM clicks WHERE is_bot = 0",
    );
    expect(hashes.every((h) => h.visitor_hash !== null)).toBe(true);
    expect((await cronStatus())?.steps.rollup).toBe("d1_error");
    expect((await cronStatus())?.lag_days).toBe(1);

    // The next run, with a working database, does the day.
    await runJob(T);
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
  });

  it("counts the rows a day really writes when the worst case does not fit", async () => {
    // 200 clicks on one link with no hash write 11 rows, not 9 * 200 + 3.
    for (let i = 0; i < 4; i++) {
      await addClicks(
        Array.from({ length: 50 }, () => ({ domainId, linkId: l1, day: T - 1, hash: null })),
      );
    }
    await runJob(T, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 200) });
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect(await rows("SELECT clicks FROM daily_domain_stats")).toEqual([{ clicks: 200 }]);
    expect((await cronStatus())?.steps.rollup).toBe("ok");
  });
});

describe("daily job: budget and calls", () => {
  beforeEach(resetDb);

  it("rolls up the older day when the budget fits one, and does the second day on the next run", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const links: number[] = [];
    for (let i = 0; i < 10; i++) links.push(await seedLink(domainId, `l${i}`, "https://e.org/"));
    // Each click on another link, with its own values: the worst case of 9 rows a click.
    const day = (d: number) =>
      links.map((linkId, i) => ({
        domainId,
        linkId,
        day: d,
        referrerHost: `r${i}.example`,
        hash: new Uint8Array(8).fill(i + 1),
      }));
    await addClicks([...day(T - 2), ...day(T - 1)]);
    // One day writes 93 rows, and the job's own rows (status, usage) about 11. The budget
    // leaves 110 rows after the reserve: room for one day and not for two.
    const vars = { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 110) };

    await runJob(T, vars);
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 2));
    const status = await cronStatus();
    expect(status?.steps).toMatchObject({ rollup: "budget", prune: "ok" });
    expect(status?.lag_days).toBe(1);
    expect(status?.last_ok_at).toBeNull();
    expect(await rawDays(domainId)).toEqual([T - 2, T - 1]);
    const usage = await writeUsage(T);
    expect(usage?.cron_rows).toBeLessThanOrEqual(110);

    await runJob(T + 1, vars);
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
    expect((await writeUsage(T + 1))?.cron_rows).toBeLessThanOrEqual(110);
  });

  it("prunes a backlog over several runs when the retention is lowered, and never passes the budget", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    for (let d = T - 90; d < T; d++) await addManyClicks(domainId, linkId, d, 10);
    // First, roll up the 90 days with no budget.
    await runJob(T, { D1_WRITE_BUDGET: "0" });
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect(await rawDays(domainId)).toHaveLength(90);

    // Retention 30: 60 days (600 rows) to delete, with a budget of 150 rows each day.
    const vars = {
      RAW_CLICK_RETENTION_DAYS: "30",
      D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 150),
    };
    const codes: string[] = [];
    let day = T + 1;
    for (; day < T + 20; day++) {
      await runJob(day, vars);
      const usage = await writeUsage(day);
      expect((usage?.cron_rows ?? 0) + (usage?.click_rows ?? 0)).toBeLessThanOrEqual(150);
      codes.push((await cronStatus())?.steps.prune ?? "");
      const left = await rawDays(domainId);
      if ((left[0] ?? day) >= day - 30) break;
    }
    expect(codes.length).toBeGreaterThan(3);
    expect(codes[0]).toBe("budget");
    expect(codes.at(-1)).toBe("ok");
    // Day today - 30 stays.
    expect((await rawDays(domainId))[0]).toBe(day - 30);
  });

  it("keeps the rows that today's clicks still need: a prune backlog loses no click (R1)", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    for (let d = T - 90; d < T; d++) await addManyClicks(domainId, linkId, d, 100);
    await runJob(T, { D1_WRITE_BUDGET: "0" });
    // The Free plan at 1/75: 1,140 rows after the reserve, and 100 clicks a day. Retention
    // goes from 90 to 30 days, so 6,000 raw clicks wait for the delete.
    const vars = {
      RAW_CLICK_RETENTION_DAYS: "30",
      D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 1140),
      MAX_CLICKS_PER_DAY: "100",
    };
    for (let day = T + 1; day <= T + 3; day++) {
      // 26 clicks before the job at 06:17, and 74 clicks after it.
      const source = fixedSource({ now: dayStart(day) + 3_600_000, sample: "counter" });
      const recorder = isolate(source);
      const open = () =>
        openLink("https://links.example.com/one", {
          recorder,
          headers: { "User-Agent": CHROME_UA },
          env: vars,
        });
      for (let i = 0; i < 26; i++) await open();
      const before = (await rawDays(domainId)).length;
      await runJob(day, vars);
      // The job did prune a part of the backlog.
      expect((await cronStatus())?.steps.prune).toBe("budget");
      expect((await rawDays(domainId)).length).toBeLessThan(before);
      source.time = dayStart(day) + 8 * 3_600_000;
      for (let i = 0; i < 74; i++) await open();
      // Every click of the day is recorded, and the day stays inside the budget.
      const n = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM clicks WHERE day = ?", day);
      expect(n[0]?.n).toBe(100);
      const usage = await writeUsage(day);
      expect(usage?.clicks_stopped).toBe(0);
      expect(
        (usage?.click_rows ?? 0) + (usage?.cron_rows ?? 0) + (usage?.import_rows ?? 0),
      ).toBeLessThanOrEqual(1140);
    }
  });

  it("skips a domain whose day does not fit, and rolls up the other domains (R2)", async () => {
    const d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const d2 = await seedDomain({ hostname: "two.example.com" });
    const d3 = await seedDomain({ hostname: "three.example.com" });
    const l1 = await seedLink(d1, "one", "https://e.org/");
    const l2 = await seedLink(d2, "two", "https://e.org/");
    const l3 = await seedLink(d3, "three", "https://e.org/");
    // Domain 1 has the oldest day, and it is too large for the budget: 400 hash clears.
    await addManyClicks(d1, l1, T - 2, 400);
    await addManyClicks(d1, l1, T - 1, 1);
    await addManyClicks(d2, l2, T - 1, 2);
    await addManyClicks(d3, l3, T - 2, 1);
    await addManyClicks(d3, l3, T - 1, 1);
    const vars = { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 200) };
    await runJob(T, vars);
    expect((await cronStatus())?.steps.rollup).toBe("budget");
    // Domain 1 waits, with its later day too: the days of a domain go in order.
    expect(await setting(d1, "rollup_day")).toBeNull();
    expect(await setting(d2, "rollup_day")).toBe(String(T - 1));
    expect(await setting(d3, "rollup_day")).toBe(String(T - 1));
    expect((await writeUsage(T))?.cron_rows).toBeLessThanOrEqual(200);
    // Nothing of domain 1 is deleted or cleared while it waits.
    expect(await rawDays(d1)).toEqual([T - 2, T - 1]);
    // With a budget that fits the day, the next run rolls it up.
    await runJob(T + 1, { D1_WRITE_BUDGET: "0" });
    expect(await setting(d1, "rollup_day")).toBe(String(T - 1));
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
  });

  it.each([
    ["without a variant", null, ROLLUP_ROWS_PER_CLICK],
    ["with a variant (Phase 4)", "s:a", ROLLUP_ESTIMATE_PER_CLICK],
  ] as const)(
    "writes the worst case of rows for a click %s, as D1 counts them",
    async (_name, variant, perClick) => {
      const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
      const links: number[] = [];
      for (let i = 0; i < 10; i++) links.push(await seedLink(domainId, `l${i}`, "https://e.org/"));
      // The worst case: each click on another link, with its own value in every breakdown.
      await addClicks(
        links.map((linkId, i) => ({
          domainId,
          linkId,
          day: T - 1,
          referrerHost: `r${i}.example`,
          country: `C${i}`,
          device: `d${i}`,
          browser: `b${i}`,
          os: `o${i}`,
          hash: new Uint8Array(8).fill(i + 1),
          variant,
        })),
      );
      const [exact] = await env.DB.batch([exactRollupRows(env.DB, domainId, T - 1)]);
      const results = await env.DB.batch(rollupStatements(env.DB, domainId, T - 1));
      const written = results.reduce((n, r) => n + r.meta.rows_written, 0);
      // 1 link row, 5 breakdown rows, the link_totals row and its index row (Q52), and the
      // hash clear for each click, and 1 variant row for a click with a variant (Q110). Plus
      // the domain row and rollup_day.
      expect(ROLLUP_ROWS_PER_CLICK).toBe(9);
      expect(ROLLUP_ESTIMATE_PER_CLICK).toBe(10);
      expect(written).toBe(10 * perClick + ROLLUP_ROWS_PER_DAY);
      // The estimate of the job is the worst case with a variant.
      expect(written).toBeLessThanOrEqual(rollupEstimate(10));
      const count = (exact?.results[0] as { row_count: number } | undefined)?.row_count;
      expect(count).toBe(written - ROLLUP_ROWS_PER_DAY);
      expect(await sortClicksErrors()).toEqual([]);
    },
  );

  it("rolls up the variants of a day: one row for each rule and variant of a link, without bots (Phase 4)", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const a = await seedLink(domainId, "a", "https://e.org/a");
    const b = await seedLink(domainId, "b", "https://e.org/b");
    const seeds = (linkId: number, variant: string | null, n: number, isBot = false) =>
      Array.from({ length: n }, () => ({ domainId, linkId, day: T - 1, variant, isBot }));
    await addClicks([
      ...seeds(a, "s:a", 3),
      ...seeds(a, "s:b", 2),
      ...seeds(a, "r:de", 1),
      ...seeds(a, null, 4),
      // A bot click keeps its variant in the raw click, but no breakdown counts it.
      ...seeds(a, "s:a", 2, true),
      ...seeds(a, "s:c", 1, true),
      ...seeds(b, "s:a", 5),
    ]);
    const [exact] = await env.DB.batch([exactRollupRows(env.DB, domainId, T - 1)]);
    const results = await env.DB.batch(rollupStatements(env.DB, domainId, T - 1));
    const written = results.reduce((n, r) => n + r.meta.rows_written, 0);
    const count = (exact?.results[0] as { row_count: number } | undefined)?.row_count;
    expect(count).toBe(written - ROLLUP_ROWS_PER_DAY);
    const variants = await rows<{ link_id: number; value: string; clicks: number }>(
      `SELECT link_id, value, clicks FROM daily_dim_stats
       WHERE domain_id = ? AND dim = 'variant' ORDER BY link_id, value`,
      domainId,
    );
    expect(variants).toEqual([
      { link_id: a, value: "r:de", clicks: 1 },
      { link_id: a, value: "s:a", clicks: 3 },
      { link_id: a, value: "s:b", clicks: 2 },
      { link_id: b, value: "s:a", clicks: 5 },
    ]);
    // A second rollup of the same day changes nothing.
    const again = await env.DB.batch(rollupStatements(env.DB, domainId, T - 1));
    expect(again.reduce((n, r) => n + r.meta.rows_written, 0)).toBe(0);
    expect(await orphanRows()).toEqual([]);
  });

  it("keeps a day of variant clicks inside the budget: the estimate, then the exact count (Q110)", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const links: number[] = [];
    for (let i = 0; i < 10; i++) links.push(await seedLink(domainId, `l${i}`, "https://e.org/"));
    // Each click on another link with a variant: 10 rows each, 103 for the day.
    await addClicks(
      links.map((linkId, i) => ({
        domainId,
        linkId,
        day: T - 1,
        referrerHost: `r${i}.example`,
        hash: new Uint8Array(8).fill(i + 1),
        variant: "s:a",
      })),
    );
    // 100 rows after the reserve: the day does not fit, and waits.
    await runJob(T, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 100) });
    expect(await setting(domainId, "rollup_day")).toBeNull();
    expect((await cronStatus())?.steps.rollup).toBe("budget");
    expect((await writeUsage(T))?.cron_rows ?? 0).toBeLessThanOrEqual(100);
    expect(await rows("SELECT 1 FROM daily_dim_stats WHERE dim = 'variant'")).toEqual([]);
    // With room for the day and the job's own rows, it is rolled up with its variant rows.
    await runJob(T + 1, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 130) });
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect((await writeUsage(T + 1))?.cron_rows ?? 0).toBeLessThanOrEqual(130);
    expect(await rows("SELECT 1 FROM daily_dim_stats WHERE dim = 'variant'")).toHaveLength(10);
  });

  it("counts the variant rows of a day exactly when the estimate does not fit (Q110)", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    // 10 clicks on one link, two variants: the estimate is 103 rows, the day writes 23
    // (3 for the link, 5 breakdown rows, 2 variant rows, and 10 hash clears, plus 3).
    await addClicks(
      Array.from({ length: 10 }, (_, i) => ({
        domainId,
        linkId,
        day: T - 1,
        hash: new Uint8Array(8).fill(i + 1),
        variant: i % 2 === 0 ? "s:a" : "s:b",
      })),
    );
    const [exact] = await env.DB.batch([exactRollupRows(env.DB, domainId, T - 1)]);
    expect((exact?.results[0] as { row_count: number } | undefined)?.row_count).toBe(20);
    await runJob(T, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 60) });
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect((await cronStatus())?.steps.rollup).toBe("ok");
    expect((await writeUsage(T))?.cron_rows ?? 0).toBeLessThanOrEqual(60);
    expect(
      await rows("SELECT value, clicks FROM daily_dim_stats WHERE dim = 'variant' ORDER BY value"),
    ).toEqual([
      { value: "s:a", clicks: 5 },
      { value: "s:b", clicks: 5 },
    ]);
  });

  it("rolls up the domain that is the most days behind first", async () => {
    const a = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const b = await seedDomain({ hostname: "two.example.com" });
    const la = await seedLink(a, "one", "https://e.org/");
    const lb = await seedLink(b, "one", "https://e.org/");
    await addClicks([
      { domainId: a, linkId: la, day: T - 1, hash: null },
      { domainId: b, linkId: lb, day: T - 3, hash: null },
      { domainId: b, linkId: lb, day: T - 1, hash: null },
    ]);
    // Room for one domain-day (9 + 3 rows, after the job's own rows) and not for two.
    await runJob(T, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 18) });
    expect(await setting(a, "rollup_day")).toBeNull();
    expect(await setting(b, "rollup_day")).toBe(String(T - 3));
    expect((await cronStatus())?.lag_days).toBe(1);
  });

  it("rolls up 60 domains with one day each in one run, with fewer than 50 D1 calls", async () => {
    const domains: number[] = [];
    for (let i = 0; i < 60; i++) {
      const domainId = await seedDomain({ hostname: `d${i}.example.com`, is_primary: i ? 0 : 1 });
      const linkId = await seedLink(domainId, "one", "https://e.org/");
      await addClicks([{ domainId, linkId, day: T - 1 }]);
      domains.push(domainId);
    }
    const spy = spyDb();

    await runJob(T, {}, spy.db);

    const done = await rows<{ domain_id: number; value: string }>(
      "SELECT domain_id, value FROM settings WHERE key = 'rollup_day'",
    );
    expect(done).toHaveLength(60);
    expect(done.every((r) => r.value === String(T - 1))).toBe(true);
    expect(spy.calls).toBeLessThan(50);
    expect(spy.calls).toBeLessThanOrEqual(40);
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
  });

  it("stops at the call limit and goes on the next run", async () => {
    // 200 domain-days: more than the 140 of one run (28 batches of 5 days: the steps after the
    // rollup keep 9 of the 40 calls).
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    for (let d = T - 200; d < T; d++) await addManyClicks(domainId, linkId, d, 1);
    const spy = spyDb();

    await runJob(T, { D1_WRITE_BUDGET: "0", RAW_CLICK_RETENTION_DAYS: "3650" }, spy.db);

    expect(spy.calls).toBeLessThanOrEqual(40);
    const status = await cronStatus();
    expect(status?.steps.rollup).toBe("calls");
    const done = Number(await setting(domainId, "rollup_day"));
    expect(done).toBeGreaterThanOrEqual(T - 200 + 139);
    expect(status?.lag_days).toBe(T - (done + 1));

    await runJob(T, { D1_WRITE_BUDGET: "0", RAW_CLICK_RETENTION_DAYS: "3650" });
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect((await cronStatus())?.lag_days).toBe(0);
  });

  it("adds the rows that it wrote to cron_rows", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    await addManyClicks(domainId, linkId, T - 1, 30);
    let written = 0;
    const real = env.DB;
    const counting = new Proxy(real, {
      get(target, prop) {
        if (prop === "batch") {
          return async (s: D1PreparedStatement[]) => {
            const results = await target.batch(s);
            for (const r of results) written += r.meta.rows_written;
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await runJob(T, {}, counting);

    const cronRows = (await writeUsage(T))?.cron_rows ?? 0;
    // The last call counts its own statements as one row each.
    expect(cronRows).toBeGreaterThanOrEqual(written);
    expect(cronRows).toBeLessThanOrEqual(written + 3);
  });

  it("runs with the Workers Paid plan settings: large days and no budget", async () => {
    // The values of docs/setup.md, "Plan limits", for the Workers Paid plan.
    const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0", STORAGE_GUARD_MB: "8000" };
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const links: number[] = [];
    for (let i = 0; i < 20; i++) links.push(await seedLink(domainId, `l${i}`, "https://e.org/"));
    // 20,000 clicks yesterday and 20,000 on a day past the retention of 90 days, each with
    // its own hash. Today's usage already passes the budget of the Free plan.
    for (const linkId of links) {
      await addManyClicks(domainId, linkId, T - 91, 1_000);
      await addManyClicks(domainId, linkId, T - 1, 1_000);
    }
    await env.DB.prepare(
      "INSERT INTO write_usage (day, click_rows, import_rows, cron_rows) VALUES (?, 200000, 0, 0)",
    )
      .bind(T)
      .run();

    // With the defaults of the Free plan, nothing fits today.
    await runJob(T);
    expect(await setting(domainId, "rollup_day")).toBeNull();
    expect((await cronStatus())?.steps.rollup).toBe("budget");

    // With the Paid settings, one run rolls up both days, clears every hash, and prunes the
    // old day.
    await runJob(T, PAID);
    const status = await cronStatus();
    expect(status?.steps).toEqual(ALL_OK);
    expect(status?.lag_days).toBe(0);
    expect(await setting(domainId, "rollup_day")).toBe(String(T - 1));
    expect(
      await rows("SELECT day, clicks, uniques, bots FROM daily_domain_stats ORDER BY day"),
    ).toEqual([
      { day: T - 91, clicks: 20_000, uniques: 20_000, bots: 0 },
      { day: T - 1, clicks: 20_000, uniques: 20_000, bots: 0 },
    ]);
    expect(await rows("SELECT COUNT(*) AS n FROM clicks WHERE visitor_hash IS NOT NULL")).toEqual([
      { n: 0 },
    ]);
    expect(await rawDays(domainId)).toEqual([T - 1]);
    // The rows are still counted, so a later change back to the Free plan sees them.
    expect((await writeUsage(T))?.cron_rows).toBeGreaterThan(40_000);
    expect(await setting(0, "storage_warning")).toBeNull();
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
  });
});

describe("daily job: pruning and the storage guard", () => {
  let domainId: number;
  let linkId: number;

  beforeEach(async () => {
    await resetDb();
    domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    linkId = await seedLink(domainId, "one", "https://e.org/");
  });

  it("keeps day today - 90 and deletes day today - 91", async () => {
    await addClicks([
      { domainId, linkId, day: T - 92 },
      { domainId, linkId, day: T - 91 },
      { domainId, linkId, day: T - 90 },
      { domainId, linkId, day: T - 1 },
    ]);
    await runJob(T);
    expect(await rawDays(domainId)).toEqual([T - 90, T - 1]);
    // The totals stay.
    expect(await rows("SELECT day FROM daily_domain_stats ORDER BY day")).toEqual([
      { day: T - 92 },
      { day: T - 91 },
      { day: T - 90 },
      { day: T - 1 },
    ]);
  });

  it("never deletes a day that is not rolled up, also with the storage guard", async () => {
    await addClicks([
      { domainId, linkId, day: T - 100 },
      { domainId, linkId, day: T - 20 },
    ]);
    // Every rollup batch fails, and the size is above the guard.
    const spy = spyDb({
      size: 450 * 1_000_000,
      failLast: (sql) => sql.some((s) => s.includes("INTO daily_link_stats")),
    });
    await runJob(T, {}, spy.db);
    await runJob(T + 1, {}, spy.db);

    expect(await rawDays(domainId)).toEqual([T - 100, T - 20]);
    expect(await setting(domainId, "rollup_day")).toBeNull();
    const status = await cronStatus();
    expect(status?.steps.rollup).toBe("d1_error");
    expect(await setting(0, "storage_warning")).not.toBeNull();

    // A rollup_day before the raw days protects them too.
    await env.DB.prepare("INSERT INTO settings (domain_id, key, value) VALUES (?, 'rollup_day', ?)")
      .bind(domainId, String(T - 200))
      .run();
    await runJob(T + 2, {}, spy.db);
    expect(await rawDays(domainId)).toEqual([T - 100, T - 20]);
  });

  it("deletes old raw clicks first, then breakdown rows, and never totals", async () => {
    for (const d of [T - 20, T - 19, T - 5]) {
      await addClicks([{ domainId, linkId, day: d, referrerHost: "a.example" }]);
    }
    await runJob(T);
    const totals = {
      link: await rows("SELECT * FROM daily_link_stats ORDER BY day"),
      domain: await rows("SELECT * FROM daily_domain_stats ORDER BY day"),
      all: await rows("SELECT * FROM link_totals"),
    };
    const dimDays = async () =>
      (await rows<{ day: number }>("SELECT DISTINCT day FROM daily_dim_stats ORDER BY day")).map(
        (r) => r.day,
      );
    expect(await dimDays()).toEqual([T - 20, T - 19, T - 5]);
    const big = spyDb({ size: 450 * 1_000_000 });

    // Run 1: the oldest raw day goes.
    await runJob(T, {}, big.db);
    expect(await rawDays(domainId)).toEqual([T - 19, T - 5]);
    expect(await dimDays()).toEqual([T - 20, T - 19, T - 5]);
    const warning = JSON.parse((await setting(0, "storage_warning")) ?? "{}");
    expect(warning).toMatchObject({ size_bytes: 450 * 1_000_000, guard_mb: 400 });

    // Run 2: the next raw day.
    await runJob(T, {}, big.db);
    expect(await rawDays(domainId)).toEqual([T - 5]);

    // Run 3: raw clicks are down to the last 7 days, so the oldest breakdown day goes.
    await runJob(T, {}, big.db);
    expect(await rawDays(domainId)).toEqual([T - 5]);
    expect(await dimDays()).toEqual([T - 19, T - 5]);

    // Totals are never deleted.
    expect({
      link: await rows("SELECT * FROM daily_link_stats ORDER BY day"),
      domain: await rows("SELECT * FROM daily_domain_stats ORDER BY day"),
      all: await rows("SELECT * FROM link_totals"),
    }).toEqual(totals);
    expect((await cronStatus())?.steps.storage).toBe("ok");

    // Below the guard, the warning is removed.
    await runJob(T);
    expect(await setting(0, "storage_warning")).toBeNull();

    // STORAGE_GUARD_MB=0 turns the guard off.
    await runJob(T, { STORAGE_GUARD_MB: "0" }, big.db);
    expect(await dimDays()).toEqual([T - 19, T - 5]);
    expect(await setting(0, "storage_warning")).toBeNull();
  });
});

describe("daily job: salts, housekeeping, status, errors", () => {
  beforeEach(resetDb);

  it("deletes old salts, expired sign-in rows, and old usage rows", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const now = at(T);
    const user = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('o@example.com', 'u1', 'owner', 0) RETURNING id",
    ).first<{ id: number }>();
    const userId = user?.id ?? 0;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO salts (day, salt) VALUES (?, zeroblob(32))").bind(T - 1),
      env.DB.prepare("INSERT INTO salts (day, salt) VALUES (?, zeroblob(32))").bind(T),
      ...[
        ["old", now - 1],
        ["new", now + 60_000],
      ].flatMap(([id, expires]) => [
        env.DB.prepare(
          "INSERT INTO sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, 0, ?)",
        ).bind(`s-${id}`, userId, expires as number),
        env.DB.prepare(
          "INSERT INTO trusted_browsers (id_hash, user_id, created_at, expires_at) VALUES (?, ?, 0, ?)",
        ).bind(`t-${id}`, userId, expires as number),
        env.DB.prepare(
          "INSERT INTO auth_challenges (id_hash, kind, created_at, expires_at) VALUES (?, 'passkey_auth', 0, ?)",
        ).bind(`c-${id}`, expires as number),
      ]),
      env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 1)").bind(T - 36),
      env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 1)").bind(T - 35),
    ]);

    await runJob(T);

    expect(await rows("SELECT day FROM salts")).toEqual([{ day: T }]);
    expect(await rows("SELECT id_hash FROM sessions")).toEqual([{ id_hash: "s-new" }]);
    expect(await rows("SELECT id_hash FROM trusted_browsers")).toEqual([{ id_hash: "t-new" }]);
    expect(await rows("SELECT id_hash FROM auth_challenges")).toEqual([{ id_hash: "c-new" }]);
    expect(
      (await rows<{ day: number }>("SELECT day FROM write_usage ORDER BY day")).map((r) => r.day),
    ).toEqual([T - 35, T]);
    expect(domainId).toBeGreaterThan(0);
  });

  it("gives a link_totals row to a new link that has none, on its own domain, within the budget (K1)", async () => {
    const d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const d2 = await seedDomain({ hostname: "two.example.com" });
    // Links as the Worker of the older release makes them: with no link_totals row.
    const bare = async (domainId: number, slug: string, createdAt: number, offset = 0) => {
      const row = await env.DB.prepare(
        `INSERT INTO links (domain_id, slug, destination, status_code, query_mode, source,
           imported_click_offset, created_at, updated_at)
         VALUES (?, ?, 'https://e.org/', 301, 'pass', 'api', ?, ?, ?) RETURNING id`,
      )
        .bind(domainId, slug, offset, createdAt, createdAt)
        .first<{ id: number }>();
      return row?.id as number;
    };
    const fresh = await bare(d1, "fresh", at(T) - 3_600_000, 7);
    const other = await bare(d2, "other", at(T) - 2 * DAY_MS);
    const old = await bare(d1, "old", at(T) - 4 * DAY_MS);
    // A link with its row keeps its numbers.
    const kept = await seedLink(d1, "kept", "https://e.org/");
    await env.DB.batch([setLinkTotals(d1, kept, { clicks: 5 })]);
    const before = await rows("SELECT * FROM link_totals WHERE link_id = ?", kept);

    // With no room in the budget, nothing is added.
    // The rows of the API writers (Q79) count as much as the import's.
    await env.DB.prepare(
      "INSERT INTO write_usage (day, import_rows, api_rows) VALUES (?, 300, 300)",
    )
      .bind(T)
      .run();
    await runJob(T, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 500) });
    expect(
      await rows("SELECT link_id FROM link_totals WHERE link_id IN (?, ?)", fresh, other),
    ).toEqual([]);
    await env.DB.prepare("DELETE FROM write_usage").run();

    await runJob(T);
    expect(
      await rows(
        "SELECT domain_id, link_id, clicks, sort_clicks FROM link_totals WHERE link_id <> ? ORDER BY link_id",
        kept,
      ),
    ).toEqual([
      { domain_id: d1, link_id: fresh, clicks: 0, sort_clicks: 7 },
      { domain_id: d2, link_id: other, clicks: 0, sort_clicks: 0 },
    ]);
    expect(await rows("SELECT * FROM link_totals WHERE link_id = ?", kept)).toEqual(before);
    // Older than 3 days: not read.
    expect(await rows("SELECT link_id FROM link_totals WHERE link_id = ?", old)).toEqual([]);
    expect(await sortClicksErrors()).toHaveLength(1);
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
    // The rows are counted, and a second run writes nothing more for them.
    const totals = await rows("SELECT * FROM link_totals ORDER BY domain_id, link_id");
    await runJob(T);
    expect(await rows("SELECT * FROM link_totals ORDER BY domain_id, link_id")).toEqual(totals);
  });

  it("deletes invites 30 days after they expired, open or not, and keeps the audit events", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const now = at(T);
    const DAY = 86_400_000;
    const invites: [string, number, string | null][] = [
      ["gone-open", now - 30 * DAY, null],
      ["gone-accepted", now - 31 * DAY, "accepted_at"],
      ["kept-expired", now - 30 * DAY + 60_000, null],
      ["kept-open", now + 6 * DAY, null],
    ];
    await env.DB.batch([
      ...invites.flatMap(([name, expires, mark], i) => [
        env.DB.prepare(
          `INSERT INTO invites (id, token_hash, email, webauthn_user_id, created_at, expires_at,
             accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          i + 1,
          `hash-${name}`,
          `${name}@example.com`,
          `handle-${name}`,
          expires - 7 * DAY,
          expires,
          mark ? expires - DAY : null,
        ),
        env.DB.prepare(
          "INSERT INTO invite_domains (invite_id, domain_id, role) VALUES (?, ?, 'viewer')",
        ).bind(i + 1, domainId),
      ]),
      env.DB.prepare(
        "INSERT INTO auth_events (type, created_at, target) VALUES ('invite_created', 0, 'gone-open@example.com')",
      ),
    ]);

    await runJob(T);

    expect(await rows("SELECT email FROM invites ORDER BY id")).toEqual([
      { email: "kept-expired@example.com" },
      { email: "kept-open@example.com" },
    ]);
    expect(await rows("SELECT invite_id FROM invite_domains ORDER BY invite_id")).toEqual([
      { invite_id: 3 },
      { invite_id: 4 },
    ]);
    expect(await rows("SELECT target FROM auth_events")).toEqual([
      { target: "gone-open@example.com" },
    ]);
    expect((await cronStatus())?.steps.housekeeping).toBe("ok");
  });

  it("stores d1_error and no message when the rollup fails, and still runs the housekeeping", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    await addClicks([{ domainId, linkId, day: T - 1 }]);
    await env.DB.prepare(
      "INSERT INTO auth_challenges (id_hash, kind, created_at, expires_at) VALUES ('c-old', 'passkey_auth', 0, 1)",
    ).run();
    const secret = "D1_ERROR: some text with data 203.0.113.7";
    const spy = spyDb({
      throwOn: (sql) =>
        sql.some((s) => s.includes("WITH RECURSIVE pending")) ? new Error(secret) : null,
    });

    await runJob(T, {}, spy.db);

    const raw = (await setting(0, "cron_status")) ?? "";
    expect(raw).not.toContain("203.0.113.7");
    expect(raw).not.toContain("D1_ERROR");
    const status = JSON.parse(raw) as StatusValue;
    expect(Object.keys(status).sort()).toEqual([
      "ended_at",
      "lag_days",
      "last_ok_at",
      "started_at",
      "steps",
      "thresholds_capped",
      "webhooks_due",
      "webhooks_failed",
    ]);
    expect(status.steps).toEqual({ ...ALL_OK, rollup: "d1_error" });
    expect(status.lag_days).toBe(1);
    expect(await rows("SELECT id_hash FROM auth_challenges")).toEqual([]);
  });

  it("starts the run at the scheduled time, also when the real clock moves between reads", async () => {
    // The real clock moves 1 ms at each read. The first reading of the run's clock is still
    // the scheduled time, and later readings move on from there.
    let real = 1_000_000;
    const clock = runClock(at(T), () => real++);
    expect([clock(), clock(), clock()]).toEqual([at(T), at(T) + 1, at(T) + 2]);
    // A real clock that goes back never moves the run's clock before its start.
    const back = runClock(at(T), () => (real -= 5));
    expect([back(), back()]).toEqual([at(T), at(T)]);

    const now = vi.spyOn(Date, "now");
    let ms = Date.UTC(2026, 11, 1, 9, 0, 0);
    now.mockImplementation(() => ms++);
    try {
      await runJob(T);
    } finally {
      now.mockRestore();
    }
    const status = await cronStatus();
    expect(status?.started_at).toBe(at(T));
    expect(status?.ended_at).toBeGreaterThan(at(T));
  });

  it("shows a run that dies: the start time is newer than the end time", async () => {
    await runJob(T);
    const first = await cronStatus();
    expect(first?.last_ok_at).toBe(first?.ended_at);

    // Every call after the start fails.
    let calls = 0;
    const spy = spyDb({ throwOn: () => (calls++ > 0 ? new Error("down") : null) });
    await runJob(T + 1, {}, spy.db);

    const status = await cronStatus();
    expect(status?.started_at).toBe(at(T + 1));
    expect(status?.ended_at).toBe(first?.ended_at);
    expect(status?.last_ok_at).toBe(first?.last_ok_at);
  });

  it("filters every statement on a domain table by domain_id", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const linkId = await seedLink(domainId, "one", "https://e.org/");
    for (const d of [T - 100, T - 20, T - 1]) await addClicks([{ domainId, linkId, day: d }]);
    await runJob(T);
    await addClicks(Array.from({ length: 20 }, () => ({ domainId, linkId, day: T })));
    const spy = spyDb({ size: 450 * 1_000_000 });

    // Run 1: the worst case of day T does not fit, so the job counts its rows. The storage
    // guard deletes raw day T - 20.
    await runJob(T + 1, { D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 60) }, spy.db);
    expect(await setting(domainId, "rollup_day")).toBe(String(T));
    // Run 2: raw clicks are down to 7 days, so the guard deletes breakdown rows.
    await runJob(T + 1, {}, spy.db);

    const all = spy.sql.join("\n");
    for (const part of [
      "WITH RECURSIVE pending",
      "INSERT INTO daily_link_stats",
      "INSERT INTO daily_dim_stats",
      "INSERT INTO daily_domain_stats",
      "INSERT INTO link_totals",
      "UPDATE clicks SET visitor_hash = NULL",
      "AS row_count",
      "JOIN daily_domain_stats s",
      "AS raw_clicks",
      "DELETE FROM clicks",
      "AS dim_rows",
      "DELETE FROM daily_dim_stats",
      "'cron_status'",
      "'storage_warning'",
      "DELETE FROM salts",
      "DELETE FROM sessions",
      "cron_rows",
    ]) {
      expect(all).toContain(part);
    }
    for (const sql of spy.sql) {
      const tables = [...sql.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+([a-z_]+)/gi)].map((m) =>
        (m[1] ?? "").toLowerCase(),
      );
      if (tables.some((t) => (DOMAIN_TABLES as readonly string[]).includes(t))) {
        expect(sql).toMatch(/\bdomain_id\b/);
      }
    }
  });
});

describe("daily job: webhooks", () => {
  const MINUTE = 60_000;
  let domainId: number;
  let linkId: number;
  let fake: ReturnType<typeof receiver>;

  beforeEach(async () => {
    await resetDb();
    domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    linkId = await seedLink(domainId, "one", "https://e.org/");
    fake = receiver();
    vi.spyOn(webhookRuntime, "fetch").mockImplementation((url, init) => fake.fetch(url, init));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A webhook for click thresholds only. */
  const thresholdHook = (d = domainId, url = "https://hooks.example.org/in") =>
    makeWebhook(d, { url, events: ["link.click_threshold"] });

  /** Sets the all-time clicks of a link before the day (`sort_clicks`). */
  const startAt = (d: number, l: number, clicks: number) =>
    env.DB.batch([setLinkTotals(d, l, { clicks })]);

  const thresholdRows = () =>
    rows<{ webhook_id: number; id: number; subject: string; status: string }>(
      `SELECT webhook_id, id, subject, status FROM webhook_deliveries
       WHERE event_type = 'link.click_threshold' ORDER BY webhook_id, id`,
    );

  /** A delivery row of `links.created` with no links, written as the outbox writes it. */
  async function addDelivery(
    d: number,
    webhookId: number,
    id: number,
    o: {
      next: number;
      created?: number;
      attempts?: number;
      first?: number | null;
      finished?: number | null;
    },
  ): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject, status,
         attempts, next_attempt_at, created_at, first_attempt_at, finished_at)
       VALUES (?, ?, ?, 'links.created', '{"ids":[]}', ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        d,
        webhookId,
        id,
        o.finished == null ? "pending" : "delivered",
        o.attempts ?? 0,
        o.next,
        o.created ?? o.next,
        o.first ?? null,
        o.finished ?? null,
      )
      .run();
  }

  const sentIds = () => fake.sent.map((s) => Number(s.headers["webhook-id"]?.slice(4)));

  it("makes one click_threshold event for each webhook with the event when a link passes 100, and sends it in the same run", async () => {
    const one = await thresholdHook();
    const two = await thresholdHook(domainId, "https://two.example.org/in");
    // A webhook without the event gets nothing.
    await makeWebhook(domainId, { url: "https://other.example.org/", events: ["links.created"] });
    await startAt(domainId, linkId, 95);
    await addManyClicks(domainId, linkId, T - 1, 10);

    await runJob(T);

    const made = await thresholdRows();
    expect(made.map((r) => [r.webhook_id, r.id, r.status])).toEqual(
      [one.id, two.id]
        .sort((x, y) => x - y)
        .map((w) => [w, thresholdDeliveryId(linkId, 0), "delivered"]),
    );
    for (const r of made) {
      expect(JSON.parse(r.subject)).toEqual({
        link_id: linkId,
        threshold: 100,
        clicks: 105,
        day: T - 1,
      });
    }
    expect(fake.sent).toHaveLength(2);
    const body = JSON.parse(fake.sent[0]?.body ?? "{}");
    expect(body).toEqual({
      type: "link.click_threshold",
      timestamp: new Date(at(T)).toISOString(),
      domain: "links.example.com",
      data: {
        link: { id: linkId, slug: "one", short_url: "https://links.example.com/one" },
        threshold: 100,
        clicks: 105,
        day: "2025-11-30",
      },
    });
    // The signature has the real time, not the scheduled time of the run.
    const signed = Number(fake.sent[0]?.headers["webhook-timestamp"]);
    expect(Math.abs(signed - Date.now() / 1000)).toBeLessThan(120);
    expect((await cronStatus())?.steps).toEqual(ALL_OK);

    // A second run of the day, and the next day, make no second row.
    await runJob(T);
    await runJob(T + 1);
    expect(await thresholdRows()).toHaveLength(2);
    expect(fake.sent).toHaveLength(2);
  });

  it("makes events for 100 and 1,000 when a link goes from 90 to 1,200, and none for bots or imported clicks", async () => {
    await thresholdHook();
    const big = linkId;
    const bots = await seedLink(domainId, "bots", "https://e.org/");
    const imported = await seedLink(domainId, "imported", "https://e.org/");
    const offset = await seedLink(domainId, "offset", "https://e.org/");
    await startAt(domainId, big, 90);
    await addManyClicks(domainId, big, T - 1, 1_110);
    // 95 + 4 clicks and 10 bot clicks: 99, no event.
    await startAt(domainId, bots, 95);
    await addClicks([
      ...Array.from({ length: 4 }, () => ({ domainId, linkId: bots, day: T - 1 })),
      ...Array.from({ length: 10 }, () => ({ domainId, linkId: bots, day: T - 1, isBot: true })),
    ]);
    // Imported clicks alone make no event, also above a threshold.
    await env.DB.batch([setLinkTotals(domainId, imported, { imported: 150 })]);
    // The YOURLS offset (50) and imported clicks (45) count: 95 + 10 = 105.
    await env.DB.prepare("UPDATE links SET imported_click_offset = 50 WHERE id = ?")
      .bind(offset)
      .run();
    await env.DB.batch([setLinkTotals(domainId, offset, { imported: 45 })]);
    await addManyClicks(domainId, offset, T - 1, 10);

    await runJob(T);

    const made = (await thresholdRows()).map((r) => JSON.parse(r.subject));
    expect(made).toEqual(
      expect.arrayContaining([
        { link_id: big, threshold: 100, clicks: 1_200, day: T - 1 },
        { link_id: big, threshold: 1_000, clicks: 1_200, day: T - 1 },
        { link_id: offset, threshold: 100, clicks: 105, day: T - 1 },
      ]),
    );
    expect(made).toHaveLength(3);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("gives no event to a deleted link", async () => {
    await thresholdHook();
    await startAt(domainId, linkId, 99);
    await addManyClicks(domainId, linkId, T - 1, 1);
    await env.DB.prepare("UPDATE links SET deleted_at = 1 WHERE id = ?").bind(linkId).run();
    await runJob(T);
    expect(await thresholdRows()).toEqual([]);
  });

  it("runs the old batch for a domain without a threshold webhook", async () => {
    const other = await seedDomain({ hostname: "two.example.com" });
    const otherLink = await seedLink(other, "one", "https://e.org/");
    await thresholdHook(other);
    // This domain has a webhook, but not for click thresholds.
    await makeWebhook(domainId, { events: ["links.created"] });
    for (const [d, l] of [
      [domainId, linkId],
      [other, otherLink],
    ] as const) {
      await startAt(d, l, 99);
      await addManyClicks(d, l, T - 1, 1);
    }
    const spy = spyDb();

    await runJob(T, {}, spy.db);

    const rollup = spy.batches.find((b) =>
      b.some((s) => s.includes("INSERT INTO daily_link_stats")),
    );
    if (!rollup) throw new Error("no rollup batch");
    // One domain-day without the threshold statement, one with it.
    const plain = rollupStatements(env.DB, domainId, T - 1).length;
    const starts = rollup.flatMap((s, i) =>
      s.includes("INSERT INTO daily_link_stats") ? [i] : [],
    );
    const days = starts.map((start, k) => rollup.slice(start, starts[k + 1] ?? start + plain + 1));
    const withEvent = days.filter((d) => d.some((s) => s.includes("'link.click_threshold'")));
    expect(withEvent).toHaveLength(1);
    expect(days.filter((d) => d !== withEvent[0]).map((d) => d.slice(0, plain).length)).toEqual([
      plain,
    ]);
    expect(
      days.find((d) => d !== withEvent[0])?.some((s) => s.includes("link.click_threshold")),
    ).toBe(false);
    expect((await thresholdRows()).map((r) => JSON.parse(r.subject).link_id)).toEqual([otherLink]);
  });

  it("reads the clicks of the day from daily_link_stats, not again from the raw clicks", async () => {
    await thresholdHook();
    await startAt(domainId, linkId, 95);
    await addManyClicks(domainId, linkId, T - 1, 10);
    // After daily_link_stats and link_totals are written, 9 of the 10 raw clicks become bots.
    // From the raw clicks, the day would have 1 click, and 105 - 1 does not pass 100.
    const spy = spyDb({
      inject: (sql) => {
        const i = sql.findIndex((s) => s.includes("INSERT INTO link_totals"));
        return i < 0 || !sql.some((s) => s.includes("'link.click_threshold'"))
          ? null
          : {
              after: i,
              sql: `UPDATE clicks SET is_bot = 1 WHERE domain_id = ${domainId} AND day = ${T - 1}
                    AND id IN (SELECT id FROM clicks WHERE domain_id = ${domainId} AND day = ${T - 1} LIMIT 9)`,
            };
      },
    });

    await runJob(T, {}, spy.db);

    expect((await thresholdRows()).map((r) => JSON.parse(r.subject))).toEqual([
      { link_id: linkId, threshold: 100, clicks: 105, day: T - 1 },
    ]);
    expect(await rows("SELECT SUM(is_bot) AS bots FROM clicks")).toEqual([{ bots: 9 }]);
  });

  it("writes at most 100 threshold rows for a domain-day and counts the cut in thresholds_capped", async () => {
    for (let i = 0; i < 3; i++) await thresholdHook(domainId, `https://h${i}.example.org/`);
    for (let i = 0; i < 50; i++) {
      const l = await seedLink(domainId, `l${i}`, "https://e.org/");
      await startAt(domainId, l, 99);
      await addManyClicks(domainId, l, T - 1, 1);
    }
    const spy = spyDb();

    // 150 rows would be made. No budget, so the 100 rows are all sent in this run.
    await runJob(T, { D1_WRITE_BUDGET: "0" }, spy.db);

    expect(await thresholdRows()).toHaveLength(100);
    const status = await cronStatus();
    expect(status?.thresholds_capped).toBe(1);
    expect(status?.steps).toEqual(ALL_OK);
    expect(fake.sent).toHaveLength(100);
    expect(spy.calls).toBeLessThanOrEqual(40);

    // A domain-day under the cap counts nothing.
    await runJob(T + 1);
    expect((await cronStatus())?.thresholds_capped).toBe(0);
  });

  it("does not count a domain-day with exactly 100 threshold rows as cut (W9)", async () => {
    for (let i = 0; i < 2; i++) await thresholdHook(domainId, `https://h${i}.example.org/`);
    for (let i = 0; i < 50; i++) {
      const l = await seedLink(domainId, `l${i}`, "https://e.org/");
      await startAt(domainId, l, 99);
      await addManyClicks(domainId, l, T - 1, 1);
    }
    await runJob(T, { D1_WRITE_BUDGET: "0" });
    // 50 links and 2 webhooks: exactly 100 rows, and no event is left without a row.
    expect(await thresholdRows()).toHaveLength(100);
    expect((await cronStatus())?.thresholds_capped).toBe(0);

    // One more link on the next day, with 3 webhooks: 51 * 3 = 153 events, 100 rows: cut.
    await thresholdHook(domainId, "https://h2.example.org/");
    await env.DB.prepare("DELETE FROM webhook_deliveries").run();
    for (let i = 0; i < 51; i++) {
      const l = await seedLink(domainId, `m${i}`, "https://e.org/");
      await startAt(domainId, l, 99);
      await addManyClicks(domainId, l, T, 1);
    }
    await runJob(T + 1, { D1_WRITE_BUDGET: "0" });
    expect(await thresholdRows()).toHaveLength(100);
    expect((await cronStatus())?.thresholds_capped).toBe(1);
  });

  it("sends at most 10 rows to one webhook in a round (W2)", async () => {
    expect(JOB_SENDS_PER_WEBHOOK).toBe(10);
    const hook = await makeWebhook(domainId);
    for (let i = 0; i < 15; i++) {
      await addDelivery(domainId, hook.id, 2_000 + i, { next: at(T) - (20 - i) * MINUTE });
    }
    const spy = spyDb();
    await runJob(T, { D1_WRITE_BUDGET: "0" }, spy.db);
    expect(fake.sent).toHaveLength(15);
    const claims = spy.batches.filter((b) =>
      b.some((s) => s.includes("UPDATE webhook_deliveries\n     SET attempts")),
    );
    // 10 in the first round, 5 in the second.
    expect(claims).toHaveLength(2);
    expect((await cronStatus())?.steps.webhooks).toBe("ok");
  });

  it("ends the open rows of a webhook that is off, within the budget, and counts them in cron_rows (W8)", async () => {
    const off = await makeWebhook(domainId, { url: "https://off.example.org/" });
    const on = await makeWebhook(domainId, { url: "https://on.example.org/" });
    for (let i = 0; i < 6; i++) {
      await addDelivery(domainId, off.id, 3_000 + i, { next: at(T) - MINUTE });
    }
    await addDelivery(domainId, on.id, 3_100, { next: at(T) - MINUTE });
    await env.DB.prepare("UPDATE webhooks SET active = 0, disabled_reason = 'owner' WHERE id = ?")
      .bind(off.id)
      .run();

    await runJob(T);

    const ended = await rows<{
      id: number;
      status: string;
      last_code: string;
      finished_at: number;
    }>(
      "SELECT id, status, last_code, finished_at FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id",
      off.id,
    );
    expect(ended.map((r) => [r.status, r.last_code])).toEqual(
      Array.from({ length: 6 }, () => ["failed", "webhook_off"]),
    );
    expect(ended.every((r) => r.finished_at === at(T))).toBe(true);
    // The webhook that is on got its row, and nothing was sent to the one that is off.
    expect(fake.sent.map((s) => new URL(s.url).host)).toEqual(["on.example.org"]);
    const status = await cronStatus();
    expect(status?.steps).toEqual(ALL_OK);
    expect(status?.webhooks_due).toBe(0);
    // Rows that end because their webhook is off are not failed sends.
    expect(status?.webhooks_failed).toBe(0);

    // With no room in the budget, nothing is ended.
    await env.DB.prepare(
      "UPDATE webhook_deliveries SET status = 'pending', finished_at = NULL, last_code = NULL WHERE webhook_id = ?",
    )
      .bind(off.id)
      .run();
    await env.DB.prepare("UPDATE write_usage SET cron_rows = 1000000 WHERE day = ?")
      .bind(T + 1)
      .run();
    await env.DB.prepare(
      "INSERT INTO write_usage (day, cron_rows) VALUES (?, 1000000) ON CONFLICT (day) DO UPDATE SET cron_rows = 1000000",
    )
      .bind(T + 1)
      .run();
    await runJob(T + 1);
    expect(
      await rows("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE finished_at IS NULL"),
    ).toEqual([{ n: 6 }]);
  });

  it("sends the 4 oldest due rows over all domains in one round on the Free plan values, and 60 in two rounds of 40 without a budget", async () => {
    expect(JOB_WEBHOOK_SENDS_FREE).toBe(4);
    expect(JOB_WEBHOOK_SENDS).toBe(40);
    const domains = [domainId];
    for (const h of ["two.example.com", "three.example.com"]) {
      domains.push(await seedDomain({ hostname: h }));
    }
    const hooks: number[] = [];
    for (const d of domains) hooks.push((await makeWebhook(d)).id);
    const addRows = async () => {
      await env.DB.prepare("DELETE FROM webhook_deliveries").run();
      // 60 due rows, 20 on each domain. The oldest are spread over the domains.
      for (let i = 0; i < 60; i++) {
        const k = i % 3;
        await addDelivery(domains[k] as number, hooks[k] as number, 1_000 + i, {
          next: at(T) - (60 - i) * MINUTE,
        });
      }
    };
    await addRows();

    await runJob(T);

    expect(sentIds().sort((x, y) => x - y)).toEqual(
      Array.from({ length: JOB_WEBHOOK_SENDS_FREE }, (_, i) => 1_000 + i),
    );
    let status = await cronStatus();
    expect(status?.steps.webhooks).toBe("late");
    expect(status?.webhooks_due).toBe(60 - JOB_WEBHOOK_SENDS_FREE);
    expect(status?.webhooks_failed).toBe(0);
    // The rows of the job count in cron_rows, not in api_rows.
    expect(await rows("SELECT api_rows FROM write_usage WHERE day = ?", T)).toEqual([
      { api_rows: 0 },
    ]);

    fake.sent.length = 0;
    await addRows();
    const spy = spyDb();
    await runJob(T, { D1_WRITE_BUDGET: "0" }, spy.db);
    expect(fake.sent).toHaveLength(60);
    status = await cronStatus();
    expect(status?.steps.webhooks).toBe("ok");
    expect(status?.webhooks_due).toBe(0);
    const claims = spy.batches.filter((b) =>
      b.some((s) => s.includes("UPDATE webhook_deliveries\n     SET attempts")),
    );
    expect(claims).toHaveLength(2);
  });

  it("sends nothing and stores budget when the budget has no room, and sends what fits", async () => {
    const hook = await makeWebhook(domainId);
    for (let i = 0; i < 60; i++) {
      await addDelivery(domainId, hook.id, 1_000 + i, { next: at(T) - (60 - i) * MINUTE });
    }
    // No room: today's rows already use the budget.
    await env.DB.prepare("INSERT INTO write_usage (day, cron_rows) VALUES (?, 90000)")
      .bind(T)
      .run();
    await runJob(T);
    expect(fake.sent).toEqual([]);
    let status = await cronStatus();
    expect(status?.steps.webhooks).toBe("budget");
    expect(status?.webhooks_due).toBe(60);
    expect(await rows("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE attempts > 0")).toEqual([
      { n: 0 },
    ]);

    // Room for 3 sends (a round has 4 on the Free plan values) after the room for today's
    // clicks and the few rows of the job's status: what fits is sent. The password checks of
    // the day used their share (review S1), so the job keeps no room for them.
    const budget = 20_000;
    const clickRoom = Math.floor((budget - ADMIN_RESERVE_ROWS) / 11);
    const tries = attemptRowsPerDay({ d1WriteBudget: budget });
    await env.DB.prepare(
      `UPDATE write_usage SET cron_rows = ?, click_rows = ?, api_rows = ?, attempt_rows = ?
       WHERE day = ?`,
    )
      .bind(budget - ADMIN_RESERVE_ROWS - clickRoom - 22 - tries, clickRoom, tries, tries, T)
      .run();
    await runJob(T, { D1_WRITE_BUDGET: String(budget), MAX_CLICKS_PER_DAY: "0" });
    expect(fake.sent).toHaveLength(3);
    status = await cronStatus();
    expect(status?.steps.webhooks).toBe("budget");
    expect(status?.webhooks_due).toBe(60 - fake.sent.length);
    const usage = await writeUsage(T);
    expect(
      (usage?.cron_rows ?? 0) +
        (usage?.click_rows ?? 0) +
        (usage?.api_rows ?? 0) +
        ADMIN_RESERVE_ROWS,
    ).toBeLessThanOrEqual(budget);
  });

  it("starts no round after the first minutes of a run", async () => {
    const hook = await makeWebhook(domainId);
    await addDelivery(domainId, hook.id, 7, { next: at(T) - MINUTE });
    let first = true;
    // The run's clock reads 9 minutes after its start from the second reading on.
    await runDailyJob(env as AppEnv, () => {
      const t = first ? at(T) : at(T) + 9 * MINUTE;
      first = false;
      return t;
    });
    expect(fake.sent).toEqual([]);
    expect((await cronStatus())?.steps.webhooks).toBe("late");
    expect((await cronStatus())?.webhooks_due).toBe(1);
  });

  it("never expires a row that was never sent, and expires a row whose first attempt is more than 3 days old", async () => {
    const hook = await makeWebhook(domainId);
    // Never sent, made 10 days ago, due later today.
    await addDelivery(domainId, hook.id, 1, {
      next: at(T) + 60 * MINUTE,
      created: at(T) - 10 * DAY_MS,
    });
    // First attempt more than 3 days ago: expired.
    await addDelivery(domainId, hook.id, 2, {
      next: at(T) - MINUTE,
      attempts: 4,
      first: at(T) - 3 * DAY_MS - 1,
    });
    // First attempt exactly 3 days ago: sent one more time.
    await addDelivery(domainId, hook.id, 3, {
      next: at(T) - MINUTE,
      attempts: 3,
      first: at(T) - 3 * DAY_MS,
    });
    fake = receiver(() => new Response("", { status: 500 }));

    await runJob(T);

    expect(
      await rows("SELECT id, status, attempts, last_code FROM webhook_deliveries ORDER BY id"),
    ).toEqual([
      { id: 1, status: "pending", attempts: 0, last_code: null },
      { id: 2, status: "failed", attempts: 4, last_code: "expired" },
      { id: 3, status: "pending", attempts: 4, last_code: "500" },
    ]);
    expect(sentIds()).toEqual([3]);
    const status = await cronStatus();
    expect(status?.webhooks_failed).toBe(1);
    expect(status?.webhooks_due).toBe(0);
    expect(status?.steps.webhooks).toBe("ok");
  });

  it("gives an event 4 attempts on 4 days in a row from the daily job alone, then expires it", async () => {
    const hook = await makeWebhook(domainId);
    await addDelivery(domainId, hook.id, 9, { next: at(T) - 60 * MINUTE });
    fake = receiver(() => new Response("", { status: 503 }));

    for (let d = 0; d < 4; d++) {
      await runJob(T + d);
      expect(fake.sent, `day ${d}`).toHaveLength(d + 1);
    }
    expect(await rows("SELECT attempts, status FROM webhook_deliveries")).toEqual([
      { attempts: 4, status: "pending" },
    ]);
    await runJob(T + 4);
    expect(fake.sent).toHaveLength(4);
    expect(await rows("SELECT status, last_code FROM webhook_deliveries")).toEqual([
      { status: "failed", last_code: "expired" },
    ]);
    expect((await cronStatus())?.webhooks_failed).toBe(1);
  });

  it("counts a sixth failed attempt in webhooks_failed", async () => {
    const hook = await makeWebhook(domainId);
    await addDelivery(domainId, hook.id, 5, {
      next: at(T) - MINUTE,
      attempts: 5,
      first: at(T) - DAY_MS,
    });
    fake = receiver(() => new Response("", { status: 500 }));
    await runJob(T);
    expect(await rows("SELECT status, attempts FROM webhook_deliveries")).toEqual([
      { status: "failed", attempts: 6 },
    ]);
    expect((await cronStatus())?.webhooks_failed).toBe(1);
  });

  it("deletes deliveries 7 days after they finished, and keeps open ones", async () => {
    const hook = await makeWebhook(domainId);
    const now = at(T);
    await addDelivery(domainId, hook.id, 1, { next: 0, finished: now - 7 * DAY_MS - 60 * MINUTE });
    await addDelivery(domainId, hook.id, 2, { next: 0, finished: now - 7 * DAY_MS + 60 * MINUTE });
    await addDelivery(domainId, hook.id, 3, { next: now + DAY_MS, created: now - 30 * DAY_MS });

    await runJob(T);

    expect(await rows("SELECT id FROM webhook_deliveries ORDER BY id")).toEqual([
      { id: 2 },
      { id: 3 },
    ]);
    // With no room in the budget, nothing is deleted.
    await env.DB.prepare(
      "UPDATE webhook_deliveries SET finished_at = ?, status = 'delivered' WHERE id = 2",
    )
      .bind(now - 30 * DAY_MS)
      .run();
    await env.DB.prepare(
      `INSERT INTO write_usage (day, cron_rows) VALUES (?, 90000)
       ON CONFLICT (day) DO UPDATE SET cron_rows = 90000`,
    )
      .bind(T)
      .run();
    await runJob(T);
    expect(await rows("SELECT id FROM webhook_deliveries ORDER BY id")).toEqual([
      { id: 2 },
      { id: 3 },
    ]);
  });

  it("stays under 40 D1 calls with 60 domains that each have a threshold event", async () => {
    await resetDb();
    for (let i = 0; i < 60; i++) {
      const d = await seedDomain({ hostname: `d${i}.example.com`, is_primary: i ? 0 : 1 });
      const l = await seedLink(d, "one", "https://e.org/");
      await thresholdHook(d);
      await startAt(d, l, 99);
      await addClicks([{ domainId: d, linkId: l, day: T - 1 }]);
    }
    const spy = spyDb();

    await runJob(T, {}, spy.db);

    expect(spy.calls).toBeLessThanOrEqual(40);
    expect(await thresholdRows()).toHaveLength(60);
    expect(fake.sent).toHaveLength(JOB_WEBHOOK_SENDS_FREE);
    const status = await cronStatus();
    expect(status?.steps).toEqual({ ...ALL_OK, webhooks: "late" });
    expect(status?.webhooks_due).toBe(60 - JOB_WEBHOOK_SENDS_FREE);
    expect(status?.lag_days).toBe(0);
  });

  it("filters every webhook statement of the job by domain_id", async () => {
    const hook = await thresholdHook();
    await startAt(domainId, linkId, 99);
    await addManyClicks(domainId, linkId, T - 1, 1);
    await addDelivery(domainId, hook.id, 2, {
      next: at(T) - MINUTE,
      attempts: 4,
      first: at(T) - 4 * DAY_MS,
    });
    await addDelivery(domainId, hook.id, 3, { next: 0, finished: at(T) - 8 * DAY_MS });
    const spy = spyDb();
    await runJob(T, {}, spy.db);
    const all = spy.sql.join("\n");
    for (const part of [
      "'link.click_threshold'",
      "SET attempts = attempts + 1",
      "last_code = 'expired'",
      "AS due",
      "DELETE FROM webhook_deliveries",
      "'webhooks_due'",
    ]) {
      expect(all).toContain(part);
    }
    for (const sql of spy.sql) {
      if (/\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:webhooks|webhook_deliveries)\b/i.test(sql)) {
        expect(sql).toMatch(/\bdomain_id\b/);
      }
    }
  });
});

describe("daily job: ended app grants (Phase 6, Task 14)", () => {
  let ownerId: number;
  let clientId: number;
  /** The line of a run on day `T`: a grant that ended before it is deleted. */
  const line = at(T) - DAY_MS;

  beforeEach(async () => {
    await resetDb();
    ownerId = await seedOwner();
    clientId = await seedClient({ members: 1 });
  });

  /**
   * `n` exchanged grants on one domain whose refresh token ended at `end`, made in SQL. Each has
   * its own handles, and no code (a refresh clears it).
   */
  async function addEndedGrants(domainId: number, n: number, end = line - 1): Promise<void> {
    await env.DB.prepare(
      `WITH RECURSIVE seq (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?4)
       INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
         code_expires_at, code_used_at, access_handle_hash, access_hash, access_expires_at,
         refresh_handle_hash, refresh_hash, refresh_expires_at, created_at, expires_at)
       SELECT ?1, ?2, ?3, 'mcp', 'links:read', 'https://app.example/callback', ?5 - 30 * 86400000,
         ?5 - 30 * 86400000, hex(randomblob(16)), 'a', ?5 - 29 * 86400000, hex(randomblob(16)),
         'r', ?5, ?5 - 30 * 86400000, ?5 + 60 * 86400000
       FROM seq`,
    )
      .bind(domainId, ownerId, clientId, n, end)
      .run();
  }

  async function grantCount(domainId?: number): Promise<number> {
    const r = await rows<{ n: number }>(
      domainId === undefined
        ? "SELECT COUNT(*) AS n FROM oauth_grants"
        : "SELECT COUNT(*) AS n FROM oauth_grants WHERE domain_id = ?",
      ...(domainId === undefined ? [] : [domainId]),
    );
    return r[0]?.n ?? 0;
  }

  it("plans at most 100 grants a domain, 500 a run, and 8 rows for each", () => {
    expect(JOB_GRANTS_PER_DOMAIN).toBe(100);
    expect(JOB_GRANTS_PER_RUN).toBe(500);
    expect(JOB_GRANT_DOMAINS).toBe(50);
    expect(GRANT_DELETE_ROWS).toBe(8);
    const six = Array.from({ length: 6 }, (_, i) => ({ domain_id: i + 1, n: 100 }));
    const plan = planGrantDeletes(six, Number.POSITIVE_INFINITY);
    expect(plan.reduce((sum, d) => sum + d.n, 0)).toBe(500);
    expect(plan.map((d) => d.domainId)).toEqual([1, 2, 3, 4, 5]);
    expect(planGrantDeletes([{ domain_id: 7, n: 150 }], Number.POSITIVE_INFINITY)).toEqual([
      { domainId: 7, n: 100 },
    ]);
    // Only what the rows pay for, in the order of the turn.
    expect(
      planGrantDeletes(
        [
          { domain_id: 1, n: 30 },
          { domain_id: 2, n: 30 },
        ],
        8 * 40 + 7,
      ),
    ).toEqual([
      { domainId: 1, n: 30 },
      { domainId: 2, n: 10 },
    ]);
    expect(planGrantDeletes([{ domain_id: 1, n: 3 }], 7)).toEqual([]);
    expect(planGrantDeletes([{ domain_id: 1, n: 0 }], 800)).toEqual([]);
  });

  it("deletes each of the three kinds a day after the end, and keeps live grants", async () => {
    const d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const d2 = await seedDomain({ hostname: "two.example.com" });
    const make = (domainId: number, name: string, now: number, exchanged = true) =>
      seedGrant({ domainId, userId: ownerId, clientId, name, now, exchanged });
    // The grant itself ended more than a day ago (its refresh token is set later on purpose,
    // to check the end of the grant by itself).
    const grantEnded = await make(d1, "g1", at(T) - 10 * DAY_MS);
    await env.DB.prepare(
      "UPDATE oauth_grants SET expires_at = ?, refresh_expires_at = ? WHERE id = ?",
    )
      .bind(line - 1, at(T) + DAY_MS, grantEnded)
      .run();
    // The refresh token ended more than a day ago (no refresh for 30 days).
    const refreshEnded = await make(d1, "g2", line - 1 - 30 * DAY_MS);
    // A code that was never exchanged and expired more than a day ago.
    const codeEnded = await make(d2, "g3", line - 1 - 60_000, false);
    // Kept: a live grant, a grant whose refresh token ended less than a day ago, a code that
    // expired less than a day ago, and a live grant whose own code expired long ago.
    const live = await make(d1, "k1", at(T) - 1_000);
    const recent = await make(d2, "k2", line + 1 - 30 * DAY_MS);
    const recentCode = await make(d2, "k3", line + 1 - 60_000, false);
    const usedCode = await make(d2, "k4", at(T) - 20 * DAY_MS);
    expect(await grantCount()).toBe(7);

    await runJob(T);

    const left = await rows<{ id: number }>("SELECT id FROM oauth_grants ORDER BY id");
    expect(left.map((r) => r.id)).toEqual([live, recent, recentCode, usedCode]);
    expect([grantEnded, refreshEnded, codeEnded].some((id) => left.some((r) => r.id === id))).toBe(
      false,
    );
    // The live grant whose code was exchanged and expired long ago keeps its tokens and loses
    // the code (review O3). A code that expired less than a day ago stays for now.
    expect(
      await rows(
        "SELECT id, code_hash, code_challenge, access_hash FROM oauth_grants WHERE id IN (?, ?) ORDER BY id",
        live,
        usedCode,
      ),
    ).toEqual([
      { id: live, code_hash: "code-k1", code_challenge: "challenge", access_hash: "at-k1" },
      { id: usedCode, code_hash: null, code_challenge: null, access_hash: "at-k4" },
    ]);
    expect((await cronStatus())?.steps).toEqual(ALL_OK);
    // The usage rows stay (they belong to the user and the domain, not to a grant). No audit row:
    // a grant that ended by itself is not an event.
    expect(await rows("SELECT * FROM auth_events")).toEqual([]);

    // A day later, the grant whose refresh token ended less than a day before goes too.
    await runJob(T + 1);
    const later = await rows<{ id: number }>("SELECT id FROM oauth_grants ORDER BY id");
    expect(later.map((r) => r.id)).toEqual([live, usedCode]);
  });

  it.each([
    ["the Free plan values", {}],
    ["the Paid plan values", { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" }],
  ])("deletes 500 of 600 ended grants in a run, at most 100 a domain, with %s", async (_, vars) => {
    const domains: number[] = [];
    for (let i = 0; i < 6; i++) {
      domains.push(await seedDomain({ hostname: `d${i}.example.com`, is_primary: i ? 0 : 1 }));
    }
    for (const d of domains) await addEndedGrants(d, 100);
    const live = await seedGrant({
      domainId: domains[0] as number,
      userId: ownerId,
      clientId,
      name: "live",
    });

    await runJob(T, vars);

    expect(await grantCount()).toBe(601 - 500);
    const left = [];
    for (const d of domains) left.push((await grantCount(d)) - (d === domains[0] ? 1 : 0));
    expect(left.filter((n) => n === 0)).toHaveLength(5);
    expect(left.filter((n) => n === 100)).toHaveLength(1);

    // The rest waits for the next run.
    await runJob(T + 1, vars);
    expect(await rows("SELECT id FROM oauth_grants")).toEqual([{ id: live }]);
    expect((await cronStatus())?.steps.housekeeping).toBe("ok");
  });

  it("deletes at most 100 grants of one domain in a run", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    await addEndedGrants(domainId, 150);
    await runJob(T);
    expect(await grantCount()).toBe(50);
    await runJob(T + 1);
    expect(await grantCount()).toBe(0);
  });

  it("deletes fewer with a small budget, and the next run goes on", async () => {
    const domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    await addEndedGrants(domainId, 80);
    // A budget with about 190 rows for the job, as the clicks of today have used their limit
    // and the password checks their share.
    const budget = ADMIN_RESERVE_ROWS + 200;
    const vars = { D1_WRITE_BUDGET: String(budget), MAX_CLICKS_PER_DAY: "1" };
    const share = attemptRowsPerDay({ d1WriteBudget: budget });
    await env.DB.prepare(
      "INSERT INTO write_usage (day, click_rows, api_rows, attempt_rows) VALUES (?, 1, ?, ?)",
    )
      .bind(T, share, share)
      .run();

    await runJob(T, vars);

    const after1 = await grantCount();
    const deleted1 = 80 - after1;
    expect(deleted1).toBeGreaterThan(0);
    expect(deleted1).toBeLessThan(80);
    // Planned at 8 rows each, inside what was left of the budget.
    const used = 1 + share;
    expect(deleted1 * GRANT_DELETE_ROWS).toBeLessThanOrEqual(budget - ADMIN_RESERVE_ROWS - used);
    expect((await writeUsage(T))?.cron_rows ?? 0).toBeLessThanOrEqual(
      budget - ADMIN_RESERVE_ROWS - used,
    );

    // With no room at all, nothing is deleted.
    await env.DB.prepare("UPDATE write_usage SET api_rows = ? WHERE day = ?").bind(budget, T).run();
    await runJob(T, vars);
    expect(await grantCount()).toBe(after1);

    // The next day has its own budget, and the job goes on.
    await runJob(T + 1, vars);
    expect(await grantCount()).toBeLessThan(after1);
  });

  it("takes more than 50 domains in turns over the days", async () => {
    const domains: number[] = [];
    for (let i = 0; i < 60; i++) {
      const d = await seedDomain({ hostname: `d${i}.example.com`, is_primary: i ? 0 : 1 });
      domains.push(d);
      await addEndedGrants(d, 1);
    }

    await runJob(T);
    expect(await grantCount()).toBe(10);

    // The next day's turn starts where this one ended, so it reaches the 10 that are left.
    await runJob(T + 1);
    expect(await grantCount()).toBe(0);
    expect(domains).toHaveLength(60);
  });

  it("makes the same number of D1 calls, reports the rows that D1 reports, and names one domain in each statement", async () => {
    const d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const d2 = await seedDomain({ hostname: "two.example.com" });
    const linkId = await seedLink(d1, "one", "https://e.org/");
    await addManyClicks(d1, linkId, T - 1, 5);

    const without = spyDb();
    await runJob(T, {}, without.db);
    await resetDb();
    ownerId = await seedOwner();
    clientId = await seedClient({ members: 1 });
    const e1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const e2 = await seedDomain({ hostname: "two.example.com" });
    const link2 = await seedLink(e1, "one", "https://e.org/");
    await addManyClicks(e1, link2, T - 1, 5);
    await addEndedGrants(e1, 12);
    await addEndedGrants(e2, 7);
    expect(d2).toBeGreaterThan(d1);

    // The rows that each call wrote, as D1 reports them.
    let written = 0;
    const spy = spyDb();
    const counting = new Proxy(spy.db, {
      get(target, prop) {
        if (prop === "batch") {
          return async (s: D1PreparedStatement[]) => {
            const results = await target.batch(s);
            for (const r of results) written += r.meta.rows_written;
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await runDailyJob({ ...env, DB: counting } as AppEnv, runClock(at(T)));

    expect(await grantCount()).toBe(0);
    expect(spy.calls).toBe(without.calls);
    expect(result.calls).toBe(without.calls);
    expect(result.written).toBe(written);
    const cronRows = (await writeUsage(T))?.cron_rows ?? 0;
    expect(cronRows).toBeGreaterThanOrEqual(written);
    expect(cronRows).toBeLessThanOrEqual(written + 3);

    // The read is in the first call, and the deletes are in the housekeeping call: one for
    // each domain, each naming its domain.
    const first = spy.batches[0] ?? [];
    expect(first.some((sql) => sql.includes("FROM oauth_grants g"))).toBe(true);
    const deletes = spy.sql.filter((sql) => sql.includes("DELETE FROM oauth_grants"));
    expect(deletes).toHaveLength(2);
    for (const sql of spy.sql.filter((q) => /\boauth_grants\b/.test(q))) {
      expect(sql).toMatch(/\bg\.domain_id = (?:t\.id|\?1)\b/);
    }
    for (const sql of deletes) expect(sql).toMatch(/\+domain_id = \?1\b/);
  });
});
