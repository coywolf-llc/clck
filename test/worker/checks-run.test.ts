import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECKS_CRON, MAIN_CRON } from "../../shared/crons.mjs";
import { dayStart } from "../../shared/day";
import {
  CHECKS_HEALTH_MIN,
  CHECKS_HEALTH_REQUESTS_FREE,
  CHECKS_HEALTH_REQUESTS_PAID,
  CHECKS_SAFETY_HASHES_FREE,
  CHECKS_SAFETY_MIN,
  checksLimits,
  nextShare,
} from "../../src/budget";
import { type ChecksRuntime, runChecks } from "../../src/cron/checks";
import type { ChecksStatus } from "../../src/cron/status";
import type { AppEnv } from "../../src/env";
import worker from "../../src/index";
import { outboundRuntime } from "../../src/outbound/fetch";
import { answerFor, prefixesOf } from "../fixtures/safe-browsing";
import { writeUsage } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { fakeServices, noRequests } from "./helpers/fake-services";
import { api, setupOwner } from "./helpers/request";

/**
 * The checks run (docs/plan-phase-4.md, section 3, "The checks run", Task 7): the second Cron
 * Trigger, its status, its shares, and the warnings of the admin.
 */

/** Today in these tests: 2025-12-01. The checks run starts at 06:47 UTC. */
const T = 20_423;
const AT = dayStart(T) + (6 * 60 + 47) * 60_000;

/** A runtime with a fixed clock and no requests. */
function runtime(o: Partial<ChecksRuntime> = {}, start = AT): ChecksRuntime & { time: number } {
  const rt: ChecksRuntime & { time: number } = {
    time: start,
    clock: (): number => rt.time,
    outbound: noRequests(),
    ...o,
  };
  return rt;
}

async function checksStatus(): Promise<ChecksStatus | null> {
  const row = await env.DB.prepare(
    "SELECT value FROM settings WHERE domain_id = 0 AND key = 'checks_status'",
  ).first<{ value: string }>();
  return row ? (JSON.parse(row.value) as ChecksStatus) : null;
}

async function setChecksStatus(value: unknown): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO settings (domain_id, key, value) VALUES (0, 'checks_status', ?)
     ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
  )
    .bind(JSON.stringify(value))
    .run();
}

/** Every row of the tables that a run can write. */
async function written() {
  return {
    settings: (await env.DB.prepare("SELECT * FROM settings ORDER BY domain_id, key").all())
      .results,
    usage: (await env.DB.prepare("SELECT * FROM write_usage ORDER BY day").all()).results,
  };
}

/** A D1 binding that throws for a batch whose SQL matches, before it runs. */
function failingDb(match: (sql: string[]) => boolean): D1Database {
  const real = env.DB;
  const sqlOf = new WeakMap<object, string>();
  const unwrap = new WeakMap<object, D1PreparedStatement>();
  const track = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const bind = s.bind.bind(s);
    const proxy = new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => track(bind(...args), sql);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    sqlOf.set(proxy, sql);
    unwrap.set(proxy, s);
    return proxy;
  };
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => track(target.prepare(sql), sql);
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (match(statements.map((s) => sqlOf.get(s) ?? ""))) throw new Error("D1 is down");
          return target.batch(statements.map((s) => unwrap.get(s) ?? s));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Runs a Cron Trigger through the `scheduled` handler. */
