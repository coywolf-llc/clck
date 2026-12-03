import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BIO_ITEMS_MAX } from "../../shared/bio";
import { expressionHashes, urlExpressions } from "../../shared/safe-browsing";
import { handleRequest } from "../../src/app";
import { BIO_DELETE_ROWS, bioSaveRows, bioSaveStatements } from "../../src/db/bio";
import { updateDomain } from "../../src/db/domains";
import type { AppEnv } from "../../src/env";
import { PAGE_CSP } from "../../src/http/security-headers";
import { outboundRuntime } from "../../src/outbound/fetch";
import { answerFor, type Listed, MALWARE, prefixesOf } from "../fixtures/safe-browsing";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import {
  type FakeAnswer,
  fakeServices,
  noRequests,
  type OutboundCall,
} from "./helpers/fake-services";
import { readMeter } from "./helpers/reports";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * The link-in-bio page (docs/plan-phase-4.md, section 3, "Link-in-bio page" and "Root (step 6)",
 * Task 13, Q122 to Q124, finding 18 of the review): the public page at the root of a domain,
 * the root mode `bio`, and the admin routes that read, save, and delete a page.
 */

const TWO = "two.example.net";
const TWO_URL = `https://${TWO}`;
const KEY = "AIzaTest-key_0123456789abcdefghijklmnopq";
const EVIL = "https://evil.example/landing";
const LIST: Listed[] = [{ expression: "evil.example/", threat: MALWARE }];
const DAY = 86_400_000;

let owner: Owner;
let primaryId: number;
let twoId: number;
let calls: OutboundCall[];
let reply: (call: OutboundCall) => FakeAnswer | Promise<FakeAnswer>;

async function google(call: OutboundCall): Promise<FakeAnswer> {
  const body = await answerFor(prefixesOf(call.url), LIST);
  return new Response(body, { headers: { "Content-Type": "application/x-protobuf" } });
}

