// Runs at the start of `npm run deploy`. Stops with a clear message when
// wrangler.jsonc still has a placeholder value that would make the deploy fail.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CRONS } from "../shared/crons.mjs";
import { githubRepo } from "../shared/github-repo.mjs";
import { varProblem } from "./cf.mjs";
import { buildKind } from "./ci-config.mjs";
import { parseJsonc } from "./jsonc.mjs";
import { limitsLine, limitWarnings } from "./lib/limits.mjs";

/**
 * The vars that src/config.ts reads. A value that is not valid does not stop the deploy:
 * the Worker then uses the default (for UNIQUE_VISITORS: off).
 */
const CHECKED_VARS = [
  "UNIQUE_VISITORS",
  "LINK_HEALTH",
  "RAW_CLICK_RETENTION_DAYS",
  "D1_WRITE_BUDGET",
  "MAX_CLICKS_PER_DAY",
  "STORAGE_GUARD_MB",
];

/**
 * Problems that stop the deploy. With `build` (a build of Cloudflare Workers Builds with build
 * variables, scripts/ci-config.mjs), the example PRIMARY_DOMAIN and a PRIMARY_DOMAIN that is not
 * in `routes` stop it too: no person reads a warning in a build.
 */
export function checkConfig(config, { build = false } = {}) {
  const problems = [];
  const db = config.d1_databases?.find((d) => d.binding === "DB");
  if (!db) {
    problems.push("wrangler.jsonc has no D1 database with the binding DB.");
  } else if (!db.database_id || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(db.database_id)) {
    problems.push(
      "d1_databases[0].database_id is still the placeholder. Run `npx wrangler d1 create clck` and copy the database_id into wrangler.jsonc. See docs/setup.md, steps 3 and 4.",
    );
  }
  if (config.observability?.enabled !== false) {
    problems.push("observability.enabled must be false. Request logs can contain IP addresses.");
  }
  // Without the flag, a webhook request to a host of the Worker's own zone goes straight to
  // the zone's origin server and skips the zone's security settings (docs/spec.md, section 4).
  // A merge of `git pull` can drop the line from an owner's wrangler.jsonc.
  if (
    !Array.isArray(config.compatibility_flags) ||
    !config.compatibility_flags.includes("global_fetch_strictly_public")
  ) {
    problems.push(
      'compatibility_flags must have "global_fetch_strictly_public". Webhook requests need it. Add `"compatibility_flags": ["global_fetch_strictly_public"],` after compatibility_date. See docs/setup.md, "Update".',
    );
  }
  // The Worker starts a run only for these two exact expressions (src/cron/index.ts). A merge
  // of `git pull` can keep the old list with one trigger, and then the checks run never runs.
  const crons = Array.isArray(config.triggers?.crons) ? config.triggers.crons : [];
  const missing = CRONS.filter((c) => !crons.includes(c));
  if (missing.length > 0) {
    problems.push(
      `triggers.crons must have both "${CRONS[0]}" (the daily job) and "${CRONS[1]}" (the checks run). Missing: ${missing.map((c) => `"${c}"`).join(", ")}. Set it to \`"triggers": { "crons": ["${CRONS[0]}", "${CRONS[1]}"] },\`. See docs/setup.md, "Update".`,
    );
  }
  if (build) problems.push(...primaryDomainProblems(config));
  return problems;
}

/** The problems of PRIMARY_DOMAIN and `routes`. A warning on a computer, a stop in a build. */
function primaryDomainProblems(config) {
  const primary = config.vars?.PRIMARY_DOMAIN;
  const patterns = (config.routes ?? []).map((r) => (typeof r === "string" ? r : r?.pattern));
  if (!primary || primary === "links.example.com") {
    return [
      "vars.PRIMARY_DOMAIN is still the example value (links.example.com). Set it to your own domain, or the admin and passkeys do not work. See docs/setup.md.",
    ];
  }
  if (!patterns.includes(primary)) {
    return [
      `vars.PRIMARY_DOMAIN (${primary}) is not one of the routes patterns. Add it to routes, or the admin cannot be reached.`,
    ];
  }
  return [];
}

/** Things that do not stop the deploy, but that the owner should check. */
export function configWarnings(config) {
  const warnings = [...primaryDomainProblems(config)];
  const workerName = config.vars?.WORKER_NAME;
  if (workerName !== undefined && workerName !== config.name) {
    warnings.push(
      `vars.WORKER_NAME (${workerName}) is not the Worker name (${config.name}). The Cloudflare screen in the admin uses WORKER_NAME. Set it to ${config.name}.`,
    );
  }
  for (const name of CHECKED_VARS) {
    const value = config.vars?.[name];
    // A missing var has its default, which fits the Workers Free plan.
    if (value === undefined) continue;
    // The Worker trims the values, and reads UNIQUE_VISITORS and LINK_HEALTH without case.
    const text = String(value).trim();
    const onOff = name === "UNIQUE_VISITORS" || name === "LINK_HEALTH";
    const problem = varProblem(name, onOff ? text.toLowerCase() : text, config);
    if (problem) {
      // UNIQUE_VISITORS is on only for `on`. LINK_HEALTH is off only for `off`.
      const fallback =
        name === "UNIQUE_VISITORS" ? "off" : name === "LINK_HEALTH" ? "on" : "its default";
      warnings.push(
        `vars.${name} (${JSON.stringify(value)}) is not valid, so the Worker uses ${fallback}. ${problem}`,
      );
    }
  }
  // "Update on GitHub" in the admin links to this repository (shared/github-repo.mjs).
  const repo = config.vars?.GITHUB_REPO;
  if (repo !== undefined && String(repo).trim() !== "" && githubRepo(repo) === null) {
    warnings.push(
      `vars.GITHUB_REPO (${JSON.stringify(String(repo).slice(0, 120))}) is not owner/name, so the admin shows no "Update on GitHub" link.`,
    );
  }
  // Limits that do not fit together (src/budget.ts).
  warnings.push(...limitWarnings(config.vars));
  return warnings;
}

/**
 * The limits that this deploy uses, in one line. An update (`git pull`) can add the limit
 * vars with the Workers Free plan values, so every deploy says which limits are active.
 */
export function limitsNote(config) {
  return limitsLine(config.vars);
}

/** True when this file is the script that Node.js runs (not an import). */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    // Real paths, so that spaces, symlinks, and Windows paths compare equal.
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const config = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  const build = buildKind(process.env) === "variables";
  // In a build, the PRIMARY_DOMAIN problems are in the stop below, not warnings too.
  const warnings = configWarnings(config).filter(
    (w) => !build || !w.startsWith("vars.PRIMARY_DOMAIN"),
  );
  for (const w of warnings) console.warn(`WARNING: ${w}\n`);
  console.log(`${limitsNote(config)}\n`);
  const problems = checkConfig(config, { build });
  if (problems.length > 0) {
    console.error("The deploy stopped. Fix wrangler.jsonc first:\n");
    for (const p of problems) console.error(`- ${p}`);
    process.exit(1);
  }
}