async function scheduled(cron: string, time = AT, vars: Record<string, unknown> = {}) {
  const ctx = createExecutionContext();
  await worker.scheduled(
    createScheduledController({ scheduledTime: time, cron }),
    { ...env, ...vars } as AppEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

beforeEach(async () => {
  await resetDb();
  // No test may send a request to the network.
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(noRequests().fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the two Cron Triggers (Q99)", () => {
  it("starts the main run for 17 6 * * * and the checks run for 47 6 * * *", async () => {
    await scheduled(MAIN_CRON, dayStart(T) + (6 * 60 + 17) * 60_000);
    const main = await written();
    expect(main.settings.map((s) => (s as { key: string }).key)).toContain("cron_status");
    expect(await checksStatus()).toBeNull();

    await resetDb();
    await scheduled(CHECKS_CRON);
    const status = await checksStatus();
    expect(status?.started_at).toBe(AT);
    expect(status?.ended_at).toBeGreaterThanOrEqual(AT);
    const keys = (await written()).settings.map((s) => (s as { key: string }).key);
    // The run writes only its status. `update_check` is the switch that resetDb() turned off.
    expect(keys).toEqual(["checks_status", "update_check"]);
  });

  it("starts nothing and writes nothing for any other text", async () => {
    // Only the switch that resetDb() wrote.
    const before = await written();
    expect(before.usage).toEqual([]);
    expect(before.settings.map((s) => (s as { key: string }).key)).toEqual(["update_check"]);
    for (const cron of [
      "",
      " ",
      "47  6 * * *",
      " 47 6 * * *",
      "47 6 * * * ",
      "17 6 * * *\n",
      "47 6 * * 1",
      "0 6 * * *",
      "*/5 * * * *",
      "47 06 * * *",
    ]) {
      await scheduled(cron);
      expect(await written(), JSON.stringify(cron)).toEqual(before);
    }
  });
});

describe("the checks run: status and budget", () => {
  it("writes its start and its end, with the shares and the numbers of the run", async () => {
    const rt = runtime();
    const result = await runChecks(env as AppEnv, {
      ...rt,
      clock: () => {
        const t = rt.time;
        rt.time += 1_000;
        return t;
      },
    });
    const status = await checksStatus();
    expect(status).toMatchObject({
      started_at: AT,
      health_share: CHECKS_HEALTH_REQUESTS_FREE,
      safety_share: CHECKS_SAFETY_HASHES_FREE,
      // Link health is on (no link to check). Safe Browsing and Fathom have no key or token.
      steps: { fathom: "off", safety: "off", health: "ok", fathom_old: "off" },
      counts: {
        requests: 0,
        health_requests: 0,
        links_checked: 0,
        links_broken: 0,
        safety_hashes: 0,
        links_flagged: 0,
        fathom_calls: 0,
        fathom_days: 0,
      },
    });
    expect(status?.ended_at).toBeGreaterThan(AT);
    // Every step is ok or off, so the run counts as good.
    expect(status?.last_ok_at).toBe(status?.ended_at);
    // Only times, numbers, and fixed codes.
    expect(Object.keys(status ?? {}).sort()).toEqual(
      [
        "counts",
        "ended_at",
        "health_share",
        "last_ok_at",
        "safety_share",
        "started_at",
        "steps",
      ].sort(),
    );
    expect(result.calls).toBe(2);
    expect(result.shares).toEqual({ health: 20, safety: 40 });
  });

  it("adds the rows that it wrote to cron_rows", async () => {
    const result = await runChecks(env as AppEnv, runtime());
    const usage = await writeUsage(T);
    // The last call counts its own statement and the usage row as one row each.
    expect(usage?.cron_rows).toBeGreaterThanOrEqual(result.written);
    expect(usage?.cron_rows).toBeLessThanOrEqual(result.written + 2);
  });

  it("writes its end when the start fails, with d1_error for each step that is on and the last shares", async () => {
    await setChecksStatus({
      started_at: AT - 86_400_000,
      ended_at: AT - 86_400_000 + 5_000,
      health_share: 15,
      safety_share: 113,
    });
    const db = failingDb((sql) => sql.some((s) => s.includes("'$.started_at', CAST(?1")));
    const result = await runChecks({ ...env, DB: db } as AppEnv, runtime());
    expect(result.steps).toEqual({
      fathom: "off",
      safety: "off",
      health: "d1_error",
      fathom_old: "off",
    });
    const status = await checksStatus();
    expect(status).toMatchObject({ started_at: AT, health_share: 15, safety_share: 113 });
    expect(status?.ended_at).toBeGreaterThanOrEqual(AT);
  });
});

describe("the checks run: the order of its steps", () => {
  it("reads Fathom's yesterday first, then Safe Browsing, then link health, then Fathom's older days", async () => {
    const id = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
    await env.DB.prepare("UPDATE domains SET fathom_site_id = 'CDBUGS' WHERE id = ?")
      .bind(id)
      .run();
    await seedLink(id, "a", "https://destination.example.org/page", { utm_campaign: "spring" });
    const fake = fakeServices(async (call) => {
      const host = new URL(call.url).hostname;
      if (host === "safebrowsing.googleapis.com") {
        return new Response(await answerFor(prefixesOf(call.url), []));
      }
      if (host === "api.usefathom.com") return Response.json([]);
      return new Response("ok");
    });
    const result = await runChecks(
      {
        ...env,
        FATHOM_API_TOKEN: "fathom-token",
        SAFE_BROWSING_API_KEY: "AIzaTest-key",
      } as AppEnv,
      { ...runtime(), outbound: fake.runtime },
    );
    expect(result.steps).toEqual({ fathom: "ok", safety: "ok", health: "ok", fathom_old: "ok" });
    const hosts = fake.calls.map((c) => new URL(c.url).hostname);
    expect(hosts).toEqual([
      "api.usefathom.com",
      "safebrowsing.googleapis.com",
      "destination.example.org",
      "api.usefathom.com",
    ]);
    // Yesterday, then the 30 days before it.
    const days = fake.calls
      .filter((c) => new URL(c.url).hostname === "api.usefathom.com")
      .map((c) => new URL(c.url).searchParams.get("date_from"));
    expect(days).toEqual(["2025-11-30 00:00:00", "2025-10-31 00:00:00"]);
  });
});

describe("the checks run: shares after a run that was ended (R77)", () => {
  /** A run that Cloudflare ends after its start: the end batch never runs. */
  async function killedRun(day: number) {
    const db = failingDb((sql) => sql.some((s) => s.includes("'ended_at', CAST(?2")));
    return runChecks({ ...env, DB: db } as AppEnv, runtime({}, AT + (day - T) * 86_400_000));
  }
  async function goodRun(day: number) {
    return runChecks(env as AppEnv, runtime({}, AT + (day - T) * 86_400_000));
  }

  it("halves the shares after a run with a start and no end, and raises them again after runs that end", async () => {
    const free = checksLimits({ d1WriteBudget: 90_000 });
    // First run: the full shares.
    expect((await goodRun(T)).shares).toEqual({ health: 20, safety: 40 });
    // A run that is ended uses the full shares and never writes its end.
    expect((await killedRun(T + 1)).shares).toEqual({ health: 20, safety: 40 });
    let status = await checksStatus();
    expect(status?.started_at).toBeGreaterThan(status?.ended_at ?? 0);
    // The next run uses half.
    // The safety share of the Free plan values is near its smallest share (one link in the
    // worst case), so half of it is the smallest share.
    expect((await killedRun(T + 2)).shares).toEqual({ health: 10, safety: CHECKS_SAFETY_MIN });
    expect((await killedRun(T + 3)).shares).toEqual({ health: 5, safety: CHECKS_SAFETY_MIN });
    // Never below the smallest shares.
    expect((await killedRun(T + 4)).shares).toEqual({
      health: CHECKS_HEALTH_MIN,
      safety: CHECKS_SAFETY_MIN,
    });
    expect((await goodRun(T + 5)).shares).toEqual({
      health: CHECKS_HEALTH_MIN,
      safety: CHECKS_SAFETY_MIN,
    });
    // Each run that ends raises them by a quarter of the full share, up to the full share.
    expect((await goodRun(T + 6)).shares).toEqual({ health: 9, safety: 40 });
    expect((await goodRun(T + 7)).shares).toEqual({ health: 14, safety: 40 });
    expect((await goodRun(T + 8)).shares).toEqual({ health: 19, safety: 40 });
    expect((await goodRun(T + 9)).shares).toEqual({ health: 20, safety: 40 });
    expect((await goodRun(T + 10)).shares).toEqual({ health: 20, safety: 40 });
    status = await checksStatus();
    expect(status).toMatchObject({ health_share: 20, safety_share: 40 });
    // The SQL of the start statement and nextShare() agree.
    expect(nextShare(20, false, free.health)).toBe(10);
    expect(nextShare(4, true, free.health)).toBe(9);
    expect(nextShare(30, true, free.safety)).toBe(40);
    expect(nextShare(40, false, free.safety)).toBe(CHECKS_SAFETY_MIN);
    // A larger share halves and rises the same way (the Paid plan values below).
    const big = { full: 150, min: 30, step: 38 };
    expect(nextShare(150, false, big)).toBe(75);
    expect(nextShare(30, true, big)).toBe(68);
    expect(nextShare(null, true, free.health)).toBe(20);
  });

  it("starts from the full share when the stored status is broken, and keeps a share within the full share", async () => {
    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (0, 'checks_status', 'not json')",
    ).run();
    expect((await goodRun(T)).shares).toEqual({ health: 20, safety: 40 });
    await setChecksStatus({
      started_at: AT,
      ended_at: AT + 1,
      health_share: "x",
      safety_share: -3,
    });
    // A share that is not a whole number counts as the full share.
    expect((await goodRun(T + 1)).shares).toEqual({ health: 20, safety: 40 });
    // A share from the Paid plan values is cut to the full share of the Free plan values.
    await setChecksStatus({
      started_at: AT,
      ended_at: AT + 1,
      health_share: 5_000,
      safety_share: 100_000,
    });
    expect((await goodRun(T + 2)).shares).toEqual({ health: 20, safety: 40 });
  });

  it("has larger ceilings with the Paid plan values, and halves them the same way", async () => {
    const paid = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" };
    const run = (day: number) =>
      runChecks({ ...env, ...paid } as AppEnv, runtime({}, AT + (day - T) * 86_400_000));
    expect((await run(T)).shares).toEqual({ health: CHECKS_HEALTH_REQUESTS_PAID, safety: 100_000 });
    const db = failingDb((sql) => sql.some((s) => s.includes("'ended_at', CAST(?2")));
    await runChecks({ ...env, ...paid, DB: db } as AppEnv, runtime({}, AT + 86_400_000));
    expect((await run(T + 2)).shares).toEqual({ health: 2_500, safety: 50_000 });
  });
});

describe("the warnings of the checks run in the admin", () => {
  type Usage = { checks_status: unknown; checks_warnings: string[] };
  async function usage(cookie: string, domainId: number, vars: Record<string, unknown> = {}) {
    const res = await api(`/domains/${domainId}/stats`, { cookie, env: vars as Partial<AppEnv> });
    expect(res.status).toBe(200);
    return ((await res.json()) as { usage: Usage }).usage;
  }

  it("warns when checks_status is missing, has no end, is 36 hours old, or a step failed", async () => {
    const owner = await setupOwner();
    const domainId = (
      await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<{ id: number }>()
    )?.id as number;
    const now = Date.now();

    // Never written, and link health is on: the second Cron Trigger may be missing.
    let u = await usage(owner.cookie, domainId);
    expect(u.checks_status).toBeNull();
    expect(u.checks_warnings).toEqual(["never_ran"]);
    // No step is on: nothing to warn about.
    u = await usage(owner.cookie, domainId, { LINK_HEALTH: "off" });
    expect(u.checks_warnings).toEqual([]);

    // A good run an hour ago.
    const good = {
      started_at: now - 3_600_000,
      ended_at: now - 3_590_000,
      last_ok_at: now - 3_590_000,
      health_share: 20,
      safety_share: 150,
      steps: { fathom: "off", safety: "off", health: "ok", fathom_old: "off", extra: "ok" },
      counts: { requests: 12, links_checked: 10, links_broken: 1, message: "never passed on" },
      message: "a stored message is never passed on",
    };
    await setChecksStatus(good);
    u = await usage(owner.cookie, domainId);
    expect(u.checks_warnings).toEqual([]);
    expect(u.checks_status).toEqual({
      started_at: new Date(good.started_at).toISOString(),
      ended_at: new Date(good.ended_at).toISOString(),
      last_ok_at: new Date(good.last_ok_at).toISOString(),
      steps: { fathom: "off", safety: "off", health: "ok", fathom_old: "off" },
      health_share: 20,
      safety_share: 150,
      counts: { requests: 12, links_checked: 10, links_broken: 1 },
    });

    // A start and no end: the run died. A run that started a minute ago may still be going.
    await setChecksStatus({ ...good, started_at: now - 60_000 });
    expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual([]);
    await setChecksStatus({ ...good, started_at: now - 3_000_000 });
    expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual(["no_end"]);
    await setChecksStatus({ started_at: now - 3_000_000 });
    expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual(["no_end"]);

    // The last run is older than 36 hours.
    const old = now - 37 * 3_600_000;
    await setChecksStatus({ ...good, started_at: old, ended_at: old + 1_000 });
    expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual(["late"]);
    await setChecksStatus({ ...good, started_at: old, ended_at: old - 1_000 });
    expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual(["no_end", "late"]);

    // A step with auth, error, d1_error, share, or too_large. budget, calls, late, and limit are not warnings.
    for (const code of ["auth", "error", "d1_error", "share", "too_large"]) {
      await setChecksStatus({ ...good, steps: { ...good.steps, health: code } });
      expect((await usage(owner.cookie, domainId)).checks_warnings, code).toEqual(["step_failed"]);
    }
    for (const code of ["budget", "calls", "late", "limit", "rate", "off"]) {
      await setChecksStatus({ ...good, steps: { ...good.steps, health: code } });
      expect((await usage(owner.cookie, domainId)).checks_warnings, code).toEqual([]);
    }
    // A Fathom step that is not ok or off is a warning (Task 11): Fathom numbers fall behind.
    for (const step of ["fathom", "fathom_old"]) {
      for (const code of ["budget", "calls", "late", "limit", "rate"]) {
        await setChecksStatus({ ...good, steps: { ...good.steps, [step]: code } });
        expect((await usage(owner.cookie, domainId)).checks_warnings, code).toEqual([
          "fathom_failed",
        ]);
      }
      await setChecksStatus({ ...good, steps: { ...good.steps, [step]: "auth" } });
      expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual(["step_failed"]);
      await setChecksStatus({ ...good, steps: { ...good.steps, [step]: "ok" } });
      expect((await usage(owner.cookie, domainId)).checks_warnings).toEqual([]);
    }
  });

  it("tells every user whether link health is on (/me), and nothing else of the var", async () => {
    const owner = await setupOwner();
    const me = async (vars: Record<string, unknown>) =>
      (await (await api("/me", { cookie: owner.cookie, env: vars as Partial<AppEnv> })).json()) as {
        linkHealth: unknown;
      };
    expect((await me({})).linkHealth).toBe(true);
    expect((await me({ LINK_HEALTH: " OFF " })).linkHealth).toBe(false);
  });
});
