import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import type { AppEnv } from "../../src/env";
import { resetDb } from "./helpers/db";
import { readMeter } from "./helpers/reports";
import { type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * The rows that the tag filter of the links list reads (review finding C1). D1 counts every
 * row that a statement visits, and the account has a limit of rows read for each day: 5
 * million on the Workers Free plan. At the limit no query runs, so every redirect fails
 * until 00:00 UTC.
 *
 * The filter was `id IN (SELECT link_id FROM link_tags WHERE domain_id = links.domain_id AND
 * tag = ?)`, a correlated list that SQLite built again for each link that the list reached,
 * from every row of the tag. On this domain (5,000 links, the older 2,500 with the tag
 * `legacy`, and every link with the tag `every`), one page of `tag=legacy` read 6.4 million
 * rows and one page of `tag=every` read 255,000. The filter must read one tag row for each
 * link that the list reaches: about one page for a tag on every link, and never more than
 * the links of the domain.
 */
describe("rows read by the tag filter of the links list", () => {
  const LINKS = 5_000;
  const TAGGED = 2_500;
  /** The default page of both lists. */
  const PAGE = 50;
  /**
   * A page of a tag that every link has: the list statement reads the page of links and
   * one tag row for each, the next statement reads the tags of the page, and the request
   * reads its token or session.
   */
  const PAGE_ROWS = { statement: 8 * PAGE, request: 16 * PAGE };
  /**
   * A page of a tag that only the oldest links have: the list walks the links that do not
   * have the tag first, with one search of the primary key of `link_tags` for each. So it
   * reads each link of the domain at most one time, with its `link_totals` row in the order
   * "clicks": 2,602 rows by newest and 5,153 by clicks here, and 5,000 and 10,000 for a tag
   * that no link has.
   */
  const WALK_ROWS = { statement: 2 * LINKS + 8 * PAGE, request: 2 * LINKS + 16 * PAGE };

  let owner: Owner;
  let domainId: number;
  let token: string;
  const meter = readMeter();

  interface Page {
    links: { id: number; slug: string; tags: string[] }[];
    nextCursor?: string | null;
    next_cursor?: string | null;
  }

  /** One list request through the router with the metered database, inside a budget. */
  async function list(path: string, limits: { statement: number; request: number }): Promise<Page> {
    const admin = path.startsWith("/admin/");
    const headers: Record<string, string> = admin
      ? { Cookie: owner.cookie }
      : { Authorization: `Bearer ${token}` };
    meter.reset();
    const ctx = createExecutionContext();
    const res = await handleRequest(
      new Request(`${PRIMARY}${path}`, { headers, redirect: "manual" }),
      { ...env, DB: meter.db } as AppEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    const text = await res.text();
    const log = [
      `GET ${path}`,
      ...meter.log.map((l) => `${String(l.rowsRead).padStart(8)} ${l.sql}`),
    ].join("\n");
    expect(res.status, `${log}\n${text}`).toBe(200);
    expect(Math.max(0, ...meter.log.map((l) => l.rowsRead)), log).toBeLessThan(limits.statement);
    expect(meter.rowsRead, log).toBeLessThan(limits.request);
    return JSON.parse(text) as Page;
  }

  /** Both lists, in each order: the REST API, and the admin by newest and by clicks. */
  const lists = () => [
    "/api/v1/links?",
    `/admin/api/domains/${domainId}/links?`,
    `/admin/api/domains/${domainId}/links?sort=clicks&`,
    `/admin/api/domains/${domainId}/links?stats=1&`,
  ];

  beforeAll(async () => {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    token = (
      await createApiToken(env.DB, domainId, {
        name: "Test",
        scopes: ["links:read"],
        expiresAt: null,
        createdBy: null,
      })
    ).token;
    // Link `t<i>` is made at time `i` and has `i` all-time clicks, so both orders reach the
    // newest links first, and the links with the tag `legacy` last.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       SELECT ?1, 't' || i, 'https://example.com/t', 301, i, i FROM n`,
    )
      .bind(domainId, LINKS)
      .run();
    await env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, created_at FROM links WHERE domain_id = ?`,
    )
      .bind(domainId)
      .run();
    await env.DB.prepare(
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, 'every' FROM links WHERE domain_id = ?1
       UNION ALL
       SELECT domain_id, id, 'legacy' FROM links WHERE domain_id = ?1 AND created_at <= ?2`,
    )
      .bind(domainId, TAGGED)
      .run();
  });

  it("a tag on every link reads about one page", async () => {
    for (const base of lists()) {
      const first = await list(`${base}tag=every`, PAGE_ROWS);
      expect(first.links.map((l) => l.slug)).toEqual(
        Array.from({ length: PAGE }, (_, i) => `t${LINKS - i}`),
      );
      expect(first.links.every((l) => l.tags.includes("every"))).toBe(true);
      const cursor = first.nextCursor ?? first.next_cursor;
      expect(cursor).toBeTruthy();
      const second = await list(`${base}tag=every&cursor=${cursor}`, PAGE_ROWS);
      expect(second.links[0]?.slug).toBe(`t${LINKS - PAGE}`);
    }
  });

  it("a tag on half of the links reads each link of the domain at most one time", async () => {
    for (const base of lists()) {
      const first = await list(`${base}tag=legacy`, WALK_ROWS);
      expect(first.links.map((l) => l.slug)).toEqual(
        Array.from({ length: PAGE }, (_, i) => `t${TAGGED - i}`),
      );
      expect(first.links.every((l) => l.tags.includes("legacy"))).toBe(true);
      // The order "newest" walks from the newest link to its cursor again, so the next page
      // has the budget of the walk too.
      const cursor = first.nextCursor ?? first.next_cursor;
      const second = await list(`${base}tag=legacy&cursor=${cursor}`, WALK_ROWS);
      expect(second.links[0]?.slug).toBe(`t${TAGGED - PAGE}`);
    }
  });

  it("a tag that no link has reads each link of the domain at most one time", async () => {
    for (const base of lists()) {
      const page = await list(`${base}tag=none`, WALK_ROWS);
      expect(page.links).toEqual([]);
    }
  });

  it("searches the primary key of link_tags, with no correlated list", async () => {
    // The plan of each list statement as the router ran it, with its own parameters.
    const ran: { sql: string; args: unknown[] }[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(s, p) {
              if (p === "bind") {
                return (...args: unknown[]) => {
                  ran.push({ sql, args });
                  return s.bind(...args);
                };
              }
              const value = Reflect.get(s, p, s);
              return typeof value === "function" ? value.bind(s) : value;
            },
          });
        };
      },
    });
    for (const base of lists().slice(0, 3)) {
      const headers: Record<string, string> = base.startsWith("/admin/")
        ? { Cookie: owner.cookie }
        : { Authorization: `Bearer ${token}` };
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`${PRIMARY}${base}tag=legacy`, { headers }),
        { ...env, DB: db } as AppEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
    }
    const listed = ran.filter((r) => /^SELECT[^;]*\bFROM link_tags lt\b/.test(r.sql));
    expect(listed).toHaveLength(3);
    for (const { sql, args } of listed) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...args)
        .all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail).join("\n");
      expect(details).toMatch(
        /SEARCH lt (EXISTS )?USING (PRIMARY KEY|INDEX sqlite_autoindex_link_tags_1) \(link_id=\? AND tag=\?\)/,
      );
      expect(details).not.toMatch(/LIST SUBQUERY|TEMP B-TREE|link_tags_domain_tag/);
    }
  });
});
