import { createExecutionContext, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf, dayStart } from "../../shared/day";
import { CRON_ROWS_PER_CLICK } from "../../shared/importers/sql";
import { handleRequest } from "../../src/app";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import { ADMIN_RESERVE_ROWS, attemptRowsPerDay, clickLimits } from "../../src/budget";
import { insertClick } from "../../src/db/clicks";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import {
  API_ROWS,
  type BulkOptions,
  type BulkResult,
  createBulk,
  type GroupRandom,
} from "../../src/links/create-many";
import { createLink, ItemsError, ServiceError } from "../../src/links/service";
import { wrapDb } from "./helpers/clicks";
import { groupErrors, resetDb, seedDomain, sortClicksErrors } from "./helpers/db";
import { countingDb, heldWrites, linkTableCounts, seedChannels } from "./helpers/groups";

/**
 * `POST /links/bulk` (docs/plan-phase-3.md, Task 4, section 3, Q78 and Q79): up to 100 links
 * in one request, all or nothing, with the budget of an import.
 */

const A = "https://a.example.net";
const B = "https://b.example.net";
const api = (key: string | null) => ({
  userId: null,
  source: key?.startsWith("emdash:") ? ("emdash" as const) : ("api" as const),
});
const noBudget: BulkOptions = { config: { d1WriteBudget: 0, maxClicksPerDay: 0 } };
let a: DomainRow;
let bId: number;

function bulk(links: unknown[], options: BulkOptions = noBudget, db: D1Database = env.DB) {
  return createBulk(db, a, { links }, api, options);
}

async function failure(p: Promise<unknown>): Promise<ServiceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}

/** `n` items with a fixed slug, a key, and 2 tags. */
function items(n: number, prefix = "p", extra: Record<string, unknown> = {}) {
  return Array.from({ length: n }, (_, i) => ({
    destination: `https://example.com/${prefix}/${i}`,
    slug: `${prefix}${i}`,
    external_key: `emdash:site:${prefix}${i}`,
    tags: ["news", "launch"],
    ...extra,
  }));
}

/** How much a table of `linkTableCounts()` grew. */
const grew = (before: Record<string, number>, after: Record<string, number>, table: string) =>
  (after[table] ?? 0) - (before[table] ?? 0);

const slugsOf = (r: BulkResult) => r.items.map((i) => i.links.map((l) => l.link.slug));

async function apiRows(): Promise<number> {
  return (
    (await env.DB.prepare("SELECT api_rows FROM write_usage WHERE day = ?")
      .bind(dayOf(Date.now()))
      .first<number>("api_rows")) ?? 0
  );
}

/** Every batch of a request, with the SQL and the `meta` of each statement. */
function recordingDb(db: D1Database = env.DB) {
  const batches: { sql: string; meta: D1Meta }[][] = [];
  let sql: string[] = [];
  const wrapped = wrapDb(db, {
    beforeBatch: (s) => {
      sql = s;
    },
  });
  const recorded = new Proxy(wrapped, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          const names = sql;
          batches.push(results.map((r, i) => ({ sql: names[i] ?? "", meta: r.meta })));
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: recorded, batches };
}

/**
 * 5,000 links with 2 tags each on the domain, so that a statement that walks the links or
 * the tags of the domain shows in `rows_read`.
 */
async function seedManyLinks(domainId: number, n = 5_000): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
     SELECT ?1, 'old' || i, 'https://example.com/old', 301, 1, 1 FROM n`,
  )
    .bind(domainId, n)
    .run();
  await env.DB.prepare(
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT domain_id, id, 0 FROM links WHERE domain_id = ?`,
  )
    .bind(domainId)
    .run();
  await env.DB.prepare(
    `INSERT INTO link_tags (domain_id, link_id, tag)
     SELECT l.domain_id, l.id, t.value FROM links l, json_each('["news", "old"]') t
     WHERE l.domain_id = ?`,
  )
    .bind(domainId)
    .run();
}

