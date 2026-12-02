import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayStart } from "../../shared/day";
import { ADMIN_RESERVE_ROWS, attemptRowsPerDay } from "../../src/budget";
import { type ChecksRuntime, runChecks } from "../../src/cron/checks";
import { healthListStatement } from "../../src/db/links";
import type { AppEnv } from "../../src/env";
import { HEALTH_USER_AGENT, outboundRuntime } from "../../src/outbound/fetch";
import { WORKERS_CLIENT_IP } from "../../src/webhooks/deliver";
import { writeUsage } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import {
  type FakeAnswer,
  fakeServices,
  noRequests,
  type OutboundCall,
  redirectTo,
  trackedBody,
} from "./helpers/fake-services";
import { api, memberSession, setupOwner } from "./helpers/request";

/**
 * Link health (docs/plan-phase-4.md, section 3, "Link health", Task 8): the check of one
 * destination, the health step of the checks run, "Check on the next run", and the filter.
 * Every request goes to a fake: no test sends a request to the network.
 */

const T = 20_423;
const AT = dayStart(T) + (6 * 60 + 47) * 60_000;
const HOST = "links.example.com";

let domainId: number;

interface HealthRow {
  id: number;
  destination: string;
  health_status: string | null;
  health_code: number | null;
  health_hops: number | null;
  health_reason: string | null;
  health_fails: number;
  health_checked_at: number | null;
}

async function health(id: number): Promise<HealthRow> {
  return (await env.DB.prepare(
    `SELECT id, destination, health_status, health_code, health_hops, health_reason,
       health_fails, health_checked_at FROM links WHERE id = ?`,
  )
    .bind(id)
    .first<HealthRow>()) as HealthRow;
}

/** A runtime with a clock that the test can move, and a fake for the requests. */
function runtime(
  reply: (call: OutboundCall, index: number) => FakeAnswer | Promise<FakeAnswer>,
  o: Partial<ChecksRuntime> = {},
) {
  const fake = fakeServices(reply);
  const rt: ChecksRuntime & { time: number } = {
    time: AT,
    clock: (): number => rt.time,
    outbound: fake.runtime,
    ...o,
  };
  return { rt, calls: fake.calls };
}

/** Answers by URL: a map of URL to answer, and 200 for any other URL. */
function byUrl(map: Record<string, () => FakeAnswer>) {
  return (call: OutboundCall): FakeAnswer => map[call.url]?.() ?? new Response("ok");
}

async function run(
  reply: (call: OutboundCall, index: number) => FakeAnswer | Promise<FakeAnswer>,
  vars: Record<string, unknown> = {},
  o: Partial<ChecksRuntime> = {},
) {
  const { rt, calls } = runtime(reply, o);
  const result = await runChecks({ ...env, ...vars } as AppEnv, rt);
  return { result, calls, rt };
}

beforeEach(async () => {
  await resetDb();
  domainId = await seedDomain({ hostname: HOST, is_primary: 1 });
  // No route may send a request to a destination.
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a link held for a person (Phase 6, Q182)", () => {
  it("sends no request to a link that an app made, also when it is the oldest, until a person clears it", async () => {
    const held = await seedLink(domainId, "held", "https://held.example.org/secret");
    await env.DB.prepare("UPDATE links SET app_hold = 1, created_at = 1 WHERE id = ?")
      .bind(held)
      .run();
    const free = await seedLink(domainId, "free", "https://free.example.org/");
    const first = await run(() => new Response("ok"));
    expect(first.calls.map((c) => c.url)).toEqual(["https://free.example.org/"]);
    expect((await health(held)).health_checked_at).toBeNull();
    expect((await health(free)).health_status).toBe("ok");
    // A person clears the hold ("Check on the next run" or a save): the next run checks it.
    await env.DB.prepare("UPDATE links SET app_hold = NULL WHERE id = ?").bind(held).run();
    const second = await run(() => new Response("ok"));
    expect(second.calls.map((c) => c.url)).toContain("https://held.example.org/secret");
  });
});

