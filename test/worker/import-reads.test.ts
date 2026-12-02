import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { checkImportLink, type ImportLinkInput } from "../../shared/importers/link-row";
import type { LinkRowJson } from "../../shared/importers/sql";
import type { DayTotal, DimTotal } from "../../shared/importers/types";
import {
  type StepContext,
  startRun,
  writeLinkBatch,
  writeTotalsBatch,
} from "../../src/importers/write";
import { resetDb } from "./helpers/db";
import { setupOwner } from "./helpers/request";

/**
 * The rows that the batches of a YOURLS import read (src/importers/write.ts,
 * shared/importers/sql.ts). The D1 read limit is for the whole account: on the Workers Free
 * plan, 5 million rows a day. At the limit no query runs, so every redirect fails until
 * 00:00 UTC. So a batch must read about its own rows, never every link of the domain. A first
 * import of about 4,800 YOURLS links once read about 12 million rows, because each join of the
 * batch JSON with `links` walked the domain's links and read the JSON once for each link.
 *
 * The same links batch (100 links) and the same totals batch (400 rows) run on a domain with
 * 100 links and on one with 5,000 links. Each statement of each batch is measured with
 * `meta.rows_read`.
 */

const HOST = "links.example.com";
const NO_LIMIT = { d1WriteBudget: 0, maxClicksPerDay: 0 };
const T0 = Date.UTC(2026, 0, 2, 3, 4, 5);

interface Measured {
  sql: string;
  read: number;
  written: number;
}

/** A D1 binding that keeps the rows read and written of each statement of each batch. */
function meter() {
  const sqlOf = new WeakMap<object, string>();
  const real = new WeakMap<object, D1PreparedStatement>();
  const m = { db: env.DB as D1Database, batches: [] as Measured[][] };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    sqlOf.set(proxy, sql);
    return proxy;
  };
  m.db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements.map((s) => real.get(s) ?? s));
          m.batches.push(
            results.map((r, i) => ({
              sql: (sqlOf.get(statements[i] as object) ?? "").replace(/\s+/g, " ").trim(),
              read: r.meta.rows_read ?? 0,
              written: r.meta.rows_written ?? 0,
            })),
          );
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return m;
}

function rowOf(input: ImportLinkInput): LinkRowJson {
  const c = checkImportLink(input, false);
  if (!c.ok) throw new Error(`${input.slug}: ${c.message}`);
  return c.link;
}

/** The statements of one step, and the rows that the step counted and wrote. */
interface Step {
  statements: Measured[];
  counted: number;
  written: number;
}

/** The rows of the run so far. */
async function rowsWritten(runId: number): Promise<number> {
  return (await env.DB.prepare("SELECT rows_written FROM import_runs WHERE id = ?")
    .bind(runId)
    .first<number>("rows_written")) as number;
}

/** The statements of the step since `from` batches, and the rows counted and written. */
function stepOf(m: ReturnType<typeof meter>, from: number, counted: number): Step {
  const batches = m.batches.slice(from);
  // The step's write batch starts with the gate.
  const write = batches.find((b) => b[0]?.sql.includes("clicks_stopped"));
  if (!write) throw new Error("no write batch");
  return {
    statements: batches.flat(),
    counted,
    written: write.reduce((n, s) => n + s.written, 0),
  };
}

/**
 * A domain with `size` YOURLS links (`s1` to `s<size>`, offset 0, each with a `link_totals`
 * row and one tag), and two steps:
 * - One batch of 100 links: 50 matched (`s1` to `s20` with a new offset and a new date, `s21`
 *   to `s35` with a new offset only, `s36` to `s50` with a new date only) and 50 new.
 * - One totals batch for these 100 links: 2 days and 2 breakdown rows for each.
 */
