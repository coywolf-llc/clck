import { createExecutionContext, env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf, dayStart } from "../../shared/day";
import { fingerprint } from "../../shared/importers/fingerprint";
import { CRON_ROWS_PER_CLICK, type NewRun } from "../../shared/importers/sql";
import type {
  ExistingLink,
  ImportContext,
  ImportWriter,
  LinkBatch,
  LinkWriteResult,
  TotalsBatch,
} from "../../shared/importers/types";
import {
  DEFAULT_SETTINGS,
  dryRun,
  fingerprintSettings,
  writeImport,
  type YourlsDryRun,
  type YourlsSettings,
} from "../../shared/importers/yourls/index";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { handleRequest } from "../../src/app";
import { createSession } from "../../src/auth/sessions";
import {
  ADMIN_RESERVE_ROWS,
  attemptRowsPerDay,
  clickLimits,
  ROLLUP_ESTIMATE_PER_CLICK,
} from "../../src/budget";
import { readConfig } from "../../src/config";
import { runDailyJob } from "../../src/cron/index";
import type { DomainRow } from "../../src/db/types";
import type { AppEnv } from "../../src/env";
import { ADMIN_CSP } from "../../src/http/security-headers";
import { startRun, stopRun } from "../../src/importers/write";
import { addChannels } from "../../src/links/create-many";
import { outboundRuntime } from "../../src/outbound/fetch";
import { LINK_RULE_CASES } from "../fixtures/link-rules";
import BASIC from "../fixtures/yourls/basic.sql?raw";
import {
  groupErrors,
  orphanRows,
  resetDb,
  seedDomain,
  seedLink,
  sortClicksErrors,
} from "./helpers/db";
import { noRequests } from "./helpers/fake-services";
import { seedChannels } from "./helpers/groups";
import { addClicks } from "./helpers/reports";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";
import { deliveryRows, makeWebhook } from "./helpers/webhooks";

/**
 * YOURLS import through the admin API (docs/plan-phase-2.md, Task 12). The tests drive the
 * API the way the import screen does: the importer core of shared/importers/ reads the dump
 * and plans the batches, and a writer sends them to the API.
 */

const PRIMARY = "links.example.com";

/** Every IP address of the fixture basic.sql (from its IP columns and its options). */
const BASIC_IPS = [
  "192.0.2.10",
  "2001:db8::1",
  "198.51.100.23",
  "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
  "203.0.113.5",
  "::ffff:192.0.2.77",
  "203.0.113.250",
  "198.51.100.99",
  "2001:db8:abcd:12::5",
  "192.0.2.11",
  "192.0.2.12",
  "2001:db8::ff",
  "198.51.100.7",
  "192.0.2.150",
  "2001:db8::150",
  "192.0.2.1",
  "2001:db8::2",
  "203.0.113.77",
  "198.51.100.1",
  "192.0.2.33",
  "192.0.2.34",
  "2001:db8:0:0:0:0:0:44",
  "192.0.2.100",
  "192.0.2.35",
  "2001:db8:1::77",
  "192.0.2.200",
];

let owner: Owner;
let primaryId: number;

function settings(extra: Partial<YourlsSettings> = {}): YourlsSettings {
  return {
    ...DEFAULT_SETTINGS,
    mysqlTimeZone: "UTC",
    choices: { reserved: "rename", invalid: "skip" },
    ...extra,
  };
}

interface RunView {
  id: number;
  status: string;
  linksTotal: number;
  linksDone: number;
  totalsTotal: number;
  totalsDone: number;
  rowsWritten: number;
}

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

/**
 * A client like the import screen: reads the domain's links, runs the dry run, starts (or
 * resumes) a run, and sends the batches. Every request body is kept, for the privacy check.
 */
class Client {
  sent: Sent[] = [];
  constructor(
    readonly cookie: string,
    readonly domainId: number,
    readonly envOverride: Partial<AppEnv> = {},
  ) {}

  async call(method: string, path: string, body?: unknown): Promise<Response> {
    this.sent.push({ method, path, body });
    return api(`/domains/${this.domainId}/import${path}`, {
      method,
      cookie: this.cookie,
      ...(body === undefined ? {} : { body }),
      ...(Object.keys(this.envOverride).length > 0 ? { env: this.envOverride } : {}),
    });
  }

  async ok<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.call(method, path, body);
    if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  async existing(): Promise<Map<string, ExistingLink>> {
    const out = new Map<string, ExistingLink>();
    let after = "";
    for (;;) {
      const page = await this.ok<{
        links: (ExistingLink & { slug: string })[];
        next: string | null;
      }>("GET", `/links?after=${encodeURIComponent(after)}`);
      for (const l of page.links) {
        out.set(l.slug, { destination: l.destination, source: l.source, deleted: l.deleted });
      }
      if (!page.next) return out;
      after = page.next;
    }
  }

  async dryRun(dump: string, s: YourlsSettings, caseSensitive = false) {
    const context: ImportContext = {
      caseSensitive,
      existing: await this.existing(),
      now: Date.now(),
    };
    const dry = await dryRun(() => [dump], s, context);
    const fp = await fingerprint([new TextEncoder().encode(dump)], fingerprintSettings(s, context));
    return { dry, fp };
  }

  start(dry: YourlsDryRun, fp: string, s: YourlsSettings, maxRowsPerDay = 0) {
    return this.call("POST", "/runs", {
      kind: "yourls",
      fingerprint: fp,
      settings: { ...s, maxRowsPerDay },
      report: dry.report,
      linksTotal: dry.report.counts.create + dry.report.counts.rename + dry.report.counts.match,
      totalsTotal: dry.totalsTotal,
    });
  }

  writer(runId: number): ImportWriter {
    return {
      writeLinks: async (batch: LinkBatch): Promise<LinkWriteResult[]> => {
        const res = await this.call("POST", `/runs/${runId}/links`, {
          start: batch.start,
          links: batch.links,
        });
        if (res.status !== 200) throw new ApiStop(res.status, await res.text());
        return ((await res.json()) as { results: LinkWriteResult[] }).results;
      },
      writeTotals: async (batch: TotalsBatch): Promise<void> => {
        const res = await this.call("POST", `/runs/${runId}/totals`, {
          start: batch.start,
          end: batch.end,
          days: batch.days,
          dims: batch.dims,
        });
        if (res.status !== 200) throw new ApiStop(res.status, await res.text());
      },
    };
  }

  async clear(runId: number, confirm = "") {
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const res = await this.call("POST", `/runs/${runId}/clear`, { confirm, cursor });
      if (res.status !== 200) return res;
      const step = (await res.json()) as { done: boolean; cursor: string | null };
      if (step.done) return res;
      cursor = step.cursor;
    }
    throw new Error("clear did not end");
  }

  async finish(runId: number) {
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const res = await this.call("POST", `/runs/${runId}/finish`, { cursor });
      if (res.status !== 200) return res;
      const step = (await res.json()) as { done: boolean; cursor: string | null };
      if (step.done) return res;
      cursor = step.cursor;
    }
    throw new Error("finish did not end");
  }

  /** The whole import: dry run, start or resume, clear when needed, batches, finish. */
  async importAll(
    dump: string,
    s: YourlsSettings,
    o: { confirm?: string; caseSensitive?: boolean } = {},
  ) {
    const { dry, fp } = await this.dryRun(dump, s, o.caseSensitive);
    const started = await this.start(dry, fp, s);
    if (started.status >= 300) throw new Error(`start: ${started.status} ${await started.text()}`);
    const { run, needsClear } = (await started.json()) as { run: RunView; needsClear: boolean };
    if (needsClear) {
      const cleared = await this.clear(run.id, o.confirm ?? "");
      if (cleared.status !== 200) throw new Error(`clear: ${cleared.status}`);
    }
    const summary = await writeImport(dry, this.writer(run.id), { skipTotalsRows: run.totalsDone });
    const finished = await this.finish(run.id);
    if (finished.status !== 200) throw new Error(`finish: ${finished.status}`);
    return { dry, fp, run, summary };
  }
}

class ApiStop extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`${status} ${body}`);
  }
}

async function rows<T>(sql: string, ...params: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...params)
      .all<T>()
  ).results;
}

async function one<T>(sql: string, ...params: unknown[]): Promise<T> {
  return (await env.DB.prepare(sql)
    .bind(...params)
    .first<T>()) as T;
}

/** The sums of the imported numbers in the three tables and in link_totals. */
async function sums(domainId: number) {
  return one<{ links: number; days: number; domain: number; totals: number; bots: number }>(
    `SELECT
       (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM daily_link_stats WHERE domain_id = ?1) AS days,
       (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM link_totals WHERE domain_id = ?1) AS totals,
       (SELECT COALESCE(SUM(imported + imported_bots), 0) FROM daily_domain_stats WHERE domain_id = ?1) AS domain,
       (SELECT COALESCE(SUM(imported_bots), 0) FROM link_totals WHERE domain_id = ?1) AS bots,
       (SELECT COUNT(*) FROM links WHERE domain_id = ?1) AS links`,
    domainId,
  );
}

