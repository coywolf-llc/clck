import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import { BULK_TAGS_EVENT_LINKS, changeTags, TAG_ROWS } from "../../src/links/bulk-tags";
import { API_ROWS, createLinks, type ManyOptions } from "../../src/links/create-many";
import { ServiceError } from "../../src/links/service";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { countingDb, seedChannels } from "./helpers/groups";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/** "Add tag" and "Remove tag" of the bulk bar of the admin's links list. */

const noBudget: ManyOptions = { config: { d1WriteBudget: 0 } };
let owner: Owner;
let a: DomainRow;
let b: DomainRow;

async function tagsOf(id: number): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT tag FROM link_tags WHERE link_id = ? ORDER BY tag")
    .bind(id)
    .all<{ tag: string }>();
  return rows.results.map((r) => r.tag);
}

async function tag(domainId: number, id: number, tags: string[]): Promise<void> {
  for (const t of tags) {
    await env.DB.prepare("INSERT INTO link_tags (domain_id, link_id, tag) VALUES (?, ?, ?)")
      .bind(domainId, id, t)
      .run();
  }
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

async function outbox(): Promise<{ ids: number[]; changed: string[] }[]> {
  const rows = await env.DB.prepare(
    "SELECT subject FROM webhook_deliveries WHERE event_type = 'links.updated' ORDER BY id",
  ).all<{ subject: string }>();
  return rows.results.map((r) => JSON.parse(r.subject) as { ids: number[]; changed: string[] });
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

describe("bulk tags: the route", () => {
  it("adds and removes tags on the chosen links, and answers what it did", async () => {
    const one = await seedLink(a.id, "one", "https://example.com/1");
    const two = await seedLink(a.id, "two", "https://example.com/2");
    await tag(a.id, one, ["old", "promo"]);
    await tag(a.id, two, ["old"]);
    const res = await api(`/domains/${a.id}/links/tags`, {
      cookie: owner.cookie,
      body: { ids: [one, two, 999_999], add: ["Promo ", "spring"], remove: ["old"] },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: [one, two], unchanged: [], missing: [999_999] });
    expect(await tagsOf(one)).toEqual(["promo", "spring"]);
    expect(await tagsOf(two)).toEqual(["promo", "spring"]);
  });

  it("needs the editor role on the domain, and hides a domain without a role", async () => {
    const id = await seedLink(a.id, "kept", "https://example.com/k");
    const viewer = await memberSession("viewer@example.com", { [a.id]: "viewer" });
    const outsider = await memberSession("other@example.com", { [b.id]: "editor" });
    const editor = await memberSession("editor@example.com", { [a.id]: "editor" });
    const path = `/domains/${a.id}/links/tags`;
    const body = { ids: [id], add: ["promo"] };
    expect((await api(path, { cookie: viewer.cookie, body })).status).toBe(403);
    expect((await api(path, { cookie: outsider.cookie, body })).status).toBe(404);
    expect(await tagsOf(id)).toEqual([]);
    expect((await api(path, { cookie: editor.cookie, body })).status).toBe(200);
    expect(await tagsOf(id)).toEqual(["promo"]);
  });

  it("checks the Origin, the fields, the IDs, and the tags", async () => {
    const id = await seedLink(a.id, "x", "https://example.com/x");
    const path = `/domains/${a.id}/links/tags`;
    const answer = async (body: unknown, origin?: string | null) => {
      const res = await api(path, { cookie: owner.cookie, body, origin });
      const code = res.status === 200 ? null : ((await res.json()) as { error: { code: string } });
      return [res.status, code?.error.code ?? null];
    };
    expect((await answer({ ids: [id], add: ["a"] }, "https://evil.example"))[0]).toBe(403);
    for (const bad of [
      {},
      { ids: [], add: ["a"] },
      { ids: ["1"], add: ["a"] },
      { ids: [0], add: ["a"] },
      { ids: [1.5], add: ["a"] },
      { ids: 7, add: ["a"] },
      { ids: [id] },
      { ids: [id], add: [] },
      { ids: [id], add: [" "] },
      { ids: [id], add: "promo" },
      { ids: [id], add: [7] },
      { ids: [id], add: ["no/slash"] },
      { ids: [id], add: ["x".repeat(41)] },
      { ids: [id], add: ["promo"], remove: ["PROMO"] },
      { ids: [id], add: Array.from({ length: 6 }, (_, i) => `t${i}`) },
      { ids: [id], remove: Array.from({ length: 6 }, (_, i) => `t${i}`) },
    ]) {
      expect((await answer(bad))[0]).toBe(400);
    }
    expect(await answer({ ids: [id], add: ["a"], all: true })).toEqual([400, "unknown_field"]);
    expect(await answer({ ids: Array.from({ length: 101 }, (_, i) => i + 1), add: ["a"] })).toEqual(
      [400, "too_many_links"],
    );
    expect(await tagsOf(id)).toEqual([]);
  });
});

describe("bulk tags: the service", () => {
  it("skips IDs of another domain or deleted, and leaves them untouched", async () => {
    const mine = await seedLink(a.id, "mine", "https://example.com/m");
    const gone = await seedLink(a.id, "gone", "https://example.com/g", { deleted_at: 1 });
    const theirs = await seedLink(b.id, "theirs", "https://example.com/t");
    const result = await changeTags(
      env.DB,
      a,
      { ids: [mine, gone, theirs, 999_999], add: ["promo"] },
      noBudget,
    );
    expect(result.changed).toEqual([mine]);
    expect(result.missing.sort((x, y) => x - y)).toEqual(
      [gone, theirs, 999_999].sort((x, y) => x - y),
    );
    expect(await tagsOf(mine)).toEqual(["promo"]);
    expect(await tagsOf(gone)).toEqual([]);
    expect(await tagsOf(theirs)).toEqual([]);
  });

  it("changes only the named links: a main link's channel links keep their tags", async () => {
    await seedChannels(a.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    const made = await createLinks(
      env.DB,
      a,
      {
        destination: "https://example.com/s",
        slug: "spring",
        tags: ["old"],
        channels: ["bluesky"],
      },
      { userId: null, source: "admin" },
      noBudget,
    );
    const [main, bs] = made.links.map((l) => l.link.id) as [number, number];
    await changeTags(env.DB, a, { ids: [main], add: ["promo"], remove: ["old"] }, noBudget);
    expect(await tagsOf(main)).toEqual(["promo"]);
    expect(await tagsOf(bs)).toEqual(["old"]);
  });

  it("writes nothing for links that already have the asked tags", async () => {
    const id = await seedLink(a.id, "same", "https://example.com/s");
    await tag(a.id, id, ["promo"]);
    const before = await env.DB.prepare("SELECT updated_at FROM links WHERE id = ?")
      .bind(id)
      .first<{ updated_at: number }>();
    const result = await changeTags(
      env.DB,
      a,
      { ids: [id], add: ["promo"], remove: ["absent"] },
      { config: { d1WriteBudget: 100_000 } },
    );
    expect(result).toEqual({ changed: [], unchanged: [id], missing: [], outbox: 0 });
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM write_usage").first<{
      n: number;
    }>();
    expect(usage?.n).toBe(0);
    const after = await env.DB.prepare("SELECT updated_at FROM links WHERE id = ?")
      .bind(id)
      .first<{ updated_at: number }>();
    expect(after?.updated_at).toBe(before?.updated_at);
  });

  it("refuses a change that gives a link more than 20 tags, and writes nothing", async () => {
    const full = await seedLink(a.id, "full", "https://example.com/f");
    const other = await seedLink(a.id, "other", "https://example.com/o");
    await tag(
      a.id,
      full,
      Array.from({ length: 20 }, (_, i) => `t${i}`),
    );
    const error = await failure(
      changeTags(env.DB, a, { ids: [full, other], add: ["promo"] }, noBudget),
    );
    expect([error.status, error.code]).toEqual([400, "too_many_tags"]);
    // The person can find the link: the message names its slug.
    expect(error.message).toContain("/full");
    expect(error.message).not.toContain("/other");
    expect(await tagsOf(other)).toEqual([]);
    // A tag that it has, or one removed in the same change, keeps it at 20.
    const ok = await changeTags(
      env.DB,
      a,
      { ids: [full, other], add: ["t0", "promo"], remove: ["t1"] },
      noBudget,
    );
    expect(ok.changed).toEqual([full, other]);
    expect((await tagsOf(full)).length).toBe(20);
    expect(await tagsOf(other)).toEqual(["promo", "t0"]);
  });

  it("never adds past 20 tags, also when a tag arrived after the read", async () => {
    const id = await seedLink(a.id, "race", "https://example.com/r");
    await tag(
      a.id,
      id,
      Array.from({ length: 19 }, (_, i) => `t${i}`),
    );
    // The read sees 19 tags; another request adds one before the batch runs.
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await tag(a.id, id, ["late"]);
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await changeTags(db, a, { ids: [id], add: ["promo"] }, noBudget);
    const tags = await tagsOf(id);
    expect(tags.length).toBe(20);
    expect(tags).not.toContain("promo");
  });

  it("sends links.updated with changed tags, in events of at most 25 links", async () => {
    await seedHook(a.id, "links.updated");
    await seedHook(a.id, "links.created");
    const ids: number[] = [];
    for (let i = 0; i < 30; i++)
      ids.push(await seedLink(a.id, `e${i}`, `https://example.com/${i}`));
    // A link that has the tag already is in no event.
    await tag(a.id, ids[3] as number, ["promo"]);
    const result = await changeTags(env.DB, a, { ids, add: ["promo"] }, noBudget);
    const events = await outbox();
    expect(events.map((e) => e.ids.length)).toEqual([BULK_TAGS_EVENT_LINKS, 4]);
    expect(events.every((e) => JSON.stringify(e.changed) === '["tags"]')).toBe(true);
    expect(events.flatMap((e) => e.ids)).toEqual(ids.filter((id) => id !== ids[3]));
    // One outbox row for each event and each webhook with the event.
    expect(result.outbox).toBe(2);
  });

  it("stops at the write budget and writes nothing", async () => {
    const id = await seedLink(a.id, "q1", "https://example.com/1");
    const error = await failure(
      changeTags(env.DB, a, { ids: [id], add: ["promo"] }, { config: { d1WriteBudget: 2 } }),
    );
    expect([error.status, error.code]).toEqual([429, "budget_reached"]);
    expect(await tagsOf(id)).toEqual([]);
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM write_usage").first<{
      n: number;
    }>();
    expect(usage?.n).toBe(0);
  });

  it("counts at least the rows it writes, in two waits for D1", async () => {
    await seedHook(a.id, "links.updated");
    const ids: number[] = [];
    for (let i = 0; i < 40; i++) {
      const id = await seedLink(a.id, `r${i}`, `https://example.com/${i}`);
      await tag(a.id, id, ["old"]);
      ids.push(id);
    }
    const counting = countingDb();
    await changeTags(
      counting.db,
      a,
      { ids, add: ["promo", "spring"], remove: ["old"] },
      { config: { d1WriteBudget: 100_000 } },
    );
    expect(counting.calls()).toBe(2);
    const usage = await env.DB.prepare("SELECT api_rows FROM write_usage").first<{
      api_rows: number;
    }>();
    expect(usage?.api_rows).toBeGreaterThanOrEqual(counting.written());
    expect(usage?.api_rows).toBe(
      API_ROWS.usage + 40 * TAG_ROWS.link + 40 * 3 * TAG_ROWS.tag + API_ROWS.outbox * 2,
    );
  });

  it("counts at least the rows it writes when another save changes the tags in between", async () => {
    const id = await seedLink(a.id, "between", "https://example.com/b");
    await tag(a.id, id, ["a", "x"]);
    // The read sees "a" and "x"; another save removes "a" and adds "b" before the batch runs.
    const counting = countingDb(
      new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (statements: D1PreparedStatement[]) => {
              if (statements.length > 2) {
                await env.DB.prepare("DELETE FROM link_tags WHERE link_id = ? AND tag = 'a'")
                  .bind(id)
                  .run();
                await tag(a.id, id, ["b"]);
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    );
    await changeTags(
      counting.db,
      a,
      { ids: [id], add: ["a", "c"], remove: ["x", "b"] },
      { config: { d1WriteBudget: 100_000 } },
    );
    // "b" arrived after the read, and the person asked to remove it: it goes too.
    expect(await tagsOf(id)).toEqual(["a", "c"]);
    const usage = await env.DB.prepare("SELECT api_rows FROM write_usage").first<{
      api_rows: number;
    }>();
    expect(usage?.api_rows).toBeGreaterThanOrEqual(counting.written());
  });

  it("writes TAG_ROWS for each tag and link, as D1 counts it", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await seedLink(a.id, `w${i}`, `https://example.com/${i}`);
      await tag(a.id, id, ["old"]);
      ids.push(id);
    }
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
    await changeTags(db, a, { ids, add: ["promo", "spring"], remove: ["old"] }, noBudget);
    const results = batches[0] as D1Result[];
    // The delete, the insert, and the update of the links: the last three statements.
    const [removed, added, links] = results.slice(-3) as [D1Result, D1Result, D1Result];
    // D1 counts a deleted tag as one row; the count keeps the three of an insert.
    expect(removed.meta.rows_written).toBe(12);
    expect(removed.meta.rows_written).toBeLessThanOrEqual(12 * TAG_ROWS.tag);
    expect(added.meta.rows_written).toBe(24 * TAG_ROWS.tag);
    expect(links.meta.rows_written).toBe(12 * TAG_ROWS.link);
  });

  it("keeps the hold of a link that an app made, and its checks", async () => {
    const id = await seedLink(a.id, "held", "https://example.com/h");
    await env.DB.prepare(
      "UPDATE links SET app_hold = 1, health_status = 'broken', updated_at = 1 WHERE id = ?",
    )
      .bind(id)
      .run();
    await changeTags(env.DB, a, { ids: [id], add: ["promo"] }, noBudget);
    const row = await env.DB.prepare(
      "SELECT app_hold, health_status, updated_at FROM links WHERE id = ?",
    )
      .bind(id)
      .first<{ app_hold: number; health_status: string; updated_at: number }>();
    expect(row?.app_hold).toBe(1);
    expect(row?.health_status).toBe("broken");
    expect(row?.updated_at).toBeGreaterThan(1);
    expect(await tagsOf(id)).toEqual(["promo"]);
  });
});