beforeEach(async () => {
  await resetDb();
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  twoId = await seedDomain({ hostname: TWO });
  reply = (call) => google(call);
  const fake = fakeServices((call) => reply(call));
  calls = fake.calls;
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface SaveOptions {
  cookie?: string;
  env?: Partial<AppEnv>;
}

function save(domainId: number, body: unknown, o: SaveOptions = {}): Promise<Response> {
  return api(`/domains/${domainId}/bio`, {
    method: "PUT",
    body,
    cookie: o.cookie ?? owner.cookie,
    ...(o.env ? { env: o.env } : {}),
  });
}

function setRoot(domainId: number, body: Record<string, unknown>, cookie = owner.cookie) {
  return api(`/domains/${domainId}`, { method: "PATCH", body, cookie });
}

/** The public root of a domain, through the router. */
function visit(url: string, init: RequestInit = {}, db?: D1Database): Promise<Response> {
  return handleRequest(
    new Request(url, { redirect: "manual", ...init }),
    { ...env, ...(db ? { DB: db } : {}) } as AppEnv,
    createExecutionContext(),
  );
}

async function count(sql: string, ...params: unknown[]): Promise<number> {
  return (
    (await env.DB.prepare(sql)
      .bind(...params)
      .first<number>("n")) ?? 0
  );
}

async function apiRows(): Promise<number> {
  return count(
    "SELECT COALESCE(SUM(api_rows), 0) AS n FROM write_usage WHERE day = ?",
    Math.floor(Date.now() / DAY),
  );
}

async function bioEvents(): Promise<{ type: string; target: string | null; user_id: number }[]> {
  const rows = await env.DB.prepare(
    "SELECT type, target, user_id FROM auth_events WHERE type LIKE 'bio_%' ORDER BY id",
  ).all<{ type: string; target: string | null; user_id: number }>();
  return rows.results;
}

/** Every row of the two bio tables, for "nothing was written". */
async function bioRows(): Promise<number> {
  return (
    (await count("SELECT COUNT(*) AS n FROM bio_pages WHERE domain_id > ?", 0)) +
    (await count("SELECT COUNT(*) AS n FROM bio_items WHERE domain_id > ?", 0))
  );
}

/** A published page of `two.example.net` with a short link and a URL, as the root. */
async function publishedRoot(): Promise<{ linkId: number }> {
  const linkId = await seedLink(twoId, "news", "https://example.com/news");
  const res = await save(twoId, {
    title: "Two",
    intro: "Links of two",
    published: true,
    items: [
      { label: "Our news", link_id: linkId },
      { label: "Our site", url: "https://example.com/site" },
    ],
  });
  expect(res.status).toBe(200);
  expect((await setRoot(twoId, { rootMode: "bio" })).status).toBe(200);
  return { linkId };
}

describe("the public page", () => {
  it("is the root of a domain with the root mode bio and a published page", async () => {
    await publishedRoot();
    const res = await visit(`${TWO_URL}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    // No script, inline styles only, nothing from another host (Q123).
    expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(PAGE_CSP).toContain("default-src 'none'");
    expect(PAGE_CSP).not.toMatch(/script-src|https?:/);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    // Indexable, no cookie, and the common headers.
    expect(res.headers.get("X-Robots-Tag")).toBeNull();
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    const html = await res.text();
    expect(html).not.toMatch(/noindex/i);
    expect(html).not.toMatch(/<script|<img|<iframe|<form|https?:\/\/(?!example\.com|two\.)/i);
    expect(html).toContain('<h1 dir="auto">Two</h1>');
    expect(html).toContain('<p class="intro" dir="auto">Links of two</p>');
    expect(html).toContain('<ul class="links" role="list">');
    // A short link goes to its slug on the same domain, so its click is counted.
    expect(html).toContain('<li><a href="/news" dir="auto">Our news</a></li>');
    expect(html).toContain(
      '<li><a href="https://example.com/site" rel="noopener" dir="auto">Our site</a></li>',
    );
    // The title, the description, the canonical URL, and Open Graph.
    expect(html).toContain("<title>Two</title>");
    expect(html).toContain('<meta name="description" content="Links of two">');
    expect(html).toContain(`<link rel="canonical" href="${TWO_URL}/">`);
    expect(html).toContain('<meta property="og:type" content="website">');
    expect(html).toContain('<meta property="og:title" content="Two">');
    expect(html).toContain('<meta property="og:description" content="Links of two">');
    expect(html).toContain(`<meta property="og:url" content="${TWO_URL}/">`);

    // The page sends no request to another host.
    expect(calls).toHaveLength(0);
    // HEAD has the same headers.
    const head = await visit(`${TWO_URL}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Cache-Control")).toBe("public, max-age=60");
    // Other methods get 405, as the root did before.
    expect((await visit(`${TWO_URL}/`, { method: "POST" })).status).toBe(405);
  });

  it("escapes the title, the text, a label, and a URL", async () => {
    const linkId = await seedLink(twoId, "x1", "https://example.com/x");
    const res = await save(twoId, {
      title: `<b>"Tom" & 'Jerry'</b>`,
      intro: `<script>alert("x")</script> & more\nline two`,
      published: true,
      items: [
        { label: `"><img src=x onerror=alert(1)>`, link_id: linkId },
        { label: "Q & A <b>", url: `https://example.com/a?q="<x>"&b=1#'y'` },
      ],
    });
    expect(res.status).toBe(200);
    expect((await setRoot(twoId, { rootMode: "bio" })).status).toBe(200);
    const html = await (await visit(`${TWO_URL}/`)).text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain(
      '<h1 dir="auto">&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;</h1>',
    );
    expect(html).toContain(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more\nline two</p>",
    );
    expect(html).toContain(
      '<a href="/x1" dir="auto">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</a>',
    );
    // The URL as the save stored it (the URL parser encodes `"`, `<`, and `>` of the query),
    // and escaped again for HTML.
    expect(html).toContain(
      `<a href="https://example.com/a?q=%22%3Cx%3E%22&amp;b=1#&#39;y&#39;" rel="noopener" dir="auto">Q &amp; A &lt;b&gt;</a>`,
    );
    expect(html).toContain(
      '<meta property="og:title" content="&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;">',
    );
    // The description is the text on one line.
    expect(html).toContain(
      '<meta name="description" content="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; more line two">',
    );
  });

  it("shows the 404 page for the root mode bio without a published page, also with redirect_root", async () => {
    await env.DB.prepare(
      "UPDATE domains SET root_mode = 'bio', not_found_mode = 'redirect_root' WHERE id = ?",
    )
      .bind(twoId)
      .run();
    const none = await visit(`${TWO_URL}/`);
    expect(none.status).toBe(404);
    expect(none.headers.get("Location")).toBeNull();
    expect(none.headers.get("X-Robots-Tag")).toBe("noindex");
    // An unpublished page is not shown either.
    await env.DB.prepare(
      `INSERT INTO bio_pages (domain_id, title, published, created_at, updated_at)
       VALUES (?, 'Draft title', 0, 1, 1)`,
    )
      .bind(twoId)
      .run();
    const draft = await visit(`${TWO_URL}/`);
    expect(draft.status).toBe(404);
    expect(await draft.text()).not.toContain("Draft title");
  });

  it("shows a published page only at the root of its domain with the root mode bio", async () => {
    await publishedRoot();
    // The primary domain has the root mode not_found and no page.
    await env.DB.prepare("UPDATE domains SET root_mode = 'bio' WHERE id = ?").bind(primaryId).run();
    const other = await visit("https://links.example.com/");
    expect(other.status).toBe(404);
    expect(await other.text()).not.toContain("Links of two");
    // With another root mode, the page of the domain is not shown.
    expect((await setRoot(twoId, { rootMode: "not_found" })).status).toBe(200);
    const off = await visit(`${TWO_URL}/`);
    expect(off.status).toBe(404);
    expect(await off.text()).not.toContain("Links of two");
    expect(
      (await setRoot(twoId, { rootMode: "redirect", rootUrl: "https://example.com/" })).status,
    ).toBe(200);
    expect((await visit(`${TWO_URL}/`)).headers.get("Location")).toBe("https://example.com/");
  });

  it("leaves out an item of a deleted, an expired, a used-up, and a flagged link", async () => {
    const now = Date.now();
    const ok = await seedLink(twoId, "ok1", "https://example.com/ok");
    const gone = await seedLink(twoId, "gone1", "https://example.com/gone");
    const old = await seedLink(twoId, "old1", "https://example.com/old");
    const used = await seedLink(twoId, "used1", "https://example.com/used", {
      max_clicks: 2,
      counted_clicks: 2,
    });
    const flagged = await seedLink(twoId, "bad1", "https://example.com/bad");
    const soon = await seedLink(twoId, "soon1", "https://example.com/soon", {
      expires_at: now + 60_000,
    });
    const res = await save(twoId, {
      title: "Two",
      published: true,
      items: [ok, gone, old, used, flagged, soon].map((id, i) => ({
        label: `Item ${i}`,
        link_id: id,
      })),
    });
    expect(res.status).toBe(200);
    await env.DB.batch([
      env.DB.prepare("UPDATE links SET deleted_at = ? WHERE domain_id = ? AND id = ?").bind(
        now,
        twoId,
        gone,
      ),
      env.DB.prepare("UPDATE links SET expires_at = ? WHERE domain_id = ? AND id = ?").bind(
        now - 1,
        twoId,
        old,
      ),
      env.DB.prepare(
        "UPDATE links SET safety_status = 'flagged', safety_threat = 'MALWARE' WHERE domain_id = ? AND id = ?",
      ).bind(twoId, flagged),
    ]);
    expect((await setRoot(twoId, { rootMode: "bio" })).status).toBe(200);
    const html = await (await visit(`${TWO_URL}/`)).text();
    expect(html).toContain('href="/ok1"');
    expect(html).toContain('href="/soon1"');
    for (const slug of ["gone1", "old1", "used1", "bad1"]) expect(html).not.toContain(slug);

    // The editor sees why each item is not shown.
    const view = (await (await api(`/domains/${twoId}/bio`, { cookie: owner.cookie })).json()) as {
      page: { items: { link: { slug: string; reason: string | null } }[] };
    };
    expect(view.page.items.map((i) => [i.link.slug, i.link.reason])).toEqual([
      ["ok1", null],
      ["gone1", "deleted"],
      ["old1", "expired"],
      ["used1", "limit_reached"],
      ["bad1", "flagged"],
      ["soon1", null],
    ]);
  });

  it("never shows a link of another domain, also from a row that names one (finding 18)", async () => {
    await publishedRoot();
    const foreign = await seedLink(primaryId, "secret", "https://example.com/primary-only");
    // A row written past the app, with the link of the primary domain.
    await env.DB.prepare(
      `INSERT INTO bio_items (domain_id, position, label, link_id) VALUES (?, 5, 'Foreign', ?)`,
    )
      .bind(twoId, foreign)
      .run();
    const html = await (await visit(`${TWO_URL}/`)).text();
    expect(html).not.toContain("Foreign");
    expect(html).not.toContain("secret");
    expect(html).toContain("Our news");
    const view = (await (await api(`/domains/${twoId}/bio`, { cookie: owner.cookie })).json()) as {
      page: { items: { label: string; link: { slug: string | null; reason: string } | null }[] };
    };
    expect(view.page.items.find((i) => i.label === "Foreign")?.link).toEqual({
      slug: null,
      short_url: null,
      reason: "missing",
    });
  });

  it("reads one statement, a few rows, and writes nothing", async () => {
    // Many links on the domain: the page must not read them.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       SELECT ?1, 'many' || i, 'https://example.com/m', 301, i, i FROM n`,
    )
      .bind(twoId)
      .run();
    const ids = Array.from({ length: 10 }, async (_, i) =>
      seedLink(twoId, `item${i}`, `https://example.com/${i}`),
    );
    const linkIds = await Promise.all(ids);
    const items = [
      ...linkIds.map((id, i) => ({ label: `Link ${i}`, link_id: id })),
      ...Array.from({ length: 10 }, (_, i) => ({
        label: `URL ${i}`,
        url: `https://example.com/u${i}`,
      })),
    ];
    expect((await save(twoId, { title: "Two", published: true, items })).status).toBe(200);
    expect((await setRoot(twoId, { rootMode: "bio" })).status).toBe(200);

    const meter = readMeter();
    const writes: string[] = [];
    const db = wrapDb(meter.db, {
      onPrepare: (sql) => {
        if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)) writes.push(sql);
      },
    });
    const res = await visit(`${TWO_URL}/`, {}, db);
    expect(res.status).toBe(200);
    expect(writes).toEqual([]);
    expect(meter.rowsWritten).toBe(0);
    const bio = meter.log.filter((l) => l.sql.includes("bio_pages"));
    expect(bio).toHaveLength(1);
    // The domain of the hostname, the page, 20 items, and 10 short links (measured: 32), never
    // the 500 other links.
    expect(bio[0]?.rowsRead).toBeLessThanOrEqual(32);
    // The domain and the page: two statements in all, in one batch (one D1 call,
    // test/worker/round-trips.test.ts).
    expect(meter.log).toHaveLength(2);

    // A domain without a page: the domain of the hostname, and one row at most for the page.
    meter.reset();
    await env.DB.prepare("DELETE FROM bio_items WHERE domain_id = ?").bind(twoId).run();
    await env.DB.prepare("DELETE FROM bio_pages WHERE domain_id = ?").bind(twoId).run();
    expect((await visit(`${TWO_URL}/`, {}, meter.db)).status).toBe(404);
    const none = meter.log.find((l) => l.sql.includes("bio_pages"));
    expect(none?.rowsRead).toBeLessThanOrEqual(2);
  });
});

