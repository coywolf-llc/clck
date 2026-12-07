import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import { createApiToken } from "../../src/auth/api-tokens";
import { deleteDomainStatements } from "../../src/db/domains";
import { healthListStatement, safetyListStatement } from "../../src/db/links";
import { deleteClientStatement } from "../../src/db/oauth-clients";
import {
  approvalCounts,
  approveGrant,
  countGrantSet,
  deadUserGrantsStatement,
  endGrantSetStatements,
  endGrantStatements,
  endUserGrantsStatements,
  exchangeCode,
  findGrantByAccessHandle,
  findGrantByCode,
  findGrantByRefreshHandle,
  listUserGrants,
  refreshGrant,
  revokeGrant,
  userGrantReads,
} from "../../src/db/oauth-grants";
import { callLimits, countCall, settleStatements } from "../../src/db/oauth-usage";
import type { AppEnv } from "../../src/env";
import { encodeCursor } from "../../src/links/service";
import { groupErrors, resetDb, seedDomain, sortClicksErrors } from "./helpers/db";
import { seedChannels, seedTemplate } from "./helpers/groups";
import {
  seedClient,
  seedGrant,
  seedMember,
  seedOwner,
  seedTokenGrant,
  setSwitch,
} from "./helpers/oauth";
import { replicaDb } from "./helpers/replica";
import { type ReadMeter, readMeter } from "./helpers/reports";
import { type Owner, PRIMARY, setupOwner } from "./helpers/request";
import { apiToken, fakeRouteFetch, makeWebhook, receiver } from "./helpers/webhooks";

/**
 * The rows that the Phase 3 requests read on a domain with many links (review finding G1).
 * D1 counts every row that a statement visits, and the account has a limit of rows read for
 * each day. A request for one link or one group must read a few rows, never every link of
 * the domain. Each request here runs through the router with a D1 binding that adds up
 * `meta.rows_read`, on a domain with 5,000 links, 10,000 tags, and 3 webhooks.
 */

const LINKS = 5_000;
/** The most rows that one statement of a request for one link or one group may read. */
const STATEMENT_ROWS = 150;
/** The most rows that such a request may read in all, with its session or token reads. */
const REQUEST_ROWS = 400;

let owner: Owner;
let domainId: number;
let token: string;
let meter: ReadMeter;
let spy: ReturnType<typeof fakeRouteFetch>;

interface Made {
  id: number;
  group_id: number | null;
  slug: string;
}

async function seed(): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
     SELECT ?1, 'old' || i, 'https://example.com/old', 301, i, 1 FROM n`,
  )
    .bind(domainId, LINKS)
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

/** One request through the router with the metered database. Waits for `waitUntil()`. */
async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ res: Response; rows: number; worst: number; log: string }> {
  const admin = path.startsWith("/admin/");
  const headers: Record<string, string> = admin
    ? { Cookie: owner.cookie, Origin: PRIMARY }
    : { Authorization: `Bearer ${token}` };
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (method !== "GET") headers["Content-Type"] = "application/json";
  if (body !== undefined) init.body = JSON.stringify(body);
  meter.reset();
  const ctx = createExecutionContext();
  const res = await handleRequest(
    new Request(`${PRIMARY}${path}`, init),
    { ...env, DB: meter.db } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const log = meter.log.map((l) => `${String(l.rowsRead).padStart(6)} ${l.sql}`).join("\n");
  return {
    res,
    rows: meter.rowsRead,
    worst: Math.max(0, ...meter.log.map((l) => l.rowsRead)),
    log: `${method} ${path}\n${log}`,
  };
}

/**
 * Runs a request, checks its status, and checks both budgets. A request over a budget fails
 * with each of its statements and the rows that it read. Returns the JSON answer.
 */
async function within<T = unknown>(
  status: number,
  method: string,
  path: string,
  body?: unknown,
  limits = { statement: STATEMENT_ROWS, request: REQUEST_ROWS },
): Promise<T> {
  const r = await call(method, path, body);
  const text = await r.res.text();
  expect(r.res.status, `${r.log}\n${text}`).toBe(status);
  expect(r.worst, r.log).toBeLessThan(limits.statement);
  expect(r.rows, r.log).toBeLessThan(limits.request);
  return (text ? JSON.parse(text) : null) as T;
}

const adminLinks = () => `/admin/api/domains/${domainId}/links`;

async function makeGroup(slug: string): Promise<Made[]> {
  const made = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
    destination: `https://example.com/${slug}`,
    slug,
    tags: ["news"],
    channels: ["bluesky", "mastodon"],
  });
  return made.links;
}