describe("the check of one destination", () => {
  it("stores ok and the status of a 2xx answer, with no redirect", async () => {
    const id = await seedLink(domainId, "ok", "https://dest.example.org/page");
    const { result, calls } = await run(() => new Response("hello"));
    expect(result.steps.health).toBe("ok");
    expect(calls.map((c) => c.url)).toEqual(["https://dest.example.org/page"]);
    expect(await health(id)).toMatchObject({
      health_status: "ok",
      health_code: 200,
      health_hops: 0,
      health_reason: null,
      health_fails: 0,
      health_checked_at: AT,
    });
    expect(result.counts).toMatchObject({ requests: 1, health_requests: 1, links_checked: 1 });
  });

  it("follows a chain of 2 hops and counts them, with a relative Location", async () => {
    const id = await seedLink(domainId, "chain", "https://a.example.org/start");
    const { calls } = await run(
      byUrl({
        "https://a.example.org/start": () => redirectTo("https://b.example.org/next", 301),
        "https://b.example.org/next": () => redirectTo("/final?x=1", 302),
        "https://b.example.org/final?x=1": () => new Response("done", { status: 200 }),
      }),
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://a.example.org/start",
      "https://b.example.org/next",
      "https://b.example.org/final?x=1",
    ]);
    expect(await health(id)).toMatchObject({
      health_status: "ok",
      health_code: 200,
      health_hops: 2,
      health_reason: null,
    });
  });

  it("stops after 5 hops: a sixth redirect is a failed check", async () => {
    const id = await seedLink(domainId, "loop", "https://loop.example.org/0");
    const { calls } = await run((call) => {
      const n = Number(call.url.split("/").pop());
      return redirectTo(`https://loop.example.org/${n + 1}`, 302);
    });
    expect(calls).toHaveLength(6);
    expect(await health(id)).toMatchObject({
      health_status: "failing",
      health_code: null,
      health_hops: 5,
      health_reason: "redirects",
      health_fails: 1,
    });
  });

  it("never requests a hop to an IP address, localhost, another port, the install's host, or ftp:", async () => {
    const cases: [string, string][] = [
      ["https://127.0.0.1/admin", "not_public"],
      ["http://[::1]/", "not_public"],
      ["http://0x7f.1/", "not_public"],
      ["http://localhost/", "not_public"],
      ["https://router.local/", "not_public"],
      ["https://dest.example.org:8443/", "port"],
      [`https://${HOST}/other-slug`, "own_host"],
      ["https://Links.Example.com./x", "not_public"],
      ["ftp://files.example.org/x", "scheme"],
      ["https://user:pass@dest.example.org/", "user_info"],
    ];
    const ids: number[] = [];
    const map: Record<string, () => FakeAnswer> = {};
    for (const [i, [target]] of cases.entries()) {
      ids.push(await seedLink(domainId, `hop${i}`, `https://start${i}.example.org/`));
      map[`https://start${i}.example.org/`] = () => redirectTo(target, 302);
    }
    const { calls } = await run(byUrl(map));
    // Only the first request of each link: no hop was requested.
    expect(calls.map((c) => c.url).sort()).toEqual(
      cases.map((_, i) => `https://start${i}.example.org/`).sort(),
    );
    for (const [i, [, reason]] of cases.entries()) {
      expect(await health(ids[i] as number), cases[i]?.[0]).toMatchObject({
        health_status: "unknown",
        health_reason: reason,
        health_hops: 0,
        health_fails: 0,
      });
    }
  });

  it("does not request a destination that breaks the URL rules", async () => {
    const own = await seedLink(domainId, "own", `https://${HOST}/other`);
    const ip = await seedLink(domainId, "ip", "http://10.0.0.1/");
    const port = await seedLink(domainId, "port", "https://dest.example.org:8080/");
    const { calls } = await run(() => new Response("ok"));
    expect(calls).toEqual([]);
    expect(await health(own)).toMatchObject({
      health_status: "unknown",
      health_reason: "own_host",
    });
    expect(await health(ip)).toMatchObject({
      health_status: "unknown",
      health_reason: "not_public",
    });
    expect(await health(port)).toMatchObject({ health_status: "unknown", health_reason: "port" });
  });

  it("makes a link failing after one failed check and broken after two in a row; ok resets it", async () => {
    const id = await seedLink(domainId, "gone", "https://gone.example.org/");
    const other = await seedLink(domainId, "back", "https://back.example.org/");
    const answers: Record<string, number[]> = {
      "https://gone.example.org/": [404, 404, 200],
      "https://back.example.org/": [404, 200, 200],
    };
    const day = (n: number) => ({ clock: () => AT + n * 86_400_000 });
    const reply = (call: OutboundCall) =>
      new Response(null, { status: answers[call.url]?.shift() ?? 200 });
    const first = await run(reply, {}, day(0));
    expect(first.result.counts.links_broken).toBe(0);
    expect(await health(id)).toMatchObject({
      health_status: "failing",
      health_fails: 1,
      health_code: 404,
    });
    expect(await health(other)).toMatchObject({ health_status: "failing", health_fails: 1 });
    const second = await run(reply, {}, day(1));
    expect(await health(id)).toMatchObject({
      health_status: "broken",
      health_fails: 2,
      health_code: 404,
    });
    // 404 then 200 is ok again.
    expect(await health(other)).toMatchObject({
      health_status: "ok",
      health_fails: 0,
      health_code: 200,
    });
    expect(second.result.counts.links_broken).toBe(1);
    await run(reply, {}, day(2));
    expect(await health(id)).toMatchObject({
      health_status: "ok",
      health_fails: 0,
      health_code: 200,
    });
  });

  it("counts 401, 403, 405, and 429 as unknown, and 410 and 5xx as failed", async () => {
    const statuses = [401, 403, 405, 429, 451, 300, 304, 410, 500, 503];
    const ids: number[] = [];
    for (const s of statuses)
      ids.push(await seedLink(domainId, `s${s}`, `https://s${s}.example.org/`));
    await run((call) => {
      const s = Number(/s(\d+)\./.exec(call.url)?.[1]);
      return new Response(null, { status: s });
    });
    for (const [i, s] of statuses.entries()) {
      const want = [410, 500, 503].includes(s) ? "failing" : "unknown";
      expect(await health(ids[i] as number), String(s)).toMatchObject({
        health_status: want,
        health_code: s,
      });
    }
  });

  it("counts a time limit and no answer as failed, with the reason", async () => {
    const slow = await seedLink(domainId, "slow", "https://slow.example.org/");
    const down = await seedLink(domainId, "down", "https://down.example.org/");
    await run(
      byUrl({
        "https://slow.example.org/": () => "timeout",
        "https://down.example.org/": () => "network",
      }),
    );
    expect(await health(slow)).toMatchObject({
      health_status: "failing",
      health_reason: "timeout",
      health_code: null,
    });
    expect(await health(down)).toMatchObject({
      health_status: "failing",
      health_reason: "network",
    });
  });

  it("sends the destination without UTM values, with fixed headers and no cookie, and never sends a Set-Cookie on", async () => {
    const id = await seedLink(domainId, "utm", "https://shop.example.org/item?ref=a", {
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "spring",
    });
    const { calls } = await run(
      byUrl({
        "https://shop.example.org/item?ref=a": () =>
          redirectTo("https://shop.example.org/login", 302, { "Set-Cookie": "session=abc123" }),
      }),
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://shop.example.org/item?ref=a",
      "https://shop.example.org/login",
    ]);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.hasBody).toBe(false);
      expect(call.redirect).toBe("manual");
      expect(call.headers).toEqual({
        "user-agent": HEALTH_USER_AGENT,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "x-real-ip": WORKERS_CLIENT_IP,
      });
      expect(call.url).not.toMatch(/utm_/);
    }
    expect((await health(id)).health_hops).toBe(1);
  });

  it("never reads the body, and stores nothing of an answer but the status, the hops, and a code", async () => {
    const body = trackedBody("BODY-SECRET-TEXT");
    const id = await seedLink(domainId, "secret", "https://a.example.org/start");
    await run(
      byUrl({
        "https://a.example.org/start": () =>
          redirectTo("https://b.example.org/next?token=LOCATION-SECRET-123", 302, {
            "Set-Cookie": "c=COOKIE-SECRET",
          }),
        "https://b.example.org/next?token=LOCATION-SECRET-123": () =>
          new Response(body.stream, { status: 200, headers: { "X-Note": "HEADER-SECRET" } }),
      }),
    );
    expect(body.state.pulled).toBe(false);
    expect(body.state.cancelled).toBe(true);
    const row = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(id).first();
    const settings = await env.DB.prepare("SELECT * FROM settings").all();
    const text = JSON.stringify({ row, settings: settings.results });
    for (const secret of [
      "BODY-SECRET",
      "LOCATION-SECRET",
      "COOKIE-SECRET",
      "HEADER-SECRET",
      "b.example.org",
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(row).toMatchObject({ health_status: "ok", health_code: 200, health_hops: 1 });
  });
});