describe("the root mode bio", () => {
  it("is refused without a published page, and for an editor", async () => {
    const none = await setRoot(twoId, { rootMode: "bio" });
    expect(none.status).toBe(409);
    expect(((await none.json()) as { error: { code: string } }).error.code).toBe(
      "bio_not_published",
    );
    expect((await save(twoId, { title: "Draft" })).status).toBe(200);
    expect((await setRoot(twoId, { rootMode: "bio" })).status).toBe(409);
    expect((await save(twoId, { title: "Live", published: true })).status).toBe(200);
    const editor = await memberSession("ed@example.com", { [twoId]: "editor" });
    expect((await setRoot(twoId, { rootMode: "bio" }, editor.cookie)).status).toBe(403);
    const ok = await setRoot(twoId, { rootMode: "bio" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { domain: { rootMode: string } }).domain.rootMode).toBe("bio");
    // Unknown modes are still refused.
    expect((await setRoot(twoId, { rootMode: "page" })).status).toBe(400);
  });

  it("keeps the condition in the update, for a page that is unpublished at the same moment", async () => {
    const row = await updateDomain(env.DB, twoId, { root_mode: "bio" });
    expect(row).toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM domains WHERE root_mode = 'bio'")).toBe(0);
  });

  it("refuses to unpublish or delete the page while it is the root", async () => {
    await publishedRoot();
    const unpublish = await save(twoId, { title: "Two", published: false });
    expect(unpublish.status).toBe(409);
    expect(((await unpublish.json()) as { error: { message: string } }).error.message).toMatch(
      /^Change the root of the domain first/,
    );
    const del = await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: owner.cookie });
    expect(del.status).toBe(409);
    expect(await count("SELECT published AS n FROM bio_pages WHERE domain_id = ?", twoId)).toBe(1);
    // A save that keeps it published works.
    expect((await save(twoId, { title: "Two again", published: true })).status).toBe(200);
    // After the root changes, both work.
    expect((await setRoot(twoId, { rootMode: "not_found" })).status).toBe(200);
    expect((await save(twoId, { title: "Two", published: false })).status).toBe(200);
    const gone = await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: owner.cookie });
    expect(gone.status).toBe(204);
    expect(await bioRows()).toBe(0);
    expect(
      (await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: owner.cookie })).status,
    ).toBe(404);
  });

  it("holds when the root changes between the check and the batch", async () => {
    await publishedRoot();
    await setRoot(twoId, { rootMode: "not_found" });
    // The root becomes bio after the route read the domain, before the batch.
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        if (sql.some((s) => s.includes("bio_items"))) {
          await env.DB.prepare("UPDATE domains SET root_mode = 'bio' WHERE id = ?")
            .bind(twoId)
            .run();
        }
      },
    });
    const before = await bioEvents();
    const res = await save(twoId, { title: "Two", published: false }, { env: { DB: db } });
    expect(res.status).toBe(409);
    expect(await count("SELECT published AS n FROM bio_pages WHERE domain_id = ?", twoId)).toBe(1);
    expect(await bioEvents()).toEqual(before);
    const del = await api(`/domains/${twoId}/bio`, {
      method: "DELETE",
      cookie: owner.cookie,
      env: { DB: db },
    });
    expect(del.status).toBe(409);
    expect(await count("SELECT COUNT(*) AS n FROM bio_pages WHERE domain_id = ?", twoId)).toBe(1);
  });
});

