import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { varProblem } from "../../scripts/cf.mjs";
// @ts-expect-error plain JavaScript module without types
import { checkConfig, configWarnings, limitsNote } from "../../scripts/check-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { parseJsonc } from "../../scripts/jsonc.mjs";
// @ts-expect-error plain JavaScript module without types
import * as limits from "../../scripts/lib/limits.mjs";
import { CHECKS_CRON, CRONS, MAIN_CRON } from "../../shared/crons.mjs";
import { ATTEMPT_SHARE_DIVISOR as SQL_ATTEMPT_SHARE_DIVISOR } from "../../shared/importers/sql";
import {
  ADMIN_RESERVE_ROWS,
  ATTEMPT_SHARE_DIVISOR,
  attemptRoom,
  attemptRowsPerDay,
  clickLimits,
  clicksOff,
  effectiveMaxClicks,
  jobRowsLeft,
  maxClicksInBudget,
  ROLLUP_ESTIMATE_PER_CLICK,
  ROLLUP_ROWS_PER_CLICK,
  ROLLUP_ROWS_PER_DAY,
  ROWS_PER_CLICK,
  RULE_CLICK_WEIGHT,
  rollupEstimate,
  VARIANT_ROLLUP_ROWS,
} from "../../src/budget";
import { CONFIG_DEFAULTS, CONFIG_RANGES, numberVar, readConfig } from "../../src/config";

const config = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));

describe("wrangler.jsonc", () => {
  it("keeps observability off", () => {
    expect(config.observability).toEqual({ enabled: false });
  });

  it("runs the Worker first for every path except the admin files", () => {
    expect(config.assets).toEqual({
      directory: "./dist",
      binding: "ASSETS",
      html_handling: "none",
      not_found_handling: "none",
      run_worker_first: ["/*", "!/admin/assets/*"],
    });
  });

  it("has no secret values", () => {
    const vars = Object.keys(config.vars ?? {});
    expect(vars.sort()).toEqual([
      "CF_ACCOUNT_ID",
      "D1_WRITE_BUDGET",
      "LINK_HEALTH",
      "MAX_CLICKS_PER_DAY",
      "PRIMARY_DOMAIN",
      "RAW_CLICK_RETENTION_DAYS",
      "STORAGE_GUARD_MB",
      "UNIQUE_VISITORS",
      "WORKER_NAME",
    ]);
    const text = readFileSync("wrangler.jsonc", "utf8");
    for (const name of ["SETUP_TOKEN", "SESSION_SECRET", "ENCRYPTION_KEY", "CF_API_TOKEN"]) {
      expect(text).not.toContain(name);
    }
  });

  it("has the two Cron Triggers that the Worker starts runs for (Q99)", () => {
    expect(config.triggers.crons).toEqual([MAIN_CRON, CHECKS_CRON]);
    expect(CRONS).toEqual(["17 6 * * *", "47 6 * * *"]);
  });

  it("turns link health on by default (Q128)", () => {
    expect(config.vars.LINK_HEALTH).toBe("on");
    expect(readConfig(config.vars).linkHealth).toBe(true);
  });

  it("has the default limits of the Free plan, and the Worker reads the same values", () => {
    expect(config.vars).toMatchObject({
      RAW_CLICK_RETENTION_DAYS: "90",
      D1_WRITE_BUDGET: "90000",
      MAX_CLICKS_PER_DAY: "7500",
      STORAGE_GUARD_MB: "400",
    });
    expect(readConfig(config.vars)).toEqual({
      rawClickRetentionDays: 90,
      d1WriteBudget: 90_000,
      maxClicksPerDay: 7_500,
      storageGuardMb: 400,
      uniqueVisitors: true,
      linkHealth: true,
    });
  });
});

