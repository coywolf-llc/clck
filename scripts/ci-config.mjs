// The first step of `npm run deploy`. It runs only in a build of Cloudflare Workers Builds
// (WORKERS_CI=1, docs/setup.md, "Deploy from GitHub"). It writes the settings of this install
// into the build's own copy of wrangler.jsonc, from the build variables of the Worker, so the
// repository (a public fork) never holds them. A deploy on a computer never runs it.
//
// Two kinds of build:
// - With build variables (any name that starts with CLCK_): every required variable must be
//   there and valid. A missing, unknown, or placeholder value stops the build before anything
//   changes, so a build can never deploy the example values or detach a custom domain. The
//   custom domain check (scripts/sync-routes.mjs) and scripts/check-config.mjs are strict too.
// - Without them: the build uses wrangler.jsonc as it is in the repository (a copy that keeps its
//   settings in the file, such as a copy of the Deploy button), as before.
//
// It prints no ID and no value of a secret: only the hostnames, the plan, and which values were
// set. The database ID and the account ID are not secrets, but a build log does not need them.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubRepo } from "../shared/github-repo.mjs";
import { varProblem } from "./cf.mjs";
import { parseJsonc } from "./jsonc.mjs";
import { normalizeHostname } from "./lib/hostname.mjs";
import { PLAN_NAMES, PLAN_VARS } from "./lib/limits.mjs";
import { setDatabaseId, setRoutes, setTopLevelString, setVar } from "./lib/wrangler-config.mjs";

export const PREFIX = "CLCK_";
export const PLACEHOLDER_DOMAIN = "links.example.com";

/** The vars of src/config.ts that a build variable CLCK_<NAME> sets, after the plan values. */
export const VAR_OVERRIDES = Object.freeze([
  "UNIQUE_VISITORS",
  "LINK_HEALTH",
  "RAW_CLICK_RETENTION_DAYS",
  "D1_WRITE_BUDGET",
  "MAX_CLICKS_PER_DAY",
  "STORAGE_GUARD_MB",
]);

/** Every build variable of a build with build variables. Any other CLCK_ name stops the build. */
export const BUILD_VARIABLES = Object.freeze({
  required: Object.freeze(["CLCK_D1_DATABASE_ID", "CLCK_ROUTES", "CLCK_PLAN"]),
  optional: Object.freeze([
    "CLCK_ACCOUNT_ID",
    "CLCK_WORKER_NAME",
    "CLCK_GITHUB_REPO",
    "CLCK_PRODUCTION_BRANCH",
    ...VAR_OVERRIDES.map((name) => `${PREFIX}${name}`),
  ]),
});

/** At most this many domains in CLCK_ROUTES. */
export const MAX_ROUTES = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ZERO_ID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,255}$/;

/** True in a build of Cloudflare Workers Builds. */
export function inWorkersBuild(env) {
  const value = String(env?.WORKERS_CI ?? "")
    .trim()
    .toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
}

/**
 * `local` (not a build of Workers Builds), `committed` (a build without CLCK_ variables: the
 * file as it is in the repository), or `variables` (a build with CLCK_ variables).
 */
export function buildKind(env) {
  if (!inWorkersBuild(env)) return "local";
  return Object.keys(env ?? {}).some((k) => k.startsWith(PREFIX)) ? "variables" : "committed";
}

/** The hostnames of CLCK_ROUTES (comma-separated), or the problem. */
export function parseRoutes(value) {
  const items = String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (items.length === 0) return { problem: "CLCK_ROUTES has no domain." };
  if (items.length > MAX_ROUTES) {
    return { problem: `CLCK_ROUTES has more than ${MAX_ROUTES} domains.` };
  }
  const hosts = [];
  for (const item of items) {
    const host = normalizeHostname(item);
    // Only a plain hostname: no scheme, path, port, or capital letters to guess about.
    if (!host || host !== item) {
      return {
        problem: `CLCK_ROUTES has "${item.slice(0, 100)}", which is not a hostname. Write the hostnames in lowercase, separated by commas, for example links.example.org,go.example.org.`,
      };
    }
    if (host === PLACEHOLDER_DOMAIN) {
      return { problem: `CLCK_ROUTES still has the example domain ${PLACEHOLDER_DOMAIN}.` };
    }
    if (hosts.includes(host)) return { problem: `CLCK_ROUTES has ${host} two times.` };
    hosts.push(host);
  }
  return { hosts };
}

/**
 * Applies the build variables to the text of wrangler.jsonc. Returns the new text and the lines
 * to print, or the problems (and then no text). Pure: it reads no file and no clock.
 */