describe("saving a page", () => {
  it("saves the page and its items, and reads them back for every member", async () => {
    const linkId = await seedLink(twoId, "news", "https://example.com/news");
    expect(await (await api(`/domains/${twoId}/bio`, { cookie: owner.cookie })).json()).toEqual({
      page: null,
      is_root: false,
    });
    const res = await save(twoId, {
      title: "  Two  ",
      intro: "Line one\r\nLine two",
      published: false,
      items: [
        { label: "Site", url: "https://example.com/site" },
        { label: "News", link_id: linkId },
      ],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { page: Record<string, unknown>; is_root: boolean };
    expect(body.is_root).toBe(false);
    expect(body.page).toMatchObject({
      title: "Two",
      intro: "Line one\nLine two",
      published: false,
      items: [
        { label: "Site", link_id: null, url: "https://example.com/site", link: null },
        {
          label: "News",
          link_id: linkId,
          url: null,
          link: { slug: "news", short_url: `${TWO_URL}/news`, reason: null },
        },
      ],
    });
    const viewer = await memberSession("v@example.com", { [twoId]: "viewer" });
    const read = await api(`/domains/${twoId}/bio`, { cookie: viewer.cookie });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(body);
    expect(await count("SELECT updated_by AS n FROM bio_pages WHERE domain_id = ?", twoId)).toBe(
      owner.userId,
    );
  });

  it("writes one audit row first for each save and delete, with the hostname", async () => {
    await save(twoId, { title: "Draft" });
    await save(twoId, { title: "Live", published: true });
    await save(twoId, { title: "Live 2", published: true });
    await save(twoId, { title: "Off", published: false });
    await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: owner.cookie });
    await save(twoId, { title: "Live", published: true });
    await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: owner.cookie });
    expect((await bioEvents()).map((e) => [e.type, e.target, e.user_id])).toEqual([
      ["bio_saved", TWO, owner.userId],
      ["bio_published", TWO, owner.userId],
      ["bio_saved", TWO, owner.userId],
      ["bio_unpublished", TWO, owner.userId],
      ["bio_deleted", TWO, owner.userId],
      ["bio_published", TWO, owner.userId],
      ["bio_unpublished", TWO, owner.userId],
    ]);
  });

  it("refuses a short link of another domain and writes nothing (finding 18)", async () => {
    const own = await seedLink(twoId, "own", "https://example.com/own");
    const foreign = await seedLink(primaryId, "foreign", "https://example.com/foreign");
    const deleted = await seedLink(twoId, "del", "https://example.com/del", {
      deleted_at: Date.now(),
    });
    const rows = await apiRows();
    for (const [id, index] of [
      [foreign, 1],
      [deleted, 1],
      [999_999, 1],
    ] as const) {
      const res = await save(twoId, {
        title: "Two",
        published: true,
        items: [
          { label: "Own", link_id: own },
          { label: "Other", link_id: id },
        ],
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: {
          code: "unknown_link",
          message: expect.stringMatching(/^Item 2: the short link is not a link of this domain/),
          field: `items.${index}.link_id`,
        },
      });
    }
    expect(await bioRows()).toBe(0);
    expect(await bioEvents()).toEqual([]);
    expect(await apiRows()).toBe(rows);
  });

  it("checks the domain of a link inside the batch too", async () => {
    const own = await seedLink(twoId, "own", "https://example.com/own");
    const foreign = await seedLink(primaryId, "foreign", "https://example.com/foreign");
    const page = {
      title: "Two",
      intro: null,
      published: true,
      items: [
        { position: 0, label: "Own", link_id: own, url: null },
        { position: 1, label: "Other", link_id: foreign, url: null },
      ],
    };
    const actor = { userId: owner.userId, ua: null, now: Date.now(), hostname: TWO };
    const day = Math.floor(Date.now() / DAY);
    await expect(env.DB.batch(bioSaveStatements(env.DB, twoId, page, actor, day))).rejects.toThrow(
      /constraint failed/i,
    );
    expect(await bioRows()).toBe(0);
    expect(await bioEvents()).toEqual([]);
    // The same batch with the link of the domain writes the page.
    await env.DB.batch(
      bioSaveStatements(env.DB, twoId, { ...page, items: page.items.slice(0, 1) }, actor, day),
    );
    expect(await bioRows()).toBe(2);

    // Through the route: a link that is deleted after the check of the route fails the batch.
    const later = await seedLink(twoId, "later", "https://example.com/later");
    const db = wrapDb(env.DB, {
      beforeBatch: async (sql) => {
        if (sql.some((s) => s.includes("bio_items"))) {
          await env.DB.prepare("UPDATE links SET deleted_at = 1 WHERE domain_id = ? AND id = ?")
            .bind(twoId, later)
            .run();
        }
      },
    });
    const res = await save(
      twoId,
      { title: "New", published: true, items: [{ label: "Later", link_id: later }] },
      { env: { DB: db } },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("unknown_link");
    expect(await count("SELECT COUNT(*) AS n FROM bio_items WHERE domain_id = ?", twoId)).toBe(1);
  });

  it("refuses 51 items, a URL that is not http or https, and fields that it does not know", async () => {
    const many = Array.from({ length: BIO_ITEMS_MAX + 1 }, (_, i) => ({
      label: `L${i}`,
      url: `https://example.com/${i}`,
    }));
    const tooMany = await save(twoId, { title: "Two", items: many });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ error: { code: "invalid_bio", field: "items" } });

    for (const url of ["ftp://example.com/x", "javascript:alert(1)", "data:text/html,x", "/x"]) {
      const res = await save(twoId, { title: "Two", items: [{ label: "L", url }] });
      expect(res.status, url).toBe(400);
      expect(await res.json(), url).toMatchObject({
        error: { code: "invalid_bio", field: "items.0.url" },
      });
    }
    const both = await save(twoId, {
      title: "Two",
      items: [{ label: "L", url: "https://example.com/", link_id: 1 }],
    });
    expect(await both.json()).toMatchObject({ error: { code: "invalid_bio", field: "items.0" } });
    const unknownTop = await save(twoId, { title: "Two", theme: "dark" });
    expect(unknownTop.status).toBe(400);
    expect(await unknownTop.json()).toMatchObject({
      error: { code: "unknown_field", field: "theme" },
    });
    const unknownItem = await save(twoId, {
      title: "Two",
      items: [{ label: "L", url: "https://example.com/", image: "x.png" }],
    });
    expect(unknownItem.status).toBe(400);
    expect(await unknownItem.json()).toMatchObject({
      error: { code: "unknown_field", field: "items.0.image" },
    });
    const noTitle = await save(twoId, { items: [] });
    expect(await noTitle.json()).toMatchObject({ error: { code: "invalid_bio", field: "title" } });
    const lineBreak = await save(twoId, { title: "Two\nlines" });
    expect(await lineBreak.json()).toMatchObject({
      error: { code: "invalid_bio", field: "title" },
    });
    const del = await api(`/domains/${twoId}/bio`, {
      method: "DELETE",
      body: { confirm: TWO },
      cookie: owner.cookie,
    });
    expect(del.status).toBe(400);
    expect(await bioRows()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("counts 204 rows for 50 items in api_rows and writes fewer", async () => {
    expect(bioSaveRows(50)).toBe(204);
    const links = await Promise.all(
      Array.from({ length: 25 }, (_, i) => seedLink(twoId, `s${i}`, `https://example.com/s${i}`)),
    );
    const items = [
      ...links.map((id, i) => ({ label: `Link ${i}`, link_id: id })),
      ...Array.from({ length: 25 }, (_, i) => ({
        label: `URL ${i}`,
        url: `https://example.com/u${i}`,
      })),
    ];
    // A first save, then a save of 50 items in place of 50.
    expect((await save(twoId, { title: "Two", items })).status).toBe(200);
    const before = await apiRows();
    const meter = readMeter();
    const res = await save(
      twoId,
      { title: "Two", published: true, items: [...items].reverse() },
      { env: { DB: meter.db } },
    );
    expect(res.status).toBe(200);
    expect((await apiRows()) - before).toBe(bioSaveRows(50));
    // Measured: 154 (a deleted item counts one row).
    expect(meter.rowsWritten).toBeGreaterThan(100);
    expect(meter.rowsWritten).toBeLessThanOrEqual(bioSaveRows(50));
    expect(await count("SELECT COUNT(*) AS n FROM bio_items WHERE domain_id = ?", twoId)).toBe(50);
    const first = await env.DB.prepare(
      "SELECT label FROM bio_items WHERE domain_id = ? ORDER BY position LIMIT 1",
    )
      .bind(twoId)
      .first<string>("label");
    expect(first).toBe("URL 24");

    // A delete counts its rows too.
    const beforeDelete = await apiRows();
    await setRoot(twoId, { rootMode: "not_found" });
    const deleteMeter = readMeter();
    const del = await api(`/domains/${twoId}/bio`, {
      method: "DELETE",
      cookie: owner.cookie,
      env: { DB: deleteMeter.db },
    });
    expect(del.status).toBe(204);
    expect((await apiRows()) - beforeDelete).toBe(BIO_DELETE_ROWS);
    expect(deleteMeter.rowsWritten).toBeLessThanOrEqual(BIO_DELETE_ROWS);
  });

  it("refuses a save and a delete at the full write budget and writes nothing", async () => {
    expect((await save(twoId, { title: "Two" })).status).toBe(200);
    const day = Math.floor(Date.now() / DAY);
    await env.DB.prepare(
      `INSERT INTO write_usage (day, api_rows) VALUES (?, ?)
       ON CONFLICT (day) DO UPDATE SET api_rows = excluded.api_rows`,
    )
      .bind(day, 90_000)
      .run();
    const budget = { D1_WRITE_BUDGET: "90000" } as Partial<AppEnv>;
    const events = await bioEvents();
    const res = await save(twoId, { title: "Changed", published: true }, { env: budget });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("budget_reached");
    const del = await api(`/domains/${twoId}/bio`, {
      method: "DELETE",
      cookie: owner.cookie,
      env: budget,
    });
    expect(del.status).toBe(429);
    expect(await bioEvents()).toEqual(events);
    expect(
      await env.DB.prepare("SELECT title FROM bio_pages WHERE domain_id = ?")
        .bind(twoId)
        .first("title"),
    ).toBe("Two");
    expect(await apiRows()).toBe(90_000);
    // With the Paid plan values (no limit), it saves.
    const paid = await save(twoId, { title: "Changed" }, { env: { D1_WRITE_BUDGET: "0" } });
    expect(paid.status).toBe(200);
  });

  it("needs the editor role to save and delete", async () => {
    const viewer = await memberSession("v@example.com", { [twoId]: "viewer" });
    const editor = await memberSession("e@example.com", { [twoId]: "editor" });
    const outsider = await memberSession("o@example.com", { [primaryId]: "editor" });
    expect((await save(twoId, { title: "V" }, { cookie: viewer.cookie })).status).toBe(403);
    expect((await save(twoId, { title: "O" }, { cookie: outsider.cookie })).status).toBe(404);
    expect((await api(`/domains/${twoId}/bio`, { cookie: outsider.cookie })).status).toBe(404);
    expect(await bioRows()).toBe(0);
    expect(
      (await save(twoId, { title: "E", published: true }, { cookie: editor.cookie })).status,
    ).toBe(200);
    expect(
      (await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: viewer.cookie })).status,
    ).toBe(403);
    expect(
      (await api(`/domains/${twoId}/bio`, { method: "DELETE", cookie: editor.cookie })).status,
    ).toBe(204);
    expect((await bioEvents()).map((e) => e.user_id)).toEqual([editor.userId, editor.userId]);
  });
});

