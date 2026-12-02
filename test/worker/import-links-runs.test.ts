import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf, dayStart } from "../../shared/day";
import {
  type BitlySettings,
  dryRun as bitlyDryRun,
  fingerprintSettings as bitlyFingerprintSettings,
  DEFAULT_BITLY_SETTINGS,
} from "../../shared/importers/bitly/index";
import {
  type CsvSettings,
  dryRun as csvDryRun,
  fingerprintSettings as csvFingerprintSettings,
  DEFAULT_CSV_SETTINGS,
  writeLinksImport,
} from "../../shared/importers/csv/index";
import { type LinksDryRun, linksRunReport } from "../../shared/importers/csv/report";
import { fingerprint } from "../../shared/importers/fingerprint";
import { checkImportLink, type ImportLinkInput } from "../../shared/importers/link-row";
import {
  existingLinksStatement,
  type GateMode,
  gateStatement,
  type LinkRowJson,
  type NewRun,
  ROWS,
} from "../../shared/importers/sql";
import type {
  ExistingLink,
  ImportKind,
  ImportWriter,
  LinkWriteResult,
} from "../../shared/importers/types";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { createSession } from "../../src/auth/sessions";
import { ADMIN_RESERVE_ROWS } from "../../src/budget";
import type { AppEnv } from "../../src/env";
import {
  beginRun,
  ConfirmMismatch,
  finishRun,
  finishStep,
  ImportStop,
  parseFinishCursor,
  type StepContext,
  startRun,
  stopRun,
  writeLinkBatch,
  writeTotalsBatch,
} from "../../src/importers/write";
import BITLY_CURRENT from "../fixtures/bitly/current.csv?raw";
import GENERIC_CSV from "../fixtures/csv/generic.csv?raw";
import {
  orphanRows,
  resetDb,
  seedLink,
  seedDomain as seedOtherDomain,
  sortClicksErrors,
} from "./helpers/db";
import { api, type Owner, setupOwner } from "./helpers/request";
import { apiToken, deliveryRows, makeWebhook } from "./helpers/webhooks";

/**
 * The importer core for more than one kind (docs/plan-phase-5.md, Task 1): link-only runs
 * (`csv`, `bitly`), the one-open-run rule in the gate of every write batch (Q131), the
 * `COALESCE` form of the matched-link update, the run's date for a new link without one, tags,
 * tombstones, the click-count setting (Q132), and the start of a run. The batches go through
 * src/importers/write.ts, as the admin route and the CLI send them. The admin routes for
 * link-only runs come in Task 5; the routes that refuse a link-only run (`clear`, `totals`)
 * and the start that refuses a second open run are tested here.
 */

const HOST = "links.example.com";
const ORIGIN = `https://${HOST}`;
const NO_LIMIT = { d1WriteBudget: 0, maxClicksPerDay: 0 };
const T0 = Date.UTC(2026, 0, 2, 3, 4, 5);

let owner: Owner;
let domainId: number;

function ctxOf(runId: number, o: Partial<StepContext> = {}): StepContext {
  return { db: env.DB, config: NO_LIMIT, now: Date.now(), domainId, runId, ...o };
}

function newRun(kind: ImportKind, fingerprint: string, settings: object = {}): NewRun {
  return {
    domainId,
    kind,
    source: "admin",
    fingerprint,
    settingsJson: JSON.stringify(settings),
    reportJson: null,
    linksTotal: 100,
    totalsTotal: 0,
    createdBy: owner.userId,
    now: T0,
    nextId: null,
    convert: 36,
  };
}

const fp = (c: string) => c.repeat(64);

async function start(kind: ImportKind, fingerprint: string, settings: object = {}) {
  return startRun(env.DB, newRun(kind, fingerprint, settings));
}

function link(slug: string, o: Partial<ImportLinkInput> = {}): ImportLinkInput {
  return {
    slug,
    destination: `https://example.com/${slug}`,
    title: null,
    created_at: null,
    imported_click_offset: null,
    ...o,
  };
}

function rowsOf(links: ImportLinkInput[]): LinkRowJson[] {
  return links.map((l) => {
    const c = checkImportLink(l, false);
    if (!c.ok) throw new Error(`${l.slug}: ${c.message}`);
    return c.link;
  });
}

async function send(
  runId: number,
  links: ImportLinkInput[],
  o: Partial<StepContext> = {},
): Promise<LinkWriteResult[]> {
  const rows = rowsOf(links);
  return writeLinkBatch(ctxOf(runId, o), rows, rows.length, owner.userId);
}

/** The ImportStop of a call, or null when it wrote. */
async function stopOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof ImportStop) return e.problem;
    throw e;
  }
}

async function all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...params)
      .all<T>()
  ).results;
}

async function one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T> {
  return (await env.DB.prepare(sql)
    .bind(...params)
    .first<T>()) as T;
}

/** Every row of the tables that an import could write, as text. */
async function tables(): Promise<string> {
  const out: Record<string, unknown[]> = {};
  for (const t of [
    "links",
    "link_totals",
    "link_tags",
    "destination_history",
    "clicks",
    "daily_link_stats",
    "daily_dim_stats",
    "daily_domain_stats",
    "settings",
    "import_runs",
    "write_usage",
    "auth_events",
  ]) {
    out[t] = await all(`SELECT * FROM ${t} ORDER BY 1, 2`);
  }
  return JSON.stringify(out);
}

const linkRow = (slug: string) =>
  one<{
    id: number;
    source: string;
    import_kind: string | null;
    imported_click_offset: number;
    created_at: number;
    updated_at: number;
    deleted_at: number | null;
    destination: string;
  }>("SELECT * FROM links WHERE domain_id = ? AND slug = ?", domainId, slug);

const tagsOf = async (slug: string) =>
  (
    await all<{ tag: string }>(
      `SELECT t.tag FROM link_tags t JOIN links l ON l.domain_id = t.domain_id AND l.id = t.link_id
       WHERE t.domain_id = ? AND l.slug = ? ORDER BY t.tag`,
      domainId,
      slug,
    )
  ).map((r) => r.tag);

const counted = async (runId: number) =>
  (await one<{ rows_written: number }>("SELECT rows_written FROM import_runs WHERE id = ?", runId))
    .rows_written;

interface Measured {
  sql: string;
  written: number;
  read: number;
}

/** A D1 proxy that keeps the rows that D1 reports for each statement of each batch. */
function meter() {
  const sqlOf = new WeakMap<object, string>();
  const real = new WeakMap<object, D1PreparedStatement>();
  const m = { db: env.DB as D1Database, batches: [] as Measured[][] };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (prop === "first") {
          // A single read: kept as a batch of one statement.
          return async () => {
            const r = await target.all();
            m.batches.push([
              { sql, written: r.meta.rows_written ?? 0, read: r.meta.rows_read ?? 0 },
            ]);
            return r.results[0] ?? null;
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
              sql: sqlOf.get(statements[i] as object) ?? "",
              written: r.meta.rows_written ?? 0,
              read: r.meta.rows_read ?? 0,
            })),
          );
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  /** The last write batch (it starts with the gate). */
  const last = (): Measured[] => {
    const b = [...m.batches].reverse().find((x) => x[0]?.sql.includes("clicks_stopped"));
    if (!b) throw new Error("no write batch");
    return b;
  };
  const written = () => last().reduce((n, s) => n + s.written, 0);
  const of = (pattern: RegExp) => last().filter((s) => pattern.test(s.sql));
  return { db: m.db, batches: m.batches, last, written, of };
}

/** Every step of `finish`, as the client sends them. */
async function finishAll(runId: number): Promise<void> {
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const r = await finishRun(ctxOf(runId), parseFinishCursor(cursor), ev);
    if (r.done) return;
    cursor = r.cursor;
  }
  throw new Error("finish did not end");
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  domainId = (await one<{ id: number }>("SELECT id FROM domains WHERE hostname = ?", HOST)).id;
});

