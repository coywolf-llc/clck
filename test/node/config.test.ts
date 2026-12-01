import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { checkConfig } from "../../scripts/check-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { parseJsonc } from "../../scripts/jsonc.mjs";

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
    expect(vars.sort()).toEqual(["PRIMARY_DOMAIN", "RAW_CLICK_RETENTION_DAYS", "UNIQUE_VISITORS"]);
    const text = readFileSync("wrangler.jsonc", "utf8");
    for (const name of ["SETUP_TOKEN", "SESSION_SECRET", "ENCRYPTION_KEY"]) {
      expect(text).not.toContain(name);
    }
  });

  it("has a daily cron trigger", () => {
    expect(config.triggers.crons).toHaveLength(1);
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
