import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { LINKS_JSON_MAX } from "../../shared/importers/batches";
import {
  dryRun as csvDryRun,
  DEFAULT_CSV_SETTINGS,
  writeLinksImport,
} from "../../shared/importers/csv/index";
import { checkImportLink, type ImportLinkInput } from "../../shared/importers/link-row";
import { existingLinksStatement, type LinkRowJson } from "../../shared/importers/sql";
import type { DayTotal, DimTotal, ExistingLink, ImportWriter } from "../../shared/importers/types";
import {
  LinkBatchError,
  type StepContext,
  startRun,
  writeLinkBatch,
  writeTotalsBatch,
} from "../../src/importers/write";
import { resetDb } from "./helpers/db";
import { setupOwner } from "./helpers/request";

/**
 * The rows that the batches of an import read (src/importers/write.ts,
 * shared/importers/sql.ts). The D1 read limit is for the whole account: on the Workers Free
 * plan, 5 million rows a day. At the limit no query runs, so every redirect fails until
 * 00:00 UTC. So a batch must read about its own rows, never every link of the domain. A first
 * import of about 4,800 YOURLS links once read about 12 million rows, because each join of the
 * batch JSON with `links` walked the domain's links and read the JSON once for each link.
 *
 * The same links batch (100 links) and the same totals batch (400 rows) of a YOURLS run, and
 * the same links batch (100 links, with tags and tombstones) of a CSV run, run on a domain
 * with 100 links and on one with 5,000 links. Each statement of each step is measured with
 * `meta.rows_read`: the reads before the write batch (the run and the plan) and every
 * statement of the write batch, the tags statement of the link-only batch too.
 */

const HOST = "links.example.com";
const NO_LIMIT = { d1WriteBudget: 0, maxClicksPerDay: 0 };
const T0 = Date.UTC(2026, 0, 2, 3, 4, 5);

interface Measured {
  sql: string;
  read: number;
  written: number;
}

const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim();

/**
 * A D1 binding that keeps the rows read and written of each statement of each batch. A single
 * read (`first()`, such as the run and the plan of a links batch without a known kind) is kept
 * as a batch of one statement.
 */