describe("src/config.ts", () => {
  const defaults = readConfig({});

  it("reads LINK_HEALTH: only off turns it off, in any case and with spaces (Q128)", () => {
    for (const off of ["off", "OFF", " off ", "Off", "\toff\n"]) {
      expect(readConfig({ LINK_HEALTH: off }).linkHealth, JSON.stringify(off)).toBe(false);
    }
    for (const on of ["on", "ON", "", "no", "false", "0", "of", "offf", "o ff", 0, false, null]) {
      expect(readConfig({ LINK_HEALTH: on }).linkHealth, JSON.stringify(on)).toBe(true);
    }
    expect(defaults.linkHealth).toBe(true);
  });

  it("varProblem and the deploy check take LINK_HEALTH as on or off only", () => {
    const c = structuredClone(config);
    expect(varProblem("LINK_HEALTH", "off", c)).toBeNull();
    expect(varProblem("LINK_HEALTH", "on", c)).toBeNull();
    expect(varProblem("LINK_HEALTH", "maybe", c)).toMatch(/LINK_HEALTH is on or off/);
    c.vars.LINK_HEALTH = " OFF ";
    expect(configWarnings(c).some((w: string) => w.includes("LINK_HEALTH"))).toBe(false);
    c.vars.LINK_HEALTH = "disabled";
    expect(configWarnings(c)).toEqual(
      expect.arrayContaining([expect.stringMatching(/LINK_HEALTH.*uses on/)]),
    );
  });

  it("uses the defaults when a var is missing", () => {
    expect(defaults).toEqual({
      rawClickRetentionDays: 90,
      d1WriteBudget: 90_000,
      maxClicksPerDay: 7_500,
      storageGuardMb: 400,
      uniqueVisitors: false,
      linkHealth: true,
    });
    expect(CONFIG_DEFAULTS).toEqual({
      RAW_CLICK_RETENTION_DAYS: 90,
      D1_WRITE_BUDGET: 90_000,
      MAX_CLICKS_PER_DAY: 7_500,
      STORAGE_GUARD_MB: 400,
    });
  });

  it("reads whole numbers, also with spaces around them, and 0 for no limit", () => {
    expect(
      readConfig({
        RAW_CLICK_RETENTION_DAYS: " 30 ",
        D1_WRITE_BUDGET: "0",
        MAX_CLICKS_PER_DAY: "0",
        STORAGE_GUARD_MB: "0",
      }),
    ).toMatchObject({
      rawClickRetentionDays: 30,
      d1WriteBudget: 0,
      maxClicksPerDay: 0,
      storageGuardMb: 0,
    });
    expect(readConfig({ D1_WRITE_BUDGET: 6000, MAX_CLICKS_PER_DAY: 3 })).toMatchObject({
      d1WriteBudget: 6000,
      maxClicksPerDay: 3,
    });
  });

  it("falls back to the default for values that are not whole numbers in range", () => {
    for (const bad of [
      "",
      " ",
      "abc",
      "90 days",
      "-1",
      "+5",
      "1.5",
      "1e3",
      "0x10",
      "Infinity",
      "NaN",
      "99999999999",
      null,
      true,
      1.5,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      {},
    ]) {
      expect(
        readConfig({
          RAW_CLICK_RETENTION_DAYS: bad,
          D1_WRITE_BUDGET: bad,
          MAX_CLICKS_PER_DAY: bad,
          STORAGE_GUARD_MB: bad,
        }),
        String(bad),
      ).toEqual(defaults);
    }
  });

  it("keeps raw clicks for 2 to 3650 days", () => {
    expect(readConfig({ RAW_CLICK_RETENTION_DAYS: "1" }).rawClickRetentionDays).toBe(90);
    expect(readConfig({ RAW_CLICK_RETENTION_DAYS: "0" }).rawClickRetentionDays).toBe(90);
    expect(readConfig({ RAW_CLICK_RETENTION_DAYS: "2" }).rawClickRetentionDays).toBe(2);
    expect(readConfig({ RAW_CLICK_RETENTION_DAYS: "3650" }).rawClickRetentionDays).toBe(3650);
    expect(readConfig({ RAW_CLICK_RETENTION_DAYS: "3651" }).rawClickRetentionDays).toBe(90);
  });

  it("counts unique visitors only when UNIQUE_VISITORS is on", () => {
    expect(readConfig({ UNIQUE_VISITORS: "on" }).uniqueVisitors).toBe(true);
    expect(readConfig({ UNIQUE_VISITORS: " ON " }).uniqueVisitors).toBe(true);
    for (const v of ["off", "", "yes", "true", "1", undefined, true]) {
      expect(readConfig({ UNIQUE_VISITORS: v }).uniqueVisitors, String(v)).toBe(false);
    }
  });

  it("accepts the same values as `npm run cf -- vars set`", () => {
    const c = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
    const names = Object.keys(CONFIG_RANGES) as (keyof typeof CONFIG_RANGES)[];
    for (const name of names) {
      for (const value of [
        "0",
        "1",
        "2",
        "30",
        "3650",
        "3651",
        "1000000000",
        "1000000001",
        "-1",
        "1.5",
        "x",
      ]) {
        const cliAccepts = varProblem(name, value, c) === null;
        const workerUses = numberVar(name, value) === Number(value);
        expect(cliAccepts, `${name}=${value}`).toBe(workerUses);
      }
    }
  });
});