export function applyBuildVariables(text, env) {
  const problems = [];
  const value = (name) => (typeof env[name] === "string" ? env[name].trim() : "");
  const known = new Set([...BUILD_VARIABLES.required, ...BUILD_VARIABLES.optional]);
  for (const name of Object.keys(env).sort()) {
    if (name.startsWith(PREFIX) && !known.has(name)) {
      problems.push(
        `${name} is not a build variable of CLCK. Check its name in docs/setup.md, "Deploy from GitHub".`,
      );
    }
  }
  for (const name of BUILD_VARIABLES.required) {
    if (value(name) === "") problems.push(`${name} is missing or empty.`);
  }

  const databaseId = value("CLCK_D1_DATABASE_ID").toLowerCase();
  if (databaseId !== "" && (!UUID.test(databaseId) || ZERO_ID.test(databaseId))) {
    problems.push(
      "CLCK_D1_DATABASE_ID is not the ID of a D1 database (a UUID, not the all-zero placeholder).",
    );
  }
  const routes = value("CLCK_ROUTES") === "" ? null : parseRoutes(value("CLCK_ROUTES"));
  if (routes?.problem) problems.push(routes.problem);
  const plan = value("CLCK_PLAN").toLowerCase();
  if (plan !== "" && !Object.hasOwn(PLAN_VARS, plan)) {
    problems.push("CLCK_PLAN is free (Workers Free plan) or paid (Workers Paid plan).");
  }
  const accountId = value("CLCK_ACCOUNT_ID").toLowerCase();
  if (accountId !== "" && !ACCOUNT_ID.test(accountId)) {
    problems.push("CLCK_ACCOUNT_ID is a 32-character account ID.");
  }
  const workerName = value("CLCK_WORKER_NAME");
  if (workerName !== "" && !WORKER_NAME.test(workerName)) {
    problems.push(
      "CLCK_WORKER_NAME is the name of the Worker: lowercase letters, digits, and hyphens.",
    );
  }
  const repo = value("CLCK_GITHUB_REPO");
  if (repo !== "" && githubRepo(repo) === null) {
    problems.push("CLCK_GITHUB_REPO is the repository as owner/name, for example my-name/clck.");
  }
  const branch = value("CLCK_PRODUCTION_BRANCH") || "main";
  if (!BRANCH.test(branch)) problems.push("CLCK_PRODUCTION_BRANCH is not a branch name.");
  const built = typeof env.WORKERS_CI_BRANCH === "string" ? env.WORKERS_CI_BRANCH.trim() : "";
  if (built !== "" && built !== branch) {
    problems.push(
      `This build is for the branch ${built.slice(0, 100)}. Only ${branch} deploys. Turn off the builds of other branches (docs/setup.md, "Deploy from GitHub").`,
    );
  }
  if (problems.length > 0) return { problems };

  let next = text;
  const hosts = routes.hosts;
  next = setDatabaseId(next, databaseId);
  next = setRoutes(
    next,
    hosts.map((pattern) => ({ pattern, custom_domain: true })),
  );
  next = setVar(next, "PRIMARY_DOMAIN", hosts[0]);
  for (const [name, v] of Object.entries(PLAN_VARS[plan])) next = setVar(next, name, v);
  if (accountId !== "") {
    next = setTopLevelString(next, "account_id", accountId);
    next = setVar(next, "CF_ACCOUNT_ID", accountId);
  }
  if (workerName !== "") {
    next = setTopLevelString(next, "name", workerName);
    next = setVar(next, "WORKER_NAME", workerName);
  }
  if (repo !== "") next = setVar(next, "GITHUB_REPO", repo);

  const set = [];
  const config = parseJsonc(next);
  for (const name of VAR_OVERRIDES) {
    const raw = value(`${PREFIX}${name}`);
    if (raw === "") continue;
    const v = name === "UNIQUE_VISITORS" || name === "LINK_HEALTH" ? raw.toLowerCase() : raw;
    const problem = varProblem(name, v, config);
    if (problem) {
      problems.push(`${PREFIX}${name}: ${problem}`);
      continue;
    }
    next = setVar(next, name, v);
    set.push(name);
  }
  if (problems.length > 0) return { problems };

  const lines = [
    "Settings from the build variables (CLCK_):",
    `- Primary domain: ${hosts[0]}`,
    `- Custom domains: ${hosts.join(", ")}`,
    `- Daily limits: ${PLAN_NAMES[plan]}${set.some((n) => n in PLAN_VARS[plan]) ? ", with your own values" : ""}`,
    "- D1 database ID: set",
    `- Account ID: ${accountId === "" ? "not set (the only account of the build token)" : "set"}`,
  ];
  if (workerName !== "") lines.push(`- Worker name: ${workerName}`);
  if (repo !== "") lines.push(`- Repository for "Update on GitHub": ${repo}`);
  if (set.length > 0) lines.push(`- Also set: ${set.join(", ")}`);
  return { text: next, lines };
}

/**
 * Runs the step. Returns the exit code: 0 to go on, 1 to stop the deploy. Changes the file only
 * in a build with build variables, and only when every value is valid.
 */
export function ciConfig({ configPath, env, print = console.log, warn = console.error }) {
  const kind = buildKind(env);
  if (kind === "local") return 0;
  if (kind === "committed") {
    print(
      'No CLCK_ build variables: this build uses wrangler.jsonc as it is in the repository. See docs/setup.md, "Deploy from GitHub".',
    );
    return 0;
  }
  const text = readFileSync(configPath, "utf8");
  let result;
  try {
    result = applyBuildVariables(text, env);
  } catch (error) {
    result = { problems: [error instanceof Error ? error.message : String(error)] };
  }
  if (result.problems) {
    warn("The build stopped before any change. Fix the build variables of the Worker first:\n");
    for (const p of result.problems) warn(`- ${p}`);
    warn('\nSee docs/setup.md, "Deploy from GitHub".');
    return 1;
  }
  writeFileSync(configPath, result.text);
  for (const line of result.lines) print(line);
  print("");
  return 0;
}

/** True when this file is the script that Node.js runs (not an import). */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exit(
    ciConfig({
      configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
      env: process.env,
    }),
  );
}
