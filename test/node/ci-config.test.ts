import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { checkConfig, configWarnings } from "../../scripts/check-config.mjs";
import {
  applyBuildVariables,
  BUILD_VARIABLES,
  buildKind,
  ciConfig,
  parseRoutes,
  VAR_OVERRIDES,
  // @ts-expect-error plain JavaScript module without types
} from "../../scripts/ci-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { parseJsonc } from "../../scripts/jsonc.mjs";
// @ts-expect-error plain JavaScript module without types
import { PLAN_VARS } from "../../scripts/lib/limits.mjs";
import { githubRepo, githubRepoUrl } from "../../shared/github-repo.mjs";

// The deploy from GitHub with Cloudflare Workers Builds (docs/setup.md, "Deploy from GitHub").
// The settings of an install come from build variables, so a public fork never holds them.

const REPO_CONFIG = readFileSync("wrangler.jsonc", "utf8");
const DB_ID = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const ACCOUNT = "0123456789abcdef0123456789abcdef";

/** A build of Workers Builds for `main`, with the required build variables. */
const build = (extra: Record<string, string> = {}) => ({
  CI: "true",
  WORKERS_CI: "1",
  WORKERS_CI_BRANCH: "main",
  WORKERS_CI_COMMIT_SHA: "a".repeat(40),
  CLCK_D1_DATABASE_ID: DB_ID,
  CLCK_ROUTES: "go.example.org,links.example.net",
  CLCK_PLAN: "paid",
  ...extra,
});

type Applied = { text?: string; lines?: string[]; problems?: string[] };
const apply = (env: Record<string, string>): Applied => applyBuildVariables(REPO_CONFIG, env);

describe("the kind of build", () => {
  it("is local on a computer and in GitHub Actions, and a build only with WORKERS_CI", () => {
    expect(buildKind({})).toBe("local");
    expect(buildKind({ CI: "true", GITHUB_ACTIONS: "true" })).toBe("local");
    expect(buildKind({ WORKERS_CI: "0" })).toBe("local");
    expect(buildKind({ WORKERS_CI: "false", CLCK_PLAN: "paid" })).toBe("local");
    // A copy that keeps its settings in wrangler.jsonc (the Deploy button) builds as before.
    expect(buildKind({ WORKERS_CI: "1" })).toBe("committed");
    // One CLCK_ name makes every check strict, so a typo never falls back to the file.
    expect(buildKind({ WORKERS_CI: "1", CLCK_PLAM: "paid" })).toBe("variables");
    expect(buildKind(build())).toBe("variables");
  });
});