describe("the write budget (src/budget.ts)", () => {
  const vars = (d1WriteBudget: number, maxClicksPerDay: number) => ({
    d1WriteBudget,
    maxClicksPerDay,
  });

  it("a click costs 11 rows: its row, 9 for the rollup, and its delete", () => {
    expect(ROWS_PER_CLICK).toBe(1 + ROLLUP_ROWS_PER_CLICK + 1);
    expect(ROWS_PER_CLICK).toBe(11);
  });

  it("a click with a variant or a counter costs up to 13 rows and weighs 2, so 2 clicks pay for it (Q110)", () => {
    // Its row, 9 + 1 for the rollup (the variant row), its delete, and the counter of a limit.
    const worst = 1 + ROLLUP_ROWS_PER_CLICK + VARIANT_ROLLUP_ROWS + 1 + 1;
    expect(worst).toBe(13);
    expect(RULE_CLICK_WEIGHT * ROWS_PER_CLICK).toBeGreaterThanOrEqual(worst);
    // The job plans each raw click with a variant: 10 rows.
    expect(ROLLUP_ESTIMATE_PER_CLICK).toBe(10);
    expect(rollupEstimate(7)).toBe(7 * 10 + ROLLUP_ROWS_PER_DAY);
  });

  it("the Free plan defaults keep their click limit, and no budget means no cap", () => {
    expect(effectiveMaxClicks(vars(90_000, 7_500))).toBe(7_500);
    expect(clickLimits(vars(90_000, 7_500))).toEqual({
      maxClicks: 7_500,
      budget: 90_000,
      reserve: ADMIN_RESERVE_ROWS,
      off: false,
    });
    // Workers Paid plan: 0 means no limit, whatever the other number is.
    expect(maxClicksInBudget(vars(0, 0))).toBe(Number.POSITIVE_INFINITY);
    expect(clickLimits(vars(0, 0))).toMatchObject({ maxClicks: 0, budget: 0, off: false });
    expect(clickLimits(vars(0, 1_000_000))).toMatchObject({ maxClicks: 1_000_000, off: false });
    expect(jobRowsLeft(vars(0, 7_500), null)).toBe(Number.POSITIVE_INFINITY);
  });

  it("with a budget, a day of clicks can always be rolled up in one day's budget (R2)", () => {
    for (const budget of [5_011, 6_000, 20_000, 50_000, 90_000, 1_000_000]) {
      for (const max of [0, 100, 7_500, 1_000_000]) {
        const limit = effectiveMaxClicks(vars(budget, max));
        expect(limit).toBeGreaterThan(0);
        if (max > 0) expect(limit).toBeLessThanOrEqual(max);
        // The rows that the job may write on a day with no click yet fit the worst rollup of a
        // full day: every click on another link (9 rows each), or every click with a variant
        // (10 rows each, but each weighs 2, so half as many clicks fit in the day). When the
        // estimate of 10 rows a click does not fit, the job counts the rows of the day.
        const left = jobRowsLeft(vars(budget, max), null);
        const plain = ROLLUP_ROWS_PER_CLICK * limit + ROLLUP_ROWS_PER_DAY;
        const variants =
          ROLLUP_ESTIMATE_PER_CLICK * Math.floor(limit / RULE_CLICK_WEIGHT) + ROLLUP_ROWS_PER_DAY;
        expect(Math.max(plain, variants)).toBeLessThanOrEqual(Math.max(left, rollupEstimate(1)));
        expect(limit * ROWS_PER_CLICK).toBeLessThanOrEqual(budget - ADMIN_RESERVE_ROWS);
      }
    }
    // 45,000 rows after the reserve, minus 1,125 for password checks (review S1), pay for
    // 3,988 clicks of 11 rows.
    expect(effectiveMaxClicks(vars(50_000, 7_500))).toBe(3_988);
    expect(effectiveMaxClicks(vars(50_000, 0))).toBe(3_988);
  });

  it("a budget with no room for one click turns clicks off (R3)", () => {
    for (const budget of [1, 1_000, 5_000, 5_010]) {
      expect(clicksOff(vars(budget, 7_500))).toBe(true);
      expect(clickLimits(vars(budget, 7_500))).toMatchObject({ maxClicks: 0, off: true });
      expect(jobRowsLeft(vars(budget, 7_500), null)).toBeLessThan(ROWS_PER_CLICK);
    }
    expect(clicksOff(vars(5_011, 7_500))).toBe(false);
    expect(clicksOff(vars(0, 0))).toBe(false);
  });

  it("password checks have their own share, and clicks, the job, and imports leave it free (review S1)", () => {
    // 2,125 rows with the Free plan values: 7,500 clicks of 11 rows and the share fit in the
    // 85,000 rows after the reserve, so the Free click limit does not change.
    expect(attemptRowsPerDay(vars(90_000, 7_500))).toBe(2_125);
    expect(maxClicksInBudget(vars(90_000, 0))).toBe(7_534);
    expect(effectiveMaxClicks(vars(90_000, 7_500))).toBe(7_500);
    expect(attemptRowsPerDay(vars(0, 0))).toBe(Number.POSITIVE_INFINITY);
    expect(attemptRoom(vars(0, 0), { attempt_rows: 5 })).toBe(0);
    for (const budget of [5_011, 6_000, 20_000, 50_000, 90_000, 1_000_000]) {
      const share = attemptRowsPerDay(vars(budget, 0));
      expect(share).toBeGreaterThanOrEqual(0);
      // The clicks of a day, over their life, and the share fit after the reserve.
      expect(maxClicksInBudget(vars(budget, 0)) * ROWS_PER_CLICK + share).toBeLessThanOrEqual(
        budget - ADMIN_RESERVE_ROWS,
      );
    }
    // The job keeps the part of the share that today's checks have not used.
    const config = vars(90_000, 7_500);
    const none = { click_rows: 0, import_rows: 0, cron_rows: 0, api_rows: 0, attempt_rows: 0 };
    expect(attemptRoom(config, none)).toBe(2_125);
    expect(jobRowsLeft(config, none)).toBe(85_000 - 7_500 - 2_125);
    const tried = { ...none, api_rows: 1_000, attempt_rows: 1_000 };
    expect(attemptRoom(config, tried)).toBe(1_125);
    expect(jobRowsLeft(config, tried)).toBe(85_000 - 1_000 - 7_500 - 1_125);
    // The commands and the import SQL use the same number.
    expect(limits.ATTEMPT_SHARE_DIVISOR).toBe(ATTEMPT_SHARE_DIVISOR);
    expect(SQL_ATTEMPT_SHARE_DIVISOR).toBe(ATTEMPT_SHARE_DIVISOR);
    expect(limits.clickLimit({ D1_WRITE_BUDGET: "50000", MAX_CLICKS_PER_DAY: "0" }).limit).toBe(
      maxClicksInBudget(vars(50_000, 0)),
    );
  });

  it("the daily job keeps the rows that today's clicks still need (R1)", () => {
    const config = vars(90_000, 7_500);
    // 85,000 after the reserve. No click yet: 7,500 rows stay for the clicks of today, and
    // 2,125 for the password checks of today (review S1).
    const tries = 2_125;
    expect(jobRowsLeft(config, null)).toBe(77_500 - tries);
    // 2,000 clicks came: they are used, and 5,500 can still come. The job's own rows count.
    const usage = { click_rows: 2_000, import_rows: 300, cron_rows: 100, api_rows: 0 };
    expect(jobRowsLeft(config, usage)).toBe(85_000 - 2_400 - 5_500 - tries);
    expect(jobRowsLeft(config, usage, 50)).toBe(85_000 - 2_400 - 5_500 - 50 - tries);
    // The rows of the API writers (Q79) are used rows too.
    expect(jobRowsLeft(config, { ...usage, api_rows: 600 })).toBe(85_000 - 3_000 - 5_500 - tries);
    // At the click limit, nothing more is kept for clicks. Never below 0.
    const none = { click_rows: 0, import_rows: 0, cron_rows: 0, api_rows: 0 };
    expect(jobRowsLeft(config, { ...none, click_rows: 7_504 })).toBe(77_496 - tries);
    expect(jobRowsLeft(config, { ...none, import_rows: 90_000 })).toBe(0);
    // The steady worst case fits: the rollup of a full day, then the delete of an old one.
    const fullDay = ROLLUP_ROWS_PER_CLICK * 7_500 + ROLLUP_ROWS_PER_DAY;
    expect(fullDay + 7_500).toBeLessThanOrEqual(jobRowsLeft(config, null));
    // The estimate of a full day (10 rows a click) fits too, so the job needs no count.
    expect(rollupEstimate(7_500)).toBeLessThanOrEqual(jobRowsLeft(config, null));
  });

  it("the commands use the same numbers as the Worker", () => {
    expect(limits.ADMIN_RESERVE_ROWS).toBe(ADMIN_RESERVE_ROWS);
    expect(limits.ROWS_PER_CLICK).toBe(ROWS_PER_CLICK);
    expect(limits.PLAN_VARS.free).toEqual({
      D1_WRITE_BUDGET: String(CONFIG_DEFAULTS.D1_WRITE_BUDGET),
      MAX_CLICKS_PER_DAY: String(CONFIG_DEFAULTS.MAX_CLICKS_PER_DAY),
      STORAGE_GUARD_MB: String(CONFIG_DEFAULTS.STORAGE_GUARD_MB),
    });
    const values = [
      undefined,
      0,
      "0",
      1,
      "1000",
      5_000,
      "5010",
      5_011,
      "50000",
      90_000,
      " 7500 ",
      "9,000",
      -1,
    ];
    for (const budget of values) {
      for (const max of values) {
        const v = { D1_WRITE_BUDGET: budget, MAX_CLICKS_PER_DAY: max };
        const worker = clickLimits(readConfig(v));
        expect(limits.clickLimit(v)).toMatchObject({
          budget: worker.budget,
          limit: worker.maxClicks,
          off: worker.off,
        });
        expect(limits.limitValue(v, "STORAGE_GUARD_MB")).toBe(readConfig(v).storageGuardMb);
      }
    }
  });
});