describe("rows of a links batch", () => {
  it("counts the rows that D1 writes for a new link, a tombstone, and a tag", async () => {
    const run = await start("bitly", fp("a"));
    const m = meter();
    const before = await counted(run.id);
    const tomb = await send(run.id, [link("t1", { deleted: true })], { db: m.db });
    expect(tomb).toEqual([{ slug: "t1", id: expect.any(Number), status: "created" }]);
    const made = (re: RegExp) => m.of(re).reduce((n, s) => n + s.written, 0);
    expect(made(/^\s*INSERT INTO links |INSERT INTO link_totals/)).toBe(ROWS.newTombstone);
    expect(await counted(run.id)).toBe(before + m.written());
    expect(m.written()).toBe(ROWS.newTombstone + ROWS.call);

    const at = await counted(run.id);
    await send(run.id, [link("n1", { tags: ["Alpha", "beta", "alpha", "gamma"] })], {
      db: m.db,
    });
    expect(made(/^\s*INSERT INTO links |INSERT INTO link_totals/)).toBe(ROWS.newLink);
    expect(made(/INSERT INTO link_tags/)).toBe(3 * ROWS.tag);
    expect(m.written()).toBe(ROWS.newLink + 3 * ROWS.tag + ROWS.call);
    expect(await counted(run.id)).toBe(at + m.written());
    expect(await tagsOf("n1")).toEqual(["alpha", "beta", "gamma"]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("reads the run's date in the insert at one more row read, and writes no more", async () => {
    const run = await start("csv", fp("a"));
    const m = meter();
    await send(run.id, [link("d1", { created_at: T0 + 5 })], { db: m.db });
    const withDate = m.of(/^\s*INSERT INTO links /)[0] as Measured;
    await send(run.id, [link("d2")], { db: m.db });
    const without = m.of(/^\s*INSERT INTO links /)[0] as Measured;
    expect(without.written).toBe(withDate.written);
    expect(without.read - withDate.read).toBeLessThanOrEqual(1);
    expect((await linkRow("d2")).created_at).toBe(T0);
  });

  it("writes nothing when the batch does not fit the budget", async () => {
    const run = await start("csv", fp("a"));
    const before = await tables();
    const problem = await stopOf(
      send(run.id, [link("b1"), link("b2"), link("b3")], {
        config: { d1WriteBudget: ADMIN_RESERVE_ROWS + 10, maxClicksPerDay: 0 },
      }),
    );
    expect(problem).toBe("budget");
    expect(await tables()).toBe(before);
    // A batch that fits is written.
    await send(run.id, [link("b1")], {
      config: { d1WriteBudget: ADMIN_RESERVE_ROWS + 10, maxClicksPerDay: 0 },
    });
    expect((await linkRow("b1")).import_kind).toBe("csv");
  });
});

describe("a matched link: null keeps the stored value", () => {
  it("updates the date with a null offset, the offset with a null date, and nothing with both null", async () => {
    const run = await start("csv", fp("a"));
    await send(run.id, [link("m1", { created_at: T0 + 1, imported_click_offset: 5 })]);
    expect(await linkRow("m1")).toMatchObject({
      created_at: T0 + 1,
      imported_click_offset: 5,
      source: "csv-import",
      import_kind: "csv",
    });
    const m = meter();
    const check = async (o: Partial<ImportLinkInput>, rows: number) => {
      const at = await counted(run.id);
      const r = await send(run.id, [link("m1", o)], { db: m.db });
      expect(r).toEqual([{ slug: "m1", id: expect.any(Number), status: "matched" }]);
      expect(m.written()).toBe(rows + ROWS.call);
      expect(await counted(run.id)).toBe(at + m.written());
    };
    // A null offset and another date: the date changes, the offset stays.
    await check({ created_at: T0 + 2, imported_click_offset: null }, ROWS.changedCreated);
    expect(await linkRow("m1")).toMatchObject({ created_at: T0 + 2, imported_click_offset: 5 });
    // A null date and another offset: the offset changes (and sort_clicks), the date stays.
    await check({ created_at: null, imported_click_offset: 9 }, ROWS.changedOffset);
    expect(await linkRow("m1")).toMatchObject({ created_at: T0 + 2, imported_click_offset: 9 });
    // Both change: the rows of each change.
    await check(
      { created_at: T0 + 3, imported_click_offset: 11 },
      ROWS.changedCreated + ROWS.changedOffset,
    );
    expect(await linkRow("m1")).toMatchObject({ created_at: T0 + 3, imported_click_offset: 11 });
    // Both null: nothing changes.
    await check({ created_at: null, imported_click_offset: null }, 0);
    expect(await linkRow("m1")).toMatchObject({ created_at: T0 + 3, imported_click_offset: 11 });
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("gives a new link without a date the run's date, also when sent again or in a resumed run", async () => {
    const run = await start("csv", fp("a"));
    const later = T0 + 86_400_000;
    await send(run.id, [link("n1"), link("n2", { created_at: T0 - 7 })], { now: later });
    expect(await linkRow("n1")).toMatchObject({
      created_at: T0,
      updated_at: later,
      imported_click_offset: 0,
    });
    expect((await linkRow("n2")).created_at).toBe(T0 - 7);
    // The same batch again (a lost answer): the same date, no row written.
    const m = meter();
    await send(run.id, [link("n1"), link("n2", { created_at: T0 - 7 })], {
      now: later + 5,
      db: m.db,
    });
    expect(m.written()).toBe(ROWS.call);
    expect((await linkRow("n1")).created_at).toBe(T0);
    // The run pauses and goes on another day: a new link still gets the run's date.
    await env.DB.prepare("UPDATE import_runs SET status = 'paused' WHERE id = ?")
      .bind(run.id)
      .run();
    await send(run.id, [link("n3")], { now: later + 2 * 86_400_000 });
    expect((await linkRow("n3")).created_at).toBe(T0);
    expect(await one("SELECT status FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "running",
    });
  });

  it("writes no row when the same batch with tags and tombstones is sent again", async () => {
    const run = await start("bitly", fp("a"));
    const batch = [
      link("a1", { tags: ["x", "y"], imported_click_offset: 3, created_at: T0 + 1 }),
      link("a2", { deleted: true }),
      link("a3", { imported_click_offset: 0 }),
    ];
    expect((await send(run.id, batch)).map((r) => r.status)).toEqual([
      "created",
      "created",
      "created",
    ]);
    const before = await all("SELECT * FROM links ORDER BY id");
    const tagsBefore = await all("SELECT * FROM link_tags ORDER BY link_id, tag");
    const m = meter();
    expect((await send(run.id, batch, { db: m.db })).map((r) => r.status)).toEqual([
      "matched",
      "matched",
      "matched",
    ]);
    expect(m.written()).toBe(ROWS.call);
    expect(m.of(/INSERT INTO link_tags/)[0]?.written).toBe(0);
    expect(await all("SELECT * FROM links ORDER BY id")).toEqual(before);
    expect(await all("SELECT * FROM link_tags ORDER BY link_id, tag")).toEqual(tagsBefore);
  });
});

describe("tags", () => {
  it("go only to the links that the batch makes, by default", async () => {
    const run = await start("csv", fp("a"));
    await send(run.id, [link("t1")]);
    const r = await send(run.id, [link("t1", { tags: ["new"] }), link("t2", { tags: ["new"] })]);
    expect(r.map((x) => x.status)).toEqual(["matched", "created"]);
    expect(r[0]?.tagsOverLimit).toBeUndefined();
    expect(await tagsOf("t1")).toEqual([]);
    expect(await tagsOf("t2")).toEqual(["new"]);
  });

  it("with the setting, a matched link gets the missing tags and loses none, never past 20", async () => {
    const first = await start("csv", fp("a"));
    await send(first.id, [link("s1"), link("s2")]);
    await finishRun(ctxOf(first.id), { phase: "links", after: 0 }, { userId: null, ua: null });
    const add = async (slug: string, tags: string[]) => {
      const id = (await linkRow(slug)).id;
      await env.DB.batch(
        tags.map((t) =>
          env.DB.prepare("INSERT INTO link_tags (domain_id, link_id, tag) VALUES (?, ?, ?)").bind(
            domainId,
            id,
            t,
          ),
        ),
      );
    };
    // The owner added "mine" to s1 in CLCK. s2 has 18 tags.
    await add("s1", ["mine", "old"]);
    await add(
      "s2",
      Array.from({ length: 18 }, (_, i) => `t${i}`),
    );
    const run = await start("csv", fp("b"), { addTags: true });
    const m = meter();
    const at = await counted(run.id);
    const r = await send(
      run.id,
      [link("s1", { tags: ["old", "file"] }), link("s2", { tags: ["t0", "u1", "u2", "u3"] })],
      { db: m.db },
    );
    expect(r).toEqual([
      { slug: "s1", id: expect.any(Number), status: "matched" },
      { slug: "s2", id: expect.any(Number), status: "matched", tagsOverLimit: true },
    ]);
    expect(await tagsOf("s1")).toEqual(["file", "mine", "old"]);
    expect(await tagsOf("s2")).toHaveLength(18);
    expect(m.written()).toBe(ROWS.tag + ROWS.call);
    expect(await counted(run.id)).toBe(at + m.written());
  });

  it("a tag that breaks a rule, or more than 20 tags, refuses the link", () => {
    const c = (tags: string[]) => checkImportLink(link("x", { tags }), false);
    expect(c(["-bad"])).toMatchObject({ ok: false, code: "invalid_tag", field: "tags" });
    expect(c(["a".repeat(41)])).toMatchObject({ ok: false, code: "invalid_tag" });
    expect(c(Array.from({ length: 21 }, (_, i) => `t${i}`))).toMatchObject({
      ok: false,
      code: "invalid_tag",
    });
    expect(c(Array.from({ length: 21 }, () => "same"))).toMatchObject({ ok: true });
    // A tombstone keeps no tags, and its offset is 0.
    const tomb = checkImportLink(
      link("x", { tags: ["a"], deleted: true, imported_click_offset: 9 }),
      false,
    );
    expect(tomb).toMatchObject({ ok: true, link: { deleted: true, offset: 0 } });
    expect(tomb.ok && "tags" in tomb.link).toBe(false);
    // A YOURLS link has neither key, so its row is the same as before Phase 5.
    const plain = checkImportLink(link("x", { created_at: T0, imported_click_offset: 1 }), false);
    expect(plain.ok && Object.keys(plain.link).sort()).toEqual(
      [
        "created_at",
        "destination",
        "note",
        "offset",
        "slug",
        "title",
        "utm_campaign",
        "utm_content",
        "utm_extra",
        "utm_medium",
        "utm_source",
        "utm_term",
      ].sort(),
    );
  });
});

describe("tombstones", () => {
  it("are deleted links that do not redirect, and their slug cannot be made again", async () => {
    const run = await start("bitly", fp("a"));
    const now = Date.now();
    await send(run.id, [link("gone", { deleted: true, imported_click_offset: 40 })], { now });
    expect(await linkRow("gone")).toMatchObject({
      deleted_at: now,
      updated_at: now,
      imported_click_offset: 0,
      source: "csv-import",
      import_kind: "bitly",
    });
    const res = await exports.default.fetch(`${ORIGIN}/gone`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const admin = await api(`/domains/${domainId}/links`, {
      body: { slug: "gone", destination: "https://example.org/" },
      cookie: owner.cookie,
    });
    expect(admin.status).toBe(409);
    expect(await admin.json()).toMatchObject({ error: { code: "slug_taken_deleted" } });
    const token = await apiToken(domainId);
    const rest = await exports.default.fetch(`${ORIGIN}/api/v1/links`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "GONE", destination: "https://example.org/" }),
    });
    expect(rest.status).toBe(409);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("are made only on a free slug: an import never deletes a link, and never makes one live", async () => {
    const live = await start("bitly", fp("a"));
    await send(live.id, [link("mine")]);
    const adminId = await seedLink(domainId, "theirs", "https://example.com/theirs");
    await send(live.id, [link("tomb", { deleted: true })]);
    const before = await tables();
    const r = await send(live.id, [
      link("mine", { deleted: true }),
      link("theirs", { deleted: true }),
      link("tomb"),
    ]);
    expect(r.map((x) => x.status)).toEqual(["kept", "kept", "kept"]);
    const after = JSON.parse(await tables()) as Record<string, unknown[]>;
    const was = JSON.parse(before) as Record<string, unknown[]>;
    expect(after.links).toEqual(was.links);
    expect((await linkRow("mine")).deleted_at).toBeNull();
    expect((await linkRow("theirs")).id).toBe(adminId);
    expect((await linkRow("tomb")).deleted_at).not.toBeNull();
  });
});

describe("kinds", () => {
  it("a run matches only links of its own kind", async () => {
    const dest = (slug: string) => `https://example.com/${slug}`;
    await seedLink(domainId, "adm", dest("adm"));
    await env.DB.prepare(
      `INSERT INTO links (domain_id, slug, destination, status_code, source, imported_click_offset,
         created_at, updated_at) VALUES (?, 'yl', ?, 301, 'yourls-import', 2, 0, 0)`,
    )
      .bind(domainId, dest("yl"))
      .run();
    await env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, imported_click_offset FROM links WHERE domain_id = ? AND slug = 'yl'`,
    )
      .bind(domainId)
      .run();
    const bitly = await start("bitly", fp("a"));
    await send(bitly.id, [link("bl", { imported_click_offset: 1 })]);
    await finishRun(ctxOf(bitly.id), { phase: "links", after: 0 }, { userId: null, ua: null });

    const before = await all("SELECT * FROM links ORDER BY id");
    const csv = await start("csv", fp("b"));
    const items = ["adm", "yl", "bl"].map((s) =>
      link(s, { imported_click_offset: 7, created_at: T0 + 9, tags: ["t"] }),
    );
    expect((await send(csv.id, items)).map((r) => r.status)).toEqual(["kept", "kept", "kept"]);
    await finishRun(ctxOf(csv.id), { phase: "links", after: 0 }, { userId: null, ua: null });
    // The other way round: a Bitly run does not match a CSV link, and YOURLS matches none.
    const csv2 = await start("csv", fp("c"));
    await send(csv2.id, [link("cl", { imported_click_offset: 4 })]);
    await finishRun(ctxOf(csv2.id), { phase: "links", after: 0 }, { userId: null, ua: null });
    const bitly2 = await start("bitly", fp("d"));
    expect(
      (await send(bitly2.id, [link("cl", { imported_click_offset: 8 })])).map((r) => r.status),
    ).toEqual(["kept"]);
    await finishRun(ctxOf(bitly2.id), { phase: "links", after: 0 }, { userId: null, ua: null });
    const yourls = await start("yourls", fp("e"));
    expect(
      (
        await send(
          yourls.id,
          ["adm", "bl", "cl"].map((s) => link(s, { imported_click_offset: 8, created_at: T0 })),
        )
      ).map((r) => r.status),
    ).toEqual(["kept", "kept", "kept"]);
    const after = await all("SELECT * FROM links WHERE slug <> 'cl' ORDER BY id");
    expect(after).toEqual(before);
    expect(await linkRow("cl")).toMatchObject({ import_kind: "csv", imported_click_offset: 4 });
    expect(await all("SELECT * FROM link_tags")).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses totals and a cursor of finish for a link-only run, and its links for another kind", async () => {
    const run = await start("csv", fp("a"));
    expect(await stopOf(writeTotalsBatch(ctxOf(run.id), [], [], 0))).toBe("wrong_kind");
    expect(
      await stopOf(finishStep(ctxOf(run.id), { phase: "domain" }, { userId: null, ua: null })),
    ).toBe("wrong_kind");
    expect(await stopOf(send(run.id, [link("x")], { kind: "bitly" }))).toBe("wrong_kind");
    expect(await stopOf(send(run.id, [link("x")], { kind: "yourls" }))).toBe("wrong_kind");
    expect(await all("SELECT * FROM links")).toEqual([]);
  });
});

describe("one open run that writes (Q131)", () => {
  /** The run row and its counters. */
  const runRow = (id: number) => one("SELECT * FROM import_runs WHERE id = ?", id);

  it("a CSV run beside an open YOURLS run writes nothing, and the YOURLS run is not changed", async () => {
    const yourls = await start("yourls", fp("a"));
    await send(yourls.id, [link("y1", { created_at: T0, imported_click_offset: 1 })]);
    const yRow = await runRow(yourls.id);
    const csv = await start("csv", fp("b"));
    const before = await tables();
    const m = meter();
    expect(await stopOf(send(csv.id, [link("c1")], { db: m.db }))).toBe("import_open");
    expect(await tables()).toBe(before);
    expect(await runRow(yourls.id)).toEqual(yRow);
    // The gate in SQL refuses it too, not only the check before the batch.
    await expect(gateBatch(csv.id, "links", "csv")).rejects.toThrow();
    expect(await tables()).toBe(before);
  });

  it("a YOURLS run beside an open CSV run is refused at the start and by the gate", async () => {
    const csv = await start("csv", fp("a"));
    await send(csv.id, [link("c1")]);
    const cRow = await runRow(csv.id);
    const started = await api(`/domains/${domainId}/import/runs`, {
      body: { ...yourlsStart(fp("b")) },
      cookie: owner.cookie,
    });
    expect(started.status).toBe(409);
    expect(await started.json()).toMatchObject({
      error: { code: "import_open" },
      run: { id: csv.id, kind: "csv" },
    });
    // A run row anyway (the CLI, or a race): its links and its totals are refused.
    const yourls = await start("yourls", fp("b"));
    const before = await tables();
    expect(
      await stopOf(send(yourls.id, [link("y1", { created_at: T0, imported_click_offset: 0 })])),
    ).toBe("import_open");
    expect(await stopOf(writeTotalsBatch(ctxOf(yourls.id), [], [], 0))).toBe("import_open");
    const res = await api(`/domains/${domainId}/import/runs/${yourls.id}/links`, {
      body: {
        start: 0,
        links: [
          {
            slug: "y2",
            destination: "https://example.com/y2",
            title: null,
            created_at: T0,
            imported_click_offset: 0,
          },
        ],
      },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "import_open" } });
    await expect(gateBatch(yourls.id, "write", "yourls")).rejects.toThrow();
    expect(await tables()).toBe(before);
    expect(await runRow(csv.id)).toEqual(cRow);
  });

  it("a CSV or Bitly run beside an open CSV run with another file is refused", async () => {
    const csv = await start("csv", fp("a"));
    await send(csv.id, [link("c1")]);
    const bitly = await start("bitly", fp("b"));
    const csv2 = await start("csv", fp("c"));
    const before = await tables();
    expect(await stopOf(send(bitly.id, [link("b1")]))).toBe("import_open");
    expect(await stopOf(send(csv2.id, [link("c2")]))).toBe("import_open");
    expect(await stopOf(finishRun(ctxOf(csv2.id), { phase: "links", after: 0 }, ev))).toBe(
      "import_open",
    );
    expect(await tables()).toBe(before);
    // The owner stops the first two: the third goes on.
    expect(await stopRun(env.DB, { domainId, runId: csv.id, now: Date.now() }, ev)).toBe(true);
    expect(await stopRun(env.DB, { domainId, runId: bitly.id, now: Date.now() }, ev)).toBe(true);
    expect((await send(csv2.id, [link("c2")]))[0]?.status).toBe("created");
  });

  it("the same file and settings again: the newer run goes on and ends the older one", async () => {
    const older = await start("csv", fp("a"));
    await send(older.id, [link("c1")]);
    const newer = await start("csv", fp("a"));
    const m = meter();
    const at = await counted(newer.id);
    expect(
      (await send(newer.id, [link("c1"), link("c2")], { db: m.db })).map((r) => r.status),
    ).toEqual(["matched", "created"]);
    expect(await one("SELECT status FROM import_runs WHERE id = ?", older.id)).toEqual({
      status: "stopped",
    });
    // The stopped run is counted: 1 row.
    expect(m.written()).toBe(ROWS.newLink + ROWS.call + 1);
    expect(await counted(newer.id)).toBe(at + m.written());
  });

  it("a CSV run on a domain that holds a YOURLS import changes none of its numbers", async () => {
    const yourls = await start("yourls", fp("a"));
    await send(yourls.id, [link("y1", { created_at: T0, imported_click_offset: 6 })]);
    const yId = (await linkRow("y1")).id;
    const today = dayOf(Date.now());
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO daily_link_stats (domain_id, link_id, day, imported) VALUES (?, ?, ?, 3)",
      ).bind(domainId, yId, today - 3),
      env.DB.prepare(
        `INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, imported)
         VALUES (?, ?, ?, 'country', 'US', 3)`,
      ).bind(domainId, yId, today - 3),
    ]);
    await finishAll(yourls.id);
    const keep = async () =>
      JSON.stringify([
        await all("SELECT * FROM settings WHERE domain_id = ? ORDER BY key", domainId),
        await all("SELECT * FROM daily_link_stats ORDER BY 1, 2, 3"),
        await all("SELECT * FROM daily_dim_stats ORDER BY 1, 2, 3"),
        await all("SELECT * FROM daily_domain_stats ORDER BY 1, 2"),
        await all("SELECT * FROM link_totals WHERE link_id = ?", yId),
        await all("SELECT * FROM links WHERE source = 'yourls-import'"),
        await all("SELECT * FROM clicks"),
      ]);
    const before = await keep();
    expect(before).toContain(fp("a"));
    const csv = await start("csv", fp("b"));
    const r = await send(csv.id, [
      link("y1", { imported_click_offset: 0, created_at: T0 + 1 }),
      link("c1", { imported_click_offset: 2 }),
    ]);
    expect(r.map((x) => x.status)).toEqual(["kept", "created"]);
    expect((await finishRun(ctxOf(csv.id), { phase: "links", after: 0 }, ev)).done).toBe(true);
    expect(await keep()).toBe(before);
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
  });

  it("a YOURLS run after a CSV import keeps every CSV link", async () => {
    const csv = await start("csv", fp("a"));
    await send(csv.id, [link("k1", { imported_click_offset: 3 })]);
    await finishRun(ctxOf(csv.id), { phase: "links", after: 0 }, ev);
    const before = await linkRow("k1");
    const yourls = await start("yourls", fp("b"));
    const r = await send(yourls.id, [
      link("k1", { created_at: T0, imported_click_offset: 9 }),
      link("y1", { created_at: T0, imported_click_offset: 1 }),
    ]);
    expect(r.map((x) => x.status)).toEqual(["kept", "created"]);
    expect(await linkRow("k1")).toEqual(before);
    // The YOURLS run took the holder, as in Phase 2.
    expect(
      await one(
        "SELECT value FROM settings WHERE domain_id = ? AND key = 'import_fingerprint'",
        domainId,
      ),
    ).toEqual({ value: fp("b") });
  });

  it("a CSV run waits while the YOURLS numbers are removed, and goes on after; clear never stops it", async () => {
    const yourls = await start("yourls", fp("a"));
    await send(yourls.id, [link("y1", { created_at: T0, imported_click_offset: 4 })]);
    await finishAll(yourls.id);
    const csv = await start("csv", fp("b"));
    await send(csv.id, [link("c1")]);
    // A YOURLS run row of another file (the CLI): clear stops it, and not the CSV run.
    const other = await start("yourls", fp("c"));
    const clear = (cursor: string | null) =>
      api(`/domains/${domainId}/import/runs/${yourls.id}/clear`, {
        body: { confirm: HOST, cursor },
        cookie: owner.cookie,
      });
    const first = await clear(null);
    expect(first.status).toBe(200);
    const step = (await first.json()) as { done: boolean; cursor: string | null };
    expect(await one("SELECT status FROM import_runs WHERE id = ?", other.id)).toEqual({
      status: "stopped",
    });
    expect(await one("SELECT status FROM import_runs WHERE id = ?", csv.id)).toEqual({
      status: "running",
    });
    const before = await tables();
    expect(await stopOf(send(csv.id, [link("c2")]))).toBe("clearing");
    const refused = await api(`/domains/${domainId}/import/runs/${csv.id}/finish`, {
      body: { cursor: null },
      cookie: owner.cookie,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "import_clearing" } });
    expect(await tables()).toBe(before);
    let cursor = step.cursor;
    for (let i = 0; i < 20 && cursor !== null; i++) {
      const res = await clear(cursor);
      expect(res.status).toBe(200);
      const s = (await res.json()) as { done: boolean; cursor: string | null };
      if (s.done) break;
      cursor = s.cursor;
    }
    expect((await linkRow("y1")).imported_click_offset).toBe(0);
    expect((await send(csv.id, [link("c2", { imported_click_offset: 5 })]))[0]?.status).toBe(
      "created",
    );
    expect(await one("SELECT status FROM import_runs WHERE id = ?", csv.id)).toEqual({
      status: "running",
    });
    expect((await linkRow("c2")).imported_click_offset).toBe(5);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("the gate in SQL refuses each case for itself", async () => {
    const csv = await start("csv", fp("a"));
    // Alone: the gate of its own kind passes, another kind is refused.
    await gateBatch(csv.id, "links", "csv");
    await expect(gateBatch(csv.id, "links", "bitly")).rejects.toThrow();
    await expect(gateBatch(csv.id, "write", "yourls")).rejects.toThrow();
    await expect(gateBatch(csv.id, "clear", "yourls")).rejects.toThrow();
    // A paused run writes; a stopped or done run does not.
    await env.DB.prepare("UPDATE import_runs SET status = 'paused' WHERE id = ?")
      .bind(csv.id)
      .run();
    await gateBatch(csv.id, "links", "csv");
    // The domain is clearing.
    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (?, 'import_fingerprint', 'clearing')",
    )
      .bind(domainId)
      .run();
    await expect(gateBatch(csv.id, "links", "csv")).rejects.toThrow();
    await env.DB.prepare("DELETE FROM settings WHERE domain_id = ?").bind(domainId).run();
    // A YOURLS holder does not stop a link-only run.
    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (?, 'import_fingerprint', ?)",
    )
      .bind(domainId, fp("9"))
      .run();
    await gateBatch(csv.id, "links", "csv");
    // Another open run of another file.
    const other = await start("bitly", fp("b"));
    await expect(gateBatch(csv.id, "links", "csv")).rejects.toThrow();
    await expect(gateBatch(other.id, "links", "bitly")).rejects.toThrow();
    await stopRun(env.DB, { domainId, runId: other.id, now: Date.now() }, ev);
    await gateBatch(csv.id, "links", "csv");
    await env.DB.prepare("UPDATE import_runs SET status = 'done' WHERE id = ?").bind(csv.id).run();
    await expect(gateBatch(csv.id, "links", "csv")).rejects.toThrow();
    expect(await all("SELECT * FROM write_usage WHERE clicks_stopped = 2")).toEqual([]);
  });
});

/** Runs the gate of a batch alone, with 0 rows. It throws when the gate refuses. */
async function gateBatch(runId: number, mode: GateMode, kind: ImportKind): Promise<void> {
  const s = gateStatement(
    {
      domainId,
      runId,
      today: dayOf(Date.now()),
      limits: { budget: 0, reserve: 0, maxClicks: 0 },
    },
    0,
    mode,
    kind,
  );
  await env.DB.batch([env.DB.prepare(s.sql).bind(...s.params)]);
}

const ev = { userId: null, ua: null } as const;

/** A YOURLS start body for the admin route, with an empty report. */
function yourlsStart(fingerprint: string) {
  return {
    kind: "yourls",
    fingerprint,
    settings: {
      prefix: "yourls_",
      convert: 36,
      phpTimeZone: "UTC",
      mysqlTimeZone: "UTC",
      dims: "basic",
      choices: {},
      maxRowsPerDay: 0,
    },
    report: {
      yourlsVersion: null,
      counts: {
        links: 0,
        create: 0,
        rename: 0,
        match: 0,
        keep: 0,
        skip: 0,
        logRows: 0,
        logRowsImported: 0,
        logRowsBots: 0,
        dayRows: 0,
        dimRows: 0,
      },
      span: { first: null, last: null, days: 0 },
      writes: { rows: 0 },
      sequential: { nextId: "1000", reservedWithoutLink: null },
    },
    linksTotal: 1,
    totalsTotal: 0,
  };
}

describe("the routes and a link-only run", () => {
  it("clear with a link-only run is 400 no_clear, and nothing changes", async () => {
    const run = await start("csv", fp("a"));
    await send(run.id, [link("c1", { imported_click_offset: 3 })]);
    const before = await tables();
    const res = await api(`/domains/${domainId}/import/runs/${run.id}/clear`, {
      body: { confirm: HOST, cursor: null },
      cookie: owner.cookie,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "no_clear" } });
    // A later step with a made-up cursor: the gate refuses it too.
    const later = await api(`/domains/${domainId}/import/runs/${run.id}/clear`, {
      body: { confirm: HOST, cursor: "end" },
      cookie: owner.cookie,
    });
    expect(later.status).toBe(400);
    expect(await later.json()).toMatchObject({ error: { code: "no_clear" } });
    expect(await tables()).toBe(before);
  });

  it("totals with a link-only run is 400 no_totals; finish marks it as done", async () => {
    const run = await start("bitly", fp("a"));
    await send(run.id, [link("c1")]);
    const before = await tables();
    const totals = await api(`/domains/${domainId}/import/runs/${run.id}/totals`, {
      body: { start: 0, days: [], dims: [] },
      cookie: owner.cookie,
    });
    expect(totals.status).toBe(400);
    expect(await totals.json()).toMatchObject({ error: { code: "no_totals" } });
    expect(await tables()).toBe(before);
    const finish = await api(`/domains/${domainId}/import/runs/${run.id}/finish`, {
      body: { cursor: null },
      cookie: owner.cookie,
    });
    expect(finish.status).toBe(200);
    expect(await finish.json()).toEqual({ done: true, cursor: null });
    expect(await one("SELECT status FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "done",
    });
    expect(
      await all("SELECT user_id, target FROM auth_events WHERE type = 'import_finished'"),
    ).toEqual([{ user_id: owner.userId, target: HOST }]);
  });
});

describe("the start and the stop of a run", () => {
  const keys = () =>
    all("SELECT key, value FROM settings WHERE domain_id = ? ORDER BY key", domainId);

  it("a link-only start never writes the YOURLS keyword numbers", async () => {
    for (const kind of ["csv", "bitly"] as const) {
      await beginRun(
        env.DB,
        { ...newRun(kind, fp(kind === "csv" ? "a" : "b")), nextId: "123456", convert: 62 },
        { hostname: HOST, userId: owner.userId, ua: null },
      );
      expect(await keys()).toEqual([]);
      await env.DB.prepare("UPDATE import_runs SET status = 'stopped'").run();
    }
    // When they exist, they stay as they are.
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO settings (domain_id, key, value) VALUES (?, 'yourls_next_id', '50')",
      ).bind(domainId),
      env.DB.prepare(
        "INSERT INTO settings (domain_id, key, value) VALUES (?, 'yourls_convert', '36')",
      ).bind(domainId),
    ]);
    await startRun(env.DB, { ...newRun("csv", fp("c")), nextId: "99999", convert: 62 });
    expect(await keys()).toEqual([
      { key: "yourls_convert", value: "36" },
      { key: "yourls_next_id", value: "50" },
    ]);
    // A YOURLS start stores them, as in Phase 2.
    await env.DB.prepare("UPDATE import_runs SET status = 'stopped'").run();
    await startRun(env.DB, { ...newRun("yourls", fp("d")), nextId: "99999", convert: 62 });
    expect(await keys()).toEqual([
      { key: "yourls_convert", value: "62" },
      { key: "yourls_next_id", value: "99999" },
    ]);
  });

  it("reset needs the typed domain name, and writes its audit row before the run", async () => {
    const reset = newRun("csv", fp("a"), { clicks: "reset" });
    for (const confirm of [undefined, null, "", "   ", "links.example.co", "LINKS.EXAMPLE.COM"]) {
      await expect(
        beginRun(env.DB, reset, { hostname: HOST, userId: owner.userId, ua: null, confirm }),
      ).rejects.toThrow(ConfirmMismatch);
    }
    expect(await all("SELECT * FROM import_runs")).toEqual([]);
    expect(await all("SELECT * FROM auth_events WHERE type LIKE 'import_%'")).toEqual([]);
    // A YOURLS run has no reset.
    await expect(
      beginRun(env.DB, newRun("yourls", fp("b"), { clicks: "reset" }), {
        hostname: HOST,
        userId: owner.userId,
        ua: null,
        confirm: HOST,
      }),
    ).rejects.toThrow(RangeError);
    const run = await beginRun(env.DB, reset, {
      hostname: HOST,
      userId: owner.userId,
      ua: null,
      confirm: ` ${HOST} `,
    });
    expect(
      await all(
        "SELECT type, user_id, target FROM auth_events WHERE type LIKE 'import_%' ORDER BY id",
      ),
    ).toEqual([
      { type: "import_offsets_reset", user_id: owner.userId, target: HOST },
      { type: "import_started", user_id: owner.userId, target: HOST },
    ]);
    const events = await all<{ created_at: number }>(
      "SELECT created_at FROM auth_events WHERE type LIKE 'import_%' ORDER BY id",
    );
    expect(events.every((e) => e.created_at <= run.created_at)).toBe(true);
  });

  it("reset sets the offsets of its own kind in the file to 0, inside the budget", async () => {
    const first = await start("csv", fp("a"));
    await send(first.id, [
      link("r1", { imported_click_offset: 10 }),
      link("r2", { imported_click_offset: 20 }),
      link("r3", { imported_click_offset: 30 }),
    ]);
    await finishRun(ctxOf(first.id), { phase: "links", after: 0 }, ev);
    const bitly = await start("bitly", fp("b"));
    await send(bitly.id, [link("b1", { imported_click_offset: 40 })]);
    await finishRun(ctxOf(bitly.id), { phase: "links", after: 0 }, ev);

    const run = await beginRun(env.DB, newRun("csv", fp("c"), { clicks: "reset" }), {
      hostname: HOST,
      userId: owner.userId,
      ua: null,
      confirm: HOST,
    });
    // The batch says 99: the stored setting decides, so it is 0.
    const items = [
      link("r1", { imported_click_offset: 99 }),
      link("r2", { imported_click_offset: 99 }),
      link("b1", { imported_click_offset: 99 }),
      link("r4", { imported_click_offset: 99 }),
    ];
    const tight = {
      d1WriteBudget: ADMIN_RESERVE_ROWS + 2 * ROWS.changedOffset,
      maxClicksPerDay: 0,
    };
    const before = await tables();
    expect(await stopOf(send(run.id, items, { config: tight }))).toBe("budget");
    expect(await tables()).toBe(before);
    const m = meter();
    const r = await send(run.id, items, { db: m.db });
    expect(r.map((x) => x.status)).toEqual(["matched", "matched", "kept", "created"]);
    expect(m.written()).toBe(2 * ROWS.changedOffset + ROWS.newLink + ROWS.call);
    const offsets = await all<{ slug: string; imported_click_offset: number }>(
      "SELECT slug, imported_click_offset FROM links WHERE domain_id = ? ORDER BY slug",
      domainId,
    );
    expect(offsets).toEqual([
      { slug: "b1", imported_click_offset: 40 },
      { slug: "r1", imported_click_offset: 0 },
      { slug: "r2", imported_click_offset: 0 },
      { slug: "r3", imported_click_offset: 30 },
      { slug: "r4", imported_click_offset: 0 },
    ]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("keep: a new link gets 0 and a matched link keeps its offset", async () => {
    const first = await start("csv", fp("a"));
    await send(first.id, [link("k1", { imported_click_offset: 10 })]);
    await finishRun(ctxOf(first.id), { phase: "links", after: 0 }, ev);
    const run = await start("csv", fp("b"), { clicks: "keep" });
    await send(run.id, [
      link("k1", { imported_click_offset: 99 }),
      link("k2", { imported_click_offset: 99 }),
    ]);
    expect((await linkRow("k1")).imported_click_offset).toBe(10);
    expect((await linkRow("k2")).imported_click_offset).toBe(0);
  });

  it("stop writes the audit row first, and a stopped run takes no batch", async () => {
    const run = await start("csv", fp("a"));
    expect(
      await stopRun(
        env.DB,
        { domainId, runId: run.id, now: Date.now() },
        {
          userId: owner.userId,
          ua: "Firefox on macOS",
        },
      ),
    ).toBe(true);
    const events = await all(
      "SELECT type, user_id, target, ua_summary, created_at FROM auth_events WHERE type = 'import_stopped'",
    );
    expect(events).toEqual([
      {
        type: "import_stopped",
        user_id: owner.userId,
        target: HOST,
        ua_summary: "Firefox on macOS",
        created_at: expect.any(Number),
      },
    ]);
    const row = await one<{ status: string; updated_at: number }>(
      "SELECT status, updated_at FROM import_runs WHERE id = ?",
      run.id,
    );
    expect(row.status).toBe("stopped");
    expect((events[0] as { created_at: number }).created_at).toBeLessThanOrEqual(row.updated_at);
    const before = await tables();
    expect(await stopOf(send(run.id, [link("x")]))).toBe("not_open");
    // A run that is not open: no audit row, no change.
    expect(await stopRun(env.DB, { domainId, runId: run.id, now: Date.now() }, ev)).toBe(false);
    expect(
      await stopRun(env.DB, { domainId: domainId + 1, runId: run.id, now: Date.now() }, ev),
    ).toBe(false);
    expect(await tables()).toBe(before);
  });
});

describe("what an import never does", () => {
  it("makes no webhook event, no destination history, no click row, and refuses reserved slugs", async () => {
    await makeWebhook(domainId, {
      events: ["links.created", "links.updated", "links.deleted", "link.click_threshold"],
    });
    const run = await start("csv", fp("a"), { addTags: true });
    await send(run.id, [link("w1", { tags: ["a"], imported_click_offset: 2 })]);
    await send(run.id, [link("w1", { tags: ["b"], imported_click_offset: 3 })]);
    await finishRun(ctxOf(run.id), { phase: "links", after: 0 }, ev);
    expect(await deliveryRows()).toEqual([]);
    expect(await all("SELECT * FROM destination_history")).toEqual([]);
    for (const t of ["clicks", "daily_link_stats", "daily_dim_stats", "daily_domain_stats"]) {
      expect(await all(`SELECT * FROM ${t}`), t).toEqual([]);
    }
    expect(await all("SELECT * FROM settings WHERE domain_id = ?", domainId)).toEqual([]);
    for (const segment of RESERVED_SEGMENTS) {
      for (const slug of [
        segment,
        segment.toUpperCase(),
        segment[0]?.toUpperCase() + segment.slice(1),
      ]) {
        expect(checkImportLink(link(slug), false), slug).toMatchObject({
          ok: false,
          code: "slug_reserved",
        });
      }
    }
    for (const slug of [".", "..", "a/b", "a~", "a b", "x".repeat(101)]) {
      expect(checkImportLink(link(slug), true).ok, slug).toBe(false);
    }
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
  });
});

describe("rows read by a links batch", () => {
  /**
   * The rows read by each statement of a batch of 100 links (50 matched with a new offset and
   * a new date, 50 new, 3 tags each, "Add tags to links that exist") on a domain with `size`
   * links of the run's kind, each with one tag. Plus the read of the plan.
   */
  async function readsAt(size: number, kind: ImportKind) {
    await resetDb();
    owner = await setupOwner();
    domainId = (await one<{ id: number }>("SELECT id FROM domains WHERE hostname = ?", HOST)).id;
    const own = kind === "yourls" ? ["yourls-import", null] : ["csv-import", kind];
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO links (domain_id, slug, destination, status_code, source, import_kind,
         created_at, updated_at)
       SELECT ?1, 's' || i, 'https://example.com/' || i, 301, ?3, ?4, i, i FROM n`,
    )
      .bind(domainId, size, own[0], own[1])
      .run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO link_totals (domain_id, link_id, sort_clicks) SELECT domain_id, id, 0 FROM links",
      ),
      env.DB.prepare(
        "INSERT INTO link_tags (domain_id, link_id, tag) SELECT domain_id, id, 'old' FROM links",
      ),
    ]);
    const run = await start(kind, fp("a"), { addTags: true });
    const items = Array.from({ length: 100 }, (_, i) =>
      link(i < 50 ? `s${i + 1}` : `new${i}`, {
        destination: `https://example.com/${i < 50 ? i + 1 : i}`,
        created_at: T0,
        imported_click_offset: 2,
        tags: kind === "yourls" ? null : ["a", "b", "c"],
      }),
    );
    const m = meter();
    const r = await send(run.id, items, { db: m.db });
    expect(r.filter((x) => x.status === "matched")).toHaveLength(50);
    expect(r.filter((x) => x.status === "created")).toHaveLength(50);
    if (kind !== "yourls") expect(await tagsOf("s1")).toEqual(["a", "b", "c", "old"]);
    const reads = m.batches.flatMap((b) =>
      b.map((s) => ({ sql: s.sql.trim().slice(0, 40), read: s.read })),
    );
    return reads;
  }

  for (const kind of ["csv", "yourls"] as const) {
    it(`does not walk the links of the domain (${kind})`, async () => {
      const small = await readsAt(100, kind);
      const large = await readsAt(5000, kind);
      expect(large.map((s) => s.sql)).toEqual(small.map((s) => s.sql));
      large.forEach((s, i) => {
        // The same batch reads the same rows, give or take an index level.
        expect(s.read - (small[i]?.read ?? 0), s.sql).toBeLessThanOrEqual(10);
        // About the batch, never the domain: at most a few rows for each link or tag.
        expect(s.read, s.sql).toBeLessThan(3000);
      });
    });
  }
});

describe("the batches of the file importers", () => {
  /** The links of the domain as a dry run reads them: the CLI's statement, page by page. */
  async function existingLinks(): Promise<Map<string, ExistingLink>> {
    const out = new Map<string, ExistingLink>();
    let after = "";
    for (;;) {
      const s = existingLinksStatement(domainId, after, 1000);
      const page = await all<{
        slug: string;
        destination: string;
        source: string;
        deleted: number;
        import_kind: string | null;
        offset: number;
      }>(s.sql, ...s.params);
      for (const r of page) {
        out.set(r.slug, {
          destination: r.destination,
          source: r.source,
          deleted: r.deleted === 1,
          importKind: r.import_kind,
          offset: r.offset,
        });
      }
      if (page.length < 1000) return out;
      after = (page[page.length - 1] as { slug: string }).slug;
    }
  }

  /** A domain with `size` links of the kind `kind`, `s1` to `s<size>`, each with one tag. */
  async function seedDomain(size: number, kind: "csv" | "bitly"): Promise<void> {
    await resetDb();
    owner = await setupOwner();
    domainId = (await one<{ id: number }>("SELECT id FROM domains WHERE hostname = ?", HOST)).id;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO links (domain_id, slug, destination, status_code, source, import_kind,
         created_at, updated_at)
       SELECT ?1, 's' || i, 'https://example.com/' || i, 301, 'csv-import', ?3, i, i FROM n`,
    )
      .bind(domainId, size, kind)
      .run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO link_totals (domain_id, link_id, sort_clicks) SELECT domain_id, id, 0 FROM links",
      ),
      env.DB.prepare(
        "INSERT INTO link_tags (domain_id, link_id, tag) SELECT domain_id, id, 'old' FROM links",
      ),
    ]);
  }

  interface BatchMeasure {
    written: number;
    counted: number;
    reads: { sql: string; read: number }[];
  }

  /** Writes a dry run with the importer's own batches, as the admin route sends them. */
  async function importDry(dry: LinksDryRun, runId: number) {
    const m = meter();
    const batches: BatchMeasure[] = [];
    const writer: ImportWriter = {
      writeLinks: async (batch) => {
        const before = await counted(runId);
        const calls = m.batches.length;
        const rows = rowsOf(batch.links);
        const r = await writeLinkBatch(
          ctxOf(runId, { db: m.db }),
          rows,
          batch.start + rows.length,
          owner.userId,
        );
        batches.push({
          written: m.written(),
          counted: (await counted(runId)) - before,
          // Every statement of the batch: the run state, the plan, and the write.
          reads: m.batches
            .slice(calls)
            .flat()
            .map((s) => ({ sql: s.sql.trim().slice(0, 40), read: s.read })),
        });
        return r;
      },
      writeTotals: async () => {
        throw new Error("A link-only run sends no totals.");
      },
    };
    const summary = await writeLinksImport(dry, writer);
    return { summary, batches };
  }

  /** 100 matched links with a new offset and date, 100 new links with 3 tags, 50 without. */
  function csvFile(): string {
    const lines = ["slug,destination,tags,clicks,created_at"];
    for (let i = 1; i <= 100; i++) lines.push(`s${i},https://example.com/${i},,5,2026-01-02`);
    for (let i = 1; i <= 100; i++) lines.push(`n${i},https://example.com/n${i},a;b;c,2,`);
    for (let i = 1; i <= 50; i++) lines.push(`t${i},https://example.com/t${i},,,`);
    lines.push("ADMIN,https://example.com/admin,,,");
    return lines.join("\n");
  }

  async function csvAt(size: number) {
    await seedDomain(size, "csv");
    const csvSettings = { ...DEFAULT_CSV_SETTINGS, clicks: "import" as const };
    const context = { caseSensitive: false, now: Date.now(), existing: await existingLinks() };
    const dry = await csvDryRun(() => [csvFile()], csvSettings, context);
    expect(dry.report.blockers).toEqual([]);
    const run = await start("csv", fp("a"), csvSettings);
    const result = await importDry(dry, run.id);
    await finishRun(ctxOf(run.id), parseFinishCursor(null), ev);
    return { dry, run, ...result };
  }

  it("count exactly the rows that D1 writes, and the dry run's estimate is the run's total", async () => {
    const { dry, run, summary, batches } = await csvAt(100);
    expect(summary.links).toEqual({ created: 150, matched: 100, kept: 0, refused: 0 });
    expect(batches).toHaveLength(3);
    for (const b of batches) {
      expect(b.counted).toBe(b.written);
      expect(b.reads.length).toBeGreaterThanOrEqual(8);
    }
    const total = (
      await one<{ rows_written: number }>(
        "SELECT rows_written FROM import_runs WHERE id = ?",
        run.id,
      )
    ).rows_written;
    expect(total).toBe(dry.report.writes.rows);
    expect(await tagsOf("n1")).toEqual(["a", "b", "c"]);
    expect(await tagsOf("s1")).toEqual(["old"]);
    expect(await linkRow("s1")).toMatchObject({
      imported_click_offset: 5,
      created_at: Date.UTC(2026, 0, 2),
    });
    expect(await linkRow("t1")).toMatchObject({ imported_click_offset: 0, created_at: T0 });
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("read the same rows for each batch at 5,000 links as at 100", async () => {
    const small = await csvAt(100);
    const large = await csvAt(5000);
    const reads = (x: typeof small) => x.batches.flatMap((b) => b.reads);
    expect(reads(large).map((s) => s.sql)).toEqual(reads(small).map((s) => s.sql));
    reads(large).forEach((s, i) => {
      expect(s.read - (reads(small)[i]?.read ?? 0), s.sql).toBeLessThanOrEqual(10);
      expect(s.read, s.sql).toBeLessThan(3000);
    });
    // And the rows written do not grow with the domain either.
    expect(large.batches.map((b) => b.written)).toEqual(small.batches.map((b) => b.written));
  });

  /** 50 matched links, 50 new rows with a custom back-half, 20 deleted rows with one. */
  function bitlyFile(): string {
    const lines = ["Link,Custom Link,Date Created,Title,Destination URL,Engagements,Status"];
    for (let i = 1; i <= 50; i++) {
      lines.push(`https://${HOST}/s${i},,1/2/2026,T,https://example.com/${i},4,Active`);
    }
    for (let i = 1; i <= 50; i++) {
      lines.push(
        `https://${HOST}/r${i},${HOST}/c${i},1/2/2026,T,https://example.com/r${i},9,Active`,
      );
    }
    for (let i = 1; i <= 20; i++) {
      lines.push(
        `https://${HOST}/g${i},https://${HOST}/gc${i},1/2/2026,T,https://example.com/g${i},3,Deleted`,
      );
    }
    lines.push("https://bit.ly/other,,1/2/2026,T,https://example.com/o,1,Active");
    return lines.join("\n");
  }

  async function bitlyAt(size: number, fingerprint = fp("a")) {
    if (size > 0) await seedDomain(size, "bitly");
    const context = {
      caseSensitive: false,
      now: Date.now(),
      hostname: HOST,
      existing: await existingLinks(),
    };
    const dry = await bitlyDryRun(() => [bitlyFile()], DEFAULT_BITLY_SETTINGS, context);
    expect(dry.report.blockers).toEqual([]);
    const run = await start("bitly", fingerprint, DEFAULT_BITLY_SETTINGS);
    const result = await importDry(dry, run.id);
    await finishRun(ctxOf(run.id), parseFinishCursor(null), ev);
    return { dry, run, ...result };
  }

  it("Bitly: count two links of a row and tombstones exactly, and read the same at 5,000 links", async () => {
    const small = await bitlyAt(100);
    expect(small.summary.links).toEqual({ created: 140, matched: 50, kept: 0, refused: 0 });
    expect(small.dry.report.counts).toMatchObject({ tombstones: 40, send: 190 });
    for (const b of small.batches) expect(b.counted).toBe(b.written);
    const total = (
      await one<{ rows_written: number }>(
        "SELECT rows_written FROM import_runs WHERE id = ?",
        small.run.id,
      )
    ).rows_written;
    expect(total).toBe(small.dry.report.writes.rows);
    expect(await linkRow("c1")).toMatchObject({
      import_kind: "bitly",
      imported_click_offset: 9,
      deleted_at: null,
    });
    expect(await linkRow("r1")).toMatchObject({ imported_click_offset: 0 });
    const tomb = await linkRow("gc1");
    expect(tomb.deleted_at).not.toBeNull();
    expect(tomb.imported_click_offset).toBe(0);
    expect(await tagsOf("c1")).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);

    // The same export again: every link is matched, and the batches write no link row.
    const before = await tables();
    const again = await bitlyAt(0, fp("b"));
    expect(again.summary.links.matched).toBe(190);
    for (const b of again.batches) expect(b.written).toBe(ROWS.call);
    const strip = (t: string) => {
      const o = JSON.parse(t) as Record<string, unknown>;
      return JSON.stringify([o.links, o.link_tags, o.link_totals]);
    };
    expect(strip(await tables())).toBe(strip(before));

    const large = await bitlyAt(5000);
    const reads = (x: typeof small) => x.batches.flatMap((b) => b.reads);
    expect(reads(large).map((r) => r.sql)).toEqual(reads(small).map((r) => r.sql));
    reads(large).forEach((r, i) => {
      expect(r.read - (reads(small)[i]?.read ?? 0), r.sql).toBeLessThanOrEqual(10);
      expect(r.read, r.sql).toBeLessThan(3000);
    });
    expect(large.batches.map((b) => b.written)).toEqual(small.batches.map((b) => b.written));
  });

  it("plan only `match` the second time, and those batches write no link, tag, or offset", async () => {
    const first = await csvAt(100);
    const context = { caseSensitive: false, now: Date.now(), existing: await existingLinks() };
    const csvSettings = { ...DEFAULT_CSV_SETTINGS, clicks: "import" as const };
    const again = await csvDryRun(() => [csvFile()], csvSettings, context);
    expect(new Set(again.rows.filter((r) => r.reason !== "reserved").map((r) => r.action))).toEqual(
      new Set(["match"]),
    );
    expect(again.report.offsets.total).toBe(0);
    const before = await tables();
    const run = await start("csv", fp("b"), csvSettings);
    const { summary, batches } = await importDry(again, run.id);
    expect(summary.links.matched).toBe(first.summary.links.created + first.summary.links.matched);
    for (const b of batches) expect(b.written).toBe(ROWS.call);
    const strip = (t: string) => {
      const o = JSON.parse(t) as Record<string, unknown>;
      return JSON.stringify([o.links, o.link_tags, o.link_totals, o.destination_history]);
    };
    expect(strip(await tables())).toBe(strip(before));
  });
});

describe("the admin routes of a CSV or Bitly run (Task 5)", () => {
  type LinksSettings = CsvSettings | BitlySettings;

  interface RunView {
    id: number;
    kind: string;
    status: string;
    fingerprint: string;
    linksDone: number;
    rowsWritten: number;
    createdAt: string;
    settings: Record<string, unknown> | null;
    report: Record<string, unknown> | null;
  }

  /**
   * A client like the import screen, through the admin API: it reads the domain's links,
   * runs the importer's dry run, starts (or resumes) a run, sends the importer's own batches,
   * and finishes. Every request body and every answer is kept, for the privacy checks.
   */
  class LinksClient {
    sent: string[] = [];
    answers: string[] = [];
    constructor(
      readonly cookie: string,
      readonly envOverride: Partial<AppEnv> = {},
      readonly domain: () => number = () => domainId,
    ) {}

    async call(method: string, path: string, body?: unknown): Promise<Response> {
      this.sent.push(JSON.stringify(body ?? null));
      const res = await api(`/domains/${this.domain()}/import${path}`, {
        method,
        cookie: this.cookie,
        ...(body === undefined ? {} : { body }),
        ...(Object.keys(this.envOverride).length > 0 ? { env: this.envOverride } : {}),
      });
      this.answers.push(await res.clone().text());
      return res;
    }

    /** As the admin reads them: the tags only for a CSV dry run with "Add tags to links that exist". */
    async existing(tags = false): Promise<Map<string, ExistingLink>> {
      const out = new Map<string, ExistingLink>();
      let after = "";
      for (;;) {
        const res = await this.call(
          "GET",
          `/links?after=${encodeURIComponent(after)}${tags ? "&tags=1" : ""}`,
        );
        const page = (await res.json()) as {
          links: (ExistingLink & { slug: string })[];
          next: string | null;
        };
        for (const { slug, ...l } of page.links) out.set(slug, l);
        if (!page.next) return out;
        after = page.next;
      }
    }

    async dry(kind: "csv" | "bitly", file: string, settings: LinksSettings) {
      const context = {
        caseSensitive: false,
        now: Date.now(),
        hostname: HOST,
        existing: await this.existing(kind === "csv" && (settings as CsvSettings).addTags),
      };
      const dry =
        kind === "csv"
          ? await csvDryRun(() => [file], settings as CsvSettings, context)
          : await bitlyDryRun(() => [file], settings as BitlySettings, context);
      const fpSettings =
        kind === "csv"
          ? csvFingerprintSettings(settings as CsvSettings, context)
          : bitlyFingerprintSettings(settings as BitlySettings, context);
      const fpHex = await fingerprint([new TextEncoder().encode(file)], fpSettings);
      return { dry, fp: fpHex };
    }

    startBody(
      kind: "csv" | "bitly",
      dry: LinksDryRun,
      fpHex: string,
      settings: LinksSettings,
      extra: Record<string, unknown> = {},
    ) {
      return {
        kind,
        fingerprint: fpHex,
        settings,
        report: linksRunReport(dry.report),
        linksTotal: dry.links.length,
        totalsTotal: 0,
        ...extra,
      };
    }

    writer(runId: number): ImportWriter {
      return {
        writeLinks: async (batch) => {
          const res = await this.call("POST", `/runs/${runId}/links`, {
            start: batch.start,
            links: batch.links,
          });
          if (res.status !== 200) throw new Error(`links: ${res.status} ${await res.text()}`);
          return ((await res.json()) as { results: LinkWriteResult[] }).results;
        },
        writeTotals: async () => {
          throw new Error("A link-only run sends no totals.");
        },
      };
    }

    /** The whole import: dry run, start or resume, the batches, and finish. */
    async importAll(
      kind: "csv" | "bitly",
      file: string,
      settings: LinksSettings,
      confirm?: string,
    ) {
      const { dry, fp: fpHex } = await this.dry(kind, file, settings);
      expect(dry.report.blockers).toEqual([]);
      const started = await this.call(
        "POST",
        "/runs",
        this.startBody(kind, dry, fpHex, settings, confirm === undefined ? {} : { confirm }),
      );
      if (started.status >= 300)
        throw new Error(`start: ${started.status} ${await started.text()}`);
      const { run } = (await started.json()) as { run: RunView };
      const summary = await writeLinksImport(dry, this.writer(run.id));
      const finished = await this.call("POST", `/runs/${run.id}/finish`, { cursor: null });
      expect(finished.status).toBe(200);
      return { dry, fp: fpHex, run, summary };
    }
  }

  const csvSettings = (extra: Partial<CsvSettings> = {}): CsvSettings => ({
    ...DEFAULT_CSV_SETTINGS,
    ...extra,
  });

  /** A small CSV file: tags, a note, a date, a count, an empty date and count, a bad count. */
  const SMALL = [
    "slug,destination,title,tags,created_at,clicks,note,ip",
    'c1,https://example.com/1,One,"a;b",2026-01-02,5,first note,192.0.2.10',
    "c2,https://example.com/2,,,,,,198.51.100.7",
    "c3,https://example.com/3,,x,,abc,,2001:db8::1",
  ].join("\n");

  async function staleCookie(): Promise<string> {
    const old = await createSession(env as AppEnv, owner.userId, null, Date.now() - 16 * 60_000);
    return old.setCookie.split(";")[0] as string;
  }

  const runRows = () => all("SELECT * FROM import_runs ORDER BY id");

  it("imports a CSV file and a Bitly export with tags, notes, null counts, and tombstones", async () => {
    const client = new LinksClient(owner.cookie);
    const csv = await client.importAll("csv", SMALL, csvSettings());
    expect(csv.summary.links).toEqual({ created: 3, matched: 0, kept: 0, refused: 0 });
    expect(await linkRow("c1")).toMatchObject({
      source: "csv-import",
      import_kind: "csv",
      imported_click_offset: 5,
      created_at: Date.UTC(2026, 0, 2),
    });
    expect(await one("SELECT note, title FROM links WHERE slug = 'c1'")).toEqual({
      note: "first note",
      title: "One",
    });
    expect(await tagsOf("c1")).toEqual(["a", "b"]);
    // An empty date and an empty or bad count are null: the run's date, and 0.
    const runCreated = (
      await one<{ created_at: number }>(
        "SELECT created_at FROM import_runs WHERE id = ?",
        csv.run.id,
      )
    ).created_at;
    expect(await linkRow("c2")).toMatchObject({ imported_click_offset: 0, created_at: runCreated });
    expect(await linkRow("c3")).toMatchObject({ imported_click_offset: 0 });
    expect(await tagsOf("c3")).toEqual(["x"]);
    expect(await counted(csv.run.id)).toBe(csv.dry.report.writes.rows);
    expect(await one("SELECT status FROM import_runs WHERE id = ?", csv.run.id)).toEqual({
      status: "done",
    });

    // Bitly: a `Deleted` row is two tombstones; a collision is decided by the owner.
    const bitlySettings: BitlySettings = {
      ...DEFAULT_BITLY_SETTINGS,
      host: "brand.example",
      choices: { caseCollisions: { promo: { keep: "Promo", others: "skip" } } },
    };
    const bitly = await client.importAll("bitly", BITLY_CURRENT, bitlySettings);
    expect(bitly.dry.report.counts.tombstones).toBe(2);
    for (const slug of ["7gone00", "old-promo"]) {
      const row = await linkRow(slug);
      expect(row, slug).toMatchObject({ import_kind: "bitly", imported_click_offset: 0 });
      expect(row.deleted_at, slug).not.toBeNull();
      const redirect = await exports.default.fetch(`${ORIGIN}/${slug}`, { redirect: "manual" });
      expect(redirect.status, slug).toBe(404);
    }
    expect(await linkRow("launch")).toMatchObject({
      import_kind: "bitly",
      imported_click_offset: 120,
      deleted_at: null,
    });
    expect(await counted(bitly.run.id)).toBe(bitly.dry.report.writes.rows);
    // No IP address of either file went to the Worker.
    for (const ip of ["192.0.2.", "198.51.100.", "2001:db8", "203.0.113."]) {
      expect(client.sent.join("\n")).not.toContain(ip);
    }
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
  });

  it("gives the dry run each link's kind, offset, date, and tags, so its counts are exact", async () => {
    const client = new LinksClient(owner.cookie);
    await seedLink(domainId, "admin1", "https://example.com/admin1");
    await client.importAll("csv", SMALL, csvSettings());
    // Without `tags=1` no link has its tags: no dry run but a CSV one with "Add tags to links
    // that exist" uses them, and each tag is one more row read (Phase 5 review, I7).
    const plain = await client.existing();
    expect(plain.get("c1")).toEqual({
      id: expect.any(Number),
      destination: "https://example.com/1",
      source: "csv-import",
      deleted: false,
      importKind: "csv",
      offset: 5,
      createdAt: Date.UTC(2026, 0, 2),
    });
    expect([...plain.values()].some((l) => l.tags !== undefined)).toBe(false);
    const badFlag = await client.call("GET", "/links?after=&tags=yes");
    expect(badFlag.status).toBe(400);

    const existing = await client.existing(true);
    expect(existing.get("admin1")).toEqual({
      id: expect.any(Number),
      destination: "https://example.com/admin1",
      source: "admin",
      deleted: false,
      importKind: null,
      offset: 0,
      createdAt: expect.any(Number),
    });
    expect(existing.get("c1")).toEqual({
      id: plain.get("c1")?.id,
      destination: "https://example.com/1",
      source: "csv-import",
      deleted: false,
      importKind: "csv",
      offset: 5,
      createdAt: Date.UTC(2026, 0, 2),
      tags: ["a", "b"],
    });
    expect(await one("SELECT id FROM links WHERE slug = 'c1'")).toEqual({
      id: plain.get("c1")?.id,
    });
    expect(existing.get("c2")?.tags).toEqual([]);

    // The same links with new tags, a new date, and a new count, with "Add tags to links that
    // exist": the dry run counts the rows that D1 writes, exactly.
    const tagged = Array.from({ length: 19 }, (_, i) => `t${i}`).join(";");
    const twenty = Array.from({ length: 20 }, (_, i) => `u${i}`).join(";");
    const second = [
      "slug,destination,tags,created_at,clicks",
      "c1,https://example.com/1,a;z,2026-01-03,7",
      `c2,https://example.com/2,${tagged},,`,
      `c3,https://example.com/3,${twenty},,9`,
    ].join("\n");
    const again = await client.importAll("csv", second, csvSettings({ addTags: true }));
    expect(again.summary.links).toEqual({ created: 0, matched: 3, kept: 0, refused: 0 });
    // c3 (tag x) would have 21 tags: it gets none, and the dry run lists it.
    expect(again.dry.report.tagsOverLimit.items.map((t) => t.slug)).toEqual(["c3"]);
    expect(await counted(again.run.id)).toBe(again.dry.report.writes.rows);
    expect(await tagsOf("c1")).toEqual(["a", "b", "z"]);
    expect(await tagsOf("c2")).toHaveLength(19);
    expect(await tagsOf("c3")).toEqual(["x"]);
    expect(await linkRow("c3")).toMatchObject({ imported_click_offset: 9 });
  });

  it("refuses an unknown key in the start, its settings, its report, or a link, and writes nothing", async () => {
    const client = new LinksClient(owner.cookie);
    const { dry, fp: fpHex } = await client.dry("csv", SMALL, csvSettings());
    const good = client.startBody("csv", dry, fpHex, csvSettings());
    const bitly = await client.dry("bitly", BITLY_CURRENT, DEFAULT_BITLY_SETTINGS);
    const goodBitly = client.startBody("bitly", bitly.dry, bitly.fp, DEFAULT_BITLY_SETTINGS);
    const before = await tables();
    const cases: [string, Record<string, unknown>, string][] = [
      ["a YOURLS key at the top", { ...good, nextId: "123" }, "unknown_field"],
      [
        "YOURLS settings",
        { ...good, settings: { ...good.settings, convert: 62 } },
        "unknown_field",
      ],
      [
        "a YOURLS report",
        { ...good, report: { ...good.report, sequential: { nextId: "9" } } },
        "unknown_field",
      ],
      [
        "a count of another kind",
        { ...good, report: { ...good.report, counts: { ...good.report.counts, logRows: 1 } } },
        "unknown_field",
      ],
      [
        "a cell in the report",
        { ...good, report: { ...good.report, writes: { rows: 1, ip: "192.0.2.10" } } },
        "unknown_field",
      ],
      [
        "an unknown choice",
        { ...good, settings: { ...good.settings, choices: { reserved: "skip", extra: 1 } } },
        "unknown_field",
      ],
      [
        "a collision choice with a key more",
        {
          ...good,
          settings: {
            ...good.settings,
            choices: { caseCollisions: { a: { keep: "A", others: "skip", note: "x" } } },
          },
        },
        "unknown_field",
      ],
      [
        "a Bitly setting for a CSV run",
        { ...good, settings: { ...good.settings, host: "bit.ly" } },
        "unknown_field",
      ],
      [
        "a CSV setting for a Bitly run",
        { ...goodBitly, settings: { ...goodBitly.settings, timeZone: "UTC" } },
        "unknown_field",
      ],
      [
        "no addTags",
        { ...good, settings: { ...good.settings, addTags: undefined } },
        "invalid_request",
      ],
      [
        "a bad click setting",
        { ...good, settings: { ...good.settings, clicks: "zero" } },
        "invalid_request",
      ],
      [
        "a bad time zone",
        { ...good, settings: { ...good.settings, timeZone: "Mars/Base" } },
        "invalid_request",
      ],
      [
        "a short domain that is not a host",
        { ...goodBitly, settings: { ...goodBitly.settings, host: "bit.ly/abc" } },
        "invalid_request",
      ],
      ["click totals", { ...good, totalsTotal: 5 }, "invalid_request"],
      ["another kind", { ...good, kind: "bitly-api" }, "invalid_kind"],
    ];
    for (const [name, body, code] of cases) {
      const res = await client.call("POST", "/runs", body);
      expect(res.status, name).toBe(400);
      expect(await res.json(), name).toMatchObject({ error: { code } });
    }
    expect(await tables()).toBe(before);

    // A link with an unknown key, or a UTM value with one.
    const started = await client.call("POST", "/runs", good);
    expect(started.status).toBe(201);
    const { run } = (await started.json()) as { run: RunView };
    const afterStart = await tables();
    const sendOne = (l: Record<string, unknown>) =>
      client.call("POST", `/runs/${run.id}/links`, { start: 0, links: [l] });
    const base = {
      slug: "k1",
      destination: "https://example.com/k1",
      title: null,
      created_at: null,
      imported_click_offset: null,
    };
    for (const l of [
      { ...base, ip: "192.0.2.10" },
      { ...base, utm: { source: "a", ip: "192.0.2.10" } },
      { ...base, deleted: "yes" },
      { ...base, tags: "a;b" },
    ]) {
      const res = await sendOne(l);
      expect(res.status, JSON.stringify(l)).toBe(400);
    }
    expect(await tables()).toBe(afterStart);
  });

  it("never writes the YOURLS keyword numbers, also with them in the body", async () => {
    const client = new LinksClient(owner.cookie);
    const keys = () =>
      all("SELECT key, value FROM settings WHERE domain_id = ? ORDER BY key", domainId);
    const { dry, fp: fpHex } = await client.dry("csv", SMALL, csvSettings());
    const body = client.startBody("csv", dry, fpHex, csvSettings());
    // With the YOURLS numbers in its body, the start is refused (strict keys).
    for (const extra of [
      { settings: { ...body.settings, convert: 62 } },
      { report: { ...body.report, sequential: { nextId: "99999", reservedWithoutLink: null } } },
    ]) {
      expect((await client.call("POST", "/runs", { ...body, ...extra })).status).toBe(400);
    }
    expect(await keys()).toEqual([]);
    const first = await client.call("POST", "/runs", body);
    expect(first.status).toBe(201);
    expect(await keys()).toEqual([]);
    // When they exist, they stay as they are.
    const { run } = (await first.json()) as { run: RunView };
    expect((await client.call("POST", `/runs/${run.id}/stop`, {})).status).toBe(200);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO settings (domain_id, key, value) VALUES (?, 'yourls_next_id', '50')",
      ).bind(domainId),
      env.DB.prepare(
        "INSERT INTO settings (domain_id, key, value) VALUES (?, 'yourls_convert', '36')",
      ).bind(domainId),
    ]);
    const other = await client.dry("bitly", BITLY_CURRENT, DEFAULT_BITLY_SETTINGS);
    const bitlyBody = client.startBody("bitly", other.dry, other.fp, DEFAULT_BITLY_SETTINGS);
    expect((await client.call("POST", "/runs", bitlyBody)).status).toBe(201);
    expect(await keys()).toEqual([
      { key: "yourls_convert", value: "36" },
      { key: "yourls_next_id", value: "50" },
    ]);
    // The admin reads them (Q54): its dry run skips a slug that YOURLS gave out.
    const state = await (await client.call("GET", "/runs")).json();
    expect(state).toMatchObject({ yourls: { nextId: "50", convert: 36 } });
  });

  it("needs a fresh session to start and to stop, and refuses a second open run (409)", async () => {
    const client = new LinksClient(owner.cookie);
    const stale = new LinksClient(await staleCookie());
    const a = await client.dry("csv", SMALL, csvSettings());
    const bodyA = client.startBody("csv", a.dry, a.fp, csvSettings());
    const refused = await stale.call("POST", "/runs", bodyA);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await runRows()).toEqual([]);
    expect(await all("SELECT * FROM auth_events WHERE type LIKE 'import_%'")).toEqual([]);

    const startedA = await client.call("POST", "/runs", bodyA);
    expect(startedA.status).toBe(201);
    const runA = ((await startedA.json()) as { run: RunView }).run;
    const before = await tables();
    // Another file, another kind, or the same fingerprint with another kind: 409, and run A
    // does not change.
    const b = await client.dry("csv", `${SMALL}\nc4,https://example.com/4,,,,,,`, csvSettings());
    const bitly = await client.dry("bitly", BITLY_CURRENT, DEFAULT_BITLY_SETTINGS);
    for (const body of [
      client.startBody("csv", b.dry, b.fp, csvSettings()),
      client.startBody("bitly", bitly.dry, bitly.fp, DEFAULT_BITLY_SETTINGS),
      client.startBody("bitly", bitly.dry, a.fp, DEFAULT_BITLY_SETTINGS),
      {
        kind: "yourls",
        fingerprint: fp("7"),
        settings: {
          prefix: "yourls_",
          convert: 36,
          phpTimeZone: "UTC",
          mysqlTimeZone: "UTC",
          dims: "basic",
          choices: {},
          maxRowsPerDay: 0,
        },
        report: {
          yourlsVersion: null,
          counts: Object.fromEntries(
            [
              "links",
              "create",
              "rename",
              "match",
              "keep",
              "skip",
              "logRows",
              "logRowsImported",
              "logRowsBots",
              "dayRows",
              "dimRows",
            ].map((k) => [k, 0]),
          ),
          span: { first: null, last: null, days: 0 },
          writes: { rows: 0 },
          sequential: { nextId: null, reservedWithoutLink: null },
        },
        linksTotal: 1,
        totalsTotal: 1,
      },
    ]) {
      const res = await client.call("POST", "/runs", body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: { code: "import_open" },
        run: { id: runA.id, kind: "csv", status: "running" },
      });
    }
    expect(await tables()).toBe(before);
    // The same file and settings: the open run goes on.
    const again = await client.call("POST", "/runs", bodyA);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      resumed: true,
      needsClear: false,
      run: { id: runA.id },
    });

    // Stop: a fresh session, the audit row first, then the status.
    const staleStop = await stale.call("POST", `/runs/${runA.id}/stop`, {});
    expect(staleStop.status).toBe(403);
    expect(await tables()).toBe(before);
    const stopped = await client.call("POST", `/runs/${runA.id}/stop`, {});
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ run: { id: runA.id, status: "stopped" } });
    const events = await all<{ type: string; target: string; created_at: number; user_id: number }>(
      "SELECT type, target, created_at, user_id FROM auth_events WHERE type LIKE 'import_%' ORDER BY id",
    );
    expect(events.map((e) => [e.type, e.target, e.user_id])).toEqual([
      ["import_started", HOST, owner.userId],
      ["import_stopped", HOST, owner.userId],
    ]);
    const row = await one<{ updated_at: number }>(
      "SELECT updated_at FROM import_runs WHERE id = ?",
      runA.id,
    );
    expect((events[1] as { created_at: number }).created_at).toBeLessThanOrEqual(row.updated_at);
    // A stopped run takes no batch, and stops one time only.
    const afterStop = await tables();
    const late = await client.call("POST", `/runs/${runA.id}/links`, {
      start: 0,
      links: [
        {
          slug: "late",
          destination: "https://example.com/late",
          title: null,
          created_at: null,
          imported_click_offset: null,
        },
      ],
    });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "run_closed" } });
    const twice = await client.call("POST", `/runs/${runA.id}/stop`, {});
    expect(twice.status).toBe(409);
    expect(await twice.json()).toMatchObject({ error: { code: "run_closed" } });
    expect((await client.call("POST", "/runs/999999/stop", {})).status).toBe(404);
    expect((await client.call("POST", `/runs/${runA.id}/stop`, { confirm: HOST })).status).toBe(
      400,
    );
    expect(await tables()).toBe(afterStop);
    // A run of another domain is not found through this domain.
    const otherId = await seedOtherDomain({ hostname: "b.example.net" });
    const otherRun = await startRun(env.DB, { ...newRun("csv", fp("9")), domainId: otherId });
    expect((await client.call("POST", `/runs/${otherRun.id}/stop`, {})).status).toBe(404);
    expect(await one("SELECT status FROM import_runs WHERE id = ?", otherRun.id)).toEqual({
      status: "running",
    });
    // Now another file can start.
    expect(
      (await client.call("POST", "/runs", client.startBody("csv", b.dry, b.fp, csvSettings())))
        .status,
    ).toBe(201);
  });

  it("reset sets the count of a link to 0 also after its destination was changed in CLCK (I6)", async () => {
    const client = new LinksClient(owner.cookie);
    const first = [
      "slug,destination,clicks,created_at,tags",
      "e1,https://example.com/e1,10,2026-01-02,a",
      "e2,https://example.com/e2,20,2026-01-02,a",
    ].join("\n");
    await client.importAll("csv", first, csvSettings());
    await seedLink(domainId, "e3", "https://example.com/other");
    // The owner changes the destination of e1 in CLCK.
    await env.DB.prepare("UPDATE links SET destination = ? WHERE domain_id = ? AND slug = 'e1'")
      .bind("https://edited.example/", domainId)
      .run();
    const file = [
      "slug,destination,clicks,created_at,tags",
      "e1,https://example.com/e1,99,2026-03-03,new",
      "e2,https://example.com/e2,99,2026-03-03,new",
      "e3,https://example.com/e3,99,2026-03-03,new",
    ].join("\n");

    // Without `reset`, the edited link is another link: kept, and its count stays.
    const kept = await client.importAll("csv", file, csvSettings({ clicks: "import" }));
    expect(kept.summary.links).toEqual({ created: 0, matched: 1, kept: 0, refused: 0 });
    expect(await linkRow("e1")).toMatchObject({ imported_click_offset: 10 });
    expect(await linkRow("e2")).toMatchObject({ imported_click_offset: 99 });

    // With `reset` and the typed name: e1 goes to 0 too. Before, nothing could set it to 0.
    const reset = csvSettings({ clicks: "reset", addTags: true });
    const done = await client.importAll("csv", file, reset, HOST);
    expect(done.dry.report.offsets.items.map((o) => [o.slug, o.old, o.new])).toEqual([
      ["e1", 10, 0],
      ["e2", 99, 0],
    ]);
    expect(done.summary.links).toEqual({ created: 0, matched: 2, kept: 0, refused: 0 });
    expect(await linkRow("e1")).toMatchObject({
      imported_click_offset: 0,
      // Nothing else of the edited link changes: not its date, and not its destination.
      created_at: Date.UTC(2026, 0, 2),
    });
    expect(await one("SELECT destination FROM links WHERE slug = 'e1'")).toEqual({
      destination: "https://edited.example/",
    });
    expect(await tagsOf("e1")).toEqual(["a"]);
    // e2 has the same destination: its date and its tags follow the file, as before.
    expect(await linkRow("e2")).toMatchObject({
      imported_click_offset: 0,
      created_at: Date.UTC(2026, 2, 3),
    });
    expect(await tagsOf("e2")).toEqual(["a", "new"]);
    // A link made in the admin is never matched, with any destination.
    expect(await linkRow("e3")).toMatchObject({ source: "admin", imported_click_offset: 0 });
    expect(await one("SELECT destination FROM links WHERE slug = 'e3'")).toEqual({
      destination: "https://example.com/other",
    });
    // The rows counted are the rows of the dry run, and `sort_clicks` follows the offsets.
    expect(await counted(done.run.id)).toBe(done.dry.report.writes.rows);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("reset needs the typed domain name; then its audit row comes first, and only its own links in the file go to 0", async () => {
    const client = new LinksClient(owner.cookie);
    await client.importAll(
      "csv",
      [
        "slug,destination,clicks",
        "r1,https://example.com/r1,10",
        "r2,https://example.com/r2,20",
        "r3,https://example.com/r3,30",
      ].join("\n"),
      csvSettings(),
    );
    const other = await start("bitly", fp("b"));
    await send(other.id, [link("b1", { imported_click_offset: 40 })]);
    await finishRun(ctxOf(other.id), parseFinishCursor(null), ev);

    const file = [
      "slug,destination,clicks",
      "r1,https://example.com/r1,99",
      "r2,https://example.com/r2,99",
      "b1,https://example.com/b1,99",
      "r4,https://example.com/r4,99",
    ].join("\n");
    const reset = csvSettings({ clicks: "reset" });
    const { dry, fp: fpHex } = await client.dry("csv", file, reset);
    expect(dry.report.offsets.items.map((o) => [o.slug, o.old, o.new])).toEqual([
      ["r1", 10, 0],
      ["r2", 20, 0],
    ]);
    const before = await tables();
    for (const confirm of [undefined, null, "", "   ", "links.example.co", "LINKS.EXAMPLE.COM"]) {
      const res = await client.call(
        "POST",
        "/runs",
        client.startBody("csv", dry, fpHex, reset, confirm === undefined ? {} : { confirm }),
      );
      expect(res.status, String(confirm)).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    }
    expect(await tables()).toBe(before);
    const started = await client.call(
      "POST",
      "/runs",
      client.startBody("csv", dry, fpHex, reset, { confirm: HOST }),
    );
    expect(started.status).toBe(201);
    const { run } = (await started.json()) as { run: RunView };
    const events = await all<{ id: number; type: string; created_at: number }>(
      "SELECT id, type, created_at FROM auth_events WHERE type IN ('import_offsets_reset', 'import_started') ORDER BY id DESC LIMIT 2",
    );
    expect(events.map((e) => e.type)).toEqual(["import_started", "import_offsets_reset"]);
    const runCreated = (
      await one<{ created_at: number }>("SELECT created_at FROM import_runs WHERE id = ?", run.id)
    ).created_at;
    for (const e of events) expect(e.created_at).toBeLessThanOrEqual(runCreated);

    // Inside the budget: a batch that does not fit writes nothing, and pauses the run.
    const tight = new LinksClient(owner.cookie, {
      D1_WRITE_BUDGET: String(ADMIN_RESERVE_ROWS + 10),
      MAX_CLICKS_PER_DAY: "0",
    });
    const beforeBatch = await tables();
    const refused = await tight.call("POST", `/runs/${run.id}/links`, {
      start: 0,
      links: dry.links,
    });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
    const stripStatus = (t: string) => {
      const o = JSON.parse(t) as Record<string, unknown>;
      delete o.import_runs;
      return JSON.stringify(o);
    };
    expect(stripStatus(await tables())).toBe(stripStatus(beforeBatch));
    expect(await one("SELECT status FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "paused",
    });
    const summary = await writeLinksImport(dry, client.writer(run.id));
    // b1 is a Bitly link: the dry run keeps it and does not send it.
    expect(dry.report.counts.keep).toBe(1);
    expect(summary.links).toEqual({ created: 1, matched: 2, kept: 0, refused: 0 });
    const offsets = await all<{ slug: string; imported_click_offset: number }>(
      "SELECT slug, imported_click_offset FROM links WHERE domain_id = ? ORDER BY slug",
      domainId,
    );
    expect(offsets).toEqual([
      { slug: "b1", imported_click_offset: 40 },
      { slug: "r1", imported_click_offset: 0 },
      { slug: "r2", imported_click_offset: 0 },
      { slug: "r3", imported_click_offset: 30 },
      { slug: "r4", imported_click_offset: 0 },
    ]);
    expect(await counted(run.id)).toBe(dry.report.writes.rows - (ROWS.event + ROWS.call + 1));
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses a batch of 101 links, a link with 21 tags, a body over 2 MB, and tags for a YOURLS run", async () => {
    const client = new LinksClient(owner.cookie);
    const { dry, fp: fpHex } = await client.dry("csv", SMALL, csvSettings());
    const { run } = (await (
      await client.call("POST", "/runs", client.startBody("csv", dry, fpHex, csvSettings()))
    ).json()) as { run: RunView };
    const item = (slug: string, o: Record<string, unknown> = {}) => ({
      slug,
      destination: `https://example.com/${slug}`,
      title: null,
      created_at: null,
      imported_click_offset: null,
      ...o,
    });
    const before = await tables();
    const many = await client.call("POST", `/runs/${run.id}/links`, {
      start: 0,
      links: Array.from({ length: 101 }, (_, i) => item(`m${i}`)),
    });
    expect(many.status).toBe(400);
    const tags = await client.call("POST", `/runs/${run.id}/links`, {
      start: 0,
      links: [item("ok1"), item("t21", { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })],
    });
    expect(tags.status).toBe(400);
    const big = await client.call("POST", `/runs/${run.id}/links`, {
      start: 0,
      links: [item("big", { title: "x".repeat(2_100_000) })],
    });
    expect(big.status).toBe(413);
    expect(await tables()).toBe(before);

    // Reserved paths, in any case, are refused for each link, and nothing is written.
    const reserved = RESERVED_SEGMENTS.flatMap((s) => [
      s,
      s.toUpperCase(),
      s[0]?.toUpperCase() + s.slice(1),
    ]);
    const unique = [...new Set(reserved)];
    for (let i = 0; i < unique.length; i += 100) {
      const res = await client.call("POST", `/runs/${run.id}/links`, {
        start: i,
        links: unique.slice(i, i + 100).map((s) => item(s)),
      });
      expect(res.status).toBe(200);
      const { results } = (await res.json()) as { results: { status: string; code: string }[] };
      for (const r of results)
        expect(r).toMatchObject({ status: "refused", code: "slug_reserved" });
    }
    expect(await tables()).toBe(before);

    // Tags and tombstones are for a CSV or Bitly run: a YOURLS run refuses the batch.
    expect((await client.call("POST", `/runs/${run.id}/stop`, {})).status).toBe(200);
    const yourls = await start("yourls", fp("y"));
    const afterStop = await tables();
    for (const o of [{ tags: ["a"] }, { deleted: true }]) {
      const res = await client.call("POST", `/runs/${yourls.id}/links`, {
        start: 0,
        links: [item("y1", { created_at: T0, imported_click_offset: 0, ...o })],
      });
      expect(res.status, JSON.stringify(o)).toBe(400);
    }
    expect(await tables()).toBe(afterStop);
  });

  it("pauses at the budget with the Free plan values, and goes on the next day", async () => {
    const client = new LinksClient(owner.cookie);
    const { dry, fp: fpHex } = await client.dry("csv", SMALL, csvSettings());
    const started = await client.call(
      "POST",
      "/runs",
      client.startBody("csv", dry, fpHex, csvSettings()),
    );
    const { run } = (await started.json()) as { run: RunView };
    const today = dayOf(Date.now());
    const allowed = async () =>
      (
        (await (await client.call("GET", "/runs")).json()) as {
          budget: { allowed: number; resetsAt: string };
        }
      ).budget;
    const budget = await allowed();
    expect(budget.resetsAt).toBe(new Date(dayStart(today + 1)).toISOString());
    // The day is almost used up: 10 rows are left, and the batch needs more.
    await env.DB.prepare(
      `INSERT INTO write_usage (day, import_rows) VALUES (?1, ?2)
       ON CONFLICT (day) DO UPDATE SET import_rows = import_rows + excluded.import_rows`,
    )
      .bind(today, budget.allowed - 10)
      .run();
    expect((await allowed()).allowed).toBe(10);
    const linksBefore = await all("SELECT * FROM links");
    const res = await client.call("POST", `/runs/${run.id}/links`, { start: 0, links: dry.links });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: { code: "budget_reached", retryAt: new Date(dayStart(today + 1)).toISOString() },
    });
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await all("SELECT * FROM links")).toEqual(linksBefore);
    expect(await one("SELECT status, rows_written FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "paused",
      rows_written: 0,
    });

    // The next day: Resume finds the paused run, and its batches go on.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM write_usage WHERE day < ?").bind(today),
      env.DB.prepare("UPDATE write_usage SET day = day - 1"),
    ]);
    const again = await client.call(
      "POST",
      "/runs",
      client.startBody("csv", dry, fpHex, csvSettings()),
    );
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      resumed: true,
      run: { id: run.id, status: "paused" },
    });
    const summary = await writeLinksImport(dry, client.writer(run.id));
    expect(summary.links.created).toBe(3);
    expect((await client.call("POST", `/runs/${run.id}/finish`, { cursor: null })).status).toBe(
      200,
    );
    expect(await one("SELECT status, rows_written FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "done",
      rows_written: dry.report.writes.rows,
    });
  });

  it("keeps no cell of the file in a response or a stored run, other than the planned links", async () => {
    const client = new LinksClient(owner.cookie);
    const settings = csvSettings({
      choices: { caseCollisions: { mixed: { keep: "mixed", others: "skip" } } },
    });
    const { dry, run } = await client.importAll("csv", GENERIC_CSV, settings);
    expect(dry.report.counts.skip).toBeGreaterThan(0);
    const stored = await one<{ settings: string; report: string }>(
      "SELECT settings, report FROM import_runs WHERE id = ?",
      run.id,
    );
    // The report keeps numbers only.
    const report = JSON.parse(stored.report) as Record<string, Record<string, unknown>>;
    expect(Object.keys(report).sort()).toEqual(["counts", "safety", "writes"]);
    for (const part of Object.values(report)) {
      for (const v of Object.values(part)) expect(typeof v).toBe("number");
    }
    expect(Object.keys(JSON.parse(stored.settings)).sort()).toEqual([
      "addTags",
      "choices",
      "clicks",
      "maxRowsPerDay",
      "timeZone",
    ]);
    // Cells of columns that are not read, and of rows that are skipped, never left the file.
    const notPlanned = [
      "192.0.2.",
      "198.51.100.",
      "2001:db8",
      "203.0.113.",
      "Empty slug",
      "example.com/dup",
      "ftp://",
      "t20",
      "example.com/upper",
    ];
    const everything = [
      ...client.sent,
      ...client.answers,
      stored.settings,
      stored.report,
      JSON.stringify(await all("SELECT * FROM auth_events")),
    ].join("\n");
    for (const text of notPlanned) expect(everything, text).not.toContain(text);
    // A batch answer has the slug, the ID, and the status of each link, nothing of its row.
    const batchAnswers = client.answers.filter((a) => a.startsWith('{"results"'));
    expect(batchAnswers.length).toBeGreaterThan(0);
    for (const a of batchAnswers) {
      for (const r of (JSON.parse(a) as { results: Record<string, unknown>[] }).results) {
        for (const key of Object.keys(r)) {
          expect(["slug", "id", "status", "code", "field", "message", "tagsOverLimit"]).toContain(
            key,
          );
        }
      }
    }
  });
});
