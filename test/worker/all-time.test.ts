import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf, formatDay } from "../../shared/day";
import { createApiToken } from "../../src/auth/api-tokens";
import { linkAllTimeRow } from "../../src/db/reports";
import { resetDb, seedLink, setLinkTotals } from "./helpers/db";
import { addClicks, type ClickSeed, setRollupDay } from "./helpers/reports";
import { api, type Owner, setupOwner } from "./helpers/request";

/**
 * `all_time` of link analytics (docs/plan-phase-5.md, Task 12, the lead's follow-up 4): the
 * clicks of a link since it was made, the imported clicks, and the clicks from before the
 * import, as the links list counts them ("Clicks, all time"). It costs one read of the
 * link's `link_totals` row, and no raw click that the report does not read already.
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

interface AllTime {
  clicks: number;
  imported: number;
  offset: number;
  total: number;
}

let owner: Owner;
let domainId: number;
let linkId: number;

async function stats(query = ""): Promise<{ all_time: AllTime | null }> {
  const res = await api(`/domains/${domainId}/links/${linkId}/stats${query}`, {
    cookie: owner.cookie,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { all_time: AllTime | null };
}

/** "Clicks, all time" of the link in the links list. */
async function listAllTime(): Promise<number> {
  const res = await api(`/domains/${domainId}/links?stats=1`, { cookie: owner.cookie });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { links: { id: number; stats: { all_time: number } }[] };
  const row = body.links.find((l) => l.id === linkId);
  return row?.stats.all_time ?? -1;
}

function clicksOn(day: number, n: number, bots = 0): ClickSeed[] {
  return [
    ...Array.from({ length: n }, () => ({ domainId, linkId, day })),
    ...Array.from({ length: bots }, () => ({ domainId, linkId, day, isBot: true })),
  ];
}

describe("all_time of link analytics", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    linkId = await seedLink(domainId, "spring", "https://example.com/spring");
    // 40 clicks before the import (a CSV or Bitly count, or the rest of a YOURLS counter).
    await env.DB.prepare("UPDATE links SET imported_click_offset = 40 WHERE id = ?")
      .bind(linkId)
      .run();
    // Rolled up to T-2: 100 live clicks and 7 imported ones.
    await setLinkTotals(domainId, linkId, { clicks: 100, bots: 9, imported: 7 }).run();
    await setRollupDay(domainId, T - 2);
    // Raw clicks after rollup_day: 3 on T-1 and 5 today, and bots, which are not counted.
    await addClicks([...clicksOn(T - 1, 3, 2), ...clicksOn(T, 5, 1)]);
  });

  it("names each part, and its total is the number of the links list", async () => {
    const r = await stats();
    expect(r.all_time).toEqual({ clicks: 108, imported: 7, offset: 40, total: 155 });
    expect(await listAllTime()).toBe(155);
  });

  it("does not depend on the range or on bots=1", async () => {
    const want = { clicks: 108, imported: 7, offset: 40, total: 155 };
    // A range that ends before the raw days: their clicks are read by the all-time statement.
    const old = `?from=${formatDay(T - 40)}&to=${formatDay(T - 10)}`;
    expect((await stats(old)).all_time).toEqual(want);
    expect((await stats(`?from=${formatDay(T - 1)}&to=${formatDay(T - 1)}`)).all_time).toEqual(
      want,
    );
    expect((await stats("?bots=1")).all_time).toEqual(want);
  });

  it("counts raw days before the range when the daily job is behind", async () => {
    await setRollupDay(domainId, T - 30);
    await addClicks(clicksOn(T - 20, 4));
    // The range of the last 7 days and the 7 before them start at T-13, so T-20 is outside.
    const r = await stats(`?from=${formatDay(T - 6)}&to=${formatDay(T)}`);
    expect(r.all_time?.clicks).toBe(112);
    expect(r.all_time?.total).toBe(159);
    expect(await listAllTime()).toBe(159);
  });

  it("is null for the last 24 hours, and the REST API has no all_time", async () => {
    expect((await stats("?range=24h")).all_time).toBeNull();
    const { token } = await createApiToken(env.DB, domainId, {
      name: "r",
      scopes: ["stats:read"],
      expiresAt: null,
      createdBy: null,
    });
    const res = await exports.default.fetch(
      `https://links.example.com/api/v1/links/${linkId}/stats`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    expect(Object.hasOwn((await res.json()) as object, "all_time")).toBe(false);
  });

  it("is 0 for a link with no link_totals row and no clicks", async () => {
    await env.DB.prepare("DELETE FROM link_totals WHERE link_id = ?").bind(linkId).run();
    await env.DB.prepare("DELETE FROM clicks WHERE link_id = ?").bind(linkId).run();
    expect((await stats()).all_time).toEqual({ clicks: 0, imported: 0, offset: 40, total: 40 });
  });
});

describe("rows read by the all-time statement", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    // 5,000 links, each with its link_totals row, and 600 raw clicks today on one of them.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
       INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       SELECT ?1, 'l' || i, 'https://example.com/x', 301, i, 1 FROM n`,
    )
      .bind(domainId)
      .run();
    await env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, 0 FROM links WHERE domain_id = ?`,
    )
      .bind(domainId)
      .run();
    linkId = (await env.DB.prepare("SELECT id FROM links WHERE domain_id = ? AND slug = 'l77'")
      .bind(domainId)
      .first<number>("id")) as number;
    await setRollupDay(domainId, T - 2);
    await addClicks([...clicksOn(T, 600), ...clicksOn(T - 1, 300)]);
    // Clicks of other links on the same days, which the statement must not read.
    const other = (await env.DB.prepare("SELECT id FROM links WHERE domain_id = ? AND slug = 'l78'")
      .bind(domainId)
      .first<number>("id")) as number;
    await addClicks(Array.from({ length: 300 }, () => ({ domainId, linkId: other, day: T })));
  });

  it("reads one link_totals row and no raw click when the report reaches today", async () => {
    // The report of the last 30 days reads the raw days from T-59 to T itself.
    const r = await linkAllTimeRow(env.DB, domainId, linkId, T - 59, T).all();
    expect(r.results[0]).toMatchObject({ clicks: 0, imported: 0, raw: 0 });
    expect(r.meta.rows_read).toBeLessThan(20);
  });

  it("reads only the link's raw clicks of the days that the report does not read", async () => {
    const r = await linkAllTimeRow(env.DB, domainId, linkId, T - 40, T - 10).all();
    expect(r.results[0]).toMatchObject({ raw: 900 });
    expect(r.meta.rows_read).toBeGreaterThanOrEqual(900);
    expect(r.meta.rows_read).toBeLessThan(900 + 20);
  });
});