function meter() {
  const sqlOf = new WeakMap<object, string>();
  const real = new WeakMap<object, D1PreparedStatement>();
  const m = { db: env.DB as D1Database, batches: [] as Measured[][] };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (prop === "first") {
          return async (column?: string) => {
            const r = await target.all<Record<string, unknown>>();
            m.batches.push([
              {
                sql: oneLine(sql),
                read: r.meta.rows_read ?? 0,
                written: r.meta.rows_written ?? 0,
              },
            ]);
            const row = r.results[0] ?? null;
            return column === undefined ? row : (row?.[column] ?? null);
          };
        }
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
              sql: oneLine(sqlOf.get(statements[i] as object) ?? ""),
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
 * A domain with `size` links of a CSV import (`s1` to `s<size>`, the source `csv-import` and
 * the import kind `csv`, offset 0, each with a `link_totals` row and the tag `old`), a CSV run
 * with "Add tags to links that exist", and one batch of 100 links:
 * - 50 matched: `s1` to `s20` with a new offset, a new date, and the tags `a`, `b`, `c`;
 *   `s21` to `s35` with a new offset only and the tag `a`; `s36` to `s50` with a new date
 *   only and the tags `old` (there already) and `d`.
 * - 40 new links with the offset 2 and the tags `a` and `b`.
 * - 10 tombstones (new slugs, made as deleted links).
 * So the plan reads the tags of the matched links, and the write batch has every link
 * statement and the tags statement (`tagWriteStatement`) instead of the holder.
 */
async function linkOnlyAt(size: number) {
  await resetDb();
  const owner = await setupOwner();
  const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
    .bind(HOST)
    .first<number>("id")) as number;
  await env.DB.prepare(
    `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO links (domain_id, slug, destination, status_code, source, import_kind,
       created_at, updated_at)
     SELECT ?1, 's' || i, 'https://example.com/' || i, 301, 'csv-import', 'csv',
       ?3 - i * 60000, ?3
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
    kind: "csv",
    source: "admin",
    fingerprint: "b".repeat(64),
    settingsJson: JSON.stringify({ maxRowsPerDay: 0, addTags: true, clicks: "import" }),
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
    if (i > 90) {
      return rowOf({
        slug: `gone${i}`,
        destination: `https://example.com/gone/${i}`,
        title: null,
        created_at: null,
        imported_click_offset: null,
        deleted: true,
      });
    }
    if (i > 50) {
      return rowOf({
        slug: `new${i}`,
        destination: `https://example.com/new/${i}`,
        title: null,
        created_at: T0,
        imported_click_offset: 2,
        tags: ["a", "b"],
      });
    }
    return rowOf({
      slug: `s${i}`,
      destination: `https://example.com/${i}`,
      title: null,
      created_at: i <= 20 || i > 35 ? T0 : null,
      imported_click_offset: i <= 35 ? 2 : null,
      tags: i <= 20 ? ["a", "b", "c"] : i <= 35 ? ["a"] : ["old", "d"],
    });
  });
  const m = meter();
  // As the admin route sends it: the kind is read from the run.
  const ctx: StepContext = { db: m.db, config: NO_LIMIT, now: T0, domainId, runId: run.id };
  const results = await writeLinkBatch(ctx, links, links.length, owner.userId);
  expect(results.filter((r) => r.status === "matched")).toHaveLength(50);
  expect(results.filter((r) => r.status === "created")).toHaveLength(50);
  const step = stepOf(m, 0, await rowsWritten(run.id));
  const write = m.batches.find((b) => b[0]?.sql.includes("clicks_stopped")) ?? [];
  const check = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1 AND imported_click_offset = 2) AS offsets,
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1 AND created_at = ?2) AS dates,
       (SELECT COUNT(*) FROM link_totals WHERE domain_id = ?1 AND sort_clicks = 2) AS sorts,
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1 AND deleted_at IS NOT NULL) AS tombstones,
       (SELECT COUNT(*) FROM link_tags WHERE domain_id = ?1 AND tag <> 'old') AS tags,
       (SELECT COUNT(*) FROM settings WHERE domain_id = ?1) AS settings,
       (SELECT COUNT(*) FROM daily_link_stats WHERE domain_id = ?1) AS days`,
  )
    .bind(domainId, T0)
    .first();
  return {
    links: step,
    check,
    tagsStatement: write.find((s) => s.sql.includes("INSERT INTO link_tags")),
  };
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

describe("rows read by a links batch of a CSV import (link-only)", () => {
  let small: Awaited<ReturnType<typeof linkOnlyAt>>;
  let large: Awaited<ReturnType<typeof linkOnlyAt>>;
  beforeAll(async () => {
    small = await linkOnlyAt(100);
    large = await linkOnlyAt(5_000);
  });

  it("reads the links and the tags of the batch, not every link or tag of the domain", () => {
    // The plan reads the tags of each matched link one time, and the tags statement the tags
    // of each entry: about 1,300 and 1,200 rows for this batch, on both domains.
    expectSameReads(small.links, large.links, 2_000);
    for (const r of [small, large]) {
      // The tags statement ran (a link-only batch has no holder).
      expect(r.tagsStatement?.written).toBe(170 * 3);
      expect(r.check).toMatchObject({
        // s1 to s35, and the 40 new links.
        offsets: 75,
        // s1 to s20, s36 to s50, the 40 new links, and the 10 tombstones (the date of the run).
        dates: 85,
        sorts: 75,
        tombstones: 10,
        // s1 to s20: 3, s21 to s35: 1, s36 to s50: 1 (`old` is there), new links: 2.
        tags: 60 + 15 + 15 + 80,
        // A link-only run sets no holder and writes no daily totals.
        settings: 0,
        days: 0,
      });
      // The rows counted before the batch are the rows that D1 wrote.
      expect(r.links.counted).toBe(r.links.written);
    }
  });
});

/**
 * A domain with 5,000 links of a CSV import, each with the tags `t0` to `t<stored - 1>`, and
 * one batch of 100 of these links with the same offset and date and the tags `t0` to
 * `t<sent - 1>`, in a run with "Add tags to links that exist". `admin` (optional): the slug
 * `s1` is a link made in the admin, with no `link_totals` row.
 */
async function tagsAt(stored: number, sent: number, admin = false) {
  await resetDb();
  const owner = await setupOwner();
  const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
    .bind(HOST)
    .first<number>("id")) as number;
  await env.DB.prepare(
    `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
     INSERT INTO links (domain_id, slug, destination, status_code, source, import_kind,
       created_at, updated_at)
     SELECT ?1, 's' || i, 'https://example.com/' || i, 301,
       CASE WHEN ?3 = 1 AND i = 1 THEN 'admin' ELSE 'csv-import' END,
       CASE WHEN ?3 = 1 AND i = 1 THEN NULL ELSE 'csv' END, ?2, ?2
     FROM n`,
  )
    .bind(domainId, T0, admin ? 1 : 0)
    .run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, 0 FROM links WHERE domain_id = ? AND source = 'csv-import'`,
    ).bind(domainId),
    env.DB.prepare(
      `WITH RECURSIVE t (k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM t WHERE k < ?2 - 1)
       INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT l.domain_id, l.id, 't' || CAST(t.k AS INTEGER) FROM links l, t
       WHERE l.domain_id = ?1 AND ?2 > 0`,
    ).bind(domainId, stored),
  ]);
  const run = await startRun(env.DB, {
    domainId,
    kind: "csv",
    source: "admin",
    fingerprint: "c".repeat(64),
    settingsJson: JSON.stringify({ maxRowsPerDay: 0, addTags: true, clicks: "import" }),
    reportJson: null,
    linksTotal: 100,
    totalsTotal: 0,
    createdBy: owner.userId,
    now: T0,
    nextId: null,
    convert: 36,
  });
  const links = Array.from({ length: 100 }, (_, k) =>
    rowOf({
      slug: `s${k + 1}`,
      destination: `https://example.com/${k + 1}`,
      title: null,
      created_at: T0,
      imported_click_offset: 0,
      tags: Array.from({ length: sent }, (_, t) => `t${t}`),
    }),
  );
  const m = meter();
  const ctx: StepContext = { db: m.db, config: NO_LIMIT, now: T0 + 1, domainId, runId: run.id };
  const results = await writeLinkBatch(ctx, links, links.length, owner.userId);
  const step = stepOf(m, 0, await rowsWritten(run.id));
  const tags = (await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM link_tags WHERE domain_id = ? AND link_id <= 100",
  )
    .bind(domainId)
    .first<number>("n")) as number;
  const totals = (await env.DB.prepare("SELECT COUNT(*) AS n FROM link_totals WHERE domain_id = ?")
    .bind(domainId)
    .first<number>("n")) as number;
  return {
    results,
    step,
    tags,
    totals,
    plan: step.statements.find((s) => s.sql.startsWith("WITH m AS MATERIALIZED")),
    tagsStatement: step.statements.find((s) => s.sql.includes("INSERT INTO link_tags")),
  };
}