/** Every row of the tables that an import writes, as text. */
async function snapshot(domainId: number): Promise<string> {
  const out: unknown[] = [];
  for (const table of [
    "links",
    "link_totals",
    "daily_link_stats",
    "daily_dim_stats",
    "daily_domain_stats",
  ]) {
    const order = table === "links" ? "id" : "1, 2, 3";
    const list = await rows<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE domain_id = ? ORDER BY ${order}`,
      domainId,
    );
    out.push(
      table,
      list.map((r) => {
        const { updated_at: _u, ...rest } = r;
        return rest;
      }),
    );
  }
  return JSON.stringify(out);
}

async function staleCookie(userId: number): Promise<string> {
  const old = await createSession(env as AppEnv, userId, null, Date.now() - 16 * 60_000);
  return old.setCookie.split(";")[0] as string;
}

describe("YOURLS import through the admin API", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(PRIMARY)
      .first<number>("id")) as number;
  });

  it("imports the fixture, and a second import changes no row", async () => {
    const client = new Client(owner.cookie, primaryId);
    const s = settings();
    const first = await client.importAll(BASIC, s);
    expect(first.summary.links.created).toBe(
      first.dry.report.counts.create + first.dry.report.counts.rename,
    );
    const after = await snapshot(primaryId);
    const total = await sums(primaryId);
    expect(total.days).toBe(first.dry.report.counts.logRowsImported);
    expect(total.totals).toBe(total.days);
    expect(total.domain).toBe(total.days);

    // The run is done, and the domain holds it.
    const listed = await client.ok<{
      runs: RunView[];
      holder: { state: string; runId: number | null };
    }>("GET", "/runs");
    expect(listed.runs[0]).toMatchObject({ status: "done", id: first.run.id });
    expect(listed.holder).toEqual({ state: "import", runId: first.run.id });

    const second = await client.importAll(BASIC, s);
    expect(second.run.id).not.toBe(first.run.id);
    expect(second.summary.links.created).toBe(0);
    expect(second.summary.links.matched).toBe(first.summary.links.created);
    expect(await snapshot(primaryId)).toBe(after);
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);

    // The keyword numbers of YOURLS are stored for the domain (Q54).
    expect(
      await rows(
        "SELECT key, value FROM settings WHERE domain_id = ? AND key LIKE 'yourls_%' ORDER BY key",
        primaryId,
      ),
    ).toEqual([
      { key: "yourls_convert", value: "36" },
      { key: "yourls_next_id", value: "12" },
    ]);
    // The audit events, with the domain name.
    expect(
      await rows<{ type: string; target: string }>(
        "SELECT type, target FROM auth_events WHERE type LIKE 'import_%' ORDER BY id",
      ),
    ).toEqual([
      { type: "import_started", target: PRIMARY },
      { type: "import_finished", target: PRIMARY },
      { type: "import_started", target: PRIMARY },
      { type: "import_finished", target: PRIMARY },
    ]);
  });

  it("sends no Safe Browsing request, and the links keep no result (NULL, Q115)", async () => {
    const spy = vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
    try {
      const client = new Client(owner.cookie, primaryId, {
        SAFE_BROWSING_API_KEY: "AIzaTest-import-key",
      } as Partial<AppEnv>);
      const done = await client.importAll(BASIC, settings());
      expect(done.summary.links.created).toBeGreaterThan(0);
      expect(spy).not.toHaveBeenCalled();
      expect(
        await rows(
          "SELECT DISTINCT safety_status, safety_checked_at FROM links WHERE domain_id = ?",
          primaryId,
        ),
      ).toEqual([{ safety_status: null, safety_checked_at: null }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("makes no webhook event (Q81)", async () => {
    await makeWebhook(primaryId, {
      events: ["links.created", "links.updated", "links.deleted", "link.click_threshold"],
    });
    const client = new Client(owner.cookie, primaryId);
    const first = await client.importAll(BASIC, settings());
    expect(first.summary.links.created).toBeGreaterThan(0);
    expect(await deliveryRows()).toEqual([]);
  });

  it("never sets a group or a channel, and changes only the offset of a matched link in a group", async () => {
    const client = new Client(owner.cookie, primaryId);
    const s = settings();
    await client.importAll(BASIC, s);
    expect(
      await one<number>(
        "SELECT COUNT(*) AS n FROM links WHERE domain_id = ? AND (group_id IS NOT NULL OR channel IS NOT NULL)",
        primaryId,
      ),
    ).toEqual({ n: 0 });
    // An imported link gets channel links in the admin, so it is a main link in a group.
    await seedChannels(primaryId, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
    const main = await one<{ id: number; slug: string; group_id: number | null }>(
      "SELECT id, slug, group_id FROM links WHERE domain_id = ? AND source = 'yourls-import' ORDER BY id LIMIT 1",
      primaryId,
    );
    const domain = await one<DomainRow>("SELECT * FROM domains WHERE id = ?", primaryId);
    await addChannels(
      env.DB,
      domain,
      main.id,
      { channels: ["bluesky"] },
      { userId: null, source: "admin" },
      { config: { d1WriteBudget: 0 } },
    );
    const before = await rows<Record<string, unknown>>(
      "SELECT id, slug, destination, group_id, channel, deleted_at FROM links WHERE domain_id = ? ORDER BY id",
      primaryId,
    );
    const offset = await one<{ imported_click_offset: number }>(
      "SELECT imported_click_offset FROM links WHERE id = ?",
      main.id,
    );
    // Move the offset (and the sort number with it), so the import has one to set again.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE links SET imported_click_offset = imported_click_offset + 5 WHERE id = ?",
      ).bind(main.id),
      env.DB.prepare(
        "UPDATE link_totals SET sort_clicks = sort_clicks + 5 WHERE domain_id = ? AND link_id = ?",
      ).bind(primaryId, main.id),
    ]);
    const second = await client.importAll(BASIC, s);
    expect(second.summary.links.created).toBe(0);
    expect(
      await rows(
        "SELECT id, slug, destination, group_id, channel, deleted_at FROM links WHERE domain_id = ? ORDER BY id",
        primaryId,
      ),
    ).toEqual(before);
    // The offset of the link in the group is set again by the import.
    expect(
      await one<{ imported_click_offset: number }>(
        "SELECT imported_click_offset FROM links WHERE id = ?",
        main.id,
      ),
    ).toEqual(offset);
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("changes no number when a batch is sent two times", async () => {
    const client = new Client(owner.cookie, primaryId);
    const s = settings();
    const { dry, fp } = await client.dryRun(BASIC, s);
    const { run } = (await (await client.start(dry, fp, s)).json()) as { run: RunView };
    const batches: { links: LinkBatch[]; totals: TotalsBatch[] } = { links: [], totals: [] };
    const writer = client.writer(run.id);
    await writeImport(dry, {
      writeLinks: async (b) => {
        batches.links.push(b);
        return writer.writeLinks(b);
      },
      writeTotals: async (b) => {
        batches.totals.push(b);
        await writer.writeTotals(b);
      },
    });
    const before = await snapshot(primaryId);
    const counters = await client.ok<{ run: RunView }>("GET", `/runs/${run.id}`);
    expect(counters.run.linksDone).toBe(counters.run.linksTotal);
    expect(counters.run.totalsDone).toBe(counters.run.totalsTotal);
    for (const b of batches.links) await writer.writeLinks(b);
    for (const b of batches.totals) await writer.writeTotals(b);
    expect(await snapshot(primaryId)).toBe(before);
    const again = await client.ok<{ run: RunView }>("GET", `/runs/${run.id}`);
    expect(again.run).toMatchObject({
      linksDone: counters.run.linksDone,
      totalsDone: counters.run.totalsDone,
    });
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("keeps a CLCK link with the same slug and another destination, and gives it no totals", async () => {
    const other = await seedLink(primaryId, "gh", "https://other.example/");
    const client = new Client(owner.cookie, primaryId);
    const { dry, run } = await client.importAll(BASIC, settings());
    expect(dry.links.find((l) => l.keyword === "gh")).toMatchObject({
      action: "keep",
      reason: "other_link",
    });
    // A client that sends totals for that ID anyway: the rows are dropped.
    const sneaky = await client.call("POST", `/runs/${run.id}/totals`, {
      start: 0,
      days: [{ link: other, day: dayOf(Date.UTC(2026, 0, 5)), imported: 50, imported_bots: 5 }],
      dims: [
        {
          link: other,
          day: dayOf(Date.UTC(2026, 0, 5)),
          dim: "country",
          value: "US",
          imported: 50,
        },
      ],
    });
    // The run is done, so the batch is refused; a run that is open drops the rows.
    expect(sneaky.status).toBe(409);
    const open = await client.dryRun(BASIC, settings({ dims: "all" }));
    const started = (await (
      await client.start(open.dry, open.fp, settings({ dims: "all" }))
    ).json()) as {
      run: RunView;
      needsClear: boolean;
    };
    expect(started.needsClear).toBe(true);
    await client.clear(started.run.id, PRIMARY);
    const sent = await client.call("POST", `/runs/${started.run.id}/totals`, {
      start: 0,
      days: [{ link: other, day: dayOf(Date.UTC(2026, 0, 5)), imported: 50, imported_bots: 5 }],
      dims: [
        {
          link: other,
          day: dayOf(Date.UTC(2026, 0, 5)),
          dim: "country",
          value: "US",
          imported: 50,
        },
      ],
    });
    expect(sent.status).toBe(200);
    expect(
      await rows(
        "SELECT * FROM daily_link_stats WHERE domain_id = ? AND link_id = ?",
        primaryId,
        other,
      ),
    ).toEqual([]);
    expect(
      await rows(
        "SELECT * FROM daily_dim_stats WHERE domain_id = ? AND link_id = ?",
        primaryId,
        other,
      ),
    ).toEqual([]);
    expect(
      await one("SELECT destination, source, imported_click_offset FROM links WHERE id = ?", other),
    ).toEqual({ destination: "https://other.example/", source: "admin", imported_click_offset: 0 });
    expect(
      await one(
        "SELECT imported, imported_bots, sort_clicks FROM link_totals WHERE link_id = ?",
        other,
      ),
    ).toEqual({ imported: 0, imported_bots: 0, sort_clicks: 0 });
  });

  it("refuses reserved paths as slugs, in any case (spec section 17)", async () => {
    const client = new Client(owner.cookie, primaryId);
    const { dry, fp } = await client.dryRun(BASIC, settings());
    const { run } = (await (await client.start(dry, fp, settings())).json()) as { run: RunView };
    const slugs = RESERVED_SEGMENTS.flatMap((r) => [
      r,
      r.toUpperCase(),
      r[0]?.toUpperCase() + r.slice(1),
    ]);
    const links = slugs.map((slug) => ({
      slug,
      destination: "https://example.com/",
      title: null,
      utm: null,
      created_at: Date.UTC(2026, 0, 1),
      imported_click_offset: 0,
    }));
    const res = await client.ok<{ results: { slug: string; status: string; code?: string }[] }>(
      "POST",
      `/runs/${run.id}/links`,
      { start: 0, links },
    );
    expect(res.results.map((r) => [r.slug, r.status, r.code])).toEqual(
      slugs.map((slug) => [slug, "refused", "slug_reserved"]),
    );
    expect(await one("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?", primaryId)).toEqual({
      n: 0,
    });
  });

  it("gives the result of the link rules table for each link (link-rules.test.ts)", async () => {
    const sensitiveId = await seedDomain({ hostname: "cs.example.net", case_sensitive: 1 });
    const runs: Record<string, number> = {};
    for (const [key, id] of [
      ["plain", primaryId],
      ["cs", sensitiveId],
    ] as const) {
      const res = await api(`/domains/${id}/import/runs`, {
        cookie: owner.cookie,
        body: minimalStart(`${key === "cs" ? "c" : "a"}`.repeat(64)),
      });
      expect(res.status).toBe(201);
      runs[key] = ((await res.json()) as { run: RunView }).run.id;
    }
    for (const c of LINK_RULE_CASES) {
      const domainId = c.caseSensitive ? sensitiveId : primaryId;
      const res = await api(
        `/domains/${domainId}/import/runs/${runs[c.caseSensitive ? "cs" : "plain"]}/links`,
        {
          cookie: owner.cookie,
          body: {
            start: 0,
            links: [
              {
                ...c.input,
                title: c.input.title ?? null,
                created_at: Date.UTC(2026, 0, 1),
                imported_click_offset: 0,
              },
            ],
          },
        },
      );
      expect(res.status, c.name).toBe(200);
      const [result] = (
        (await res.json()) as {
          results: { status: string; id: number | null; code?: string; field?: string }[];
        }
      ).results;
      if (c.expect.ok) {
        expect(result?.status, c.name).toMatch(/^(created|matched)$/);
        const stored = await one<Record<string, unknown>>(
          "SELECT * FROM links WHERE domain_id = ? AND id = ?",
          domainId,
          result?.id ?? 0,
        );
        const want = c.expect.link;
        if (want.slug !== undefined) expect(stored.slug, c.name).toBe(want.slug);
        if (want.destination !== undefined)
          expect(stored.destination, c.name).toBe(want.destination);
        if (want.title !== undefined) expect(stored.title, c.name).toBe(want.title);
        if (want.note !== undefined) expect(stored.note, c.name).toBe(want.note);
        if (want.utm !== undefined) {
          expect(stored.utm_source, c.name).toBe(want.utm.source);
          expect(stored.utm_medium, c.name).toBe(want.utm.medium);
          expect(
            stored.utm_extra === null ? {} : JSON.parse(stored.utm_extra as string),
            c.name,
          ).toEqual(want.utm.extra);
        }
        expect(stored.source, c.name).toBe("yourls-import");
      } else {
        expect(result, c.name).toMatchObject({
          status: "refused",
          code: c.expect.code,
          field: c.expect.field,
        });
      }
    }
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses a run with another fingerprint until clear, then the sums match the log", async () => {
    const client = new Client(owner.cookie, primaryId);
    await client.importAll(BASIC, settings());
    const chicago = settings({ phpTimeZone: "America/Chicago" });
    const { dry, fp } = await client.dryRun(BASIC, chicago);
    const started = await client.start(dry, fp, chicago);
    expect(started.status).toBe(201);
    const { run, needsClear } = (await started.json()) as { run: RunView; needsClear: boolean };
    expect(needsClear).toBe(true);

    // No batch is written before the clear.
    const before = await snapshot(primaryId);
    await expect(writeImport(dry, client.writer(run.id))).rejects.toMatchObject({ status: 409 });
    const finish = await client.call("POST", `/runs/${run.id}/finish`, { cursor: null });
    expect(finish.status).toBe(409);
    expect(await finish.json()).toMatchObject({ error: { code: "clear_needed" } });
    expect(await snapshot(primaryId)).toBe(before);

    // The clear needs the domain name, typed exactly, and a fresh session.
    for (const confirm of ["", "  ", "other.example", PRIMARY.toUpperCase()]) {
      const res = await client.call("POST", `/runs/${run.id}/clear`, { confirm, cursor: null });
      expect(res.status, confirm).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    }
    const stale = new Client(await staleCookie(owner.userId), primaryId);
    const staleClear = await stale.call("POST", `/runs/${run.id}/clear`, {
      confirm: PRIMARY,
      cursor: null,
    });
    expect(staleClear.status).toBe(403);
    expect(await staleClear.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await snapshot(primaryId)).toBe(before);
    expect(await rows("SELECT type FROM auth_events WHERE type = 'import_cleared'")).toEqual([]);

    const cleared = await client.clear(run.id, ` ${PRIMARY} `);
    expect(cleared.status).toBe(200);
    expect(await sums(primaryId)).toMatchObject({ days: 0, totals: 0, domain: 0 });
    expect(await sortClicksErrors()).toEqual([]);
    expect(
      await rows("SELECT type, target FROM auth_events WHERE type = 'import_cleared'"),
    ).toEqual([{ type: "import_cleared", target: PRIMARY }]);
    // The first run is cleared: it cannot write any more.
    const listed = await client.ok<{ runs: RunView[]; holder: { state: string } }>("GET", "/runs");
    expect(listed.runs.map((r) => r.status)).toEqual(["running", "cleared"]);
    expect(listed.holder.state).toBe("none");

    await writeImport(dry, client.writer(run.id));
    expect((await client.finish(run.id)).status).toBe(200);
    const total = await sums(primaryId);
    expect(total.days).toBe(dry.report.counts.logRowsImported);
    expect(total.totals).toBe(total.days);
    expect(total.domain).toBe(total.days);
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
    // The clicks moved to other days: the PHP time zone moves 23:30 UTC to the next day.
    expect(await snapshot(primaryId)).not.toBe(before);
  });

  it("keeps live clicks and imported clicks of the same day, after a rollup and a new import", async () => {
    const client = new Client(owner.cookie, primaryId);
    await client.importAll(BASIC, settings());
    const gh = await one<{ id: number; imported_click_offset: number }>(
      "SELECT id, imported_click_offset FROM links WHERE domain_id = ? AND slug = 'gh'",
      primaryId,
    );
    const day = dayOf(Date.UTC(2026, 0, 5));
    const imported = await one<{ imported: number; imported_bots: number }>(
      "SELECT imported, imported_bots FROM daily_link_stats WHERE domain_id = ? AND link_id = ? AND day = ?",
      primaryId,
      gh.id,
      day,
    );
    expect(imported.imported).toBeGreaterThan(0);
    await addClicks([
      { domainId: primaryId, linkId: gh.id, day },
      { domainId: primaryId, linkId: gh.id, day, country: "DE" },
      { domainId: primaryId, linkId: gh.id, day, isBot: true },
    ]);
    await runDailyJob(env as AppEnv, () => Date.now());
    const check = async () => {
      expect(
        await one(
          "SELECT clicks, bots, imported, imported_bots FROM daily_link_stats WHERE domain_id = ? AND link_id = ? AND day = ?",
          primaryId,
          gh.id,
          day,
        ),
      ).toEqual({ clicks: 2, bots: 1, ...imported });
      const domainDay = await one<{ clicks: number; imported: number }>(
        "SELECT clicks, imported FROM daily_domain_stats WHERE domain_id = ? AND day = ?",
        primaryId,
        day,
      );
      expect(domainDay.clicks).toBe(2);
      expect(domainDay.imported).toBeGreaterThanOrEqual(imported.imported);
      const totals = await one<{ clicks: number; imported: number; sort_clicks: number }>(
        "SELECT clicks, imported, sort_clicks FROM link_totals WHERE domain_id = ? AND link_id = ?",
        primaryId,
        gh.id,
      );
      expect(totals.clicks).toBe(2);
      expect(totals.sort_clicks).toBe(gh.imported_click_offset + 2 + totals.imported);
      expect(await sortClicksErrors()).toEqual([]);
    };
    await check();
    // The same dump again.
    await client.importAll(BASIC, settings());
    await check();
    // Another import after a clear keeps the live clicks too.
    await client.importAll(BASIC, settings({ dims: "all" }), { confirm: PRIMARY });
    await check();
    expect(await orphanRows()).toEqual([]);
  });

  it("never writes a batch for domain A to domain B", async () => {
    const otherId = await seedDomain({ hostname: "b.example.net" });
    const otherLink = await seedLink(otherId, "b1", "https://example.com/b");
    await env.DB.prepare("UPDATE links SET source = 'yourls-import' WHERE id = ?")
      .bind(otherLink)
      .run();
    const a = new Client(owner.cookie, primaryId);
    const b = new Client(owner.cookie, otherId);
    const runA = (
      (await (await a.call("POST", "/runs", minimalStart("a".repeat(64)))).json()) as {
        run: RunView;
      }
    ).run;
    const runB = (
      (await (await b.call("POST", "/runs", minimalStart("b".repeat(64)))).json()) as {
        run: RunView;
      }
    ).run;
    const link = {
      slug: "x1",
      destination: "https://example.com/x",
      title: null,
      utm: null,
      created_at: Date.UTC(2026, 0, 1),
      imported_click_offset: 0,
    };
    // The run of B through the path of A: there is no such run on A.
    const cross = await a.call("POST", `/runs/${runB.id}/links`, { start: 0, links: [link] });
    expect(cross.status).toBe(404);
    expect(
      (await a.call("POST", `/runs/${runB.id}/totals`, { start: 0, days: [], dims: [] })).status,
    ).toBe(404);
    expect((await a.call("POST", `/runs/${runB.id}/finish`, { cursor: null })).status).toBe(404);
    expect(
      (await a.call("POST", `/runs/${runB.id}/clear`, { confirm: PRIMARY, cursor: null })).status,
    ).toBe(404);
    expect((await a.call("GET", `/runs/${runB.id}`)).status).toBe(404);
    // Totals of A that name a link of B: the rows are dropped.
    const day = dayOf(Date.UTC(2026, 0, 5));
    const res = await a.call("POST", `/runs/${runA.id}/totals`, {
      start: 0,
      days: [{ link: otherLink, day, imported: 9, imported_bots: 0 }],
      dims: [{ link: otherLink, day, dim: "country", value: "US", imported: 9 }],
    });
    expect(res.status).toBe(200);
    expect(await rows("SELECT * FROM daily_link_stats")).toEqual([]);
    expect(await rows("SELECT * FROM daily_dim_stats")).toEqual([]);
    expect(await rows("SELECT slug FROM links WHERE domain_id = ?", primaryId)).toEqual([]);
    expect(await rows("SELECT slug FROM links WHERE domain_id = ?", otherId)).toEqual([
      { slug: "b1" },
    ]);
  });

  it("is for the owner only: a viewer and an editor get 403, others 404", async () => {
    const client = new Client(owner.cookie, primaryId);
    const run = (
      (await (await client.call("POST", "/runs", minimalStart("c".repeat(64)))).json()) as {
        run: RunView;
      }
    ).run;
    const routes: [string, string, unknown][] = [
      ["GET", "/links", undefined],
      ["GET", "/runs", undefined],
      ["POST", "/runs", minimalStart("d".repeat(64))],
      ["GET", `/runs/${run.id}`, undefined],
      ["POST", `/runs/${run.id}/links`, { start: 0, links: [] }],
      ["POST", `/runs/${run.id}/totals`, { start: 0, days: [], dims: [] }],
      ["POST", `/runs/${run.id}/finish`, { cursor: null }],
      ["POST", `/runs/${run.id}/clear`, { confirm: PRIMARY, cursor: null }],
      // Phase 5 (Task 5, Q139): a CSV or Bitly start, and "Stop this import".
      ["POST", "/runs", linksStart("csv", "8".repeat(64))],
      ["POST", "/runs", linksStart("bitly", "7".repeat(64))],
      ["POST", `/runs/${run.id}/stop`, {}],
    ];
    const viewer = await memberSession("v@example.com", { [primaryId]: "viewer" });
    const editor = await memberSession("e@example.com", { [primaryId]: "editor" });
    const otherId = await seedDomain({ hostname: "b.example.net" });
    const outsider = await memberSession("o@example.com", { [otherId]: "editor" });
    for (const [method, path, body] of routes) {
      for (const [who, cookie, status] of [
        ["viewer", viewer.cookie, 403],
        ["editor", editor.cookie, 403],
        ["outsider", outsider.cookie, 404],
      ] as const) {
        const res = await new Client(cookie, primaryId).call(method, path, body);
        expect(res.status, `${who} ${method} ${path}`).toBe(status);
      }
    }
    expect(await rows("SELECT id, status FROM import_runs")).toEqual([
      { id: run.id, status: "running" },
    ]);
  });

  it("needs a fresh session to start a run, and resumes the open run of the same file", async () => {
    const stale = new Client(await staleCookie(owner.userId), primaryId);
    const s = settings();
    const { dry, fp } = await stale.dryRun(BASIC, s);
    const refused = await stale.start(dry, fp, s);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(await rows("SELECT * FROM import_runs")).toEqual([]);
    expect(await rows("SELECT * FROM auth_events WHERE type = 'import_started'")).toEqual([]);

    const client = new Client(owner.cookie, primaryId);
    const first = await client.start(dry, fp, s);
    expect(first.status).toBe(201);
    const { run } = (await first.json()) as { run: RunView };
    const again = await client.start(dry, fp, s);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ resumed: true, run: { id: run.id } });
    // One open run that writes for a domain (Q131, docs/plan-phase-5.md): a run with another
    // file is refused while this one is open. Nothing is written, and the open run is not
    // changed. (Before Phase 5, the run that wrote first stopped the other one silently.)
    const other = await client.call("POST", "/runs", minimalStart("e".repeat(64)));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({
      error: { code: "import_open" },
      run: { id: run.id, kind: "yourls", status: "running" },
    });
    const runsBefore = await rows("SELECT * FROM import_runs ORDER BY id");
    expect(runsBefore).toHaveLength(1);
    const link = (slug: string) => ({
      start: 0,
      links: [
        {
          slug,
          destination: `https://example.com/${slug}`,
          title: null,
          utm: null,
          created_at: Date.UTC(2026, 0, 1),
          imported_click_offset: 0,
        },
      ],
    });
    // A run row that exists anyway (the command line, or a race): its first batch is refused
    // by the gate. It writes nothing, and it does not stop the open run.
    const raced = await startRun(env.DB, {
      ...newRunOf(primaryId, "e".repeat(64)),
      now: Date.now(),
    });
    const before = await snapshot(primaryId);
    const usageBefore = await rows("SELECT * FROM write_usage");
    const wrote = await client.call("POST", `/runs/${raced.id}/links`, link("first"));
    expect(wrote.status).toBe(409);
    expect(await wrote.json()).toMatchObject({ error: { code: "import_open" } });
    expect(await snapshot(primaryId)).toBe(before);
    expect(await rows("SELECT * FROM write_usage")).toEqual(usageBefore);
    expect(await rows("SELECT * FROM import_runs WHERE id = ?", run.id)).toEqual(runsBefore);
    // While both are open, neither writes. The owner stops one: the other goes on.
    const blocked = await client.call("POST", `/runs/${run.id}/links`, link("late"));
    expect(blocked.status).toBe(409);
    expect(
      await stopRun(
        env.DB,
        { domainId: primaryId, runId: raced.id, now: Date.now() },
        {
          userId: owner.userId,
          ua: null,
        },
      ),
    ).toBe(true);
    const late = await client.call("POST", `/runs/${run.id}/links`, link("late"));
    expect(late.status).toBe(200);
    expect(await late.json()).toMatchObject({ results: [{ slug: "late", status: "created" }] });
    expect(
      (await rows("SELECT target FROM auth_events WHERE type = 'import_started'")).length,
    ).toBe(1);
  });

  it("refuses another import while an import is open, and the open import goes on", async () => {
    const client = new Client(owner.cookie, primaryId);
    const s = settings();
    // Import A stops after its links: the domain holds it, and it is open.
    const a = await client.dryRun(BASIC, s);
    const startedA = (await (await client.start(a.dry, a.fp, s)).json()) as { run: RunView };
    const stopAtTotals: ImportWriter = {
      writeLinks: client.writer(startedA.run.id).writeLinks,
      writeTotals: async () => {
        throw new Error("stop");
      },
    };
    await expect(writeImport(a.dry, stopAtTotals)).rejects.toThrow("stop");
    const before = await snapshot(primaryId);

    // Import B (other settings) is refused while A is open (Q131): no run row, no audit
    // event, no change. Before Phase 5, B started and needed a removal first.
    const other = settings({ phpTimeZone: "America/Chicago" });
    const b = await client.dryRun(BASIC, other);
    const startedB = await client.start(b.dry, b.fp, other);
    expect(startedB.status).toBe(409);
    expect(await startedB.json()).toMatchObject({
      error: { code: "import_open" },
      run: { id: startedA.run.id },
    });
    const statuses = () =>
      rows<{ id: number; status: string }>("SELECT id, status FROM import_runs ORDER BY id");
    expect(await statuses()).toEqual([{ id: startedA.run.id, status: "running" }]);
    expect((await rows("SELECT id FROM auth_events WHERE type = 'import_started'")).length).toBe(1);
    expect(await snapshot(primaryId)).toBe(before);

    // The same file as A again: run A goes on, with no removal and no second charge.
    const again = await client.start(a.dry, a.fp, s);
    expect(again.status).toBe(200);
    const resumed = (await again.json()) as { run: RunView; needsClear: boolean; resumed: boolean };
    expect(resumed).toMatchObject({
      resumed: true,
      needsClear: false,
      run: { id: startedA.run.id },
    });
    await writeImport(a.dry, client.writer(resumed.run.id), {
      skipTotalsRows: resumed.run.totalsDone,
    });
    expect((await client.finish(resumed.run.id)).status).toBe(200);
    expect(await statuses()).toEqual([{ id: startedA.run.id, status: "done" }]);
    // Now B can start. It needs the removal of A's numbers first.
    const startedB2 = await client.start(b.dry, b.fp, other);
    expect(startedB2.status).toBe(201);
    expect(await startedB2.json()).toMatchObject({ needsClear: true });
    expect((await sums(primaryId)).days).toBe(a.dry.report.counts.logRowsImported);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("charges only the rows that change when the same file is imported again", async () => {
    const meter = writeMeter(env.DB);
    const client = new Client(owner.cookie, primaryId, { DB: meter.db });
    const first = await client.importAll(BASIC, settings());
    const totalRows = first.dry.report.counts.dayRows + first.dry.report.counts.dimRows;
    expect(totalRows).toBeGreaterThan(10);
    const rowsOf = async (id: number) =>
      (await one<{ rows_written: number }>("SELECT rows_written FROM import_runs WHERE id = ?", id))
        .rows_written;
    expect(await rowsOf(first.run.id)).toBeGreaterThan(totalRows);
    const written = meter.written;
    const batches = meter.batches;
    const second = await client.importAll(BASIC, settings());
    const counted = await rowsOf(second.run.id);
    // No total row changes, so none is charged: only the rows of each call and the event.
    expect(counted).toBeLessThan(totalRows);
    expect(counted).toBeGreaterThanOrEqual(meter.written - written);
    expect(counted - (meter.written - written)).toBeLessThanOrEqual(2 * (meter.batches - batches));
  });

  it("goes on after a pause with every click total, also when a link was deleted meanwhile", async () => {
    // 3 links with 400 days each: 1,200 day rows and 2,400 breakdown rows, in 4 batches.
    const url: string[] = [];
    const log: string[] = [];
    let id = 1;
    for (const k of ["aaa", "bbb", "ccc"]) {
      url.push(`('${k}','https://${k}.example/','${k}','2020-01-01 00:00:00','192.0.2.1',400)`);
      for (let d = 0; d < 400; d++) {
        const day = new Date(Date.UTC(2020, 0, 1 + d)).toISOString().slice(0, 10);
        log.push(
          `(${id++},'${day} 10:00:00','${k}','https://ref.example/','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36','192.0.2.2','US')`,
        );
      }
    }
    const dump =
      "CREATE TABLE `yourls_url` (`keyword` varchar(100),`url` text,`title` text,`timestamp` timestamp,`ip` varchar(41),`clicks` int);\n" +
      "CREATE TABLE `yourls_log` (`click_id` int,`click_time` datetime,`shorturl` varchar(100),`referrer` varchar(200),`user_agent` varchar(255),`ip_address` varchar(41),`country_code` char(2));\n" +
      `INSERT INTO \`yourls_url\` VALUES ${url.join(",")};\nINSERT INTO \`yourls_log\` VALUES ${log.join(",")};\n`;
    const client = new Client(owner.cookie, primaryId);
    const s = settings();
    const first = await client.dryRun(dump, s);
    expect(first.dry.report.blockers).toEqual([]);
    const run = ((await (await client.start(first.dry, first.fp, s)).json()) as { run: RunView })
      .run;
    // The run stops after 2 batches of totals.
    let left = 2;
    const real = client.writer(run.id);
    await expect(
      writeImport(first.dry, {
        writeLinks: real.writeLinks,
        writeTotals: async (batch) => {
          if (left-- <= 0) throw new Error("stop");
          await real.writeTotals(batch);
        },
      }),
    ).rejects.toThrow("stop");
    // The owner deletes the first link during the pause.
    await env.DB.prepare("UPDATE links SET deleted_at = ?1 WHERE domain_id = ?2 AND slug = 'aaa'")
      .bind(Date.now(), primaryId)
      .run();

    const second = await client.dryRun(dump, s);
    expect(second.fp).toBe(first.fp);
    const again = (await (await client.start(second.dry, second.fp, s)).json()) as {
      run: RunView;
      resumed: boolean;
    };
    expect(again).toMatchObject({ resumed: true, run: { id: run.id, totalsDone: 2000 } });
    const summary = await writeImport(second.dry, client.writer(run.id), {
      skipTotalsRows: again.run.totalsDone,
    });
    // The second dry run knows that the slug is taken: the link is kept and not sent.
    expect(second.dry.report.counts).toMatchObject({ match: 2, keep: 1 });
    expect(summary.links).toMatchObject({ matched: 2, kept: 0 });
    expect((await client.finish(run.id)).status).toBe(200);
    const stored = await rows<{ slug: string; days: number; clicks: number }>(
      `SELECT l.slug, COUNT(*) AS days, SUM(s.imported) AS clicks FROM daily_link_stats s
       JOIN links l ON l.domain_id = s.domain_id AND l.id = s.link_id
       WHERE s.domain_id = ?1 AND l.slug IN ('bbb', 'ccc') GROUP BY l.slug ORDER BY l.slug`,
      primaryId,
    );
    expect(stored).toEqual([
      { slug: "bbb", days: 400, clicks: 400 },
      { slug: "ccc", days: 400, clicks: 400 },
    ]);
    expect(
      await one("SELECT status, totals_done, totals_total FROM import_runs WHERE id = ?", run.id),
    ).toEqual({ status: "done", totals_done: 3600, totals_total: 3600 });
    expect(await sortClicksErrors()).toEqual([]);
    expect(await orphanRows()).toEqual([]);
  });

  it("imports a dump with a link date in the future and click times out of range", async () => {
    const dump =
      "CREATE TABLE `yourls_url` (`keyword` varchar(100),`url` text,`title` text,`timestamp` timestamp,`ip` varchar(41),`clicks` int);\n" +
      "CREATE TABLE `yourls_log` (`click_id` int,`click_time` datetime,`shorturl` varchar(100),`referrer` varchar(200),`user_agent` varchar(255),`ip_address` varchar(41),`country_code` char(2));\n" +
      "INSERT INTO `yourls_url` VALUES ('aaa','https://a.example/','A','2931-01-01 00:00:00','192.0.2.1',7),('bbb','https://b.example/','B','2020-01-01 00:00:00','192.0.2.2',3);\n" +
      "INSERT INTO `yourls_log` VALUES (1,'2931-05-05 10:00:00','bbb','direct','Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36','192.0.2.3','US'),(2,'1969-05-05 10:00:00','bbb','direct','Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36','192.0.2.3','US'),(3,'2021-05-05 10:00:00','bbb','direct','Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36','192.0.2.3','US');\n";
    const client = new Client(owner.cookie, primaryId);
    const before = Date.now();
    const { dry, run } = await client.importAll(dump, settings());
    // The dry run says what it did with these times, before anything is written.
    expect(dry.report.time.invalid).toEqual({ timestamp: 1, clickTime: 2 });
    expect(await one("SELECT status FROM import_runs WHERE id = ?", run.id)).toEqual({
      status: "done",
    });
    const links = await rows<{ slug: string; created_at: number; imported_click_offset: number }>(
      "SELECT slug, created_at, imported_click_offset FROM links WHERE domain_id = ? ORDER BY slug",
      primaryId,
    );
    expect(links.map((l) => [l.slug, l.imported_click_offset])).toEqual([
      ["aaa", 7],
      ["bbb", 2],
    ]);
    expect(links[0]?.created_at).toBeGreaterThanOrEqual(before);
    expect(links[0]?.created_at).toBeLessThanOrEqual(Date.now());
    expect(
      await rows("SELECT day, imported FROM daily_link_stats WHERE domain_id = ?", primaryId),
    ).toEqual([{ day: dayOf(Date.UTC(2021, 4, 5)), imported: 1 }]);
    // The write step itself takes no day out of range, and no row two times.
    const linkId = (await one<{ id: number }>("SELECT id FROM links WHERE slug = 'bbb'")).id;
    const row = (day: number) => ({ link: linkId, day, imported: 1, imported_bots: 0 });
    for (const days of [[row(-1)], [row(dayOf(Date.now()) + 2)], [row(5), row(5)]]) {
      const res = await client.call("POST", `/runs/${run.id}/totals`, { start: 0, days, dims: [] });
      expect(res.status).toBe(400);
    }
  });

  it("sets the link dates again when the same file is imported with another MySQL time zone", async () => {
    const meter = writeMeter(env.DB);
    const client = new Client(owner.cookie, primaryId, { DB: meter.db });
    const first = await client.importAll(BASIC, settings({ mysqlTimeZone: "UTC" }));
    const totals = async () =>
      JSON.stringify(
        await rows(
          "SELECT link_id, day, imported, imported_bots FROM daily_link_stats WHERE domain_id = ? ORDER BY 1, 2",
          primaryId,
        ),
      );
    const before = await totals();
    const dates = async () =>
      new Map(
        (
          await rows<{ slug: string; created_at: number }>(
            "SELECT slug, created_at FROM links WHERE domain_id = ?",
            primaryId,
          )
        ).map((l) => [l.slug, l.created_at]),
      );
    const old = await dates();
    const written = meter.written;
    const batches = meter.batches;

    const chicago = settings({ mysqlTimeZone: "America/Chicago" });
    const { dry, fp } = await client.dryRun(BASIC, chicago);
    expect(fp).toBe(first.fp);
    const started = await client.start(dry, fp, chicago);
    expect(started.status).toBe(201);
    const { run, needsClear } = (await started.json()) as { run: RunView; needsClear: boolean };
    // The same import: no removal of the imported clicks.
    expect(needsClear).toBe(false);
    const summary = await writeImport(dry, client.writer(run.id));
    expect((await client.finish(run.id)).status).toBe(200);
    expect(summary.links.created).toBe(0);
    expect(summary.links.matched).toBe(first.summary.links.created);
    const now = await dates();
    let moved = 0;
    for (const link of dry.links) {
      if (link.slug === null || link.action !== "match") continue;
      expect(now.get(link.slug), link.slug).toBe(link.createdAt);
      if (old.get(link.slug) !== link.createdAt) moved += 1;
    }
    expect(moved).toBeGreaterThan(0);
    expect(await totals()).toBe(before);
    expect(await sortClicksErrors()).toEqual([]);
    // The changed rows are counted: exact or a little high.
    const counted = (
      await one<{ rows_written: number }>(
        "SELECT rows_written FROM import_runs WHERE id = ?",
        run.id,
      )
    ).rows_written;
    expect(counted).toBeGreaterThanOrEqual(meter.written - written);
    expect(counted - (meter.written - written)).toBeLessThanOrEqual(2 * (meter.batches - batches));
    expect(meter.written - written).toBeGreaterThanOrEqual(2 * moved);
  });

  it("sends no IP address and no user agent of the dump in any request", async () => {
    const client = new Client(owner.cookie, primaryId);
    await client.importAll(BASIC, settings({ dims: "all" }));
    await client.importAll(BASIC, settings(), { confirm: PRIMARY });
    const text = JSON.stringify(client.sent);
    expect(client.sent.length).toBeGreaterThan(5);
    for (const ip of BASIC_IPS) expect(text).not.toContain(ip);
    for (const ua of ["Mozilla", "Googlebot", "curl/8.5.0", "Chrome/131"]) {
      expect(text).not.toContain(ua);
    }
    // And the database has none either.
    const stored = JSON.stringify(
      await rows(
        "SELECT * FROM import_runs UNION ALL SELECT 0, 0, '', '', '', '', '', value, 0, 0, 0, 0, 0, 0, 0, 0 FROM settings",
      ),
    );
    for (const ip of BASIC_IPS) expect(stored).not.toContain(ip);
  });

  it("removes imported clicks (Q56): the links stay, every imported number is 0", async () => {
    const client = new Client(owner.cookie, primaryId);
    const { run } = await client.importAll(BASIC, settings());
    // The YOURLS counter remainder of the imported links, and a link that is not imported.
    const offsets = () =>
      rows<{ slug: string; offset: number }>(
        `SELECT slug, imported_click_offset AS offset FROM links
         WHERE domain_id = ? AND imported_click_offset <> 0 ORDER BY slug`,
        primaryId,
      );
    const imported = await offsets();
    expect(imported.length).toBeGreaterThan(0);
    const own = await seedLink(primaryId, "own", "https://example.com/own");
    await env.DB.batch([
      env.DB.prepare("UPDATE links SET imported_click_offset = 5 WHERE id = ?").bind(own),
      env.DB.prepare("UPDATE link_totals SET sort_clicks = sort_clicks + 5 WHERE link_id = ?").bind(
        own,
      ),
    ]);
    expect(await sortClicksErrors()).toEqual([]);
    const links = await sums(primaryId);
    expect(links.days).toBeGreaterThan(0);
    const res = await client.clear(run.id, PRIMARY);
    expect(res.status).toBe(200);
    // The remainder is an imported number too: it is 0 now, and sort_clicks went down with
    // it. A link that the import did not make keeps its number.
    expect(await offsets()).toEqual([{ slug: "own", offset: 5 }]);
    expect(
      await rows(
        `SELECT t.link_id FROM link_totals t JOIN links l ON l.domain_id = t.domain_id AND l.id = t.link_id
         WHERE t.domain_id = ? AND l.source = 'yourls-import' AND t.sort_clicks <> t.clicks`,
        primaryId,
      ),
    ).toEqual([]);
    await env.DB.batch([
      env.DB.prepare("UPDATE links SET imported_click_offset = 0 WHERE id = ?").bind(own),
      env.DB.prepare("UPDATE link_totals SET sort_clicks = sort_clicks - 5 WHERE link_id = ?").bind(
        own,
      ),
    ]);
    expect(await sums(primaryId)).toEqual({ ...links, days: 0, totals: 0, domain: 0, bots: 0 });
    expect(await rows("SELECT * FROM daily_link_stats WHERE domain_id = ?", primaryId)).toEqual([]);
    expect(await rows("SELECT * FROM daily_dim_stats WHERE domain_id = ?", primaryId)).toEqual([]);
    expect(await rows("SELECT * FROM daily_domain_stats WHERE domain_id = ?", primaryId)).toEqual(
      [],
    );
    expect(await sortClicksErrors()).toEqual([]);
    const listed = await client.ok<{ runs: RunView[]; holder: { state: string } }>("GET", "/runs");
    expect(listed.runs[0]?.status).toBe("cleared");
    expect(listed.holder.state).toBe("none");
    // The same file again: a new run, the same numbers as the first time.
    const again = await client.importAll(BASIC, settings());
    expect(again.run.id).not.toBe(run.id);
    expect((await sums(primaryId)).days).toBe(again.dry.report.counts.logRowsImported);
    expect(await offsets()).toEqual(imported);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("takes no clear step out of order: no end without a start, and no end with numbers left", async () => {
    const client = new Client(owner.cookie, primaryId);
    const first = await client.importAll(BASIC, settings());
    const other = settings({ phpTimeZone: "America/Chicago" });
    const { dry, fp } = await client.dryRun(BASIC, other);
    const { run } = (await (await client.start(dry, fp, other)).json()) as { run: RunView };
    const before = await snapshot(primaryId);
    const holder = () =>
      one<{ value: string } | null>(
        "SELECT value FROM settings WHERE domain_id = ? AND key = 'import_fingerprint'",
        primaryId,
      );
    const events = () => rows("SELECT type FROM auth_events WHERE type = 'import_cleared'");
    const cursorOf = (value: unknown) =>
      btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const step = (cursor: string | null) =>
      client.call("POST", `/runs/${run.id}/clear`, { confirm: PRIMARY, cursor });

    // A cursor that a client made up: the end, or a table position, with no first step. No
    // number changes, the domain keeps its import, and its run stays done.
    for (const cursor of ["end", cursorOf([0, [-1, -1, "", ""]]), cursorOf([2, [-1]])]) {
      const res = await step(cursor);
      expect(res.status, cursor).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_cursor" } });
    }
    expect(await snapshot(primaryId)).toBe(before);
    expect(await holder()).toEqual({ value: first.fp });
    expect(await events()).toEqual([]);
    expect(await one("SELECT status FROM import_runs WHERE id = ?", first.run.id)).toEqual({
      status: "done",
    });
    // The new run still cannot write on top of the old numbers.
    await expect(writeImport(dry, client.writer(run.id))).rejects.toMatchObject({ status: 409 });

    // The first step, with its audit event. Then the end at once: numbers are left, so the
    // domain stays in `clearing` and no run can write.
    const started = await step(null);
    expect(started.status).toBe(200);
    expect(await events()).toHaveLength(1);
    expect(await holder()).toEqual({ value: "clearing" });
    const early = await step("end");
    expect(early.status).toBe(400);
    expect(await early.json()).toMatchObject({ error: { code: "invalid_cursor" } });
    expect(await holder()).toEqual({ value: "clearing" });
    expect((await sums(primaryId)).days).toBeGreaterThan(0);
    await expect(writeImport(dry, client.writer(run.id))).rejects.toMatchObject({ status: 409 });
    // A skipped table is found at the end too.
    const skipped = await step(cursorOf([3, [-1]]));
    expect(skipped.status).toBe(200);
    expect((await step("end")).status).toBe(400);

    // The whole clear, in order.
    expect((await client.clear(run.id, PRIMARY)).status).toBe(200);
    expect(await holder()).toBeNull();
    expect(await sums(primaryId)).toMatchObject({ days: 0, totals: 0, domain: 0 });
    expect(await sortClicksErrors()).toEqual([]);
    await writeImport(dry, client.writer(run.id));
    expect((await client.finish(run.id)).status).toBe(200);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("refuses a new slug that YOURLS gave out before (Q54)", async () => {
    const client = new Client(owner.cookie, primaryId);
    await client.importAll(BASIC, settings());
    // next_id 12 in base 36: the keywords 0 to 9, a, and b were given out. "1" is a link.
    for (const slug of ["5", "a", "B"]) {
      const res = await api(`/domains/${primaryId}/links`, {
        cookie: owner.cookie,
        body: { destination: "https://example.com/new", slug },
      });
      expect(res.status, slug).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: "slug_taken_yourls" } });
      const check = await api(`/domains/${primaryId}/slug-check?slug=${slug}`, {
        cookie: owner.cookie,
      });
      expect(await check.json()).toMatchObject({ available: false, reason: "taken_yourls" });
    }
    for (const slug of ["c", "05", "abc"]) {
      const res = await api(`/domains/${primaryId}/links`, {
        cookie: owner.cookie,
        body: { destination: "https://example.com/new", slug },
      });
      expect(res.status, slug).toBe(201);
    }
    // Another domain has no YOURLS numbers.
    const otherId = await seedDomain({ hostname: "b.example.net" });
    const res = await api(`/domains/${otherId}/links`, {
      cookie: owner.cookie,
      body: { destination: "https://example.com/new", slug: "5" },
    });
    expect(res.status).toBe(201);
  });

  it("gives the browser the domain's links for the dry run, page by page", async () => {
    const otherId = await seedDomain({ hostname: "b.example.net" });
    await seedLink(otherId, "other", "https://example.com/other");
    for (let i = 0; i < 1003; i += 1) {
      if (i % 100 === 0) {
        await env.DB.batch(
          Array.from({ length: Math.min(100, 1003 - i) }, (_, k) =>
            env.DB.prepare(
              `INSERT INTO links (domain_id, slug, destination, status_code, source, deleted_at,
                 created_at, updated_at) VALUES (?, ?, ?, 301, ?, ?, 0, 0)`,
            ).bind(
              primaryId,
              `s${String(i + k).padStart(4, "0")}`,
              `https://example.com/${i + k}`,
              (i + k) % 2 === 0 ? "admin" : "yourls-import",
              i + k === 7 ? 1 : null,
            ),
          ),
        );
      }
    }
    const client = new Client(owner.cookie, primaryId);
    const all = await client.existing();
    expect(all.size).toBe(1003);
    expect(all.get("s0007")).toEqual({
      destination: "https://example.com/7",
      source: "yourls-import",
      deleted: true,
    });
    expect(all.has("other")).toBe(false);
  });

  it("checks the write budget in the batch: clicks, the daily job, and the run's own limit", async () => {
    const limits: Partial<AppEnv> = { D1_WRITE_BUDGET: "6000", MAX_CLICKS_PER_DAY: "100" };
    const client = new Client(owner.cookie, primaryId, limits);
    const today = dayOf(Date.now());
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO write_usage (day, click_rows, import_rows, cron_rows, api_rows) VALUES (?, 32, 0, 6, 4)",
      ).bind(today),
      env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, 16)").bind(today - 1),
    ]);
    const budget = async () =>
      (await client.ok<{ budget: { allowed: number | null; resetsAt: string } }>("GET", "/runs"))
        .budget;
    // The click limit of the day is the one of the click statements (src/budget.ts): 100,
    // but a budget of 1,000 rows after the reserve, minus 25 for password checks (review S1),
    // pays for 88 clicks at 11 rows each.
    const tries = attemptRowsPerDay(readConfig(limits));
    expect(tries).toBe(25);
    expect(clickLimits(readConfig(limits)).maxClicks).toBe(88);
    // 6,000 - 5,000 reserved - 42 used today (4 of them by the API writers, Q79) - 56 clicks
    // that can still come today - 25 rows for the password checks that can still come today -
    // 10 rows for each of the 16 clicks of yesterday (the daily job has not run today).
    const expected = 6000 - ADMIN_RESERVE_ROWS - 42 - (88 - 32) - tries - CRON_ROWS_PER_CLICK * 16;
    expect(await budget()).toEqual({
      allowed: expected,
      resetsAt: new Date(dayStart(today + 1)).toISOString(),
    });
    // After the daily job of today, its rows are no longer kept.
    const status = (endedAt: number) =>
      env.DB.prepare(
        `INSERT INTO settings (domain_id, key, value) VALUES (0, 'cron_status', ?)
         ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
      )
        .bind(JSON.stringify({ started_at: endedAt - 1000, ended_at: endedAt }))
        .run();
    await status(dayStart(today - 1) + 3_600_000);
    expect((await budget()).allowed).toBe(expected);
    await status(dayStart(today) + 1);
    expect((await budget()).allowed).toBe(expected + CRON_ROWS_PER_CLICK * 16);
    await status(dayStart(today - 1) + 3_600_000);

    // A batch that does not fit writes nothing and gets 429.
    const run = (
      (await (await client.call("POST", "/runs", minimalStart("f".repeat(64)))).json()) as {
        run: RunView;
      }
    ).run;
    const link = await seedLink(primaryId, "big", "https://example.com/big");
    await env.DB.prepare("UPDATE links SET source = 'yourls-import' WHERE id = ?").bind(link).run();
    const day0 = dayOf(Date.UTC(2024, 0, 1));
    const days = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ link, day: day0 + i, imported: 1, imported_bots: 0 }));
    // 900 rows + 2 for the call + 2 for the domain's import setting.
    const tooMany = await client.call("POST", `/runs/${run.id}/totals`, {
      start: 0,
      days: days(900),
      dims: [],
    });
    expect(tooMany.status).toBe(429);
    const body = (await tooMany.json()) as {
      error: { code: string; message: string; retryAt: string };
    };
    expect(body.error).toEqual({
      code: "budget_reached",
      message: "Today's limit is reached. Come back tomorrow and select Resume.",
      retryAt: new Date(dayStart(today + 1)).toISOString(),
    });
    expect(Number(tooMany.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await rows("SELECT * FROM daily_link_stats")).toEqual([]);
    expect(await one("SELECT import_rows FROM write_usage WHERE day = ?", today)).toEqual({
      import_rows: 0,
    });
    expect(
      await one("SELECT status, rows_written, totals_done FROM import_runs WHERE id = ?", run.id),
    ).toEqual({ status: "paused", rows_written: 0, totals_done: 0 });
    // One that fits is written, and its rows are counted in the same batch.
    const fits = await client.call("POST", `/runs/${run.id}/totals`, {
      start: 0,
      days: days(expected - 4),
      dims: [],
    });
    expect(fits.status).toBe(200);
    expect(await one("SELECT import_rows FROM write_usage WHERE day = ?", today)).toEqual({
      import_rows: expected,
    });
    expect(
      await one("SELECT status, rows_written, totals_done FROM import_runs WHERE id = ?", run.id),
    ).toEqual({ status: "running", rows_written: expected, totals_done: expected - 4 });
    expect((await budget()).allowed).toBe(0);
    const more = await client.call("POST", `/runs/${run.id}/totals`, {
      start: expected - 4,
      days: days(1),
      dims: [],
    });
    expect(more.status).toBe(429);

    // The next day: the import goes on.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM write_usage WHERE day < ?").bind(today),
      env.DB.prepare("UPDATE write_usage SET day = day - 1"),
    ]);
    const nextDay = await client.call("POST", `/runs/${run.id}/totals`, {
      start: expected - 4,
      days: days(1),
      dims: [],
    });
    expect(nextDay.status).toBe(200);

    // The run's own limit (Q64) counts the import rows of the day, also with no budget.
    await env.DB.prepare("DELETE FROM write_usage").run();
    const otherId = await seedDomain({ hostname: "b.example.net" });
    const otherLink = await seedLink(otherId, "b1", "https://example.com/b");
    await env.DB.prepare("UPDATE links SET source = 'yourls-import' WHERE id = ?")
      .bind(otherLink)
      .run();
    const cut = new Client(owner.cookie, otherId, { D1_WRITE_BUDGET: "0" });
    const own = await cut.call(
      "POST",
      "/runs",
      minimalStart("9".repeat(64), { settings: { ...settings(), maxRowsPerDay: 50 } }),
    );
    const ownRun = ((await own.json()) as { run: RunView }).run;
    const otherDays = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        link: otherLink,
        day: day0 + i,
        imported: 1,
        imported_bots: 0,
      }));
    // 47 rows + 2 for the call + 2 for the domain's import setting = 51.
    const over = await cut.call("POST", `/runs/${ownRun.id}/totals`, {
      start: 0,
      days: otherDays(47),
      dims: [],
    });
    expect(over.status).toBe(429);
    const under = await cut.call("POST", `/runs/${ownRun.id}/totals`, {
      start: 0,
      days: otherDays(46),
      dims: [],
    });
    expect(under.status).toBe(200);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("has no import limit with D1_WRITE_BUDGET=0 (Workers Paid plan)", async () => {
    const paid = new Client(owner.cookie, primaryId, {
      D1_WRITE_BUDGET: "0",
      MAX_CLICKS_PER_DAY: "0",
    });
    const today = dayOf(Date.now());
    await env.DB.prepare(
      "INSERT INTO write_usage (day, click_rows, import_rows, cron_rows) VALUES (?, 500000, 500000, 500000)",
    )
      .bind(today)
      .run();
    expect(
      (await paid.ok<{ budget: { allowed: number | null } }>("GET", "/runs")).budget.allowed,
    ).toBe(null);
    const { dry, summary } = await paid.importAll(BASIC, settings());
    expect(summary.links.created).toBeGreaterThan(0);
    expect((await sums(primaryId)).days).toBe(dry.report.counts.logRowsImported);
    // The rows are still counted.
    const usage = await one<{ import_rows: number }>(
      "SELECT import_rows FROM write_usage WHERE day = ?",
      today,
    );
    expect(usage.import_rows).toBeGreaterThan(500000);
  });

  it("counts at least the rows that D1 writes, in the same batch", async () => {
    const meter = writeMeter(env.DB);
    const client = new Client(owner.cookie, primaryId, { DB: meter.db });
    const today = dayOf(Date.now());
    const first = await client.importAll(BASIC, settings({ dims: "all" }));
    const second = await client.importAll(BASIC, settings(), { confirm: PRIMARY });
    const usage = await one<{ import_rows: number }>(
      "SELECT import_rows FROM write_usage WHERE day = ?",
      today,
    );
    expect(meter.batches).toBeGreaterThan(8);
    expect(meter.written).toBeGreaterThan(0);
    expect(usage.import_rows).toBeGreaterThanOrEqual(meter.written);
    // Exact or a little high: at most 2 rows for each batch.
    expect(usage.import_rows - meter.written).toBeLessThanOrEqual(2 * meter.batches);
    const runs = await rows<{ rows_written: number }>(
      "SELECT rows_written FROM import_runs WHERE id IN (?, ?)",
      first.run.id,
      second.run.id,
    );
    expect(runs.reduce((sum, r) => sum + r.rows_written, 0)).toBe(usage.import_rows);
  });

  it("writes and counts the rows of an import within the measured numbers", async () => {
    const client = new Client(owner.cookie, primaryId);
    const today = dayOf(Date.now());
    const { dry, run } = await client.importAll(BASIC, settings());
    const counted = await one<{ rows_written: number }>(
      "SELECT rows_written FROM import_runs WHERE id = ?",
      run.id,
    );
    const usage = await one<{ import_rows: number }>(
      "SELECT import_rows FROM write_usage WHERE day = ?",
      today,
    );
    expect(usage.import_rows).toBe(counted.rows_written);
    // The dry run's estimate is not below what the run wrote.
    expect(dry.report.writes.rows).toBeGreaterThanOrEqual(counted.rows_written - 10);
    expect(counted.rows_written).toBeGreaterThan(0);
  });

  it("reads the daily totals of the domain one time in the last finish step", async () => {
    // 3 links with 400 days each: 1,200 rows in daily_link_stats.
    const url: string[] = [];
    const log: string[] = [];
    let id = 1;
    for (const k of ["aaa", "bbb", "ccc"]) {
      url.push(`('${k}','https://${k}.example/','${k}','2020-01-01 00:00:00','192.0.2.1',400)`);
      for (let d = 0; d < 400; d++) {
        const day = new Date(Date.UTC(2020, 0, 1 + d)).toISOString().slice(0, 10);
        log.push(
          `(${id++},'${day} 10:00:00','${k}','direct','Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36','192.0.2.2','US')`,
        );
      }
    }
    const dump =
      "CREATE TABLE `yourls_url` (`keyword` varchar(100),`url` text,`title` text,`timestamp` timestamp,`ip` varchar(41),`clicks` int);\n" +
      "CREATE TABLE `yourls_log` (`click_id` int,`click_time` datetime,`shorturl` varchar(100),`referrer` varchar(200),`user_agent` varchar(255),`ip_address` varchar(41),`country_code` char(2));\n" +
      `INSERT INTO \`yourls_url\` VALUES ${url.join(",")};\nINSERT INTO \`yourls_log\` VALUES ${log.join(",")};\n`;
    const meter = writeMeter(env.DB);
    const client = new Client(owner.cookie, primaryId, { DB: meter.db });
    const s = settings();
    const { dry, fp } = await client.dryRun(dump, s);
    const { run } = (await (await client.start(dry, fp, s)).json()) as { run: RunView };
    await writeImport(dry, client.writer(run.id));
    const links = await client.ok<{ done: boolean; cursor: string }>(
      "POST",
      `/runs/${run.id}/finish`,
      { cursor: null },
    );
    expect(links).toEqual({ done: false, cursor: "d" });
    const linkDays = (
      await one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM daily_link_stats WHERE domain_id = ?",
        primaryId,
      )
    ).n;
    expect(linkDays).toBe(1200);
    const lastStep = async () => {
      const before = { read: meter.read, written: meter.written };
      const res = await client.ok<{ done: boolean }>("POST", `/runs/${run.id}/finish`, {
        cursor: "d",
      });
      expect(res.done).toBe(true);
      return { read: meter.read - before.read, written: meter.written - before.written };
    };
    const last = await lastStep();
    // One read of the 1,200 rows (with their links), not five. 400 days are written.
    expect(last.read).toBeGreaterThanOrEqual(linkDays);
    expect(last.read).toBeLessThan(3 * linkDays);
    expect(last.written).toBeGreaterThanOrEqual(400);
    const total = await sums(primaryId);
    expect(total).toMatchObject({ days: 1200, totals: 1200, domain: 1200 });
    expect(
      await one("SELECT COUNT(*) AS n FROM daily_domain_stats WHERE domain_id = ?", primaryId),
    ).toEqual({ n: 400 });

    // A day that lost its imported clicks becomes 0 (and its row goes, when it holds no other
    // number), a day with other numbers gets them, and a day with live clicks keeps its row.
    const day0 = dayOf(Date.UTC(2020, 0, 1));
    await env.DB.batch([
      env.DB.prepare("DELETE FROM daily_link_stats WHERE domain_id = ?1 AND day IN (?2, ?3)").bind(
        primaryId,
        day0,
        day0 + 1,
      ),
      env.DB.prepare(
        "UPDATE daily_link_stats SET imported = 5 WHERE domain_id = ?1 AND day = ?2",
      ).bind(primaryId, day0 + 2),
      env.DB.prepare(
        "UPDATE daily_domain_stats SET clicks = 9 WHERE domain_id = ?1 AND day = ?2",
      ).bind(primaryId, day0 + 1),
      env.DB.prepare("UPDATE import_runs SET status = 'running' WHERE id = ?").bind(run.id),
    ]);
    const again = await lastStep();
    expect(again.read).toBeLessThan(3 * linkDays);
    expect(
      await rows(
        "SELECT day - ?2 AS d, clicks, imported FROM daily_domain_stats WHERE domain_id = ?1 AND day <= ?2 + 3 ORDER BY day",
        primaryId,
        day0,
      ),
    ).toEqual([
      { d: 1, clicks: 9, imported: 0 },
      { d: 2, clicks: 0, imported: 15 },
      { d: 3, clicks: 0, imported: 3 },
    ]);
    expect((await sums(primaryId)).domain).toBe((await sums(primaryId)).days);
  });

  it("reads a request body only up to its size limit", async () => {
    const client = new Client(owner.cookie, primaryId);
    const run = (
      (await (await client.call("POST", "/runs", minimalStart("a".repeat(64)))).json()) as {
        run: RunView;
      }
    ).run;
    // A body that never ends: 64 KB pieces, as long as someone reads.
    const post = async (headers: Record<string, string>) => {
      let pulled = 0;
      const piece = new TextEncoder().encode(" ".repeat(64 * 1024));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += piece.byteLength;
          if (pulled > 64 * 1024 * 1024) controller.close();
          else controller.enqueue(piece);
        },
      });
      const res = await handleRequest(
        new Request(
          `https://${PRIMARY}/admin/api/domains/${primaryId}/import/runs/${run.id}/finish`,
          {
            method: "POST",
            headers: {
              Origin: `https://${PRIMARY}`,
              Cookie: owner.cookie,
              "Content-Type": "application/json",
              ...headers,
            },
            body,
            duplex: "half",
          } as RequestInit,
        ),
        env as AppEnv,
        createExecutionContext(),
      );
      return { res, pulled };
    };
    // No Content-Length: the read stops soon after the limit.
    const streamed = await post({});
    expect(streamed.res.status).toBe(413);
    expect(await streamed.res.json()).toMatchObject({ error: { code: "too_large" } });
    expect(streamed.pulled).toBeLessThan(4 * 1024 * 1024);
    // A Content-Length over the limit: the body is not read.
    const declared = await post({ "Content-Length": "50000000" });
    expect(declared.res.status).toBe(413);
    expect(declared.pulled).toBeLessThanOrEqual(2 * 64 * 1024);
    // A normal body still works.
    expect((await client.call("POST", `/runs/${run.id}/finish`, { cursor: "x" })).status).toBe(400);
  });

  it("keeps the build rules: worker-src 'self' in the admin CSP, the daily job's rows", () => {
    expect(ADMIN_CSP).toContain("worker-src 'self'");
    expect(ADMIN_CSP).not.toMatch(/worker-src[^;]*blob:/);
    expect(CRON_ROWS_PER_CLICK).toBe(ROLLUP_ESTIMATE_PER_CLICK);
  });

  it("removes the import runs with a domain that has no links", async () => {
    const otherId = await seedDomain({ hostname: "b.example.net" });
    const client = new Client(owner.cookie, otherId);
    expect((await client.call("POST", "/runs", minimalStart("1".repeat(64)))).status).toBe(201);
    const res = await api(`/domains/${otherId}`, {
      method: "DELETE",
      cookie: owner.cookie,
      body: { confirm: "b.example.net" },
    });
    expect(res.status).toBe(204);
    expect(await rows("SELECT * FROM import_runs WHERE domain_id = ?", otherId)).toEqual([]);
  });
});

