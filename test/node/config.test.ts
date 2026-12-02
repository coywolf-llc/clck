import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { varProblem } from "../../scripts/cf.mjs";
// @ts-expect-error plain JavaScript module without types
import { checkConfig, configWarnings } from "../../scripts/check-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { parseJsonc } from "../../scripts/jsonc.mjs";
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

  it("has a daily cron trigger", () => {
    expect(config.triggers.crons).toHaveLength(1);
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
    });
  });
});

describe("src/config.ts", () => {
  const defaults = readConfig({});

  it("uses the defaults when a var is missing", () => {
    expect(defaults).toEqual({
      rawClickRetentionDays: 90,
      d1WriteBudget: 90_000,
      maxClicksPerDay: 7_500,
      storageGuardMb: 400,
      uniqueVisitors: false,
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

describe("check-config", () => {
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
    expect(pkg.scripts.deploy).toMatch(/^node scripts\/check-config\.mjs && /);
    expect(pkg.scripts.deploy.indexOf("db:migrate:remote")).toBeLessThan(
      pkg.scripts.deploy.indexOf("wrangler deploy"),
    );
  });

  it("requires a Node.js version that wrangler supports", () => {
    expect(pkg.engines.node).toBe(">=22.12");
  });
});