describe("the health step of the checks run", () => {
  it("checks never checked links first, then failing ones, then the oldest", async () => {
    const old = await seedLink(domainId, "old", "https://old.example.org/");
    const newer = await seedLink(domainId, "newer", "https://newer.example.org/");
    const failing = await seedLink(domainId, "failing", "https://failing.example.org/");
    const never = await seedLink(domainId, "never", "https://never.example.org/");
    const queued = await seedLink(domainId, "queued", "https://queued.example.org/");
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE links SET health_status = 'ok', health_checked_at = ? WHERE id = ?",
      ).bind(AT - 10 * 86_400_000, old),
      env.DB.prepare(
        "UPDATE links SET health_status = 'ok', health_checked_at = ? WHERE id = ?",
      ).bind(AT - 2 * 86_400_000, newer),
      env.DB.prepare(
        "UPDATE links SET health_status = 'failing', health_fails = 1, health_checked_at = ? WHERE id = ?",
      ).bind(AT - 86_400_000, failing),
      // Queued by "Check on the next run": the status stays, the time is NULL.
      env.DB.prepare(
        "UPDATE links SET health_status = 'broken', health_fails = 2, health_checked_at = NULL WHERE id = ?",
      ).bind(queued),
    ]);
    const list = await healthListStatement(env.DB, AT, 10).all<{ id: number }>();
    expect(list.results.map((r) => r.id)).toEqual([never, queued, failing, old, newer]);
    // A share of 3 requests checks the first three.
    const { calls } = await run(
      () => new Response("ok"),
      {},
      {
        limits: { health: { full: 3, min: 1, step: 1 }, page: 3 },
      },
    );
    expect(calls.map((c) => c.url)).toEqual([
      "https://never.example.org/",
      "https://queued.example.org/",
      "https://failing.example.org/",
    ]);
    expect((await health(old)).health_checked_at).toBe(AT - 10 * 86_400_000);
  });

  it("checks links with the same destination one time, and gives each the result", async () => {
    const one = await seedLink(domainId, "one", "https://same.example.org/");
    const two = await seedLink(domainId, "two", "https://same.example.org/");
    const { calls, result } = await run(() => new Response(null, { status: 404 }));
    expect(calls).toHaveLength(1);
    expect(await health(one)).toMatchObject({ health_status: "failing", health_code: 404 });
    expect(await health(two)).toMatchObject({ health_status: "failing", health_code: 404 });
    expect(result.counts.links_checked).toBe(2);
  });

  it("does not check a deleted or an expired link", async () => {
    await seedLink(domainId, "deleted", "https://deleted.example.org/", { deleted_at: AT - 1 });
    await seedLink(domainId, "expired", "https://expired.example.org/", { expires_at: AT - 1 });
    const later = await seedLink(domainId, "later", "https://later.example.org/", {
      expires_at: AT + 60_000,
    });
    const { calls } = await run(() => new Response("ok"));
    expect(calls.map((c) => c.url)).toEqual(["https://later.example.org/"]);
    expect((await health(later)).health_status).toBe("ok");
  });

  it("stops at its share of 20 requests and leaves the link in the middle unchanged", async () => {
    const simple: number[] = [];
    for (let i = 0; i < 19; i++)
      simple.push(await seedLink(domainId, `p${i}`, `https://p${i}.example.org/`));
    // A link that was checked before, with a chain of redirects: it is 20th in the order.
    const chain = await seedLink(domainId, "chain", "https://chain.example.org/0");
    await env.DB.prepare(
      "UPDATE links SET health_status = 'failing', health_fails = 1, health_code = 500, health_checked_at = ? WHERE id = ?",
    )
      .bind(AT - 86_400_000, chain)
      .run();
    const before = await health(chain);
    const { calls, result } = await run((call) =>
      call.url.startsWith("https://chain.example.org/")
        ? redirectTo(`https://chain.example.org/${Number(call.url.split("/").pop()) + 1}`)
        : new Response("ok"),
    );
    expect(calls).toHaveLength(20);
    expect(result.counts.health_requests).toBe(20);
    expect(result.steps.health).toBe("ok");
    expect(await health(chain)).toEqual(before);
    for (const id of simple) expect((await health(id)).health_status).toBe("ok");
    expect(result.counts.links_checked).toBe(19);
  });

  it("writes each chunk of 10 links before the next starts: a run that is ended in the third chunk keeps the first two", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 30; i++)
      ids.push(await seedLink(domainId, `c${i}`, `https://c${i}.example.org/`));
    const third = new Set(ids.slice(20).map((_, i) => `https://c${i + 20}.example.org/`));
    const { rt, calls } = runtime((call) => (third.has(call.url) ? "never" : new Response("ok")), {
      limits: { health: { full: 40, min: 4, step: 10 }, page: 40 },
    });
    // The run is never awaited: the third chunk never answers, as when Cloudflare ends it.
    void runChecks(env as AppEnv, rt);
    for (let i = 0; i < 400 && calls.length <= 20; i++) await new Promise((r) => setTimeout(r, 5));
    expect(calls.length).toBeGreaterThan(20);
    for (const [i, id] of ids.entries()) {
      expect((await health(id)).health_status, `link ${i}`).toBe(i < 20 ? "ok" : null);
    }
  });

  it("gives no result to a link whose destination changed during its check", async () => {
    const id = await seedLink(domainId, "moving", "https://old-dest.example.org/");
    const { result } = await run(async () => {
      // The destination changes while the request is on its way (the change clears the columns).
      await env.DB.prepare(
        `UPDATE links SET destination = 'https://new-dest.example.org/', health_status = NULL,
           health_fails = 0, health_checked_at = NULL WHERE id = ?`,
      )
        .bind(id)
        .run();
      return new Response(null, { status: 404 });
    });
    expect(result.counts.links_checked).toBe(0);
    expect(await health(id)).toMatchObject({
      destination: "https://new-dest.example.org/",
      health_status: null,
      health_code: null,
      health_checked_at: null,
    });
  });

  it("clears the health columns when the destination changes", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    const id = await seedLink(primary, "change", "https://before.example.org/");
    await env.DB.prepare(
      `UPDATE links SET health_status = 'broken', health_code = 404, health_hops = 1,
         health_reason = NULL, health_fails = 2, health_checked_at = ? WHERE id = ?`,
    )
      .bind(AT, id)
      .run();
    const title = await api(`/domains/${primary}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { title: "Same destination" },
    });
    expect(title.status).toBe(200);
    expect((await health(id)).health_status).toBe("broken");
    const res = await api(`/domains/${primary}/links/${id}`, {
      method: "PATCH",
      cookie: owner.cookie,
      body: { destination: "https://after.example.org/" },
    });
    expect(res.status).toBe(200);
    const view = ((await res.json()) as { link: { health: unknown } }).link.health;
    expect(view).toEqual({ status: null, code: null, hops: null, reason: null, checked_at: null });
    expect(await health(id)).toMatchObject({
      health_status: null,
      health_code: null,
      health_hops: null,
      health_reason: null,
      health_fails: 0,
      health_checked_at: null,
    });
  });

  it("makes no request and has the code off with LINK_HEALTH=off", async () => {
    await seedLink(domainId, "x", "https://x.example.org/");
    for (const value of ["off", "OFF", " off "]) {
      const { calls, result } = await run(() => new Response("ok"), { LINK_HEALTH: value });
      expect(calls).toEqual([]);
      expect(result.steps.health).toBe("off");
    }
  });

  it("stops at the write budget and writes no row over it", async () => {
    for (let i = 0; i < 20; i++) await seedLink(domainId, `b${i}`, `https://b${i}.example.org/`);
    const budget = 6_000;
    // One click of room is used, and the rows of the day leave about 12 rows for the run. The
    // password checks of the day used their share (review S1), so the job keeps no room for them.
    await env.DB.prepare(
      "INSERT INTO write_usage (day, click_rows, api_rows, attempt_rows) VALUES (?, 1, ?, ?)",
    )
      .bind(T, budget - ADMIN_RESERVE_ROWS - 1 - 12, attemptRowsPerDay({ d1WriteBudget: budget }))
      .run();
    const { result } = await run(() => new Response(null, { status: 404 }), {
      D1_WRITE_BUDGET: String(budget),
      MAX_CLICKS_PER_DAY: "1",
    });
    expect(result.steps.health).toBe("budget");
    expect(result.counts.links_checked).toBeGreaterThan(0);
    expect(result.counts.links_checked).toBeLessThan(20);
    const usage = await writeUsage(T);
    const used = (usage?.click_rows ?? 0) + (usage?.cron_rows ?? 0) + (usage?.import_rows ?? 0);
    const api_rows = budget - ADMIN_RESERVE_ROWS - 1 - 12;
    // The status rows of the start and the end are not in the budget check (a few rows).
    expect(used + api_rows).toBeLessThanOrEqual(budget - ADMIN_RESERVE_ROWS + 4);
    // Its rows are counted in cron_rows: at least the rows written.
    expect(usage?.cron_rows ?? 0).toBeGreaterThanOrEqual(result.written);
  });

  it("starts no new chunk after 10 minutes with the Paid plan values", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 6; i++)
      ids.push(await seedLink(domainId, `w${i}`, `https://w${i}.example.org/`));
    const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
    const { rt, calls } = runtime(() => new Response("ok"), { limits: { chunk: 2 } });
    // The first request moves the clock of the run 10 minutes and 1 ms.
    let first = true;
    const outbound = rt.outbound;
    rt.outbound = {
      fetch: (url, init) => {
        if (first) rt.time += 10 * 60_000 + 1;
        first = false;
        return outbound.fetch(url, init);
      },
    };
    const result = await runChecks({ ...env, ...PAID } as AppEnv, rt);
    expect(result.steps.health).toBe("late");
    expect(calls).toHaveLength(2);
    const checked = [];
    for (const id of ids) checked.push((await health(id)).health_status);
    expect(checked).toEqual(["ok", "ok", null, null, null, null]);
  });

  it("reads the links again, page by page, with the Paid plan values", async () => {
    for (let i = 0; i < 7; i++) await seedLink(domainId, `g${i}`, `https://g${i}.example.org/`);
    const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
    const { calls, result } = await run(() => new Response("ok"), PAID, {
      limits: { page: 3, chunk: 2 },
    });
    expect(new Set(calls.map((c) => c.url)).size).toBe(7);
    expect(calls).toHaveLength(7);
    expect(result.steps.health).toBe("ok");
    // Start, 3 + 3 + 1 links in chunks of 2 (2 + 2 + 1 calls), 2 page reads, a last read, end.
    expect(result.calls).toBeLessThanOrEqual(1 + 5 + 3 + 1);
  });

  it("ends the step with limit when the invocation has no request left, and keeps the old results", async () => {
    const a = await seedLink(domainId, "la", "https://la.example.org/");
    const b = await seedLink(domainId, "lb", "https://lb.example.org/");
    const { result } = await run(
      byUrl({ "https://lb.example.org/": () => "limit" }),
      {},
      {
        limits: { chunk: 1 },
      },
    );
    expect(result.steps.health).toBe("limit");
    expect((await health(a)).health_status).toBe("ok");
    expect((await health(b)).health_status).toBeNull();
  });

  it("counts the rows of the run in cron_rows, at least the rows that it wrote", async () => {
    for (let i = 0; i < 12; i++) await seedLink(domainId, `r${i}`, `https://r${i}.example.org/`);
    const { result } = await run(() => new Response(null, { status: 404 }));
    const usage = await writeUsage(T);
    expect(result.written).toBeGreaterThan(12);
    expect(usage?.cron_rows ?? 0).toBeGreaterThanOrEqual(result.written);
    expect(usage?.cron_rows ?? 0).toBeLessThanOrEqual(result.written + 2);
  });
});