/**
 * A D1 binding that adds up `meta.rows_written` of the import batches (the batches that
 * start with the gate).
 */
function writeMeter(db: D1Database) {
  const sqlOf = new WeakMap<object, string>();
  const real = new WeakMap<object, D1PreparedStatement>();
  const meter = { db, written: 0, batches: 0, read: 0 };
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, s);
    sqlOf.set(proxy, sql);
    return proxy;
  };
  meter.db = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements.map((s) => real.get(s) ?? s));
          for (const r of results) meter.read += r.meta.rows_read ?? 0;
          const firstSql = sqlOf.get(statements[0] as object) ?? "";
          if (/INSERT INTO write_usage \(day, clicks_stopped\)/.test(firstSql)) {
            meter.batches += 1;
            for (const r of results) meter.written += r.meta.rows_written ?? 0;
          }
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return meter;
}

/** A YOURLS run row for `startRun()`, as the command line starts one. */
function newRunOf(domainId: number, fingerprintHex: string): Omit<NewRun, "now"> {
  return {
    domainId,
    kind: "yourls",
    source: "cli",
    fingerprint: fingerprintHex,
    settingsJson: JSON.stringify({ ...settings(), maxRowsPerDay: 0 }),
    reportJson: null,
    linksTotal: 100,
    totalsTotal: 0,
    createdBy: null,
    nextId: null,
    convert: 36,
  };
}