describe("rows read for the tags of matched links (Phase 5 review, I2)", () => {
  // The plan reads the tags of a matched link one time: a count of the tags that it has, and
  // one lookup for each tag of the file (a tag that is there is one more row). Before, the
  // plan ran these subqueries up to five times for each link: 17,503 rows for 100 links with
  // 20 tags, and 15,503 rows with 10 of 20 tags stored.
  const cap = (stored: number, sent: number) =>
    100 * (stored + sent + Math.min(stored, sent)) + 1_700;

  it("reads the 20 tags of each matched link one time", async () => {
    const r = await tagsAt(20, 20);
    expect(r.results.every((x) => x.status === "matched")).toBe(true);
    expect(r.plan?.read).toBeLessThanOrEqual(cap(20, 20));
    // No tag is missing: the batch writes its two counter rows only.
    expect(r.step.counted).toBe(2);
    expect(r.step.written).toBe(2);
    expect(r.tags).toBe(2_000);
  });

  it("reads the stored tags and the tags of the file, and adds the 10 that are missing", async () => {
    const r = await tagsAt(10, 20);
    expect(r.plan?.read).toBeLessThanOrEqual(cap(10, 20));
    expect(r.tagsStatement?.written).toBe(1_000 * 3);
    expect(r.step.counted).toBe(r.step.written);
    expect(r.tags).toBe(2_000);
  });

  it("reads only the tags of the file for links that have none", async () => {
    const r = await tagsAt(0, 20);
    expect(r.plan?.read).toBeLessThanOrEqual(cap(0, 20));
    expect(r.step.counted).toBe(r.step.written);
    expect(r.tags).toBe(2_000);
  });
});

describe("the link_totals rows of a links batch (Phase 5 review, I9)", () => {
  it("writes no row for a link that the batch did not make: counted 0, written 0", async () => {
    // `s1` is a link made in the admin by an older release, with no `link_totals` row. The
    // batch keeps it. Before, the batch made its row (2 written rows) and did not count it.
    const r = await tagsAt(0, 0, true);
    expect(r.results[0]).toMatchObject({ slug: "s1", status: "kept", id: null });
    expect(r.results.filter((x) => x.status === "matched")).toHaveLength(99);
    // Only the two counter rows of the call (`write_usage` and the run).
    expect(r.step.counted).toBe(2);
    expect(r.step.written).toBe(2);
    // The 4,999 rows of the CSV links, and none for `s1`: the daily job makes it.
    expect(r.totals).toBe(4_999);
  });
});