describe("Check on the next run, and the health filter", () => {
  it("queues the link with one written row and no request; 409 with LINK_HEALTH=off; editors only", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    const other = await seedDomain({ hostname: "other.example.net" });
    const id = await seedLink(primary, "queue", "https://q.example.org/");
    const foreign = await seedLink(other, "foreign", "https://f.example.org/");
    await env.DB.prepare(
      "UPDATE links SET health_status = 'ok', health_code = 200, health_checked_at = ? WHERE id IN (?, ?)",
    )
      .bind(AT, id, foreign)
      .run();
    const Q = { destination: "https://q.example.org/" };
    const res = await api(`/domains/${primary}/links/${id}/check`, {
      cookie: owner.cookie,
      body: Q,
    });
    expect(res.status).toBe(200);
    // No Safe Browsing key in the tests: only link health is queued.
    expect(await res.json()).toEqual({ queued: true, health: true, safety: false });
    // The time is cleared, the stored result stays.
    expect(await health(id)).toMatchObject({
      health_status: "ok",
      health_code: 200,
      health_checked_at: null,
    });
    // A link of another domain, an unknown link, and a body with a field.
    expect(
      (
        await api(`/domains/${primary}/links/${foreign}/check`, {
          cookie: owner.cookie,
          body: { destination: "https://f.example.org/" },
        })
      ).status,
    ).toBe(404);
    expect((await health(foreign)).health_checked_at).toBe(AT);
    expect(
      (await api(`/domains/${primary}/links/999999/check`, { cookie: owner.cookie, body: Q }))
        .status,
    ).toBe(404);
    expect(
      (
        await api(`/domains/${primary}/links/${id}/check`, {
          cookie: owner.cookie,
          body: { ...Q, now: true },
        })
      ).status,
    ).toBe(400);
    // No destination: the page must say what it showed.
    for (const body of [{}, { destination: "" }, { destination: 7 }]) {
      expect(
        (await api(`/domains/${primary}/links/${id}/check`, { cookie: owner.cookie, body })).status,
      ).toBe(400);
    }
    // LINK_HEALTH=off.
    const off = await api(`/domains/${primary}/links/${id}/check`, {
      cookie: owner.cookie,
      body: Q,
      env: { LINK_HEALTH: "off" } as Partial<AppEnv>,
    });
    expect(off.status).toBe(409);
    expect(((await off.json()) as { error: { code: string } }).error?.code ?? "").toBe(
      "health_off",
    );
    // A viewer gets 403, an editor 200.
    const viewer = await memberSession("viewer@example.com", { [primary]: "viewer" });
    expect(
      (await api(`/domains/${primary}/links/${id}/check`, { cookie: viewer.cookie, body: Q }))
        .status,
    ).toBe(403);
    const editor = await memberSession("editor@example.com", { [primary]: "editor" });
    expect(
      (await api(`/domains/${primary}/links/${id}/check`, { cookie: editor.cookie, body: Q }))
        .status,
    ).toBe(200);
  });

  it("filters the admin list by health, and counts the broken links", async () => {
    const owner = await setupOwner();
    const primary = (await env.DB.prepare("SELECT id FROM domains WHERE hostname = ?")
      .bind(HOST)
      .first<number>("id")) as number;
    const ids: Record<string, number> = {};
    for (const s of ["ok", "failing", "broken", "unknown", "never", "gone"]) {
      ids[s] = await seedLink(primary, s, `https://${s}.example.org/`);
    }
    await env.DB.batch(
      (["ok", "failing", "broken", "unknown"] as const).map((s) =>
        env.DB.prepare(
          "UPDATE links SET health_status = ?, health_checked_at = ? WHERE id = ?",
        ).bind(s, AT, ids[s] as number),
      ),
    );
    // A deleted broken link is not counted.
    await env.DB.prepare("UPDATE links SET health_status = 'broken', deleted_at = ? WHERE id = ?")
      .bind(AT, ids.gone as number)
      .run();
    const list = async (q: string) => {
      const res = await api(`/domains/${primary}/links${q}`, { cookie: owner.cookie });
      expect(res.status, q).toBe(200);
      return (await res.json()) as {
        links: { slug: string; health: { status: string | null } }[];
        broken: number;
      };
    };
    const all = await list("");
    expect(all.broken).toBe(1);
    expect(all.links.find((l) => l.slug === "broken")?.health.status).toBe("broken");
    for (const s of ["ok", "failing", "broken", "unknown"]) {
      expect(
        (await list(`?health=${s}`)).links.map((l) => l.slug),
        s,
      ).toEqual([s]);
    }
    expect((await list("?health=unchecked")).links.map((l) => l.slug)).toEqual(["never"]);
    const bad = await api(`/domains/${primary}/links?health=dead`, { cookie: owner.cookie });
    expect(bad.status).toBe(400);
  });
});