async function batchAt(size: number) {
  await resetDb();
  const owner = await setupOwner();
  const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
    .bind(HOST)
    .first<number>("id")) as number;
  const created = (i: number) => T0 - i * 60_000;
  await env.DB.prepare(
    `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO links (domain_id, slug, destination, status_code, source, created_at, updated_at)
     SELECT ?1, 's' || i, 'https://example.com/' || i, 301, 'yourls-import', ?3 - i * 60000, ?3
     FROM n`,
  )
    .bind(domainId, size, T0)
    .run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, 0 FROM links WHERE domain_id = ?`,
    ).bind(domainId),
    env.DB.prepare(
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, 'old' FROM links WHERE domain_id = ?`,
    ).bind(domainId),
  ]);
  const run = await startRun(env.DB, {
    domainId,
    kind: "yourls",
    source: "admin",
    fingerprint: "a".repeat(64),
    settingsJson: JSON.stringify({ maxRowsPerDay: 0 }),
    reportJson: null,
    linksTotal: 100,
    totalsTotal: 0,
    createdBy: owner.userId,
    now: T0,
    nextId: null,
    convert: 36,
  });
  const links = Array.from({ length: 100 }, (_, k) => {
    const i = k + 1;
    if (i > 50) {
      return rowOf({
        slug: `new${i}`,
        destination: `https://example.com/new/${i}`,
        title: null,
        created_at: T0,
        imported_click_offset: 2,
      });
    }
    return rowOf({
      slug: `s${i}`,
      destination: `https://example.com/${i}`,
      title: null,
      created_at: i <= 20 || i > 35 ? T0 : created(i),
      imported_click_offset: i <= 35 ? 2 : 0,
    });
  });
  const m = meter();
  const ctx: StepContext = { db: m.db, config: NO_LIMIT, now: T0, domainId, runId: run.id };
  const results = await writeLinkBatch(ctx, links, links.length, owner.userId);
  expect(results.filter((r) => r.status === "matched")).toHaveLength(50);
  expect(results.filter((r) => r.status === "created")).toHaveLength(50);
  const linkStep = stepOf(m, 0, await rowsWritten(run.id));

  const ids = results.map((r) => r.id as number);
  const first = dayOf(T0) - 30;
  const days: DayTotal[] = ids.flatMap((link) =>
    [0, 1].map((k) => ({ link, day: first + k, imported: 3, imported_bots: 1 })),
  );
  const dims: DimTotal[] = ids.flatMap((link) =>
    [0, 1].map((k) => ({
      link,
      day: first + k,
      dim: "country" as const,
      value: "US",
      imported: 3,
    })),
  );
  const from = m.batches.length;
  await writeTotalsBatch(ctx, days, dims, days.length + dims.length);
  const totalsStep = stepOf(m, from, (await rowsWritten(run.id)) - linkStep.counted);

  const check = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1 AND imported_click_offset = 2) AS offsets,
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1 AND created_at = ?2) AS dates,
       (SELECT COUNT(*) FROM link_totals WHERE domain_id = ?1 AND sort_clicks = 2) AS sorts,
       (SELECT SUM(imported + imported_bots) FROM daily_link_stats WHERE domain_id = ?1) AS days,
       (SELECT SUM(imported) FROM daily_dim_stats WHERE domain_id = ?1) AS dims`,
  )
    .bind(domainId, T0)
    .first();
  return { links: linkStep, totals: totalsStep, check };
}

/**
 * The same step reads the same rows on both domains, give or take a level of an index, and a
 * few rows for each row of its batch, never every link of the domain.
 */
function expectSameReads(small: Step, large: Step, cap: number): void {
  expect(large.statements.map((s) => s.sql)).toEqual(small.statements.map((s) => s.sql));
  for (const [i, s] of large.statements.entries()) {
    expect(s.read - (small.statements[i]?.read ?? 0), s.sql).toBeLessThanOrEqual(10);
    expect(s.read, s.sql).toBeLessThan(cap);
  }
}

describe("rows read by the batches of a YOURLS import", () => {
  let small: Awaited<ReturnType<typeof batchAt>>;
  let large: Awaited<ReturnType<typeof batchAt>>;
  beforeAll(async () => {
    small = await batchAt(100);
    large = await batchAt(5_000);
  });

  it("reads the links of a links batch, not every link of the domain", () => {
    expectSameReads(small.links, large.links, 1_000);
    for (const r of [small, large]) {
      // Both changes, or one: every matched link got what the batch sent.
      expect(r.check).toMatchObject({ offsets: 85, dates: 85, sorts: 85 });
      // The rows counted before the batch are the rows that D1 wrote. A matched link with a
      // new offset only writes 3 rows, not 4 (the date is not in its `SET`).
      expect(r.links.counted).toBe(r.links.written);
    }
  });

  it("reads the rows of a totals batch, not every link of the domain", () => {
    expectSameReads(small.totals, large.totals, 2_000);
    for (const r of [small, large]) {
      expect(r.check).toMatchObject({ days: 800, dims: 600 });
      expect(r.totals.counted).toBe(r.totals.written);
    }
  });
});