describe("the size of a links batch (Phase 5 review, I8)", () => {
  it("refuses a batch whose JSON text is over the limit, before the plan and any write", async () => {
    await resetDb();
    const owner = await setupOwner();
    const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    const run = await startRun(env.DB, {
      domainId,
      kind: "csv",
      source: "admin",
      fingerprint: "d".repeat(64),
      settingsJson: JSON.stringify({ clicks: "import" }),
      reportJson: null,
      linksTotal: 100,
      totalsTotal: 0,
      createdBy: owner.userId,
      now: T0,
      nextId: null,
      convert: 36,
    });
    // 100 valid links, each with a destination of about 2,000 characters and a long note.
    const links = Array.from({ length: 100 }, (_, k) =>
      rowOf({
        slug: `big${k}`,
        destination: `https://example.com/${"p".repeat(2_000)}/${k}`,
        title: "t".repeat(200),
        note: "n".repeat(1_000),
        utm: { source: "s".repeat(100), medium: "m".repeat(100), campaign: "c".repeat(100) },
        created_at: T0,
        imported_click_offset: 1,
        tags: Array.from({ length: 20 }, (_, t) => `${"g".repeat(36)}${t}`),
      }),
    );
    expect(JSON.stringify(links).length).toBeGreaterThan(LINKS_JSON_MAX);
    const m = meter();
    const ctx: StepContext = { db: m.db, config: NO_LIMIT, now: T0, domainId, runId: run.id };
    await expect(writeLinkBatch(ctx, links, 100, owner.userId)).rejects.toBeInstanceOf(
      LinkBatchError,
    );
    // Only the run was read (its click-count setting decides the offsets of the text).
    expect(m.batches.flat().map((x) => x.sql.slice(0, 11))).toEqual(["SELECT r.id"]);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?")
        .bind(domainId)
        .first<number>("n"),
    ).toBe(0);
    // The same links in the batches that an importer makes are all under the limit.
    const half = links.slice(0, 50);
    expect(JSON.stringify(half).length).toBeLessThan(LINKS_JSON_MAX);
    const results = await writeLinkBatch(ctx, half, 50, owner.userId);
    expect(results.every((x) => x.status === "created")).toBe(true);
  });
});

/** The links of the domain as the command-line importer reads them for a dry run. */
async function readExisting(
  db: D1Database,
  domainId: number,
  tags: boolean,
): Promise<Map<string, ExistingLink>> {
  const out = new Map<string, ExistingLink>();
  let after = "";
  for (;;) {
    const s = existingLinksStatement(domainId, after, 1000, { tags });
    const page = (
      await db
        .prepare(s.sql)
        .bind(...s.params)
        .all<Record<string, unknown>>()
    ).results;
    for (const l of page) {
      out.set(String(l.slug), {
        id: Number(l.id),
        destination: String(l.destination),
        source: String(l.source),
        deleted: l.deleted === 1,
        importKind: (l.import_kind as string | null) ?? null,
        offset: Number(l.offset),
        createdAt: Number(l.created_at),
        ...(typeof l.tags === "string" ? { tags: JSON.parse(l.tags) as string[] } : {}),
      });
    }
    const last = page[page.length - 1];
    if (page.length < 1000 || !last) return out;
    after = String(last.slug);
  }
}

