import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import { BULK_DELETE_EVENT_LINKS, DELETE_ROWS, removeLinks } from "../../src/links/bulk-delete";
import { API_ROWS, addChannels, createLinks, type ManyOptions } from "../../src/links/create-many";
import { ServiceError } from "../../src/links/service";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { countingDb, seedChannels } from "./helpers/groups";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/** "Delete" of the bulk bar of the admin's links list (POST /domains/:id/links/delete). */

const noBudget: ManyOptions = { config: { d1WriteBudget: 0 } };

/** The body of a bulk delete, with the number the person typed. */
const ask = (ids: number[], confirm: number) => ({ ids, confirm });
const actor = { userId: 1, ua: "Chrome on macOS" };
let owner: Owner;
let a: DomainRow;
let b: DomainRow;

async function deletedAt(id: number): Promise<number | null> {
  const row = await env.DB.prepare("SELECT deleted_at FROM links WHERE id = ?")
    .bind(id)
    .first<{ deleted_at: number | null }>();
  return row?.deleted_at ?? null;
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

async function seedHook(domainId: number, events: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO webhooks (domain_id, name, url_encrypted, host, events, secret_encrypted,
       created_at, updated_at)
     VALUES (?, 'Hook', 'v1.x.y', 'hooks.example.org', ?, 'v1.x.y', ?, ?)`,
  )
    .bind(domainId, events, now, now)
    .run();
}

async function outboxIds(): Promise<number[][]> {
  const rows = await env.DB.prepare(
    "SELECT subject FROM webhook_deliveries WHERE event_type = 'links.deleted' ORDER BY id",
  ).all<{ subject: string }>();
  return rows.results.map((r) => (JSON.parse(r.subject) as { ids: number[] }).ids);
}

/**
 * `env.DB`, but the first batch runs `change` on `env.DB` first: a change of another request
 * between the read of a bulk delete and its batch.
 */
function racingDb(change: (db: D1Database) => Promise<unknown>): D1Database {
  let first = true;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (first) {
            first = false;
            await change(target);
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function bulkAudits(): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM auth_events WHERE type = 'links_bulk_deleted'",
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

async function apiRows(): Promise<number> {
  const row = await env.DB.prepare("SELECT SUM(api_rows) AS n FROM write_usage").first<{
    n: number | null;
  }>();
  return row?.n ?? 0;
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  a = (await env.DB.prepare(
    "SELECT * FROM domains WHERE is_primary = 1",
  ).first<DomainRow>()) as DomainRow;
  b = (await findDomainById(
    env.DB,
    await seedDomain({ hostname: "two.example.net" }),
  )) as DomainRow;
});

describe("bulk delete: the route", () => {
  it("deletes the links, writes one audit row with the count, and answers what it did", async () => {
    const ids = [
      await seedLink(a.id, "one", "https://example.com/1"),
      await seedLink(a.id, "two", "https://example.com/2"),
      await seedLink(a.id, "three", "https://example.com/3"),
    ];
    const res = await api(`/domains/${a.id}/links/delete`, {
      cookie: owner.cookie,
      body: { ids, confirm: 3 },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      deleted: { id: number; slug: string }[];
      missing: number[];
    };
    expect(body.deleted.map((l) => l.slug).sort()).toEqual(["one", "three", "two"]);
    expect(body.missing).toEqual([]);
    for (const id of ids) expect(await deletedAt(id)).not.toBeNull();
    const audit = await env.DB.prepare(
      "SELECT type, target, user_id FROM auth_events WHERE type = 'links_bulk_deleted'",
    ).all();
    expect(audit.results).toEqual([
      { type: "links_bulk_deleted", target: "3 links on links.example.com", user_id: owner.userId },
    ]);
  });

  it("needs the editor role on the domain, and hides a domain without a role", async () => {
    const id = await seedLink(a.id, "kept", "https://example.com/k");
    const viewer = await memberSession("viewer@example.com", { [a.id]: "viewer" });
    const outsider = await memberSession("other@example.com", { [b.id]: "editor" });
    const editor = await memberSession("editor@example.com", { [a.id]: "editor" });
    const path = `/domains/${a.id}/links/delete`;
    const body = { ids: [id], confirm: 1 };
    expect((await api(path, { cookie: viewer.cookie, body })).status).toBe(403);
    expect((await api(path, { cookie: outsider.cookie, body })).status).toBe(404);
    expect(await deletedAt(id)).toBeNull();
    expect((await api(path, { cookie: editor.cookie, body })).status).toBe(200);
    expect(await deletedAt(id)).not.toBeNull();
  });

  it("checks the Origin, the fields, and the IDs", async () => {
    const id = await seedLink(a.id, "x", "https://example.com/x");
    const path = `/domains/${a.id}/links/delete`;
    const status = async (body: unknown, origin?: string | null) =>
      (await api(path, { cookie: owner.cookie, body, origin })).status;
    expect(await status({ ids: [id] }, "https://evil.example")).toBe(403);
    for (const bad of [
      {},
      { ids: [], confirm: 1 },
      { ids: ["1"], confirm: 1 },
      { ids: [0], confirm: 1 },
      { ids: [1.5], confirm: 1 },
      { ids: 7, confirm: 1 },
      { ids: [id] },
      { ids: [id], confirm: 0 },
      { ids: [id], confirm: "1" },
    ]) {
      expect(await status(bad)).toBe(400);
    }
    const extra = await api(path, {
      cookie: owner.cookie,
      body: { ids: [id], confirm: 1, all: true },
    });
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as { error: { code: string } }).error.code).toBe("unknown_field");
    const many = await api(path, {
      cookie: owner.cookie,
      body: { ids: Array.from({ length: 101 }, (_, i) => i + 1), confirm: 101 },
    });
    expect(((await many.json()) as { error: { code: string } }).error.code).toBe("too_many_links");
    expect(await deletedAt(id)).toBeNull();
  });
});

describe("bulk delete: the service", () => {
  it("skips IDs of another domain or already deleted, and leaves them untouched", async () => {
    const mine = await seedLink(a.id, "mine", "https://example.com/m");
    const gone = await seedLink(a.id, "gone", "https://example.com/g", { deleted_at: 1 });
    const theirs = await seedLink(b.id, "theirs", "https://example.com/t");
    const result = await removeLinks(
      env.DB,
      a,
      ask([mine, gone, theirs, 999_999], 1),
      actor,
      noBudget,
    );
    expect(result.deleted.map((l) => l.id)).toEqual([mine]);
    expect(result.missing.sort((x, y) => x - y)).toEqual(
      [gone, theirs, 999_999].sort((x, y) => x - y),
    );
    expect(await deletedAt(theirs)).toBeNull();
    expect(await deletedAt(gone)).toBe(1);
    // Nothing live: no write at all, not even the audit row.
    const none = await removeLinks(env.DB, a, ask([theirs], 1), actor, noBudget);
    expect(none.deleted).toEqual([]);
    const audits = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_events WHERE type = 'links_bulk_deleted'",
    ).first<{ n: number }>();
    expect(audits?.n).toBe(1);
  });

  it("deletes the channel links of a main link with it, and each link one time", async () => {
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", suffix: "bs" },
      { key: "newsletter", source: "newsletter", suffix: "nl" },
    ]);
    const made = await createLinks(
      env.DB,
      a,
      {
        destination: "https://example.com/spring",
        slug: "spring",
        channels: ["bluesky", "newsletter"],
      },
      { userId: null, source: "admin" },
      noBudget,
    );
    const [main, bs] = made.links.map((l) => l.link) as unknown as [{ id: number }, { id: number }];
    const plain = await seedLink(a.id, "plain", "https://example.com/p");
    // The channel link is named too: it goes with its main link, one time.
    const result = await removeLinks(env.DB, a, ask([bs.id, main.id, plain], 4), actor, noBudget);
    expect(result.deleted.map((l) => l.slug).sort()).toEqual(
      ["plain", "spring", "spring-bs", "spring-nl"].sort(),
    );
    for (const l of made.links) expect(await deletedAt(l.link.id)).not.toBeNull();
  });

  it("refuses more than 100 links with the channel links counted, and writes nothing", async () => {
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", suffix: "bs" },
      { key: "newsletter", source: "newsletter", suffix: "nl" },
    ]);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/big", slug: "big", channels: ["bluesky", "newsletter"] },
      { userId: null, source: "admin" },
      noBudget,
    );
    const ids = [(made.links[0] as (typeof made.links)[number]).link.id];
    for (let i = 0; i < 98; i++)
      ids.push(await seedLink(a.id, `p${i}`, `https://example.com/${i}`));
    const error = await failure(removeLinks(env.DB, a, ask(ids, 101), actor, noBudget));
    expect([error.status, error.code]).toEqual([400, "too_many_links"]);
    expect(await deletedAt(ids[1] as number)).toBeNull();
  });

  it("sends links.deleted in events of at most 25 links, naming each link one time", async () => {
    await seedHook(a.id, "links.deleted");
    await seedHook(a.id, "links.created");
    const ids: number[] = [];
    for (let i = 0; i < 30; i++)
      ids.push(await seedLink(a.id, `e${i}`, `https://example.com/${i}`));
    const result = await removeLinks(env.DB, a, ask(ids, 30), actor, noBudget);
    const events = await outboxIds();
    expect(events.map((e) => e.length)).toEqual([BULK_DELETE_EVENT_LINKS, 5]);
    expect(events.flat().sort((x, y) => x - y)).toEqual([...ids].sort((x, y) => x - y));
    // One outbox row for each event and each webhook with the event.
    expect(result.outbox).toBe(2);
  });

  it("stops at the write budget and writes nothing", async () => {
    const ids = [await seedLink(a.id, "q1", "https://example.com/1")];
    const error = await failure(
      removeLinks(env.DB, a, ask(ids, 1), actor, { config: { d1WriteBudget: 2 } }),
    );
    expect([error.status, error.code]).toEqual([429, "budget_reached"]);
    expect(await deletedAt(ids[0] as number)).toBeNull();
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM write_usage").first<{
      n: number;
    }>();
    expect(usage?.n).toBe(0);
  });

  it("counts at least the rows it writes, in two waits for D1", async () => {
    await seedHook(a.id, "links.deleted");
    const ids: number[] = [];
    for (let i = 0; i < 40; i++)
      ids.push(await seedLink(a.id, `r${i}`, `https://example.com/${i}`));
    const counting = countingDb();
    await removeLinks(counting.db, a, ask(ids, 40), actor, { config: { d1WriteBudget: 100_000 } });
    expect(counting.calls()).toBe(2);
    const usage = await env.DB.prepare("SELECT api_rows FROM write_usage").first<{
      api_rows: number;
    }>();
    expect(usage?.api_rows).toBeGreaterThanOrEqual(counting.written());
    // The count: the usage row, the audit rows, a row for each link, and the outbox rows.
    expect(usage?.api_rows).toBe(
      API_ROWS.usage + DELETE_ROWS.audit + 40 * DELETE_ROWS.link + API_ROWS.outbox * 2,
    );
  });

  it("refuses a typed number that is not what the delete deletes, and writes nothing", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/m", slug: "m", channels: ["bluesky"] },
      { userId: null, source: "admin" },
      noBudget,
    );
    const main = (made.links[0] as (typeof made.links)[number]).link.id;
    // The list said 1 link; the main link has a channel link, so the delete deletes 2.
    const error = await failure(removeLinks(env.DB, a, ask([main], 1), actor, noBudget));
    expect([error.status, error.code]).toEqual([409, "confirm_mismatch"]);
    expect(error.message).toContain("now deletes 2 links");
    expect(await deletedAt(main)).toBeNull();
    expect((await removeLinks(env.DB, a, ask([main], 2), actor, noBudget)).deleted).toHaveLength(2);
  });

  it("writes DELETE_ROWS.link row for each deleted link, as D1 counts it", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i++)
      ids.push(await seedLink(a.id, `w${i}`, `https://example.com/${i}`));
    const batches: D1Result[][] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch(statements);
            batches.push(results);
            return results;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await removeLinks(db, a, ask(ids, 12), actor, noBudget);
    const results = batches[0] as D1Result[];
    // The last statement is the delete of the chosen links.
    const deletes = results[results.length - 1] as D1Result;
    expect(deletes.meta.rows_written).toBe(12 * DELETE_ROWS.link);
    // The audit row and its index row, after the count gate, the budget gate, and the count.
    expect((results[3] as D1Result).meta.rows_written).toBe(DELETE_ROWS.audit);
    // The two gates write nothing.
    expect((results[0] as D1Result).meta.rows_written).toBe(0);
    expect((results[1] as D1Result).meta.rows_written).toBe(0);
  });

  it("keeps the hold of a link that an app made", async () => {
    const id = await seedLink(a.id, "held", "https://example.com/h");
    await env.DB.prepare("UPDATE links SET app_hold = 1 WHERE id = ?").bind(id).run();
    await removeLinks(env.DB, a, ask([id], 1), actor, noBudget);
    const row = await env.DB.prepare("SELECT app_hold, deleted_at FROM links WHERE id = ?")
      .bind(id)
      .first<{ app_hold: number; deleted_at: number | null }>();
    expect(row?.app_hold).toBe(1);
    expect(row?.deleted_at).not.toBeNull();
  });
});