describe("check-config", () => {
  it("says which daily limits the deploy uses, and for which plan (C1)", () => {
    const mine = structuredClone(config);
    // The file of the repository, and an install with no limit vars: the Free plan limits.
    expect(limitsNote(mine)).toBe(
      'Daily limits: D1_WRITE_BUDGET=90000, MAX_CLICKS_PER_DAY=7500, STORAGE_GUARD_MB=400. These are the limits for the Workers Free plan. If this account is on the Workers Paid plan and you want no daily limit, see "Plan limits" in docs/setup.md.',
    );
    for (const name of Object.keys(limits.PLAN_VARS.free)) delete mine.vars[name];
    expect(limitsNote(mine)).toContain("limits for the Workers Free plan");
    Object.assign(mine.vars, limits.PLAN_VARS.paid);
    expect(limitsNote(mine)).toContain(
      "D1_WRITE_BUDGET=0, MAX_CLICKS_PER_DAY=0, STORAGE_GUARD_MB=8000. These are the values for the Workers Paid plan: no daily limit.",
    );
    mine.vars.D1_WRITE_BUDGET = "50000";
    expect(limitsNote(mine)).toContain("D1_WRITE_BUDGET=50000");
    expect(limitsNote(mine)).toContain("These are your own limits");
    // The script prints the line, also when it stops.
    const run = spawnSync(process.execPath, [resolve("scripts/check-config.mjs")], {
      encoding: "utf8",
    });
    expect(run.stdout).toContain("Daily limits: D1_WRITE_BUDGET=90000, MAX_CLICKS_PER_DAY=7500");
  });

  it("warns when the budget does not pay for the click limit, or for any click (R2, R3)", () => {
    const mine = structuredClone(config);
    mine.vars.PRIMARY_DOMAIN = "go.example.org";
    mine.routes = [{ pattern: "go.example.org", custom_domain: true }];
    expect(configWarnings(mine)).toEqual([]);
    mine.vars.D1_WRITE_BUDGET = "50000";
    expect(configWarnings(mine)).toEqual([
      expect.stringMatching(
        /D1_WRITE_BUDGET \(50000\) pays for 3988 clicks a day.*at most 3988 clicks/,
      ),
    ]);
    mine.vars.MAX_CLICKS_PER_DAY = "3988";
    expect(configWarnings(mine)).toEqual([]);
    mine.vars.MAX_CLICKS_PER_DAY = "0";
    expect(configWarnings(mine)).toEqual([expect.stringContaining("is 0 (no limit)")]);
    mine.vars.D1_WRITE_BUDGET = "5000";
    expect(configWarnings(mine)).toEqual([
      expect.stringMatching(/leaves no room for clicks.*records no click.*5011 or more/),
    ]);
    Object.assign(mine.vars, limits.PLAN_VARS.paid);
    expect(configWarnings(mine)).toEqual([]);
  });

  it("stops on the placeholder database_id", () => {
    expect(checkConfig(config)).toEqual([expect.stringContaining("database_id")]);
  });

  it("passes with a real database_id", () => {
    const ok = structuredClone(config);
    ok.d1_databases[0].database_id = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    expect(checkConfig(ok)).toEqual([]);
  });

  it("stops when observability is on", () => {
    const bad = structuredClone(config);
    bad.d1_databases[0].database_id = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    bad.observability.enabled = true;
    expect(checkConfig(bad)).toEqual([expect.stringContaining("observability")]);
  });

  it("has global_fetch_strictly_public, and stops when a merge dropped it", () => {
    expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
    const ok = structuredClone(config);
    ok.d1_databases[0].database_id = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    for (const flags of [undefined, [], ["nodejs_compat"], "global_fetch_strictly_public"]) {
      const bad = structuredClone(ok);
      if (flags === undefined) delete bad.compatibility_flags;
      else bad.compatibility_flags = flags;
      expect(checkConfig(bad)).toEqual([expect.stringContaining("global_fetch_strictly_public")]);
    }
    ok.compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"];
    expect(checkConfig(ok)).toEqual([]);
  });

  it("stops when wrangler.jsonc does not have both cron expressions (Q99)", () => {
    const ok = structuredClone(config);
    ok.d1_databases[0].database_id = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    expect(checkConfig(ok)).toEqual([]);
    for (const crons of [
      undefined,
      [],
      ["17 6 * * *"],
      ["47 6 * * *"],
      ["17 6 * * *", "47 6  * * *"],
      ["17 6 * * *", "47 7 * * *"],
      "17 6 * * *, 47 6 * * *",
    ]) {
      const bad = structuredClone(ok);
      if (crons === undefined) delete bad.triggers;
      else bad.triggers = { crons };
      expect(checkConfig(bad), JSON.stringify(crons)).toEqual([
        expect.stringContaining("triggers.crons must have both"),
      ]);
    }
    // The order does not matter, and another trigger does not stop the deploy.
    ok.triggers = { crons: ["47 6 * * *", "0 12 * * *", "17 6 * * *"] };
    expect(checkConfig(ok)).toEqual([]);
  });
});