/** A start body with a fixed fingerprint and an empty report. */
/** The start of a CSV or Bitly run with no links (Phase 5, Task 5). */
function linksStart(kind: "csv" | "bitly", fingerprintHex: string) {
  return {
    kind,
    fingerprint: fingerprintHex,
    settings:
      kind === "csv"
        ? { timeZone: "UTC", clicks: "import", addTags: false, choices: {} }
        : { host: null, dates: "mdy", deleted: "tombstone", clicks: "import", choices: {} },
    report: {
      counts: Object.fromEntries(
        [
          "rows",
          "links",
          "create",
          "rename",
          "match",
          "keep",
          "skip",
          "tombstones",
          "send",
          "tags",
          "offsetChanges",
        ].map((k) => [k, 0]),
      ),
      writes: { rows: 0 },
      safety: { days: 0 },
    },
    linksTotal: 0,
    totalsTotal: 0,
  };
}

function minimalStart(fingerprintHex: string, extra: Record<string, unknown> = {}) {
  return {
    kind: "yourls",
    fingerprint: fingerprintHex,
    settings: { ...settings(), maxRowsPerDay: 0 },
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
      sequential: { nextId: null, reservedWithoutLink: null },
    },
    linksTotal: 100,
    totalsTotal: 1000,
    ...extra,
  };
}