describe("bulk delete: a change between the read and the batch", () => {
  it("refuses a channel link added since the read, and writes nothing", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    await seedHook(a.id, "links.deleted");
    const main = await seedLink(a.id, "race", "https://example.com/race");
    let added = 0;
    let rowsAfterChange = 0;
    const counting = countingDb(
      racingDb(async (db) => {
        // "Add channel" of another request: it makes the group of the main link and its channel
        // link. The read of the delete saw one link without a group.
        const made = await addChannels(
          db,
          a,
          main,
          { channels: ["bluesky"] },
          { userId: null, source: "admin" },
          noBudget,
        );
        added = (made.links[1] as (typeof made.links)[number]).link.id;
        rowsAfterChange = await apiRows();
      }),
    );
    const error = await failure(
      removeLinks(counting.db, a, ask([main], 1), actor, { config: { d1WriteBudget: 100_000 } }),
    );
    expect([error.status, error.code]).toEqual([409, "confirm_mismatch"]);
    expect(error.message).toContain("now deletes 2 links");
    expect(added).toBeGreaterThan(0);
    expect(await deletedAt(main)).toBeNull();
    expect(await deletedAt(added)).toBeNull();
    expect(await bulkAudits()).toBe(0);
    expect(await outboxIds()).toEqual([]);
    // The change of "Add channel" counted its own rows (so the day's usage row existed when the
    // count gate failed); the delete counted none.
    expect(rowsAfterChange).toBeGreaterThan(0);
    expect(await apiRows()).toBe(rowsAfterChange);
    // The read, the batch, and the read for the number of the answer.
    expect(counting.calls()).toBe(3);
    // With the new number, the delete deletes both links.
    const done = await removeLinks(env.DB, a, ask([main], 2), actor, noBudget);
    expect(done.deleted.map((l) => l.id).sort((x, y) => x - y)).toEqual(
      [main, added].sort((x, y) => x - y),
    );
  });

  it("refuses a chosen link deleted since the read, and writes nothing", async () => {
    await seedHook(a.id, "links.deleted");
    const one = await seedLink(a.id, "one", "https://example.com/1");
    const two = await seedLink(a.id, "two", "https://example.com/2");
    const db = racingDb((target) =>
      target.prepare("UPDATE links SET deleted_at = 1 WHERE id = ?").bind(two).run(),
    );
    const error = await failure(removeLinks(db, a, ask([one, two], 2), actor, noBudget));
    expect([error.status, error.code]).toEqual([409, "confirm_mismatch"]);
    expect(error.message).toContain("now deletes 1 link,");
    expect(await deletedAt(one)).toBeNull();
    expect(await bulkAudits()).toBe(0);
    expect(await outboxIds()).toEqual([]);
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM write_usage").first<{
      n: number;
    }>();
    expect(usage?.n).toBe(0);
  });

  it("answers the changed count before the write budget", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    const made = await createLinks(
      env.DB,
      a,
      { destination: "https://example.com/full", slug: "full", channels: ["bluesky"] },
      { userId: null, source: "admin" },
      noBudget,
    );
    const [main, channel] = made.links.map((l) => l.link.id) as [number, number];
    // The channel link goes in another tab: the delete of the main link now deletes 1 link,
    // and the budget of 2 rows has no room for it either. The count is the answer, not `429`.
    const db = racingDb((target) =>
      target.prepare("UPDATE links SET deleted_at = 1 WHERE id = ?").bind(channel).run(),
    );
    const error = await failure(
      removeLinks(db, a, ask([main], 2), actor, { config: { d1WriteBudget: 2 } }),
    );
    expect([error.status, error.code]).toEqual([409, "confirm_mismatch"]);
    expect(error.message).toContain("now deletes 1 link,");
    expect(await deletedAt(main)).toBeNull();
  });

  it("says that the links changed when a new read gives the typed number again", async () => {
    const one = await seedLink(a.id, "back", "https://example.com/back");
    // The link goes and comes back: the batch sees no live link, the next read sees it again.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const set = (at: number | null) =>
              target.prepare("UPDATE links SET deleted_at = ? WHERE id = ?").bind(at, one).run();
            await set(1);
            try {
              return await target.batch(statements);
            } finally {
              await set(null);
            }
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const error = await failure(removeLinks(db, a, ask([one], 1), actor, noBudget));
    expect([error.status, error.code]).toEqual([409, "confirm_mismatch"]);
    expect(error.message).toBe(
      "The links changed while the delete ran, and nothing was deleted. Check the list, then try again.",
    );
    expect(await deletedAt(one)).toBeNull();
    expect(await bulkAudits()).toBe(0);
  });

  it("names a chosen link as missing when a change kept the count", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    const main = await seedLink(a.id, "kept", "https://example.com/kept");
    const other = await seedLink(a.id, "other", "https://example.com/other");
    let added = 0;
    // One chosen link goes and the main link gets a channel link: the delete still deletes 2.
    const db = racingDb(async (target) => {
      await target.prepare("UPDATE links SET deleted_at = 1 WHERE id = ?").bind(other).run();
      const made = await addChannels(
        target,
        a,
        main,
        { channels: ["bluesky"] },
        { userId: null, source: "admin" },
        noBudget,
      );
      added = (made.links[1] as (typeof made.links)[number]).link.id;
    });
    const result = await removeLinks(db, a, ask([main, other], 2), actor, noBudget);
    expect(result.deleted.map((l) => l.id).sort((x, y) => x - y)).toEqual(
      [main, added].sort((x, y) => x - y),
    );
    expect(result.missing).toEqual([other]);
    expect(await bulkAudits()).toBe(1);
  });
});