describe("rows read on a domain with many links", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    const d = await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    );
    domainId = d as number;
    token = await apiToken(domainId);
    await seed();
    await seedChannels(domainId, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
      { key: "threads", source: "threads", medium: "social", suffix: "th" },
    ]);
    for (const name of ["One", "Two", "Three"]) await makeWebhook(domainId, { name });
    spy = fakeRouteFetch(receiver());
    meter = readMeter();
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it("a change and a delete of a link read a few rows, with webhooks (G1)", async () => {
    const plain = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
      destination: "https://example.com/x",
      slug: "plain",
    });
    const id = (plain.links[0] as Made).id;
    const group = await makeGroup("post");
    const channel = group[1] as Made;

    // A link without a group: the destination, the same destination with a new title (what
    // the admin form sends on every save), and a title alone.
    await within(200, "PATCH", `/api/v1/links/${id}`, { destination: "https://example.com/x2" });
    await within(200, "PATCH", `${adminLinks()}/${id}`, {
      destination: "https://example.com/x2",
      title: "A new title",
    });
    await within(200, "PATCH", `/api/v1/links/${id}`, { title: "Another", tags: ["a", "b"] });
    // A link in a group: the destination moves the group.
    await within(200, "PATCH", `/api/v1/links/${channel.id}`, {
      destination: "https://example.com/post-2",
    });
    await within(200, "PATCH", `${adminLinks()}/${channel.id}`, {
      destination: "https://example.com/post-2",
      title: "Same destination",
    });
    const rows = await env.DB.prepare(
      "SELECT destination FROM links WHERE domain_id = ? AND group_id = ?",
    )
      .bind(domainId, channel.group_id)
      .all<{ destination: string }>();
    expect(rows.results.map((r) => r.destination)).toEqual(
      Array(3).fill("https://example.com/post-2"),
    );
    const history = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM destination_history WHERE domain_id = ?",
    )
      .bind(domainId)
      .first<number>("n");
    // One row for the link without a group, and one for each of the 3 links of the group.
    // The saves with the same destination wrote none.
    expect(history).toBe(4);

    // Deletes: a channel link, a main link with its channel links, a link without a group.
    await within(204, "DELETE", `/api/v1/links/${channel.id}`);
    await within(204, "DELETE", `${adminLinks()}/${(group[0] as Made).id}`);
    await within(204, "DELETE", `/api/v1/links/${id}`);
    const sent = await env.DB.prepare(
      "SELECT event_type AS event, COUNT(*) AS n FROM webhook_deliveries WHERE domain_id = ? GROUP BY 1",
    )
      .bind(domainId)
      .all<{ event: string; n: number }>();
    expect(Object.fromEntries(sent.results.map((r) => [r.event, r.n]))).toEqual({
      "links.created": 6,
      "links.updated": 15,
      "links.deleted": 9,
    });
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("a bulk delete of the admin reads a few rows for each link, with webhooks", async () => {
    const group = await makeGroup("bulk");
    const plain = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
      destination: "https://example.com/bulk-plain",
      slug: "bulk-plain",
    });
    // A main link with its 2 channel links, and a link without a group: 4 links.
    const ids = [(group[0] as Made).id, (plain.links[0] as Made).id];
    const done = await within<{ deleted: Made[] }>(200, "POST", `${adminLinks()}/delete`, {
      ids,
      confirm: 4,
    });
    expect(done.deleted).toHaveLength(4);
    expect(await groupErrors()).toEqual([]);
  });

  it("a bulk tag change of the admin reads a few rows for each link, with webhooks", async () => {
    const group = await makeGroup("tagged");
    const plain = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
      destination: "https://example.com/tagged-plain",
      slug: "tagged-plain",
      tags: ["old"],
    });
    const ids = [...group.map((l) => l.id), (plain.links[0] as Made).id];
    const done = await within<{ changed: number[] }>(200, "POST", `${adminLinks()}/tags`, {
      ids,
      add: ["promo", "spring"],
      remove: ["old"],
    });
    expect(done.changed).toHaveLength(4);
  });

  it("an app call for one link reads a few rows more than an API token call (Phase 6, Task 8)", async () => {
    const made = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
      destination: "https://example.com/app",
      slug: "app-read",
    });
    const id = (made.links[0] as Made).id;
    const byToken = await call("GET", `/api/v1/links/${id}`);
    expect(byToken.res.status).toBe(200);
    await setSwitch(0, "oauth", true);
    const app = await seedClient({ name: "App", members: 1 });
    const grant = await seedTokenGrant({ domainId, userId: owner.userId, clientId: app });
    const saved = token;
    token = grant.accessToken;
    try {
      // The check and the count of the call: one batch, through indexes.
      await within(200, "GET", `/api/v1/links/${id}`);
      const byApp = await call("GET", `/api/v1/links/${id}`);
      expect(byApp.rows - byToken.rows, `${byToken.log}\n${byApp.log}`).toBeLessThan(40);
    } finally {
      token = saved;
    }
  });

  it("the links of a group read a few rows (G2)", async () => {
    const group = await makeGroup("post");
    const g = (group[0] as Made).group_id;
    const page = await within<{ links: Made[] }>(200, "GET", `/api/v1/links?group=${g}`);
    expect(page.links.map((l) => l.slug).sort()).toEqual(["post", "post-bs", "post-ma"]);
    await within(200, "GET", `/api/v1/links?group=${g}&channel=bluesky`);
  });

  it("a visitor's GET of a link reads a few rows, also when a read replica sends it to the primary", async () => {
    await env.DB.prepare("UPDATE links SET expires_at = ?1 WHERE domain_id = ?2 AND slug = 'old42'")
      .bind(Date.now() + 3_600_000, domainId)
      .run();
    // A fake read replica (src/db/replica.ts) that is up to date. A link with a rule and a miss
    // read the lookup again on the primary.
    meter = readMeter(replicaDb().db);
    const lookups = () => meter.log.filter((l) => l.sql.startsWith("SELECT d.id AS d_id")).length;
    for (const [path, status, reads] of [
      ["/old7", 301, 1],
      ["/old42", 301, 2],
      // A miss, and the suggestions of the 404 page: at most 50 slugs with the prefix `old`.
      ["/old99999", 404, 2],
    ] as const) {
      const r = await call("GET", path);
      expect(r.res.status, r.log).toBe(status);
      expect(lookups(), r.log).toBe(reads);
      expect(r.worst, r.log).toBeLessThan(STATEMENT_ROWS);
      expect(r.rows, r.log).toBeLessThan(REQUEST_ROWS);
    }
  });

  it("the channel filters read the channel links only, from links_channel (Phase 4, 0011)", async () => {
    await makeGroup("post");
    await makeGroup("note");
    const d = `/admin/api/domains/${domainId}`;
    const one = await within<{ links: Made[] }>(200, "GET", "/api/v1/links?channel=bluesky");
    expect(one.links.map((l) => l.slug)).toEqual(["note-bs", "post-bs"]);
    const page = await within<{ links: Made[]; next_cursor: string | null }>(
      200,
      "GET",
      "/api/v1/links?channel=bluesky&limit=1",
    );
    expect(page.links.map((l) => l.slug)).toEqual(["note-bs"]);
    await within(200, "GET", `/api/v1/links?channel=bluesky&cursor=${page.next_cursor}`);
    const only = await within<{ links: Made[] }>(200, "GET", `${d}/links?channels=only`);
    expect(only.links.map((l) => l.slug).sort()).toEqual([
      "note-bs",
      "note-ma",
      "post-bs",
      "post-ma",
    ]);
    await within(200, "GET", `${d}/links?channels=only&limit=2`);
  });

  it("the broken filter and its count read the broken links only, from links_health_broken (Phase 4, Task 8)", async () => {
    // 3 broken links among 5,000, and a deleted broken one.
    await env.DB.prepare(
      `UPDATE links SET health_status = 'broken', health_fails = 2,
         deleted_at = CASE WHEN slug = 'old4' THEN 1 ELSE NULL END
       WHERE domain_id = ? AND slug IN ('old1', 'old2', 'old3', 'old4')`,
    )
      .bind(domainId)
      .run();
    const d = `/admin/api/domains/${domainId}`;
    const api = await within<{ links: Made[] }>(200, "GET", "/api/v1/links?health=broken");
    expect(api.links.map((l) => l.slug)).toEqual(["old3", "old2", "old1"]);
    await within(200, "GET", "/api/v1/links?health=broken&limit=1");
    const admin = await within<{ links: Made[]; broken: number }>(
      200,
      "GET",
      `${d}/links?health=broken`,
    );
    expect(admin.links.map((l) => l.slug)).toEqual(["old3", "old2", "old1"]);
    expect(admin.broken).toBe(3);
    // The count of the plain list is an index read too.
    const plain = await within<{ broken: number }>(200, "GET", `${d}/links?limit=10`);
    expect(plain.broken).toBe(3);
    // "Check on the next run" reads the link by its ID.
    const one = await env.DB.prepare(
      "SELECT id, destination FROM links WHERE domain_id = ? AND slug = 'old1'",
    )
      .bind(domainId)
      .first<{ id: number; destination: string }>();
    await within(200, "POST", `${d}/links/${one?.id}/check`, { destination: one?.destination });
  });

  it("the health list of the checks run reads about 2 rows for each link of the install (docs/setup.md)", async () => {
    const list = await healthListStatement(env.DB, Date.now(), 20).all();
    expect(list.results).toHaveLength(20);
    // No index for its order: it reads every link of the install and sorts.
    expect(list.meta.rows_read).toBeGreaterThan(LINKS);
    expect(list.meta.rows_read).toBeLessThan(2.2 * LINKS);
  });

  it("the flagged filter and its count read the flagged links only, from links_safety_flagged (Phase 4, Task 9)", async () => {
    await env.DB.prepare(
      `UPDATE links SET safety_status = 'flagged', safety_threat = 'MALWARE',
         deleted_at = CASE WHEN slug = 'old8' THEN 1 ELSE NULL END
       WHERE domain_id = ? AND slug IN ('old5', 'old6', 'old7', 'old8')`,
    )
      .bind(domainId)
      .run();
    const d = `/admin/api/domains/${domainId}`;
    const api = await within<{ links: Made[] }>(200, "GET", "/api/v1/links?safety=flagged");
    expect(api.links.map((l) => l.slug)).toEqual(["old7", "old6", "old5"]);
    const admin = await within<{ links: Made[]; flagged: number }>(
      200,
      "GET",
      `${d}/links?safety=flagged`,
    );
    expect(admin.links.map((l) => l.slug)).toEqual(["old7", "old6", "old5"]);
    expect(admin.flagged).toBe(3);
    const plain = await within<{ flagged: number }>(200, "GET", `${d}/links?limit=10`);
    expect(plain.flagged).toBe(3);
  });

  it("the Safe Browsing list of the checks run reads about 2 rows for each link of the install (docs/setup.md)", async () => {
    const list = await safetyListStatement(env.DB, Date.now(), 150).all();
    expect(list.results).toHaveLength(150);
    expect(list.meta.rows_read).toBeGreaterThan(LINKS);
    expect(list.meta.rows_read).toBeLessThan(2.2 * LINKS);
  });

  it("the Fathom numbers of a report read the rows of its days only (Phase 4, Task 12)", async () => {
    await env.DB.prepare(
      "UPDATE domains SET fathom_site_id = 'CDBUGS', fathom_event = 'x' WHERE id = ?",
    )
      .bind(domainId)
      .run();
    const today = Math.floor(Date.now() / 86_400_000);
    // 31 days of 4 campaigns with 3 sources each: 372 rows, and 300 more days before them.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 330)
       INSERT INTO fathom_daily (domain_id, day, campaign, source, visits, conversions)
       SELECT ?1, ?2 - 1 - n.i, c.value, s.value, 1, 1
       FROM n, json_each('["c", "d", "e", "f"]') c, json_each('["", "bluesky", "(other)"]') s`,
    )
      .bind(domainId, today)
      .run();
    await env.DB.prepare(
      `INSERT INTO settings (domain_id, key, value) VALUES (?, 'fathom_state', ?)`,
    )
      .bind(domainId, JSON.stringify({ day: today - 1, from: today - 331, code: "ok", at: 1 }))
      .run();
    const made = await within<{ links: Made[] }>(201, "POST", "/api/v1/links", {
      destination: "https://example.com/f",
      slug: "fathom",
      utm: { campaign: "c" },
      channels: ["bluesky"],
    });
    const main = made.links[0] as Made;
    const d = `/admin/api/domains/${domainId}`;
    const report = { statement: 500, request: 1_500 };
    const r = await within<{ fathom: { visits: number; days: number } }>(
      200,
      "GET",
      `${d}/links/${main.id}/stats`,
      undefined,
      report,
    );
    // The days of the default range that are stored (29, or one less at 00:00 UTC).
    expect(r.fathom.days).toBeGreaterThanOrEqual(28);
    expect(r.fathom.visits).toBe(r.fathom.days * 3);
    await within(200, "GET", `/api/v1/links/${main.id}/stats`, undefined, report);
    await within(200, "GET", `${d}/stats`, undefined, report);
    await within(200, "GET", "/api/v1/stats", undefined, report);
  });

  it("every other Phase 3 request for one link, group, template, or channel", async () => {
    const template = await seedTemplate(domainId, "T", { campaign: "c" });
    const group = await makeGroup("post");
    const main = group[0] as Made;
    const d = `/admin/api/domains/${domainId}`;

    // Links and groups. One link is one batch: the link, its tags, the lock row of its
    // password, and the links of its group with their tags (test/worker/round-trips.test.ts).
    // A few rows for each statement, also for a channel link of a group with a password.
    const few = { statement: 20, request: 60 };
    await within(200, "GET", `${d}/links/${main.id}`, undefined, few);
    await env.DB.prepare(
      "UPDATE links SET password_hash = 'not-a-real-hash' WHERE domain_id = ? AND group_id = ?",
    )
      .bind(domainId, main.group_id)
      .run();
    const channelLink = await within<{ group: { links: Made[] }; password_lock: unknown }>(
      200,
      "GET",
      `${d}/links/${(group[1] as Made).id}`,
      undefined,
      few,
    );
    expect(channelLink.group.links.map((l) => l.id)).toEqual(group.map((l) => l.id));
    expect(channelLink.password_lock).not.toBeNull();
    await within(200, "GET", `${d}/links/jump?q=po`);
    await within(200, "GET", `${d}/links/jump?q=old1`);
    await within(200, "GET", `${d}/slug-check?slug=post`);
    await within(201, "POST", `${d}/links/${main.id}/channels`, { channels: ["threads"] });
    await within(201, "POST", `${d}/links`, {
      destination: "https://example.com/n",
      slug: "next",
      template,
      channels: ["bluesky"],
    });
    await within(201, "POST", "/api/v1/links", {
      destination: "https://example.com/k",
      external_key: "emdash:s:1",
      channels: ["bluesky"],
    });
    await within(201, "POST", "/api/v1/links", {
      destination: "https://example.com/k",
      external_key: "emdash:s:1",
      channels: ["bluesky", "mastodon"],
    });
    await within(200, "GET", `/api/v1/links/${main.id}`);
    // A report reads one row for each day of its range, never the links of the domain.
    const report = { statement: 500, request: 1_500 };
    await within(200, "GET", `/api/v1/links/${main.id}/stats`, undefined, report);
    await within(200, "GET", `${d}/links/${main.id}/stats`, undefined, report);
    await within(200, "GET", "/api/v1/utm-templates");

    // Templates and channels.
    await within(200, "GET", `${d}/utm-templates`);
    await within(200, "GET", `${d}/channels`);
    const made = await within<{ template: { id: number } }>(201, "POST", `${d}/utm-templates`, {
      name: "New",
      utm: { campaign: "spring" },
      channels: ["bluesky"],
    });
    await within(200, "PATCH", `${d}/utm-templates/${made.template.id}`, { name: "Newer" });
    await within(204, "DELETE", `${d}/utm-templates/${made.template.id}`);
    await within(201, "POST", `${d}/channels`, {
      key: "news",
      name: "News",
      source: "news",
      suffix: "nw",
    });
    await within(200, "PATCH", `${d}/channels/news`, { name: "Newsletter" });
    await within(204, "DELETE", `${d}/channels/news`);
    await within(201, "POST", `${d}/channels/suggested`);

    // "Your sites" (Share to CLCK): at most 50 of a domain, read by the key of the domain.
    await within(201, "POST", `${d}/sites`, { host: "coywolf.com", template_id: template });
    await within(200, "GET", `${d}/sites`);
    await within(200, "GET", "/admin/api/sites");
    await within(200, "PATCH", `${d}/sites/coywolf.com`, { template_id: null });
    await within(204, "DELETE", `${d}/sites/coywolf.com`);

    // Webhooks.
    const hooks = await within<{ webhooks: { id: number }[] }>(200, "GET", `${d}/webhooks`);
    const hook = (hooks.webhooks[0] as { id: number }).id;
    await within(200, "GET", `${d}/webhooks/${hook}`);
    await within(200, "GET", `${d}/webhooks/${hook}/deliveries`);
    await within(200, "POST", `${d}/webhooks/${hook}/test`);
    await within(200, "PATCH", `${d}/webhooks/${hook}`, { name: "Renamed" });
    await within(201, "POST", `${d}/webhooks`, {
      name: "Four",
      url: "https://hooks.example.org/four",
      events: ["links.created"],
    });
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });
});

/**
 * The rows that a links batch of a CSV or Bitly import reads through the admin route
 * (docs/plan-phase-5.md, Task 5). "Under 150 rows for each statement" cannot hold for a batch
 * of 100 links: the read of the link state alone reads 2 rows for each link of the batch. So
 * the rule for an import batch is the one of Task 1: no statement reads more at 5,000 links
 * than at 100 links, beyond a small constant (`GROWTH`, an index level), and each statement
 * reads under `BATCH_STATEMENT_ROWS`. A statement that walked the links of the domain would
 * read about 5,000 rows more at 5,000 links, and fail both.
 */
describe("rows read by an import batch on a domain with many links (Phase 5)", () => {
  const GROWTH = 10;
  const BATCH_STATEMENT_ROWS = 3_000;

  /**
   * A batch of 100 links (50 matched with a new count and a new date, 50 new with 3 tags
   * each, "Add tags to links that exist") on a domain with `size` CSV links, each with one
   * tag. Returns the rows that each statement of the request read.
   */
  async function readsAt(size: number): Promise<{ sql: string; rowsRead: number }[]> {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO links (domain_id, slug, destination, status_code, source, import_kind,
         created_at, updated_at)
       SELECT ?1, 's' || i, 'https://example.com/' || i, 301, 'csv-import', 'csv', i, i FROM n`,
    )
      .bind(domainId, size)
      .run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO link_totals (domain_id, link_id, sort_clicks) SELECT domain_id, id, 0 FROM links",
      ),
      env.DB.prepare(
        "INSERT INTO link_tags (domain_id, link_id, tag) SELECT domain_id, id, 'old' FROM links",
      ),
    ]);
    const now = Date.now();
    const run = await env.DB.prepare(
      `INSERT INTO import_runs (domain_id, kind, source, status, fingerprint, settings,
         links_total, totals_total, created_at, updated_at)
       VALUES (?1, 'csv', 'admin', 'running', ?2, ?3, 100, 0, ?4, ?4) RETURNING id`,
    )
      .bind(domainId, "a".repeat(64), JSON.stringify({ clicks: "import", addTags: true }), now)
      .first<number>("id");
    const links = Array.from({ length: 100 }, (_, i) => {
      const n = i < 50 ? i + 1 : i;
      return {
        slug: i < 50 ? `s${n}` : `new${n}`,
        destination: `https://example.com/${n}`,
        title: null,
        created_at: Date.UTC(2026, 0, 2),
        imported_click_offset: 2,
        tags: ["a", "b", "c"],
      };
    });
    meter = readMeter();
    const r = await call("POST", `/admin/api/domains/${domainId}/import/runs/${run}/links`, {
      start: 0,
      links,
    });
    const text = await r.res.text();
    expect(r.res.status, `${r.log}\n${text}`).toBe(200);
    const results = (JSON.parse(text) as { results: { status: string }[] }).results;
    expect(results.filter((x) => x.status === "matched")).toHaveLength(50);
    expect(results.filter((x) => x.status === "created")).toHaveLength(50);
    return meter.log.map((l) => ({ sql: l.sql, rowsRead: l.rowsRead }));
  }

  it("does not read more at 5,000 links than at 100, and no statement walks the domain", async () => {
    const small = await readsAt(100);
    const large = await readsAt(5_000);
    expect(large.map((s) => s.sql)).toEqual(small.map((s) => s.sql));
    const log = large.map((s) => `${String(s.rowsRead).padStart(6)} ${s.sql}`).join("\n");
    large.forEach((s, i) => {
      expect(s.rowsRead - (small[i]?.rowsRead ?? 0), `${s.sql}\n${log}`).toBeLessThanOrEqual(
        GROWTH,
      );
      expect(s.rowsRead, `${s.sql}\n${log}`).toBeLessThan(BATCH_STATEMENT_ROWS);
    });
  });
});