describe("applyBuildVariables", () => {
  it("writes the settings into the build's wrangler.jsonc and keeps its comments", () => {
    const res = apply(
      build({
        CLCK_ACCOUNT_ID: ACCOUNT.toUpperCase(),
        CLCK_WORKER_NAME: "my-links",
        CLCK_GITHUB_REPO: "my-name/clck",
      }),
    );
    expect(res.problems).toBeUndefined();
    const text = res.text as string;
    const config = parseJsonc(text);
    expect(config.d1_databases[0].database_id).toBe(DB_ID);
    expect(config.routes).toEqual([
      { pattern: "go.example.org", custom_domain: true },
      { pattern: "links.example.net", custom_domain: true },
    ]);
    expect(config.account_id).toBe(ACCOUNT);
    expect(config.name).toBe("my-links");
    expect(config.vars).toMatchObject({
      PRIMARY_DOMAIN: "go.example.org",
      ...PLAN_VARS.paid,
      CF_ACCOUNT_ID: ACCOUNT,
      WORKER_NAME: "my-links",
      GITHUB_REPO: "my-name/clck",
    });
    // The rules of the file stay: the crons, observability off, the flag of the webhooks.
    expect(config.triggers).toEqual(parseJsonc(REPO_CONFIG).triggers);
    expect(config.observability).toEqual({ enabled: false });
    expect(text).toContain("// Keep false. Request logs can contain IP addresses.");
    // The strict checks of the deploy pass, with no warning.
    expect(checkConfig(config, { build: true })).toEqual([]);
    expect(configWarnings(config)).toEqual([]);
    // The build log names the hostnames and the plan, never an ID.
    const log = (res.lines as string[]).join("\n");
    expect(log).toContain("Primary domain: go.example.org");
    expect(log).toContain("Workers Paid plan");
    expect(log).not.toContain(DB_ID);
    expect(log.toLowerCase()).not.toContain(ACCOUNT);
  });

  it("sets the Free plan values, and a CLCK_<var> overrides one of them", () => {
    const free = parseJsonc(apply(build({ CLCK_PLAN: "free" })).text);
    expect(free.vars).toMatchObject(PLAN_VARS.free);
    const own = apply(
      build({
        CLCK_PLAN: "Free",
        CLCK_D1_DATABASE_ID: DB_ID.toUpperCase(),
        CLCK_D1_WRITE_BUDGET: "50000",
        CLCK_LINK_HEALTH: "OFF",
      }),
    );
    const config = parseJsonc(own.text);
    expect(config.vars).toMatchObject({ D1_WRITE_BUDGET: "50000", LINK_HEALTH: "off" });
    expect(config.d1_databases[0].database_id).toBe(DB_ID);
    expect((own.lines as string[]).join("\n")).toContain("with your own values");
    // Without the optional values, the file keeps its own.
    const plain = parseJsonc(apply(build()).text);
    const repo = parseJsonc(REPO_CONFIG);
    expect(plain.name).toBe(repo.name);
    expect(plain.account_id).toBe(repo.account_id);
    expect(plain.vars.GITHUB_REPO).toBeUndefined();
  });

  it("is the same text when it runs two times", () => {
    const once = apply(build({ CLCK_GITHUB_REPO: "my-name/clck" })).text as string;
    expect(applyBuildVariables(once, build({ CLCK_GITHUB_REPO: "my-name/clck" })).text).toBe(once);
  });

  it("stops before any change for a missing, unknown, or placeholder value", () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ CLCK_D1_DATABASE_ID: "" }, /CLCK_D1_DATABASE_ID is missing/],
      [{ CLCK_ROUTES: " " }, /CLCK_ROUTES is missing/],
      [{ CLCK_PLAN: "" }, /CLCK_PLAN is missing/],
      [{ CLCK_D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000" }, /all-zero placeholder/],
      [{ CLCK_D1_DATABASE_ID: "clck" }, /not the ID of a D1 database/],
      [{ CLCK_ROUTES: "links.example.com" }, /example domain links\.example\.com/],
      [{ CLCK_ROUTES: "go.example.org,go.example.org" }, /go\.example\.org two times/],
      [{ CLCK_ROUTES: "Go.example.org" }, /not a hostname/],
      [{ CLCK_ROUTES: "https://go.example.org" }, /not a hostname/],
      [{ CLCK_ROUTES: "go.example.org/x" }, /not a hostname/],
      [{ CLCK_PLAN: "pro" }, /CLCK_PLAN is free .* or paid/],
      [{ CLCK_ACCOUNT_ID: "abc" }, /CLCK_ACCOUNT_ID is a 32-character/],
      [{ CLCK_WORKER_NAME: "My Worker" }, /CLCK_WORKER_NAME is the name/],
      [{ CLCK_GITHUB_REPO: "https://github.com/me/clck" }, /CLCK_GITHUB_REPO is the repository/],
      [{ CLCK_PLAM: "paid" }, /CLCK_PLAM is not a build variable/],
      [{ CLCK_SESSION_SECRET: "x" }, /CLCK_SESSION_SECRET is not a build variable/],
      [{ CLCK_D1_WRITE_BUDGET: "-1" }, /CLCK_D1_WRITE_BUDGET: D1_WRITE_BUDGET is a whole number/],
      [{ CLCK_UNIQUE_VISITORS: "yes" }, /CLCK_UNIQUE_VISITORS: UNIQUE_VISITORS is on or off/],
    ];
    for (const [extra, problem] of cases) {
      const res = apply(build(extra));
      expect(res.text, JSON.stringify(extra)).toBeUndefined();
      expect(res.problems, JSON.stringify(extra)).toEqual(
        expect.arrayContaining([expect.stringMatching(problem)]),
      );
    }
    // Every problem at once, so one failed build lists them all.
    const none = apply({ WORKERS_CI: "1", CLCK_ROUTES: "links.example.com" });
    expect(none.problems?.length).toBe(3);
    expect(parseRoutes("a.example.org, b.example.org")).toEqual({
      hosts: ["a.example.org", "b.example.org"],
    });
    expect(
      parseRoutes(Array.from({ length: 51 }, (_, i) => `d${i}.example.org`).join(",")),
    ).toEqual({
      problem: expect.stringContaining("more than 50"),
    });
  });

  it("deploys only the production branch: a build of another branch would use the same database", () => {
    expect(apply(build({ WORKERS_CI_BRANCH: "feature/x" })).problems).toEqual([
      expect.stringMatching(
        /branch feature\/x\. Only main deploys\. Turn off the builds of other branches/,
      ),
    ]);
    expect(
      apply(build({ WORKERS_CI_BRANCH: "live", CLCK_PRODUCTION_BRANCH: "live" })).problems,
    ).toBeUndefined();
    expect(
      apply(build({ WORKERS_CI_BRANCH: "main", CLCK_PRODUCTION_BRANCH: "live" })).problems,
    ).toEqual([expect.stringContaining("Only live deploys")]);
  });

  it("knows every build variable that docs/setup.md lists, and no other", () => {
    const doc = readFileSync("docs/setup.md", "utf8");
    const start = doc.indexOf("## Deploy from GitHub");
    expect(start).toBeGreaterThan(0);
    const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
    const named = new Set([...section.matchAll(/`(CLCK_[A-Z0-9_]+)`/g)].map((m) => m[1]));
    const known: string[] = [...BUILD_VARIABLES.required, ...BUILD_VARIABLES.optional];
    // The overrides are one row of the table (`CLCK_<NAME>`), so they need not be named.
    const overrides = VAR_OVERRIDES.map((n: string) => `CLCK_${n}`);
    for (const name of known.filter((n) => !overrides.includes(n))) {
      expect(named.has(name), name).toBe(true);
    }
    for (const name of named) expect(known.includes(name as string), name).toBe(true);
    for (const name of VAR_OVERRIDES) expect(section, name).toContain(`\`${name}\``);
  });
});