describe("Safe Browsing on a save", () => {
  const withKey = { SAFE_BROWSING_API_KEY: KEY } as Partial<AppEnv>;

  it("refuses a URL item that Google lists, and sends hash prefixes only", async () => {
    const res = await save(
      twoId,
      {
        title: "Two",
        items: [
          { label: "Fine", url: "https://example.com/fine" },
          { label: "Bad", url: EVIL },
        ],
      },
      { env: withKey },
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: {
        code: "unsafe_destination",
        message:
          "The URL of item 2 may be unsafe (suspected malware). Advisory provided by Google.",
        field: "items.1.url",
        threat: "MALWARE",
      },
    });
    expect(calls).toHaveLength(1);
    const call = calls[0] as OutboundCall;
    expect(call.method).toBe("GET");
    expect(call.headers["x-goog-api-key"]).toBe(KEY);
    expect(call.url).not.toContain(KEY);
    expect(call.url).not.toMatch(/evil|example\.com|landing/);
    expect(await bioRows()).toBe(0);
    expect(await bioEvents()).toEqual([]);
  });

  it("saves URLs with no match, checks no short link, and sends nothing without a key", async () => {
    const linkId = await seedLink(twoId, "n1", "https://example.com/n1");
    const fine = await save(
      twoId,
      { title: "Two", items: [{ label: "Fine", url: "https://example.com/fine" }] },
      { env: withKey },
    );
    expect(fine.status).toBe(200);
    expect(calls).toHaveLength(1);
    const links = await save(
      twoId,
      { title: "Two", items: [{ label: "Link", link_id: linkId }] },
      { env: withKey },
    );
    expect(links.status).toBe(200);
    expect(calls).toHaveLength(1);
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const noKey = await save(twoId, { title: "Two", items: [{ label: "Bad", url: EVIL }] });
    expect(noKey.status).toBe(200);
  });

  it("checks only new and changed URLs: the URLs that the page keeps were checked when stored", async () => {
    const A = "https://a.example/";
    const B = "https://b.example/";
    const C = "https://c.example/";
    const first = await save(
      twoId,
      {
        title: "Two",
        items: [
          { label: "A", url: A },
          { label: "B", url: B },
        ],
      },
      { env: withKey },
    );
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(1);
    // Each host has one expression (the host and the path /), so one prefix for each URL.
    expect(prefixesOf((calls[0] as OutboundCall).url)).toHaveLength(2);
    // The same URLs in another order, a new label, and the title: no request.
    const moved = await save(
      twoId,
      {
        title: "Two again",
        items: [
          { label: "B2", url: B },
          { label: "A", url: A },
        ],
      },
      { env: withKey },
    );
    expect(moved.status).toBe(200);
    expect(calls).toHaveLength(1);
    // A new URL: only its prefix is sent.
    const added = await save(
      twoId,
      {
        title: "Two",
        items: [
          { label: "A", url: A },
          { label: "C", url: C },
        ],
      },
      { env: withKey },
    );
    expect(added.status).toBe(200);
    expect(calls).toHaveLength(2);
    const sent = prefixesOf((calls[1] as OutboundCall).url);
    expect(sent).toHaveLength(1);
    expect(sent).toEqual((await expressionHashes(urlExpressions(C))).prefixes);
    // A changed URL that Google lists is refused, and the page stays as it was.
    const bad = await save(
      twoId,
      {
        title: "Two",
        items: [
          { label: "A", url: A },
          { label: "C", url: EVIL },
        ],
      },
      { env: withKey },
    );
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: { field: string } }).error.field).toBe("items.1.url");
    expect(calls).toHaveLength(3);
    // The URLs of another domain's page do not count as checked for this one.
    const other = await save(
      primaryId,
      { title: "One", items: [{ label: "C", url: C }] },
      {
        env: withKey,
      },
    );
    expect(other.status).toBe(200);
    expect(calls).toHaveLength(4);
  });

  const checkTimes = async (domainId: number) =>
    (
      await env.DB.prepare(
        "SELECT url, safety_checked_at AS at FROM bio_items WHERE domain_id = ? ORDER BY position",
      )
        .bind(domainId)
        .all<{ url: string | null; at: number | null }>()
    ).results;

  it("checks the URLs that were stored before a key was set, with the first save after it (review K5)", async () => {
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const A = "https://a.example/";
    const linkId = await seedLink(twoId, "n1", "https://example.com/n1");
    const items = [
      { label: "A", url: A },
      { label: "Bad", url: EVIL },
      { label: "Link", link_id: linkId },
    ];
    // No key: the page is saved, and no item has a check time.
    expect((await save(twoId, { title: "Two", items })).status).toBe(200);
    expect((await checkTimes(twoId)).map((r) => r.at)).toEqual([null, null, null]);
    // The key is set. The same page: before the fix, no URL was "new", so nothing was checked
    // and the listed URL stayed on the page.
    const fake = fakeServices((call) => reply(call));
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
    const bad = await save(twoId, { title: "Two", items }, { env: withKey });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: { field: string } }).error.field).toBe("items.1.url");
    expect(fake.calls).toHaveLength(1);
    expect(prefixesOf((fake.calls[0] as OutboundCall).url).length).toBeGreaterThanOrEqual(2);
    // Without the listed URL, the save lands, and the URL has its check time.
    const good = await save(twoId, { title: "Two", items: [items[0], items[2]] }, { env: withKey });
    expect(good.status).toBe(200);
    expect(fake.calls).toHaveLength(2);
    const times = await checkTimes(twoId);
    expect(typeof times[0]?.at).toBe("number");
    expect(times[1]?.at).toBeNull();
    // It is not checked again, with a key or after a save without one.
    expect((await save(twoId, { title: "T", items: [items[0]] }, { env: withKey })).status).toBe(
      200,
    );
    expect((await save(twoId, { title: "T2", items: [items[0]] })).status).toBe(200);
    expect((await checkTimes(twoId))[0]?.at).toBe(times[0]?.at);
    expect((await save(twoId, { title: "T3", items: [items[0]] }, { env: withKey })).status).toBe(
      200,
    );
    expect(fake.calls).toHaveLength(2);
  });

  it("saves a page with no new URL when the check of its stored URLs fails, and checks them later (review K5)", async () => {
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const items = [{ label: "A", url: "https://a.example/" }];
    expect((await save(twoId, { title: "Two", items })).status).toBe(200);
    const fake = fakeServices((call) => reply(call));
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
    reply = () => "timeout";
    const res = await save(twoId, { title: "New title", items }, { env: withKey });
    expect(res.status).toBe(200);
    expect((await checkTimes(twoId))[0]?.at).toBeNull();
    reply = (call) => google(call);
    expect((await save(twoId, { title: "New title", items }, { env: withKey })).status).toBe(200);
    expect(typeof (await checkTimes(twoId))[0]?.at).toBe("number");
  });

  it("checks at most 20 URLs in a save with the Free plan values, and says to save in steps (follow-up 2)", async () => {
    const urls = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        label: `Item ${from + i}`,
        url: `https://u${from + i}.example/`,
      }));
    const many = await save(twoId, { title: "Two", items: urls(0, 21) }, { env: withKey });
    expect(many.status).toBe(400);
    expect(await many.json()).toEqual({
      error: {
        code: "too_many_urls",
        message:
          "This save has 21 new or changed URLs. One save can check at most 20 URLs with Google Safe Browsing. Add or change at most 20 URLs, save the page, and then add the others.",
      },
    });
    expect(calls).toEqual([]);
    expect(await bioRows()).toBe(0);
    // In steps: 20, then the other one. The same URL twice counts one time.
    const first = await save(
      twoId,
      { title: "Two", items: [...urls(0, 20), ...urls(0, 5)] },
      { env: withKey },
    );
    expect(first.status).toBe(200);
    expect(prefixesOf((calls[0] as OutboundCall).url)).toHaveLength(20);
    expect((await save(twoId, { title: "Two", items: urls(0, 21) }, { env: withKey })).status).toBe(
      200,
    );
    expect(prefixesOf((calls[1] as OutboundCall).url)).toHaveLength(1);
    // With the Paid plan values there is no limit.
    const paid = await save(
      primaryId,
      { title: "One", items: urls(100, 30) },
      { env: { ...withKey, D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" } as Partial<AppEnv> },
    );
    expect(paid.status).toBe(200);
    expect(prefixesOf((calls[2] as OutboundCall).url)).toHaveLength(30);
  });

  it("checks stored URLs without a check 20 at a time, the others with the next save (follow-up 2)", async () => {
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    const items = Array.from({ length: 30 }, (_, i) => ({
      label: `Item ${i}`,
      url: `https://s${i}.example/`,
    }));
    expect((await save(twoId, { title: "Two", items })).status).toBe(200);
    const fake = fakeServices((call) => reply(call));
    vi.spyOn(outboundRuntime, "fetch").mockImplementation(fake.runtime.fetch);
    expect((await save(twoId, { title: "Two", items }, { env: withKey })).status).toBe(200);
    expect(prefixesOf((fake.calls[0] as OutboundCall).url)).toHaveLength(20);
    expect((await checkTimes(twoId)).filter((r) => r.at !== null)).toHaveLength(20);
    expect((await save(twoId, { title: "Two", items }, { env: withKey })).status).toBe(200);
    expect(prefixesOf((fake.calls[1] as OutboundCall).url)).toHaveLength(10);
    expect((await checkTimes(twoId)).filter((r) => r.at !== null)).toHaveLength(30);
  });

  it("refuses the save when the check fails, so no URL goes on the page unchecked", async () => {
    for (const answer of ["timeout", "network", new Response("no", { status: 500 })] as const) {
      reply = () => answer;
      const res = await save(
        twoId,
        { title: "Two", items: [{ label: "Fine", url: "https://example.com/fine" }] },
        { env: withKey },
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "safety_unavailable",
      );
    }
    expect(await bioRows()).toBe(0);
    // The key is in no answer.
    reply = (call) => google(call);
    const ok = await save(
      twoId,
      { title: "Two", items: [{ label: "Fine", url: "https://example.com/fine" }] },
      { env: withKey },
    );
    expect(await ok.text()).not.toContain(KEY);
  });
});