describe("bulk create (Q78)", () => {
  beforeEach(async () => {
    await resetDb();
    const id = await seedDomain({ hostname: "a.example.net" });
    a = (await findDomainById(env.DB, id)) as DomainRow;
    bId = await seedDomain({ hostname: "b.example.net" });
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
    ]);
  });

  it("makes 100 links with keys and tags in at most 4 D1 calls, and reads few rows", async () => {
    await seedManyLinks(a.id);
    // 50 of the old links get a key: a bulk request gives each of them a channel link, which
    // makes their groups and copies their 2 tags.
    await env.DB.prepare(
      `UPDATE links SET external_key = 'old:' || slug
       WHERE domain_id = ? AND slug IN (SELECT 'old' || value FROM json_each(?))`,
    )
      .bind(a.id, JSON.stringify(Array.from({ length: 50 }, (_, i) => i + 1)))
      .run();
    const oldMains = Array.from({ length: 50 }, (_, i) => ({
      destination: "https://example.com/ignored",
      external_key: `old:old${i + 1}`,
      channels: ["bluesky"],
    }));
    const cases = [
      { label: "100 links", list: items(100, "s"), links: 100, tags: 200 },
      {
        label: "50 links with one channel each",
        list: items(50, "c", { channels: ["bluesky"] }),
        links: 100,
        tags: 200,
      },
      { label: "a channel link for 50 links that exist", list: oldMains, links: 50, tags: 100 },
    ];
    for (const { label, list, links, tags } of cases) {
      const before = await linkTableCounts(a.id);
      const rowsBefore = await apiRows();
      const counted = countingDb();
      const recorded = recordingDb(counted.db);
      const result = await bulk([...list], noBudget, recorded.db);
      // The read, the slug check, and the write.
      expect(counted.calls(), label).toBeLessThanOrEqual(4);
      expect(counted.calls(), label).toBe(3);
      expect(result.items.flatMap((i) => i.links)).toHaveLength(100);
      expect(result.items.flatMap((i) => i.links).filter((l) => l.created)).toHaveLength(links);
      const after = await linkTableCounts(a.id);
      expect(grew(before, after, "links"), label).toBe(links);
      expect(grew(before, after, "link_tags"), label).toBe(tags);
      // The count is an upper bound of the rows written.
      const countedRows = (await apiRows()) - rowsBefore;
      expect(countedRows, label).toBeGreaterThanOrEqual(counted.written());
      // No statement walks the 5,000 links or the 10,000 tags of the domain: the join order
      // is fixed with CROSS JOIN, and a tag is found by its link.
      const write = recorded.batches.at(-1) ?? [];
      const read = write.reduce((n, x) => n + x.meta.rows_read, 0);
      expect(read, label).toBeLessThan(4_000);
      for (const batch of recorded.batches) {
        for (const x of batch) expect(x.meta.rows_read, x.sql).toBeLessThan(1_000);
      }
      const tagInsert = write.find((x) => /INSERT INTO link_tags/.test(x.sql));
      expect(tagInsert?.meta.rows_written, label).toBe(tags * API_ROWS.tag);
    }
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses the whole request for a reserved slug in any case, and names the item", async () => {
    const before = await linkTableCounts(a.id);
    for (const reserved of ["Admin", "ROBOTS.TXT", "api", "Yourls-Api.php"]) {
      const list = items(40);
      list[37] = { ...list[37], slug: reserved } as (typeof list)[number];
      const e = await failure(bulk(list));
      expect(e).toBeInstanceOf(ItemsError);
      expect([e.status, e.code]).toEqual([400, "slug_reserved"]);
      expect((e as ItemsError).items).toEqual([
        expect.objectContaining({ index: 37, field: "slug", code: "slug_reserved" }),
      ]);
    }
    // A channel slug of a fixed slug that breaks the rules fails its item too.
    const long = items(3);
    long[1] = { ...long[1], slug: "x".repeat(99), channels: ["bluesky"] } as (typeof long)[1];
    const e = await failure(bulk(long));
    expect((e as ItemsError).items).toEqual([expect.objectContaining({ index: 1 })]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect(await apiRows()).toBe(0);
  });

  it("lists every failed item, and writes nothing", async () => {
    await createLink(env.DB, a, { destination: "https://example.com/t", slug: "taken" }, api(null));
    const before = await linkTableCounts(a.id);
    const list: Record<string, unknown>[] = items(10);
    list[2] = { ...list[2], slug: "taken" };
    list[4] = { ...list[4], channels: ["nope"] };
    list[6] = { ...list[6], destination: "ftp://example.com" };
    list[8] = { destination: 42 };
    const e = (await failure(bulk(list))) as ItemsError;
    expect([e.status, e.code]).toEqual([400, "items_failed"]);
    expect(e.items.map((i) => [i.index, i.code])).toEqual([
      [2, "slug_taken"],
      [4, "unknown_channel"],
      [6, "invalid_destination"],
      [8, "invalid_request"],
    ]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    // Only taken slugs: 409.
    const taken = items(3);
    taken[0] = { ...taken[0], slug: "TAKEN" } as (typeof taken)[0];
    const t = (await failure(bulk(taken))) as ItemsError;
    expect([t.status, t.code]).toEqual([409, "slug_taken"]);
    expect(await linkTableCounts(a.id)).toEqual(before);
  });

  it("refuses the same slug or key two times in the request, channel slugs and derived keys included", async () => {
    const before = await linkTableCounts(a.id);
    const same = items(5);
    same[3] = { ...same[3], slug: "p1" } as (typeof same)[3];
    let e = (await failure(bulk(same))) as ItemsError;
    expect([e.status, e.code]).toEqual([400, "duplicate_in_request"]);
    expect(e.items.map((i) => [i.index, i.field])).toEqual([
      [1, "slug"],
      [3, "slug"],
    ]);
    // Item 0's channel slug is item 2's own slug.
    const channelSlug = [
      { destination: "https://example.com/0", slug: "post", channels: ["bluesky"] },
      { destination: "https://example.com/1" },
      { destination: "https://example.com/2", slug: "post-bs" },
    ];
    e = (await failure(bulk(channelSlug))) as ItemsError;
    expect(e.code).toBe("duplicate_in_request");
    expect(e.items.map((i) => i.index)).toEqual([0, 2]);
    expect(e.items[0]?.message).toMatch(/bluesky channel link .* item 2/);
    // Item 1's derived key is item 3's own key.
    const derived = [
      { destination: "https://example.com/0" },
      { destination: "https://example.com/1", external_key: "k:1", channels: ["mastodon"] },
      { destination: "https://example.com/2" },
      { destination: "https://example.com/3", external_key: "k:1:mastodon" },
    ];
    e = (await failure(bulk(derived))) as ItemsError;
    expect(e.code).toBe("duplicate_in_request");
    expect(e.items.map((i) => [i.index, i.field])).toEqual([
      [1, "external_key"],
      [3, "external_key"],
    ]);
    // The same main key two times.
    e = (await failure(
      bulk([
        { destination: "https://example.com/0", external_key: "same" },
        { destination: "https://example.com/1", external_key: "same" },
      ]),
    )) as ItemsError;
    expect(e.items.map((i) => i.index)).toEqual([0, 1]);
    expect(await linkTableCounts(a.id)).toEqual(before);
  });

  it("answers 409 slug_taken, not 503, for the slug of a main link that another item names by its key", async () => {
    // Review finding G3 / C1. The slug read finds a link whose key the request names. That
    // is "another request made it after the read" only for a main link that this request
    // must make. A main link that the first read already found is a plain conflict.
    await bulk([
      {
        destination: "https://example.com/1",
        slug: "spring",
        external_key: "k:1",
        channels: ["bluesky"],
      },
      { destination: "https://example.com/2", slug: "post", external_key: "k:2" },
      { destination: "https://example.com/3", slug: "post-bs", external_key: "k:3" },
    ]);
    const before = await linkTableCounts(a.id);

    // Item 1 wants the slug of the main link of item 0.
    const counted = countingDb();
    let e = (await failure(
      bulk(
        [
          {
            destination: "https://example.com/1",
            external_key: "k:1",
            channels: ["bluesky", "mastodon"],
          },
          { destination: "https://example.com/q", slug: "spring" },
        ],
        noBudget,
        counted.db,
      ),
    )) as ItemsError;
    expect([e.status, e.code]).toEqual([409, "slug_taken"]);
    expect(e.items).toEqual([expect.objectContaining({ index: 1, code: "slug_taken" })]);
    // One round: the read and the slug check. No restart.
    expect(counted.calls()).toBe(2);

    // A new channel link of item 0 (`post-bs`) needs the slug of the main link of item 1.
    const two = [
      { destination: "https://example.com/2", external_key: "k:2", channels: ["bluesky"] },
      { destination: "https://example.com/3", external_key: "k:3", channels: ["mastodon"] },
    ];
    e = (await failure(bulk(two))) as ItemsError;
    expect([e.status, e.code]).toEqual([409, "slug_taken"]);
    expect(e.items).toEqual([
      expect.objectContaining({ index: 0, code: "slug_taken", field: "slug" }),
    ]);
    // Item 0 alone gets the same answer.
    const alone = await failure(bulk(two.slice(0, 1)));
    expect([alone.status, alone.code]).toEqual([409, "slug_taken"]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect(await groupErrors()).toEqual([]);
  });

  it("returns the same links for a second run of the same body, and writes nothing (spec section 17)", async () => {
    const list = items(30, "r", { channels: ["bluesky", "mastodon"] });
    const first = await bulk(list);
    expect(first.items.every((i) => i.links.every((l) => l.created))).toBe(true);
    const counts = await linkTableCounts(a.id);
    const rows = await apiRows();
    const counted = countingDb();
    const second = await bulk(list, noBudget, counted.db);
    expect(second.items.map((i) => i.links.map((l) => l.link.id))).toEqual(
      first.items.map((i) => i.links.map((l) => l.link.id)),
    );
    expect(second.items.every((i) => i.links.every((l) => !l.created))).toBe(true);
    expect(second.items[0]?.links[0]?.tags).toEqual(["launch", "news"]);
    expect(counted.written()).toBe(0);
    expect(counted.calls()).toBe(2);
    expect(await linkTableCounts(a.id)).toEqual(counts);
    expect(await apiRows()).toBe(rows);
    // One more item and one more channel: only the new links are made.
    const more = [...list, ...items(1, "new")];
    more[0] = { ...list[0], channels: ["bluesky", "mastodon", "newsletter"] } as (typeof more)[0];
    await seedChannels(a.id, [{ key: "newsletter", source: "newsletter", suffix: "nl" }]);
    const third = await bulk(more);
    expect(third.items[0]?.links.map((l) => [l.link.slug, l.created])).toEqual([
      ["r0", false],
      ["r0-bs", false],
      ["r0-ma", false],
      ["r0-nl", true],
    ]);
    expect(third.items[30]?.links.map((l) => l.created)).toEqual([true]);
    expect(third.items[0]?.links[3]?.link.group_id).toBe(first.items[0]?.links[0]?.link.group_id);
    expect(third.items[0]?.links[3]?.tags).toEqual(["launch", "news"]);
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("gives channels to a main link without a group, and keeps the rules of POST /links for each item", async () => {
    const lone = await createLink(
      env.DB,
      a,
      {
        destination: "https://example.com/lone",
        slug: "lone",
        external_key: "lone:1",
        tags: ["x"],
      },
      api("lone:1"),
    );
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/del", slug: "del", external_key: "del:1" },
      api("del:1"),
    );
    await env.DB.prepare("UPDATE links SET deleted_at = 1 WHERE domain_id = ? AND slug = 'del'")
      .bind(a.id)
      .run();
    const result = await bulk([
      { destination: "https://ignored.example", external_key: "lone:1", channels: ["bluesky"] },
      {
        destination: "https://example.com/new",
        slug: "new",
        external_key: "emdash:1:2",
        channels: ["mastodon"],
        utm: { campaign: "Spring" },
      },
    ]);
    expect(slugsOf(result)).toEqual([
      ["lone", "lone-bs"],
      ["new", "new-ma"],
    ]);
    const joined = result.items[0]?.links ?? [];
    expect(joined[0]?.link.id).toBe(lone.link.id);
    expect(joined[0]?.created).toBe(false);
    expect(joined[1]?.link.destination).toBe("https://example.com/lone");
    expect(joined[1]?.link.group_id).not.toBeNull();
    expect(joined[1]?.tags).toEqual(["x"]);
    const made = result.items[1]?.links ?? [];
    expect(made.map((l) => l.link.source)).toEqual(["emdash", "emdash"]);
    expect(made[1]?.link).toMatchObject({
      external_key: "emdash:1:2:mastodon",
      utm_source: "mastodon",
      utm_campaign: "spring",
    });
    // A deleted main key fails its item with 409.
    const e = (await failure(
      bulk([{ destination: "https://example.com/x", external_key: "del:1" }]),
    )) as ItemsError;
    expect([e.status, e.code, e.items[0]?.index]).toEqual([409, "external_key_deleted", 0]);
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("makes a new random slug when it is taken or used by another item", async () => {
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/t", slug: "dup001" },
      api(null),
    );
    const seq = ["dup001", "rnd002", "rnd002", "rnd003", "rnd004"];
    const random: GroupRandom = {
      slug: () => seq.shift() ?? `z${Math.random().toString(36).slice(2, 8)}`,
      groupId: () => 1 + Math.floor(Math.random() * 1e12),
    };
    const result = await bulk(
      [
        { destination: "https://example.com/1", channels: ["bluesky"] },
        { destination: "https://example.com/2" },
        { destination: "https://example.com/3", slug: "rnd003" },
      ],
      { ...noBudget, random },
    );
    const slugs = slugsOf(result);
    expect(slugs[2]).toEqual(["rnd003"]);
    expect(new Set(slugs.flat()).size).toBe(4);
    expect(slugs.flat()).not.toContain("dup001");
    expect(await groupErrors()).toEqual([]);
  });

  it("makes one set of links for two bulk requests with the same keys at the same time", async () => {
    const list = items(10, "race", { channels: ["bluesky"] });
    const one = heldWrites();
    const two = heldWrites();
    const p1 = bulk(list, noBudget, one.db);
    const p2 = bulk(list, noBudget, two.db);
    await Promise.all([one.atWrite, two.atWrite]);
    one.release();
    const r1 = await p1;
    two.release();
    const r2 = await p2;
    expect(r2.items.map((i) => i.links.map((l) => l.link.id))).toEqual(
      r1.items.map((i) => i.links.map((l) => l.link.id)),
    );
    expect(r2.items.every((i) => i.links.every((l) => !l.created))).toBe(true);
    expect(await linkTableCounts(a.id)).toMatchObject({ links: 20, destination_groups: 10 });
    expect(await groupErrors()).toEqual([]);
  });

  it("refuses more than 100 links, channel links counted", async () => {
    let e = await failure(bulk(items(101)));
    expect([e.status, e.code]).toEqual([400, "too_many_links"]);
    e = await failure(bulk(items(60, "c", { channels: ["bluesky"] })));
    expect([e.status, e.code]).toEqual([400, "too_many_links"]);
    e = await failure(bulk([]));
    expect([e.status, e.code]).toEqual([400, "invalid_request"]);
    expect((await linkTableCounts(a.id)).links).toBe(0);
  });
});

describe("the budget of bulk create (Q79)", () => {
  const today = dayOf(Date.now());
  const config = { d1WriteBudget: 20_000, maxClicksPerDay: 1_000 };
  /** 100 links with 2 tags and no group. */
  const cost = API_ROWS.usage + 100 * (API_ROWS.link + 2 * API_ROWS.tag);

  async function usage(row: { click_rows?: number; import_rows?: number }, day = today) {
    await env.DB.prepare(
      `INSERT INTO write_usage (day, click_rows, import_rows) VALUES (?1, ?2, ?3)
       ON CONFLICT (day) DO UPDATE SET click_rows = excluded.click_rows,
         import_rows = excluded.import_rows`,
    )
      .bind(day, row.click_rows ?? 0, row.import_rows ?? 0)
      .run();
  }

  beforeEach(async () => {
    await resetDb();
    const id = await seedDomain({ hostname: "a.example.net" });
    a = (await findDomainById(env.DB, id)) as DomainRow;
  });

  it("has the budget of an import: it keeps room for today's clicks and the daily job", async () => {
    // 20,000 - 5,000 reserved - 1,000 clicks that can still come - 375 rows for the password
    // checks that can still come (review S1) - 10 rows for each of the 500 clicks of yesterday
    // (the daily job has not run today) = 8,625, minus the rows used.
    const room =
      config.d1WriteBudget -
      ADMIN_RESERVE_ROWS -
      1_000 -
      attemptRowsPerDay(config) -
      CRON_ROWS_PER_CLICK * 500;
    await usage({ click_rows: 500 }, today - 1);
    await usage({ import_rows: room - cost + 1 });
    const before = await linkTableCounts(a.id);
    const e = await failure(bulk(items(100), { config }));
    expect([e.status, e.code]).toEqual([429, "budget_reached"]);
    const retry = Number(e.headers?.["Retry-After"]);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(Math.ceil((dayStart(today + 1) - Date.now()) / 1000) + 1);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect(await apiRows()).toBe(0);
    // POST /links with channels could still use these rows: they are under the full budget.
    expect(room - cost + 1 + cost).toBeLessThan(config.d1WriteBudget);
    // One row less used: it fits, and api_rows grows by the count.
    await usage({ import_rows: room - cost });
    const counted = countingDb();
    await bulk(items(100), { config }, counted.db);
    expect(await apiRows()).toBe(cost);
    expect(cost).toBeGreaterThanOrEqual(counted.written());
    // After the daily job of today, its rows are free again.
    await usage({ import_rows: room - cost + 1 });
    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (0, 'cron_status', ?)",
    )
      .bind(JSON.stringify({ started_at: Date.now() - 1000, ended_at: Date.now() }))
      .run();
    await bulk(items(100, "q"), { config });
    expect(await apiRows()).toBe(2 * cost);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses it in the batch when the rows were used after the read, and has no other budget test", async () => {
    const room = config.d1WriteBudget - ADMIN_RESERVE_ROWS - 1_000 - attemptRowsPerDay(config);
    await usage({ import_rows: room - cost });
    const before = await linkTableCounts(a.id);
    // The read sees room, then another writer uses a row: the gate fails the whole batch.
    const held = heldWrites();
    const pending = failure(bulk(items(100), { config }, held.db));
    await held.atWrite;
    await usage({ import_rows: room - cost + 1 });
    held.release();
    const e = await pending;
    expect([e.status, e.code]).toEqual([429, "budget_reached"]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect(await apiRows()).toBe(0);
    // With the gate replaced by a statement that does nothing, every row is written: no
    // insert of the batch has a budget condition of its own (all or nothing).
    await usage({ import_rows: room - cost });
    const gateless = wrapDb(env.DB, {
      replaceInBatch: (sql) =>
        /clicks_stopped/.test(sql) && /'\$\.rows'/.test(sql) ? env.DB.prepare("SELECT 1") : null,
    });
    const held2 = heldWrites(gateless);
    const pending2 = bulk(items(100), { config }, held2.db);
    await held2.atWrite;
    await usage({ import_rows: room - cost + 1 });
    held2.release();
    const result = await pending2;
    expect(result.items.flatMap((i) => i.links)).toHaveLength(100);
    const after = await linkTableCounts(a.id);
    expect(grew(before, after, "links")).toBe(100);
    expect(grew(before, after, "link_tags")).toBe(200);
  });

  it("has no limit with D1_WRITE_BUDGET=0", async () => {
    await usage({ import_rows: 10_000_000, click_rows: 10_000_000 });
    const result = await bulk(items(100), { config: { d1WriteBudget: 0, maxClicksPerDay: 0 } });
    expect(result.items).toHaveLength(100);
    // The rows are still counted.
    expect(await apiRows()).toBe(cost);
  });

  it("stops clicks when the counted rows reach the budget, as an import does", async () => {
    await bulk(items(1, "c"), { config });
    const counted = await apiRows();
    const link = (await env.DB.prepare("SELECT id FROM links WHERE domain_id = ? AND slug = 'c0'")
      .bind(a.id)
      .first<number>("id")) as number;
    const limits = clickLimits(config);
    let id = 0;
    const click = () =>
      insertClick(
        env.DB,
        {
          domainId: a.id,
          day: today,
          linkId: link,
          id: ++id,
          ts: Date.now(),
          referrer: null,
          referrerHost: null,
          country: null,
          device: null,
          browser: null,
          os: null,
          isBot: false,
          visitorHash: null,
          variant: null,
        },
        limits,
      ).run();
    const line = config.d1WriteBudget - ADMIN_RESERVE_ROWS;
    await usage({ import_rows: line - counted - 1 });
    expect((await click()).meta.changes).toBe(1);
    // The rows of the bulk request bring the used rows to the line.
    await usage({ import_rows: line - counted });
    expect((await click()).meta.changes).toBe(0);
  });
});

describe("POST /api/v1/links/bulk", () => {
  async function token(domainId: number, scopes: Scope[]): Promise<string> {
    return (
      await createApiToken(env.DB, domainId, {
        name: "t",
        scopes,
        expiresAt: null,
        createdBy: null,
      })
    ).token;
  }

  function post(tok: string, body: unknown, base = A, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${tok}`);
    headers.set("Content-Type", "application/json");
    return exports.default.fetch(`${base}/api/v1/links/bulk`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
      headers,
      redirect: "manual",
    });
  }

  let tok: string;

  beforeEach(async () => {
    await resetDb();
    const id = await seedDomain({ hostname: "a.example.net" });
    a = (await findDomainById(env.DB, id)) as DomainRow;
    bId = await seedDomain({ hostname: "b.example.net" });
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    tok = await token(a.id, ["links:read", "links:write"]);
  });

  it("makes the links of each item, and answers 201, then 200 for the same body", async () => {
    const body = {
      links: [
        {
          destination: "https://example.com/a",
          slug: "a1",
          external_key: "emdash:s:1",
          channels: ["bluesky"],
        },
        { destination: "https://example.com/b", tags: ["Two"] },
      ],
    };
    const res = await post(tok, body);
    expect(res.status).toBe(201);
    const made = (await res.json()) as {
      items: { links: { slug: string; short_url: string; created: boolean; source: string }[] }[];
    };
    expect(made.items[0]?.links.map((l) => [l.slug, l.created, l.source])).toEqual([
      ["a1", true, "emdash"],
      ["a1-bs", true, "emdash"],
    ]);
    expect(made.items[0]?.links[0]?.short_url).toBe(`${A}/a1`);
    expect(made.items[1]?.links[0]?.source).toBe("api");
    const again = await post(tok, { links: [body.links[0]] });
    expect(again.status).toBe(200);
    const doc = (await (await exports.default.fetch(`${A}/api/v1/openapi.json`)).json()) as {
      paths: Record<string, unknown>;
    };
    expect(doc.paths).toHaveProperty("/links/bulk");
  });

  it("lists 100 links with their tags in one page afterwards", async () => {
    // A page of 100 links needs more than 100 values: the tag read binds them as one JSON
    // parameter (D1 allows 100 bound parameters for one statement).
    expect((await post(tok, { links: items(100) })).status).toBe(201);
    const res = await exports.default.fetch(`${A}/api/v1/links?limit=100`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(res.status).toBe(200);
    const page = (await res.json()) as { links: { tags: string[] }[] };
    expect(page.links).toHaveLength(100);
    expect(page.links.every((l) => l.tags.join(",") === "launch,news")).toBe(true);
  });

  it("lists the failed items in the error (all or nothing)", async () => {
    const res = await post(tok, {
      links: [
        { destination: "https://example.com/a", slug: "ok" },
        { destination: "https://example.com/b", slug: "Login" },
      ],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: {
        code: "slug_reserved",
        message: "1 item of the request cannot be made. Nothing was made.",
        items: [
          {
            index: 1,
            status: 400,
            field: "slug",
            code: "slug_reserved",
            message: expect.any(String),
          },
        ],
      },
    });
    expect((await linkTableCounts(a.id)).links).toBe(0);
  });

  it("needs a token of this domain with links:write (spec section 17)", async () => {
    const body = { links: [{ destination: "https://example.com/a" }] };
    const other = await token(bId, ["links:write"]);
    const wrongDomain = await post(other, body);
    expect(wrongDomain.status).toBe(403);
    expect(((await wrongDomain.json()) as { error: { code: string } }).error.code).toBe(
      "wrong_domain",
    );
    const readOnly = await token(a.id, ["links:read"]);
    expect((await post(readOnly, body)).status).toBe(403);
    // The token of domain B works on B, and makes nothing on A.
    expect((await post(other, body, B)).status).toBe(201);
    expect((await linkTableCounts(a.id)).links).toBe(0);
  });

  it("refuses a body over 512 KB with 413 before it is read", async () => {
    const big = JSON.stringify({
      links: [{ destination: `https://example.com/${"x".repeat(600_000)}` }],
    });
    const declared = await post(tok, big);
    expect(declared.status).toBe(413);
    expect(((await declared.json()) as { error: { code: string } }).error.code).toBe("too_large");
    // No Content-Length: the read stops at the limit.
    let pulled = 0;
    const piece = new TextEncoder().encode(" ".repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += piece.byteLength;
        if (pulled > 16 * 1024 * 1024) controller.close();
        else controller.enqueue(piece);
      },
    });
    const res = await handleRequest(
      new Request(`${A}/api/v1/links/bulk`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
      env as AppEnv,
      createExecutionContext(),
    );
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(2 * 1024 * 1024);
    expect((await linkTableCounts(a.id)).links).toBe(0);
  });

  it("answers 429 with Retry-After when the rows do not fit", async () => {
    await env.DB.prepare("INSERT INTO write_usage (day, import_rows) VALUES (?, ?)")
      .bind(dayOf(Date.now()), 80_000)
      .run();
    const res = await post(tok, { links: items(10) });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("budget_reached");
    expect((await linkTableCounts(a.id)).links).toBe(0);
  });
});