describe("ciConfig", () => {
  const copy = () => {
    const dir = mkdtempSync(join(tmpdir(), "clck-ci-"));
    const path = join(dir, "wrangler.jsonc");
    writeFileSync(path, REPO_CONFIG);
    return path;
  };

  it("changes nothing on a computer, or in a build without CLCK_ variables", () => {
    const path = copy();
    const printed: string[] = [];
    const print = (t: string) => printed.push(t);
    expect(ciConfig({ configPath: path, env: { CLCK_PLAN: "paid" }, print, warn: print })).toBe(0);
    expect(printed).toEqual([]);
    expect(ciConfig({ configPath: path, env: { WORKERS_CI: "1" }, print, warn: print })).toBe(0);
    expect(printed.join("\n")).toContain("uses wrangler.jsonc as it is in the repository");
    expect(readFileSync(path, "utf8")).toBe(REPO_CONFIG);
  });

  it("stops the deploy and writes nothing when a value is not valid", () => {
    const path = copy();
    const warned: string[] = [];
    const code = ciConfig({
      configPath: path,
      env: build({ CLCK_ROUTES: "links.example.com" }),
      print: () => {},
      warn: (t: string) => warned.push(t),
    });
    expect(code).toBe(1);
    expect(warned.join("\n")).toContain("The build stopped before any change.");
    expect(readFileSync(path, "utf8")).toBe(REPO_CONFIG);
  });

  it("writes the file in a build with valid build variables", () => {
    const path = copy();
    expect(ciConfig({ configPath: path, env: build(), print: () => {}, warn: () => {} })).toBe(0);
    expect(parseJsonc(readFileSync(path, "utf8")).vars.PRIMARY_DOMAIN).toBe("go.example.org");
  });

  it("as a script, does nothing outside a build", () => {
    const env = { ...process.env };
    delete env.WORKERS_CI;
    const run = spawnSync(process.execPath, [resolve("scripts/ci-config.mjs")], {
      encoding: "utf8",
      env,
    });
    expect(run.status).toBe(0);
    expect(run.stdout + run.stderr).toBe("");
    expect(readFileSync("wrangler.jsonc", "utf8")).toBe(REPO_CONFIG);
  });
});

describe("check-config in a build with build variables", () => {
  it("stops on the example PRIMARY_DOMAIN, which is only a warning on a computer", () => {
    const config = parseJsonc(REPO_CONFIG);
    config.d1_databases[0].database_id = DB_ID;
    expect(checkConfig(config)).toEqual([]);
    expect(checkConfig(config, { build: true })).toEqual([
      expect.stringContaining("links.example.com"),
    ]);
    config.vars.PRIMARY_DOMAIN = "go.example.org";
    expect(checkConfig(config, { build: true })).toEqual([
      expect.stringContaining("is not one of the routes patterns"),
    ]);
  });

  it("warns about a GITHUB_REPO that is not owner/name", () => {
    const config = parseJsonc(apply(build()).text);
    config.vars.GITHUB_REPO = "github.com/me/clck";
    expect(configWarnings(config)).toEqual([expect.stringContaining("Update on GitHub")]);
    config.vars.GITHUB_REPO = "";
    expect(configWarnings(config)).toEqual([]);
  });
});

describe("shared/github-repo.mjs", () => {
  it("takes owner/name only, and links to github.com only", () => {
    for (const ok of ["coywolf-llc/clck", "a/b", "my-name/clck.io", "x1/my_repo-2"]) {
      expect(githubRepo(ok), ok).toBe(ok);
      expect(githubRepoUrl(ok)).toBe(`https://github.com/${ok}`);
    }
    expect(githubRepo("  me/clck \n")).toBe("me/clck");
    for (const bad of [
      null,
      42,
      "",
      "me",
      "me/",
      "/clck",
      "-me/clck",
      "me-/clck",
      "me/clck/tree/main",
      "me/.",
      "me/..",
      "me/clck#x",
      "me/clck?x",
      "me/cl ck",
      "@me/clck",
      "evil.example/clck",
      `${"a".repeat(40)}/clck`,
      `me/${"a".repeat(101)}`,
      "https://github.com/me/clck",
    ]) {
      expect(githubRepo(bad), String(bad)).toBeNull();
      expect(githubRepoUrl(bad)).toBeNull();
    }
  });
});