describe("rows read by the OAuth statements (Phase 6, Task 2)", () => {
  /** The most that a statement may read more at 500 grants than at 5. */
  const GROWTH = 3;
  /** The most rows that one statement of one grant may read. */
  const STATEMENT_ROWS = 30;
  const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
  const DAY = dayOf(NOW);

  /**
   * Every statement on one grant, one user, or one app, on a domain with `size` grants of the
   * same app for 25 other users (and as many on another domain). Returns the rows that each
   * statement read, by name. The lists of a whole domain (`listDomainGrants()`,
   * `grantCountsByClient()`) and the counts of a whole app or domain read the grants that they
   * return or count, and are not here.
   */
  async function readsAt(size: number): Promise<Map<string, number>> {
    await resetDb();
    const d1 = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    const d2 = await seedDomain({ hostname: "two.example.net" });
    const owner = await seedOwner();
    const editor = await seedMember("editor@example.com", { [d1]: "editor" });
    const app = await seedClient({ name: "Claude", members: 1 });
    const spare = await seedClient({ name: "Spare" });
    await setSwitch(0, "oauth", true);
    await setSwitch(d1, "mcp", true);
    for (let u = 0; u < 25; u++) await seedMember(`filler${u}@example.com`, { [d1]: "viewer" });
    for (const domain of [d1, d2]) {
      await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
         INSERT INTO oauth_grants (domain_id, user_id, client_id, resource, scopes, redirect_uri,
           code_hash, code_challenge, code_expires_at, code_used_at, access_handle_hash,
           access_hash, access_expires_at, refresh_handle_hash, refresh_hash,
           refresh_expires_at, created_at, expires_at)
         SELECT ?1, (SELECT u.id FROM users u WHERE u.email = 'filler' || (i % 25) || '@example.com'),
           ?2, 'mcp', 'links:read', 'https://app.example/callback', 'fc-' || ?1 || '-' || i,
           'c', ?4, ?4, 'fah-' || ?1 || '-' || i, 'fat', ?5, 'frh-' || ?1 || '-' || i, 'frt',
           ?5, ?4, ?5 FROM n`,
      )
        .bind(domain, app, size, NOW, NOW + 86_400_000)
        .run();
    }
    for (let i = 0; i < 3; i++) {
      await seedGrant({ domainId: d1, userId: editor, clientId: app, name: `e${i}`, now: NOW });
    }
    const meter = readMeter();
    const db = meter.db;
    const reads = new Map<string, number>();
    const measure = async (name: string, f: () => Promise<unknown>) => {
      meter.reset();
      await f();
      reads.set(name, meter.rowsRead);
      // Each statement of a batch by itself, too.
      meter.log.forEach((l, i) => {
        reads.set(`${name} #${i + 1}`, l.rowsRead);
      });
    };
    const tokens = (n: string) => ({
      accessHash: `at-${n}`,
      accessExpiresAt: NOW + 3_600_000,
      refreshHash: `rt-${n}`,
      refreshExpiresAt: NOW + 30 * 86_400_000,
    });
    let made: { id: number } | null = null;
    await measure("approve", async () => {
      made = await approveGrant(db, {
        domainId: d1,
        userId: editor,
        clientId: app,
        resource: "mcp",
        scopes: "links:read",
        redirectUri: "https://app.example/callback",
        codeHash: "code-new",
        codeChallenge: "c",
        codeExpiresAt: NOW + 60_000,
        expiresAt: NOW + 90 * 86_400_000,
        now: NOW,
        ua: null,
      });
    });
    expect(made).not.toBeNull();
    const id = (made as unknown as { id: number }).id;
    await measure("approval counts", () => approvalCounts(db, d1, editor, app, "mcp"));
    await measure("grant by code", () => findGrantByCode(db, "code-new"));
    await measure("exchange", () =>
      exchangeCode(db, {
        domainId: d1,
        id,
        codeHash: "code-new",
        now: NOW + 1,
        accessHandleHash: "ah-new",
        refreshHandleHash: "rh-new",
        tokens: tokens("new"),
      }),
    );
    await measure("grant by refresh handle", () => findGrantByRefreshHandle(db, "rh-new"));
    await measure("refresh", () =>
      refreshGrant(db, {
        domainId: d1,
        id,
        oldRefreshHash: "rt-new",
        scopes: "links:read",
        now: NOW + 2,
        day: DAY,
        tokens: tokens("new2"),
      }),
    );
    const call = {
      domainId: d1,
      handleHash: "ah-new",
      tokenHash: "at-new2",
      resource: "mcp" as const,
      scope: "links:read",
      writeSwitch: null,
      now: NOW + 3,
      day: DAY,
      limits: callLimits(90_000, "mcp"),
      d1WriteBudget: 90_000,
      mark: "m1",
    };
    await measure("counted call", () => countCall(db, call));
    await measure("refused call", () =>
      countCall(db, { ...call, scope: "stats:read", mark: "m2" }),
    );
    await measure("grant by access handle", () =>
      findGrantByAccessHandle(db, {
        handleHash: "ah-new",
        tokenHash: "at-new2",
        now: NOW,
        day: DAY,
      }),
    );
    await measure("after-count", () =>
      db.batch(
        settleStatements(db, {
          domainId: d1,
          userId: editor,
          resource: "mcp",
          day: DAY,
          units: 2,
          rows: 0,
          heavyAt: NOW + 3,
          now: NOW + 4,
          touchGrant: id,
          touchClient: app,
        }),
      ),
    );
    await measure("user's grants", () => listUserGrants(db, d1, editor));
    await measure("count of a user's grants", () =>
      countGrantSet(db, d1, { kind: "user", userId: editor }),
    );
    await measure("count of grants by ID", () => countGrantSet(db, d1, { kind: "ids", ids: [id] }));
    await measure("delete of an app without grants", () => deleteClientStatement(db, spare).run());
    // The checks of the foreign keys of `oauth_grants` read through an index too.
    const gone = await seedMember("gone@example.com", { [d1]: "viewer" });
    await measure("delete of a user without grants", () =>
      db.batch([
        db.prepare("DELETE FROM user_domains WHERE user_id = ?").bind(gone),
        db.prepare("DELETE FROM users WHERE id = ?").bind(gone),
      ]),
    );
    await measure("delete of a domain (refused: it has grants)", () =>
      db.batch(deleteDomainStatements(db, d1, { userId: owner, now: NOW, ua: null })),
    );
    const e0 = (await env.DB.prepare(
      "SELECT id FROM oauth_grants WHERE code_hash = 'code-e0'",
    ).first<number>("id")) as number;
    const e1 = (await env.DB.prepare(
      "SELECT id FROM oauth_grants WHERE code_hash = 'code-e1'",
    ).first<number>("id")) as number;
    await measure("end a grant", () =>
      db.batch(
        endGrantStatements(db, d1, e0, "oauth_code_reused", { userId: null, ua: null, now: NOW }),
      ),
    );
    await measure("revoke", () => revokeGrant(db, d1, e1, { userId: editor, ua: null, now: NOW }));
    await measure("end a user's grants", () =>
      db.batch(
        endGrantSetStatements(
          db,
          d1,
          { kind: "user", userId: editor },
          2,
          { day: DAY, d1WriteBudget: 90_000 },
          { userId: owner, ua: null, now: NOW, target: "editor@example.com" },
        ),
      ),
    );
    // A role change and the removal of a user (review O1 and O2): the reads of the user's
    // roles and grants, the grants that no role covers, and every grant on a list of domains.
    await seedGrant({ domainId: d1, userId: editor, clientId: app, name: "e9", now: NOW });
    const person = { id: editor, email: "editor@example.com" };
    const budget = { day: DAY, d1WriteBudget: 90_000 };
    const actor = { userId: owner, ua: null, now: NOW };
    await measure("a user's roles and grants", () => userGrantReads(db, editor));
    await measure("end a user's uncovered grants on two domains", () =>
      db.batch([
        ...endUserGrantsStatements(
          db,
          person,
          [d1, d2],
          { gatedDomains: 1, onlyDead: true },
          budget,
          actor,
        ),
        deadUserGrantsStatement(db, editor),
      ]),
    );
    await measure("end every grant of a user on two domains", () =>
      db.batch(
        endUserGrantsStatements(
          db,
          person,
          [d1, d2],
          { gatedDomains: 1, onlyDead: false },
          budget,
          actor,
        ),
      ),
    );
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id = ?")
        .bind(editor)
        .first("n"),
    ).toBe(0);
    return reads;
  }

  it("does not read more at 500 grants than at 5, and no statement walks the grants", async () => {
    const small = await readsAt(5);
    const large = await readsAt(500);
    expect([...large.keys()]).toEqual([...small.keys()]);
    const log = [...large].map(([k, v]) => `${String(v).padStart(5)} ${k}`).join("\n");
    for (const [name, rows] of large) {
      expect(rows - (small.get(name) ?? 0), `${name}\n${log}`).toBeLessThanOrEqual(GROWTH);
      // The deletes of a user and of a domain check every table of the user or the domain,
      // not only the grants: only their growth counts here.
      if (name.includes("#") && !/^delete of a (user|domain)/.test(name)) {
        expect(rows, `${name}\n${log}`).toBeLessThanOrEqual(STATEMENT_ROWS);
      }
    }
  });
});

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

  /**
   * Both lists, in each order: the REST API, and the admin by newest and by clicks. The
   * admin list leaves the channel links out (`channels=fold`) unless the request asks for
   * them. The state filter of Phase 4 (links that are not expired and not at their click
   * limit) goes with the tag filter in one statement.
   */
  const lists = () => [
    "/api/v1/links?",
    `/admin/api/domains/${domainId}/links?`,
    `/admin/api/domains/${domainId}/links?sort=clicks&`,
    `/admin/api/domains/${domainId}/links?stats=1&`,
    `/admin/api/domains/${domainId}/links?channels=all&`,
    `/admin/api/domains/${domainId}/links?channels=all&sort=clicks&`,
    "/api/v1/links?state=active&",
    `/admin/api/domains/${domainId}/links?state=active&sort=clicks&`,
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

/**
 * The rows that a later page of the order "newest" reads (review finding C9, on `main` since
 * Phase 1). The position was written as `created_at < ? OR (created_at = ? AND id < ?)`.
 * SQLite cannot seek to that in `links_domain_created`, so it walked the index from the newest
 * link on every page: page N read about N pages of rows, and paging through 5,000 links read
 * about 250,000 rows. With a row value, `(created_at, id) < (?, ?)`, each page reads about its
 * own rows.
 */
describe("rows read by a later page of the links list (C9)", () => {
  const LINKS = 5_000;
  const PAGE = 50;
  let owner: Owner;
  let domainId: number;
  let otherId: number;
  let token: string;
  const meter = readMeter();

  interface Page {
    links: { slug: string }[];
    nextCursor?: string | null;
    next_cursor?: string | null;
  }

  /** One list request with the metered database: the page, and the rows that it read. */
  async function list(path: string): Promise<{ page: Page; rows: number; log: string }> {
    const headers: Record<string, string> = path.startsWith("/admin/")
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
    return { page: JSON.parse(text) as Page, rows: meter.rowsRead, log };
  }

  /** The cursor after the link that was made at time `i` (page `n` starts after `LINKS - (n - 1) * PAGE`). */
  async function cursorAfter(i: number): Promise<string> {
    const row = (await env.DB.prepare("SELECT * FROM links WHERE domain_id = ? AND slug = ?")
      .bind(domainId, `t${i}`)
      .first()) as unknown as Parameters<typeof encodeCursor>[0];
    return encodeCursor(row);
  }

  beforeAll(async () => {
    await resetDb();
    owner = await setupOwner();
    domainId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    otherId = await seedDomain({ hostname: "other.example.net" });
    token = (
      await createApiToken(env.DB, domainId, {
        name: "Test",
        scopes: ["links:read"],
        expiresAt: null,
        createdBy: null,
      })
    ).token;
    // Link `t<i>` is made at time `i`. Every link has the tag `every`. The other domain has
    // 500 links, made at the same times as the oldest links here.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO links (domain_id, slug, destination, status_code, created_at, updated_at)
       SELECT ?1, 't' || i, 'https://example.com/t', 301, i, i FROM n
       UNION ALL
       SELECT ?3, 'o' || i, 'https://example.com/o', 301, i, i FROM n WHERE i <= 500`,
    )
      .bind(domainId, LINKS, otherId)
      .run();
    await env.DB.prepare(
      `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
       SELECT domain_id, id, created_at FROM links`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, 'every' FROM links WHERE domain_id = ?`,
    )
      .bind(domainId)
      .run();
  });

  it("pages 1, 2, and 50 each read about one page of rows, with and without a tag", async () => {
    const lists = [
      "/api/v1/links?",
      "/api/v1/links?tag=every&",
      `/admin/api/domains/${domainId}/links?`,
      `/admin/api/domains/${domainId}/links?tag=every&`,
      `/admin/api/domains/${domainId}/links?channels=all&tag=every&`,
    ];
    const lines: string[] = [];
    for (const base of lists) {
      const first = await list(base);
      expect(first.page.links.map((l) => l.slug)).toEqual(
        Array.from({ length: PAGE }, (_, i) => `t${LINKS - i}`),
      );
      const second = await list(`${base}cursor=${first.page.nextCursor ?? first.page.next_cursor}`);
      expect(second.page.links[0]?.slug).toBe(`t${LINKS - PAGE}`);
      // Page 50 starts after link 2,550.
      const fiftieth = await list(`${base}cursor=${await cursorAfter(LINKS - 49 * PAGE + 1)}`);
      expect(fiftieth.page.links.map((l) => l.slug)).toEqual(
        Array.from({ length: PAGE }, (_, i) => `t${LINKS - 49 * PAGE - i}`),
      );
      lines.push(`${base} ${first.rows}, ${second.rows}, ${fiftieth.rows}`);
      // The page of links (and a tag row and an index row for each), the tags of the page, and
      // the token or the session. Before: page 2 read about 100 more, and page 50 about 5,000.
      for (const p of [first, second, fiftieth]) {
        expect(p.rows, `${lines.join("\n")}\n${p.log}`).toBeLessThan(8 * PAGE);
      }
      expect(Math.abs(fiftieth.rows - first.rows), lines.join("\n")).toBeLessThanOrEqual(10);
    }
  });

  it("seeks to the position in the index of the list", async () => {
    // The plan of the list statement as the router ran it, with its own parameters.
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
            get(st, p) {
              if (p === "bind") {
                return (...args: unknown[]) => {
                  ran.push({ sql, args });
                  return st.bind(...args);
                };
              }
              const value = Reflect.get(st, p, st);
              return typeof value === "function" ? value.bind(st) : value;
            },
          });
        };
      },
    });
    const cursor = await cursorAfter(2_551);
    for (const path of [
      `/api/v1/links?cursor=${cursor}`,
      `/api/v1/links?tag=every&cursor=${cursor}`,
    ]) {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        new Request(`${PRIMARY}${path}`, { headers: { Authorization: `Bearer ${token}` } }),
        { ...env, DB: db } as AppEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
    }
    const listed = ran.filter((r) =>
      /^SELECT \* FROM links\b[^;]*ORDER BY created_at DESC/.test(r.sql),
    );
    expect(listed).toHaveLength(2);
    for (const { sql, args } of listed) {
      expect(sql).toContain("(created_at, id) < (?, ?)");
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...args)
        .all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail).join("\n");
      // The range of the index starts at the time of the position, not at the newest link.
      expect(details).toMatch(
        /SEARCH links USING INDEX links_domain_created \(domain_id=\? AND created_at<\?\)/,
      );
      expect(details).not.toMatch(/TEMP B-TREE/);
    }
  });

  it("the read-only list of all domains reads about one page for each domain", async () => {
    const first = await list("/admin/api/links?scope=all");
    expect(first.page.links.map((l) => l.slug)).toEqual(
      Array.from({ length: PAGE }, (_, i) => `t${LINKS - i}`),
    );
    const second = await list(`/admin/api/links?scope=all&cursor=${first.page.nextCursor}`);
    expect(second.page.links[0]?.slug).toBe(`t${LINKS - PAGE}`);
    // The links `t<i>` and `o<i>` were made at the same time `i`: both domains are in a page.
    const late = await list(`/admin/api/links?scope=all&cursor=${await cursorAfter(101)}`);
    const slugs = late.page.links.map((l) => l.slug);
    expect(slugs).toHaveLength(PAGE);
    // `o<i>` has the higher ID, so it comes before `t<i>`; `o101` is before the position.
    expect(slugs.slice(0, 4)).toEqual(["o100", "t100", "o99", "t99"]);
    expect(slugs.filter((x) => x.startsWith("o")).length).toBeGreaterThanOrEqual(24);
    // Walking the whole list gives every link one time, in the order of the list.
    let cursor: string | null | undefined = await cursorAfter(121);
    const walked: string[] = [];
    while (cursor) {
      const page = await list(`/admin/api/links?scope=all&limit=100&cursor=${cursor}`);
      walked.push(...page.page.links.map((l) => l.slug));
      cursor = page.page.nextCursor;
    }
    // 120 links of each domain come after `t121` in the list.
    expect(walked).toHaveLength(240);
    expect(new Set(walked).size).toBe(240);
    const time = (slug: string) => Number(slug.slice(1));
    expect(walked.every((x, i) => i === 0 || time(walked[i - 1] as string) >= time(x))).toBe(true);
    // Two domains: a page reads 51 links of each, with about 4 rows for a link (measured:
    // 412 rows for a request). Before, every page read and sorted the 5,500 links of both.
    for (const p of [first, second, late]) expect(p.rows, p.log).toBeLessThan(2 * 5 * PAGE);
  });
});