describe("check-config as a script", () => {
  const script = resolve("scripts/check-config.mjs");

  it("exits with 1 and says why for the placeholder config", () => {
    const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("The deploy stopped.");
    expect(run.stderr).toContain("database_id is still the placeholder");
    expect(() => execFileSync(process.execPath, [script], { stdio: "pipe" })).toThrow();
  });

  it("also runs through a symlink in a folder with a space in its name", () => {
    const dir = mkdtempSync(join(tmpdir(), "clck check "));
    const link = join(dir, "check config.mjs");
    symlinkSync(script, link);
    const run = spawnSync(process.execPath, [link], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("database_id");
  });

  it("warns, and does not stop, for the example PRIMARY_DOMAIN", () => {
    expect(checkConfig(config)).not.toEqual(expect.arrayContaining([/PRIMARY_DOMAIN/]));
    expect(configWarnings(config)).toEqual([expect.stringContaining("links.example.com")]);
    const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(run.stderr).toContain("WARNING: vars.PRIMARY_DOMAIN");
  });

  it("warns, and does not stop, when a var of src/config.ts is not valid", () => {
    const mine = structuredClone(config);
    mine.vars.PRIMARY_DOMAIN = "go.example.org";
    mine.routes = [{ pattern: "go.example.org", custom_domain: true }];
    expect(configWarnings(mine)).toEqual([]);
    // An install whose wrangler.jsonc has no limit vars gets the defaults, with no warning.
    for (const name of Object.keys(CONFIG_DEFAULTS)) delete mine.vars[name];
    expect(configWarnings(mine)).toEqual([]);
    // Values that the Worker reads as they are.
    Object.assign(mine.vars, {
      UNIQUE_VISITORS: " ON ",
      D1_WRITE_BUDGET: 0,
      MAX_CLICKS_PER_DAY: "0",
      STORAGE_GUARD_MB: " 8000 ",
    });
    expect(configWarnings(mine)).toEqual([]);
    expect(readConfig(mine.vars)).toMatchObject({
      uniqueVisitors: true,
      d1WriteBudget: 0,
      maxClicksPerDay: 0,
      storageGuardMb: 8000,
    });
    // Values that the Worker replaces with the default.
    Object.assign(mine.vars, {
      UNIQUE_VISITORS: "yes",
      RAW_CLICK_RETENTION_DAYS: "1",
      D1_WRITE_BUDGET: "90,000",
    });
    expect(configWarnings(mine)).toEqual([
      expect.stringMatching(/UNIQUE_VISITORS.*uses off/),
      expect.stringMatching(/RAW_CLICK_RETENTION_DAYS.*uses its default/),
      expect.stringMatching(/D1_WRITE_BUDGET.*uses its default/),
      // The default budget (90,000) with MAX_CLICKS_PER_DAY=0 sets its own click limit.
      expect.stringMatching(/D1_WRITE_BUDGET \(90000\) pays for 7534 clicks a day/),
    ]);
    expect(
      checkConfig({
        ...mine,
        d1_databases: [
          { ...mine.d1_databases[0], database_id: "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b" },
        ],
      }),
    ).toEqual([]);
    expect(readConfig(mine.vars)).toMatchObject({
      uniqueVisitors: false,
      rawClickRetentionDays: 90,
      d1WriteBudget: 90_000,
    });
  });

  it("warns when PRIMARY_DOMAIN is not one of the routes", () => {
    const mine = structuredClone(config);
    mine.vars.PRIMARY_DOMAIN = "go.example.org";
    mine.routes = [{ pattern: "other.example.org", custom_domain: true }];
    expect(configWarnings(mine)).toEqual([expect.stringContaining("routes")]);
    mine.routes.push({ pattern: "go.example.org", custom_domain: true });
    expect(configWarnings(mine)).toEqual([]);
  });
});

describe("package.json", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));

  it("checks the config before it deploys", () => {
    // The build variables of a build of Workers Builds go into wrangler.jsonc first
    // (scripts/ci-config.mjs), so check-config checks the values that deploy.
    expect(pkg.scripts.deploy).toMatch(
      /^node scripts\/ci-config\.mjs && node scripts\/check-config\.mjs && /,
    );
    expect(pkg.scripts.deploy.indexOf("db:migrate:remote")).toBeLessThan(
      pkg.scripts.deploy.indexOf("node scripts/deploy-worker.mjs"),
    );
  });

  it("CI runs the node tests on the oldest Node.js that engines allows, and requires every job (C8)", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    const oldest = /^>=(\d+\.\d+)$/.exec(pkg.engines.node)?.[1];
    expect(oldest).toBe("22.12");
    const jobs = ci.slice(ci.indexOf("\njobs:\n"));
    const names = [...jobs.matchAll(/^ {2}([a-z0-9-]+):\n/gm)].map((m) => m[1] as string);
    const job = (name: string) => {
      const start = jobs.indexOf(`\n  ${name}:\n`);
      const next = jobs.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
      return jobs.slice(start, next < 0 ? undefined : start + 1 + next);
    };
    const old = names.filter((n) => job(n).includes(`node-version: "${oldest}"`));
    expect(old).toEqual(["test-node-22"]);
    expect(job("test-node-22")).toContain("- run: npx vitest run --project node");
    // "CI passed" is the one required check, so it must need every other job.
    const needs = /needs: \[([^\]]*)\]/.exec(job("ci-passed"))?.[1]?.split(/,\s*/) ?? [];
    expect(needs.sort()).toEqual(names.filter((n) => n !== "ci-passed").sort());
  });

  it("requires a Node.js version that wrangler supports", () => {
    expect(pkg.engines.node).toBe(">=22.12");
  });
});
