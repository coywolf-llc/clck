import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { findDomainById } from "../../src/db/domains";
import type { DomainRow } from "../../src/db/types";
import { BULK_DELETE_EVENT_LINKS, DELETE_ROWS, removeLinks } from "../../src/links/bulk-delete";
import { API_ROWS, createLinks, type ManyOptions } from "../../src/links/create-many";
import { ServiceError } from "../../src/links/service";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { countingDb, seedChannels } from "./helpers/groups";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/** "Delete" of the bulk bar of the admin's links list (POST /domains/:id/links/delete). */

const noBudget: ManyOptions = { config: { d1WriteBudget: 0 } };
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
      body: { ids },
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
    expect((await api(path, { cookie: viewer.cookie, body: { ids: [id] } })).status).toBe(403);
    expect((await api(path, { cookie: outsider.cookie, body: { ids: [id] } })).status).toBe(404);
    expect(await deletedAt(id)).toBeNull();
    expect((await api(path, { cookie: editor.cookie, body: { ids: [id] } })).status).toBe(200);
    expect(await deletedAt(id)).not.toBeNull();
  });

  it("checks the Origin, the fields, and the IDs", async () => {
    const id = await seedLink(a.id, "x", "https://example.com/x");
    const path = `/domains/${a.id}/links/delete`;
    const status = async (body: unknown, origin?: string | null) =>
      (await api(path, { cookie: owner.cookie, body, origin })).status;
    expect(await status({ ids: [id] }, "https://evil.example")).toBe(403);
    for (const bad of [{}, { ids: [] }, { ids: ["1"] }, { ids: [0] }, { ids: [1.5] }, { ids: 7 }]) {
      expect(await status(bad)).toBe(400);
    }
    const extra = await api(path, { cookie: owner.cookie, body: { ids: [id], all: true } });
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as { error: { code: string } }).error.code).toBe("unknown_field");
    const many = await api(path, {
      cookie: owner.cookie,
      body: { ids: Array.from({ length: 101 }, (_, i) => i + 1) },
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
      { ids: [mine, gone, theirs, 999_999] },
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
    const none = await removeLinks(env.DB, a, { ids: [theirs] }, actor, noBudget);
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
    const result = await removeLinks(env.DB, a, { ids: [bs.id, main.id, plain] }, actor, noBudget);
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
    const error = await failure(removeLinks(env.DB, a, { ids }, actor, noBudget));
    expect([error.status, error.code]).toEqual([400, "too_many_links"]);
    expect(await deletedAt(ids[1] as number)).toBeNull();
  });

  it("sends links.deleted in events of at most 25 links, naming each link one time", async () => {
    await seedHook(a.id, "links.deleted");
    await seedHook(a.id, "links.created");
    const ids: number[] = [];
    for (let i = 0; i < 30; i++)
      ids.push(await seedLink(a.id, `e${i}`, `https://example.com/${i}`));
    const result = await removeLinks(env.DB, a, { ids }, actor, noBudget);
    const events = await outboxIds();
    expect(events.map((e) => e.length)).toEqual([BULK_DELETE_EVENT_LINKS, 5]);
    expect(events.flat().sort((x, y) => x - y)).toEqual([...ids].sort((x, y) => x - y));
    // One outbox row for each event and each webhook with the event.
    expect(result.outbox).toBe(2);
  });

  it("stops at the write budget and writes nothing", async () => {
    const ids = [await seedLink(a.id, "q1", "https://example.com/1")];
    const error = await failure(
      removeLinks(env.DB, a, { ids }, actor, { config: { d1WriteBudget: 2 } }),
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
    await removeLinks(counting.db, a, { ids }, actor, { config: { d1WriteBudget: 100_000 } });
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

  it("keeps the hold of a link that an app made", async () => {
    const id = await seedLink(a.id, "held", "https://example.com/h");
    await env.DB.prepare("UPDATE links SET app_hold = 1 WHERE id = ?").bind(id).run();
    await removeLinks(env.DB, a, { ids: [id] }, actor, noBudget);
    const row = await env.DB.prepare("SELECT app_hold, deleted_at FROM links WHERE id = ?")
      .bind(id)
      .first<{ app_hold: number; deleted_at: number | null }>();
    expect(row?.app_hold).toBe(1);
    expect(row?.deleted_at).not.toBeNull();
  });
});