describe("rows read by a run that goes on (Phase 5 review, I1)", () => {
  it("costs no D1 call and no row read for a batch that the run wrote the day before", async () => {
    await resetDb();
    const owner = await setupOwner();
    const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    // 450 links with a count, a date, and two tags: 5 batches.
    const lines = ["slug,destination,clicks,created_at,tags"];
    for (let i = 0; i < 450; i++) {
      lines.push(`c${i},https://example.com/${i},${i + 1},2026-01-01T00:00:00Z,a;b`);
    }
    const file = () => [lines.join("\n")];
    const settings = { ...DEFAULT_CSV_SETTINGS, addTags: true };
    const dry = async (now: number) =>
      csvDryRun(file, settings, {
        caseSensitive: false,
        now,
        hostname: HOST,
        existing: await readExisting(env.DB, domainId, true),
      });
    const run = await startRun(env.DB, {
      domainId,
      kind: "csv",
      source: "cli",
      fingerprint: "e".repeat(64),
      settingsJson: JSON.stringify({ ...settings, maxRowsPerDay: 0 }),
      reportJson: null,
      linksTotal: 450,
      totalsTotal: 0,
      createdBy: null,
      now: T0,
      nextId: null,
      convert: 36,
    });
    /** A writer that sends each batch to D1, and stops after `max` batches. */
    const writer = (db: D1Database, now: number, max: number): ImportWriter => {
      let sent = 0;
      return {
        writeLinks: async (batch) => {
          if (sent >= max) throw new Error("today's limit");
          sent += 1;
          const ctx: StepContext = { db, config: NO_LIMIT, now, domainId, runId: run.id };
          return writeLinkBatch(
            ctx,
            batch.links.map((l) => rowOf(l)),
            batch.start + batch.links.length,
            owner.userId,
          );
        },
        writeTotals: async () => {
          throw new Error("no totals");
        },
      };
    };
    const linksDone = async () =>
      (await env.DB.prepare("SELECT links_done FROM import_runs WHERE id = ?")
        .bind(run.id)
        .first<number>("links_done")) as number;

    // Day 1: the write budget of the day ends after two batches.
    await expect(writeLinksImport(await dry(T0), writer(env.DB, T0, 2))).rejects.toThrow(
      "today's limit",
    );
    expect(await linksDone()).toBe(200);

    // Day 2: the same file. The dry run finds the 200 links as imported and the same.
    const day2 = T0 + 86_400_000;
    const second = await dry(day2);
    expect(second.unchanged?.filter(Boolean)).toHaveLength(200);
    const m = meter();
    const summary = await writeLinksImport(second, writer(m.db, day2, 99));
    expect(summary).toMatchObject({
      links: { created: 250, matched: 200, kept: 0, refused: 0 },
      linkBatches: 5,
      linkBatchesSent: 3,
    });
    // Three D1 calls for each batch that is sent (the run, the plan, and the write batch), and
    // none for the two batches of day 1. Before, the run sent all 5 batches: 15 calls, and
    // about 2,800 rows read for each batch that changed nothing.
    expect(m.batches).toHaveLength(3 * 3);
    const writes = m.batches.filter((b) => b[0]?.sql.includes("clicks_stopped"));
    expect(writes).toHaveLength(3);
    // Every write batch of day 2 made links: none of them is a batch of day 1.
    for (const b of writes) {
      expect(b.find((x) => x.sql.startsWith("INSERT INTO links"))?.written).toBeGreaterThan(0);
    }
    expect(await linksDone()).toBe(450);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?")
        .bind(domainId)
        .first<number>("n"),
    ).toBe(450);

    // The file again, when every link is imported: only the last batch is sent (it sets the
    // progress and the status of the run row), and it writes its two counter rows only.
    const third = await dry(day2 + 1);
    expect(third.unchanged?.every(Boolean)).toBe(true);
    const again = meter();
    const before = await rowsWritten(run.id);
    const last = await writeLinksImport(third, writer(again.db, day2 + 1, 99));
    expect(last).toMatchObject({
      links: { created: 0, matched: 450 },
      linkBatches: 5,
      linkBatchesSent: 1,
    });
    expect(again.batches).toHaveLength(3);
    expect((await rowsWritten(run.id)) - before).toBe(2);
  });
});

describe("rows read by the links of a dry run (Phase 5 review, I7)", () => {
  it("reads one row for each link of a page, and the tags only when they are asked for", async () => {
    await tagsAt(20, 0);
    const domainId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    const read = async (tags: boolean) => {
      const s = existingLinksStatement(domainId, "", 1001, { tags });
      const r = await env.DB.prepare(s.sql)
        .bind(...s.params)
        .all<{ tags: string | null }>();
      return { read: r.meta.rows_read ?? 0, rows: r.results };
    };
    // A page of 1,000 links, each with 20 tags: 22,022 rows before, for every dry run.
    const plain = await read(false);
    expect(plain.rows).toHaveLength(1001);
    expect(plain.rows.every((r) => r.tags === null)).toBe(true);
    expect(plain.read).toBeLessThanOrEqual(1_100);
    // With the tags (a CSV dry run with "Add tags to links that exist"): the tags too.
    const withTags = await read(true);
    expect(JSON.parse(withTags.rows[0]?.tags ?? "[]")).toHaveLength(20);
    expect(withTags.read).toBeGreaterThan(20_000);
  });
});
