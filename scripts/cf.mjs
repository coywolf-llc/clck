// `npm run cf -- <command>`: changes to the CLCK Worker that the admin never makes.
//
// It uses the setup token in CLOUDFLARE_API_TOKEN from your shell and never stores it.
// Secrets go to `wrangler secret` through stdin. Variables are changed in wrangler.jsonc
// and deployed, so the file stays the source of truth and a later deploy does not undo
// the change. Run `npm run cf -- help` for the commands.

import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { githubRepo } from "../shared/github-repo.mjs";
import { inspectAdminToken } from "../shared/token-policy.mjs";
import { parseJsonc } from "./jsonc.mjs";
import {
  attachWorkerDomain,
  CfError,
  createCf,
  detachWorkerDomain,
  dnsConflicts,
  getD1Replication,
  listAccounts,
  listZones,
  setD1Replication,
  workerDomains,
  zoneForHost,
} from "./lib/cf-api.mjs";
import { backupAndDeleteRecords, restoreDnsRecords } from "./lib/dns-backup.mjs";
import { normalizeHostname } from "./lib/hostname.mjs";
import { createIo } from "./lib/io.mjs";
import { limitWarnings } from "./lib/limits.mjs";
import { ADMIN_TOKEN_PERMISSIONS, printPermissions } from "./lib/permissions.mjs";
import {
  APP_HOLDS_LEVEL,
  LINK_RULES_LEVEL,
  schemaLevel,
  tagLevel,
  versionTag,
} from "./lib/schema-level.mjs";
import {
  childEnv,
  deleteSecret,
  putSecret,
  run,
  runWrangler,
  secretNames,
} from "./lib/wrangler.mjs";
import {
  addCustomDomainRoute,
  removeRoute,
  routePatterns,
  setVar,
} from "./lib/wrangler-config.mjs";

export const USAGE = `Usage: npm run cf -- <command>

Secrets (values are never shown, except a new random ENCRYPTION_KEY or SETUP_TOKEN, one time):
  secrets list
  secrets set <NAME> [--random] [--confirm <NAME>]
  secrets delete <NAME> [--confirm <NAME>]

Variables (edits wrangler.jsonc, then offers to deploy):
  vars list
  vars set <NAME> <VALUE> [--deploy | --no-deploy] [--confirm <NAME>]

Versions:
  versions list
  rollback [<version-id>] [--confirm rollback] [--confirm "turn off app holds"]
           [--confirm "turn off link rules"]

Custom domains:
  domains list
  domains add <hostname> [--yes]
  domains remove <hostname> [--confirm <hostname>]

Read replicas of the D1 database (optional, off by default):
  replicas status
  replicas on [--yes]
  replicas off [--yes]

Set CLOUDFLARE_API_TOKEN to your setup token first. See docs/setup.md.`;

/** Secrets that need care. */
export const SECRET_RULES = {
  ENCRYPTION_KEY: {
    minLength: 32,
    noDelete: true,
    typed: true,
    showRandom: true,
    warning:
      "ENCRYPTION_KEY encrypts the authenticator-app secrets and is part of every password hash. A new value makes every authenticator app and every password stop working. Users then sign in with a passkey or a recovery code and set them up again. Keep a copy of the key in a password manager.",
  },
  SESSION_SECRET: {
    minLength: 32,
    noDelete: true,
    typed: true,
    warning:
      'A new SESSION_SECRET signs everyone out, and every "Trust this browser" stops working.',
  },
  CF_API_TOKEN: {
    typed: true,
    noRandom: true,
    warning:
      "The Cloudflare screen in the admin uses this token. A token without the needed permissions turns parts of that screen off. Deleting it turns the screen off.",
  },
  // The Worker refuses a SETUP_TOKEN with fewer than 16 characters.
  SETUP_TOKEN: { minLength: 16, showRandom: true },
};

const SECRET_NAMES = [
  "SETUP_TOKEN",
  "SESSION_SECRET",
  "ENCRYPTION_KEY",
  "CF_API_TOKEN",
  "FATHOM_API_TOKEN",
  "SAFE_BROWSING_API_KEY",
];

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export const ROLLBACK_WARNING =
  "A rollback brings back the code of that version and also its secrets and variables. For example, an older SESSION_SECRET signs everyone out, an older ENCRYPTION_KEY stops authenticator apps and passwords that were set after it, and an older CF_API_TOKEN can be a token that you replaced. Check the secrets after the rollback. The database and the Cron Triggers do not go back: an older version runs on the newer database, and it ignores every rule of a link that it does not know. A version from before apps, or from before the link rules, needs one more typed text for each: the command reads the mark of the version and says which.";

/** The text that the owner types to go back to a version from before the link rules. */
export const LINK_RULES_PHRASE = "turn off link rules";

export const LINK_RULES_WARNING =
  "This version is from before the link rules, or it has no mark that says which rules it knows. A version from before the link rules ignores them all: links with a password redirect without the password form, expired links and links at their click limit redirect again, links with targeting or an A/B test send everyone to the main destination, and links that Google Safe Browsing flagged redirect without the warning page. The daily job also runs twice a day, because the second Cron Trigger stays. Nothing is deleted: the rules work again after the next npm run deploy.";

/** The text that the owner types to go back to a version from before apps (Phase 6). */
export const APP_HOLDS_PHRASE = "turn off app holds";

export const APP_HOLDS_WARNING =
  "This version is from before apps, or it has no mark that says what it knows. A version from before apps ignores the hold on the links that apps made (app_hold): its daily link health check sends requests to the destinations of those links, also to a destination that an AI model chose. It also ignores OAuth and /api/mcp: there is no approval screen, and every app gets 401 until the next npm run deploy. The approvals stay. On such a version, a user or a domain with app approvals cannot be removed until the next npm run deploy. It also lets a link take the slug .well-known, which stops working after the next update. Before you go on, list the links that apps made (docs/setup.md, Roll back), and delete or check each one that you do not trust. Nothing is deleted by the rollback: apps and the holds work again after the next npm run deploy.";

/** What `replicas on` says before it asks (docs/setup.md, "Read replicas (optional)"). */
export const REPLICAS_ON_NOTES = [
  "Read replicas keep a read-only copy of the whole D1 database (links, clicks, and accounts) in every replica region of Cloudflare: ENAM, WNAM, WEUR, EEUR, APAC, and OC. Redirects then read the copy near the visitor. Cloudflare does not bill extra for replicas.",
  "A link that you changed a moment ago can redirect the old way for a moment, until the copy near the visitor catches up: an old destination, a redirect after a delete, or a first rule (a password, an expiry, a click limit, targeting, or a Safe Browsing flag) that is not checked yet. A link with a rule, and a link that is not found, are always read from the primary database.",
  "Turning read replicas off again takes up to 24 hours.",
];

/** What `replicas off` says before it asks. */
export const REPLICAS_OFF_NOTES = [
  "Turning read replicas off takes up to 24 hours. Until then, some redirects can still read a copy.",
];

const PLACEHOLDER_DATABASE = "00000000-0000-0000-0000-000000000000";
const DATABASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ID of the D1 database in wrangler.jsonc (binding DB), or null for none or the placeholder. */
export function databaseIdOf(config) {
  const entry = (config.d1_databases ?? []).find((d) => d.binding === "DB");
  const id = typeof entry?.database_id === "string" ? entry.database_id.trim() : "";
  return DATABASE_ID.test(id) && id !== PLACEHOLDER_DATABASE ? id : null;
}

/** Compares two hostnames without case. */
export function sameHost(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a.trim().toLowerCase() === b.trim().toLowerCase()
  );
}

export const PRIMARY_DOMAIN_WARNING =
  "Passkeys are bound to the primary domain. After this change, every passkey stops working and sign-in moves to the new domain. Users sign in with a password and an authenticator code, or a recovery code, and then add a new passkey. The new domain must already be attached to the Worker.";

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "confirm" || key === "account" || key === "domain" || key === "plan") {
        flags[key] = argv[i + 1];
        // --confirm can be given more than once (setup can need several names).
        if (key === "confirm") flags.confirmed = [...(flags.confirmed ?? []), argv[i + 1]];
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

/** Problems with a variable value, or null. */
export function varProblem(name, value, config) {
  if (!NAME.test(name)) return "A variable name has capital letters, digits, and _ only.";
  if (SECRET_NAMES.includes(name)) {
    return `${name} is a secret. Use: npm run cf -- secrets set ${name}`;
  }
  if (name === "UNIQUE_VISITORS" && value !== "on" && value !== "off") {
    return "UNIQUE_VISITORS is on or off.";
  }
  if (name === "LINK_HEALTH" && value !== "on" && value !== "off") {
    return "LINK_HEALTH is on or off.";
  }
  // The same ranges as src/config.ts. The Worker uses the default for any other value.
  if (name === "RAW_CLICK_RETENTION_DAYS") {
    const n = Number(value);
    if (!/^\d{1,10}$/.test(value) || n < 2 || n > 3650) {
      return "RAW_CLICK_RETENTION_DAYS is a whole number of days, 2 to 3650.";
    }
  }
  if (["D1_WRITE_BUDGET", "MAX_CLICKS_PER_DAY", "STORAGE_GUARD_MB"].includes(name)) {
    if (!/^\d{1,10}$/.test(value) || Number(value) > 1_000_000_000) {
      return `${name} is a whole number from 0 to 1000000000. 0 means no limit.`;
    }
  }
  if (name === "PRIMARY_DOMAIN") {
    const host = normalizeHostname(value);
    if (!host || host !== value)
      return "PRIMARY_DOMAIN is a hostname, for example links.example.com.";
    if (!routePatterns(config).some((p) => sameHost(p, host))) {
      return `${host} is not in routes. Attach it first: npm run cf -- domains add ${host}`;
    }
  }
  if (name === "WORKER_NAME" && value !== config.name) {
    return `WORKER_NAME must match "name" in wrangler.jsonc (${config.name}).`;
  }
  if (name === "CF_ACCOUNT_ID" && value !== "" && !/^[a-f0-9]{32}$/.test(value)) {
    return "CF_ACCOUNT_ID is a 32-character account ID, or empty.";
  }
  if (name === "GITHUB_REPO" && value !== "" && githubRepo(value) === null) {
    return "GITHUB_REPO is the repository as owner/name, for example my-name/clck, or empty.";
  }
  if (value.length > 1000) return "The value is too long.";
  return null;
}

/**
 * Typed confirmation: the owner types the name, or passes --confirm <name>. `--yes`
 * never counts. An empty name can never be confirmed. Setup uses the same helper.
 * Every refusal says so, also a typed text that does not match and an empty answer, so
 * the owner never wonders whether the command ran. The typed text is never printed.
 */
export async function typedConfirm(io, flags, expected, warning) {
  io.print("");
  io.print(`WARNING: ${warning}`);
  if (typeof expected !== "string" || expected.trim() === "") {
    io.warn("There is no name to confirm, so nothing changed.");
    return false;
  }
  const given = flags.confirmed ?? (flags.confirm !== undefined ? [flags.confirm] : []);
  if (given.length > 0) {
    if (given.includes(expected)) return true;
    io.warn(`--confirm must be ${expected}.`);
    return false;
  }
  if (!io.interactive) {
    io.warn(`To confirm without a terminal, add --confirm ${expected}.`);
    return false;
  }
  if (await io.typed(expected)) return true;
  io.warn(`The text did not match ${expected}, so this change was not made.`);
  return false;
}

export function randomSecret(bytes = randomBytes) {
  return bytes(32).toString("base64");
}

/** The shared setup: token, config, account, Worker name, and wrangler options. */
async function context(deps) {
  const token = (deps.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!token) {
    throw new Error(
      "Set CLOUDFLARE_API_TOKEN to your setup token first. It stays in your shell; this tool never stores it. See docs/setup.md.",
    );
  }
  const config = parseJsonc(readFileSync(deps.configPath, "utf8"));
  const cf = createCf(token, { fetch: deps.fetch });
  let accountId = (deps.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim() || config.account_id || null;
  if (!accountId) {
    const accounts = await listAccounts(cf);
    if (accounts.length !== 1) {
      throw new Error(
        "The token can see more than one account. Set CLOUDFLARE_ACCOUNT_ID, or run npm run setup.",
      );
    }
    accountId = accounts[0].id;
  }
  const wrangler = {
    spawn: deps.spawn,
    cwd: dirname(deps.configPath),
    env: childEnv(deps.env, { token, accountId }),
  };
  return { token, config, cf, accountId, worker: config.name, wrangler };
}

/**
 * Checks an admin token before it is stored in the Worker. It is the same read-only
 * check that the admin runs before every change (shared/token-policy.mjs): the token
 * must work, it must not be the setup token, and every one of its permissions must be on
 * the admin allow-list, for this account and its zones only. Returns the problem, or
 * null. A check that fails for any reason is a problem: the token is not stored.
 */
export async function checkAdminToken(adminToken, { setupToken, accountId, fetch }) {
  if (!adminToken) return "The token is empty.";
  if (adminToken === setupToken) {
    return "This is your setup token. The admin needs its own, narrower token.";
  }
  const cf = createCf(adminToken, { fetch });
  let zoneIds;
  try {
    zoneIds = (await listZones(cf, accountId)).map((z) => z.id);
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    if (error.kind === "invalid_token") return "Cloudflare does not accept this token.";
    return `Could not list the zones with this token (${error.message}). It needs Zone > Zone > Read.`;
  }
  const check = await inspectAdminToken(cf, { accountId, zoneIds });
  return check.ok ? null : check.message;
}

async function readSecretValue(io, name) {
  const value = await io.askHidden(`Value for ${name} (input hidden):`);
  return value ?? "";
}

async function secretsCommand(sub, args, flags, deps) {
  const { io } = deps;
  const ctx = await context(deps);
  if (sub === "list") {
    const names = await secretNames({ ...ctx.wrangler, worker: ctx.worker });
    if (names.length === 0) io.print("No secrets.");
    for (const n of names) io.print(n);
    return 0;
  }
  const name = args[0];
  if (!name || !NAME.test(name)) {
    io.warn("Name the secret, for example: npm run cf -- secrets set SESSION_SECRET");
    return 1;
  }
  const rule = SECRET_RULES[name] ?? {};
  if (sub === "delete") {
    if (rule.noDelete) {
      io.warn(
        `${name} cannot be deleted. The app needs it. To change it, run: npm run cf -- secrets set ${name}`,
      );
      return 1;
    }
    if (rule.typed) {
      if (!(await typedConfirm(io, flags, name, rule.warning))) return 1;
    } else if (!(await io.confirm(`Delete the secret ${name}?`, false))) {
      return 1;
    }
    await deleteSecret(name, ctx.wrangler);
    io.print(`Deleted ${name}.`);
    return 0;
  }
  if (sub !== "set") {
    io.warn(USAGE);
    return 1;
  }
  if (rule.typed && !(await typedConfirm(io, flags, name, rule.warning))) return 1;
  let value;
  if (flags.random) {
    if (rule.noRandom) {
      io.warn(`${name} cannot be random. Paste the token.`);
      return 1;
    }
    value = randomSecret(deps.randomBytes);
  } else {
    value = await readSecretValue(io, name);
  }
  if (!value) {
    io.warn("No value. Nothing changed.");
    return 1;
  }
  if (rule.minLength && value.length < rule.minLength) {
    io.warn(`${name} needs at least ${rule.minLength} characters. Nothing changed.`);
    return 1;
  }
  if (name === "CF_API_TOKEN") {
    const problem = await checkAdminToken(value, {
      setupToken: ctx.token,
      accountId: ctx.accountId,
      fetch: deps.fetch,
    });
    if (problem) {
      io.warn(`The token was not stored. ${problem}`);
      io.print("The admin token needs these permissions, and no others:");
      printPermissions(io, ADMIN_TOKEN_PERMISSIONS);
      return 1;
    }
  }
  await putSecret(name, value, ctx.wrangler);
  io.print(`Set ${name}. Cloudflare made a new version of the Worker with it.`);
  if (flags.random && rule.showRandom) {
    io.print("");
    io.print(`${name} (shown one time only):`);
    io.print(value);
    if (name === "ENCRYPTION_KEY") io.print("Save it in a password manager now.");
  }
  return 0;
}

async function varsCommand(sub, args, flags, deps) {
  const { io } = deps;
  const text = readFileSync(deps.configPath, "utf8");
  const config = parseJsonc(text);
  if (sub === "list") {
    for (const [k, v] of Object.entries(config.vars ?? {})) io.print(`${k}=${v}`);
    return 0;
  }
  if (sub !== "set" || args.length < 2) {
    io.warn(USAGE);
    return 1;
  }
  const [name, value] = args;
  const problem = varProblem(name, value, config);
  if (problem) {
    io.warn(problem);
    return 1;
  }
  if (name === "PRIMARY_DOMAIN" && !sameHost(value, config.vars?.PRIMARY_DOMAIN)) {
    if (!(await typedConfirm(io, flags, name, PRIMARY_DOMAIN_WARNING))) return 1;
  }
  const next = setVar(text, name, value);
  writeFileSync(deps.configPath, next);
  io.print(`Changed ${name} in wrangler.jsonc.`);
  if (name === "D1_WRITE_BUDGET" || name === "MAX_CLICKS_PER_DAY") {
    // Limits that do not fit together (src/budget.ts). With `--no-deploy`, the next
    // `vars set` can still fix it, so this only warns.
    for (const w of limitWarnings(parseJsonc(next).vars)) io.warn(`WARNING: ${w}`);
  }
  let deploy = Boolean(flags.deploy);
  if (!flags.deploy && !flags["no-deploy"] && io.interactive) {
    deploy = await io.confirm("Deploy now with npm run deploy?", true);
  }
  if (!deploy) {
    io.print("Not deployed. Run npm run deploy to apply it. Commit wrangler.jsonc to keep it.");
    return 0;
  }
  const token = (deps.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const env = token
    ? childEnv(deps.env, { token, accountId: deps.env.CLOUDFLARE_ACCOUNT_ID })
    : deps.env;
  const res = await run("npm", ["run", "deploy"], {
    spawn: deps.spawn,
    env,
    inherit: true,
    cwd: dirname(deps.configPath),
  });
  return res.code === 0 ? 0 : 1;
}

async function domainsCommand(sub, args, flags, deps) {
  const { io } = deps;
  const ctx = await context(deps);
  if (sub === "list") {
    const attached = (await workerDomains(ctx.cf, ctx.accountId, { service: ctx.worker })).filter(
      (d) => d.service === ctx.worker,
    );
    const routes = routePatterns(ctx.config);
    if (attached.length === 0) io.print("No custom domains.");
    for (const d of attached) {
      const inRoutes = routes.some((p) => sameHost(p, d.hostname));
      io.print(`${d.hostname}${inRoutes ? "" : "  (not in routes)"}`);
    }
    return 0;
  }
  const hostname = normalizeHostname(args[0]);
  if (!hostname) {
    io.warn("Type a hostname, for example: npm run cf -- domains add go.example.com");
    return 1;
  }
  const domains = (await workerDomains(ctx.cf, ctx.accountId, { hostname })).filter(
    (d) => d.hostname === hostname,
  );
  const ours = domains.find((d) => d.service === ctx.worker);

  if (sub === "remove") {
    if (sameHost(hostname, ctx.config.vars?.PRIMARY_DOMAIN)) {
      io.warn("The primary domain cannot be removed. Change PRIMARY_DOMAIN first.");
      return 1;
    }
    if (
      !(await typedConfirm(
        io,
        flags,
        hostname,
        `${hostname} stops reaching CLCK. Its short links stop working until you attach it again.`,
      ))
    ) {
      return 1;
    }
    if (ours) await detachWorkerDomain(ctx.cf, ctx.accountId, ours.id);
    const text = readFileSync(deps.configPath, "utf8");
    writeFileSync(deps.configPath, removeRoute(text, hostname));
    io.print(
      ours
        ? `Detached ${hostname} and removed it from routes in wrangler.jsonc.`
        : `${hostname} was not attached. Removed it from routes in wrangler.jsonc.`,
    );
    io.print("To delete its settings in CLCK, remove it in the admin: Domains and API.");
    return 0;
  }

  if (sub !== "add") {
    io.warn(USAGE);
    return 1;
  }
  const other = domains.find((d) => d.service !== ctx.worker);
  if (other) {
    io.warn(`${hostname} is attached to another Worker (${other.service}). Detach it there first.`);
    return 1;
  }
  const zone = zoneForHost(await listZones(ctx.cf, ctx.accountId), hostname);
  if (!zone) {
    io.warn(
      `No zone in this Cloudflare account holds ${hostname}. Add the domain to Cloudflare first.`,
    );
    return 1;
  }
  if (!ours) {
    const conflicts = await dnsConflicts(ctx.cf, zone.id, hostname);
    let backup = null;
    if (conflicts.length > 0) {
      io.print(`These DNS records on ${hostname} stop a custom domain:`);
      for (const r of conflicts) io.print(`  - ${r.type} ${r.name} -> ${r.content ?? ""}`);
      const yes = flags.yes || (await io.confirm("Delete them?", false));
      if (!yes) {
        io.warn("Nothing changed. A custom domain needs these records gone.");
        return 1;
      }
      backup = await backupAndDeleteRecords({
        cf: ctx.cf,
        zone,
        hostname,
        records: conflicts,
        dir: dirname(deps.configPath),
        io,
        now: deps.now?.(),
      });
    }
    try {
      await attachWorkerDomain(ctx.cf, ctx.accountId, {
        hostname,
        service: ctx.worker,
        zoneId: zone.id,
      });
    } catch (error) {
      // The domain is not attached, so put the DNS records back.
      io.warn(`${hostname} was not attached.`);
      await restoreDnsRecords({ cf: ctx.cf, backup, io });
      throw error;
    }
    io.print(
      `Attached ${hostname} to the ${ctx.worker} Worker. The certificate can take a few minutes.`,
    );
  } else {
    io.print(`${hostname} is already attached to the ${ctx.worker} Worker.`);
  }
  const text = readFileSync(deps.configPath, "utf8");
  const next = addCustomDomainRoute(text, hostname);
  if (next !== text) {
    writeFileSync(deps.configPath, next);
    io.print("Added it to routes in wrangler.jsonc, so a deploy keeps it. Commit the file.");
  }
  io.print("Next: in the admin, go to Domains and API and add the domain.");
  return 0;
}

/** The words for a read replication mode. */
function replicationText(mode) {
  if (mode === "auto") return "on (mode auto)";
  if (mode === "disabled") return "off (mode disabled)";
  return `unknown (mode ${mode === null ? "not given" : JSON.stringify(mode)})`;
}

/**
 * Read replicas of the database in wrangler.jsonc (binding DB), with the setup token: `status`
 * reads the mode, `on` and `off` change it after the owner says yes (or `--yes`). The change is
 * one `PATCH` of `read_replication` only. Nothing is deleted, so it is not a typed confirm.
 */
async function replicasCommand(sub, flags, deps) {
  const { io } = deps;
  const ctx = await context(deps);
  const databaseId = databaseIdOf(ctx.config);
  if (!databaseId) {
    io.warn(
      "wrangler.jsonc has no database ID (d1_databases, binding DB). Run npm run setup first.",
    );
    return 1;
  }
  const mode = await getD1Replication(ctx.cf, ctx.accountId, databaseId);
  if (sub === "status") {
    io.print(`Read replicas: ${replicationText(mode)}.`);
    return mode === "auto" || mode === "disabled" ? 0 : 1;
  }
  const want = sub === "on" ? "auto" : "disabled";
  if (mode === want) {
    io.print(`Read replicas are already ${sub}. Nothing changed.`);
    return 0;
  }
  io.print("");
  for (const note of sub === "on" ? REPLICAS_ON_NOTES : REPLICAS_OFF_NOTES) io.print(note);
  const yes = flags.yes || (await io.confirm(`Turn read replicas ${sub}?`, false));
  if (!yes) {
    io.warn("Nothing changed.");
    return 1;
  }
  const now = await setD1Replication(ctx.cf, ctx.accountId, databaseId, want);
  if (now === null) {
    io.print("Cloudflare accepted the change. Check it with: npm run cf -- replicas status");
  } else {
    io.print(`Read replicas: ${replicationText(now)}.`);
  }
  if (sub === "off") io.print("Cloudflare can take up to 24 hours to stop every replica.");
  return now === null || now === want ? 0 : 1;
}

/** The text of a JSON value in the output of wrangler, or null. */
function jsonOf(text, open, close) {
  const start = text.indexOf(open);
  const end = text.lastIndexOf(close);
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * The version that `wrangler rollback` goes back to without a version ID: the version with
 * 100% of the newest deployment before the current one. Null when there is none.
 */
export function defaultRollbackTarget(deployments) {
  if (!Array.isArray(deployments)) return null;
  const sorted = deployments
    .filter((d) => d && typeof d.created_on === "string" && Array.isArray(d.versions))
    .sort((a, b) => b.created_on.localeCompare(a.created_on));
  sorted.shift();
  for (const deployment of sorted) {
    const stable = deployment.versions.find((v) => v && v.percentage === 100);
    if (stable && typeof stable.version_id === "string") return stable.version_id;
  }
  return null;
}

const VERSION_ID = /^[0-9a-f][0-9a-f-]{7,}$/i;

/**
 * Goes back to a version, after the owner typed "rollback". It reads the mark of the target
 * version first (its tag, scripts/lib/schema-level.mjs). A target from before apps
 * (`APP_HOLDS_LEVEL`), or without a mark, needs the exact phrase `APP_HOLDS_PHRASE` too, and a
 * target from before the link rules (`LINK_RULES_LEVEL`), or without a mark, needs that phrase
 * and `LINK_RULES_PHRASE`: each typed, or passed with its own --confirm. `--yes` never counts,
 * an empty text never confirms, and nothing but the phrase confirms. Both checks run before
 * wrangler changes anything. The version ID is always passed to wrangler, so wrangler goes back
 * to the version that was checked.
 */
async function rollback(givenId, flags, deps, ctx) {
  const { io } = deps;
  let id = givenId;
  if (id === undefined) {
    const list = await runWrangler(["deployments", "list", "--json"], ctx.wrangler);
    id = list.code === 0 ? defaultRollbackTarget(jsonOf(list.stdout, "[", "]")) : null;
    if (typeof id !== "string" || !VERSION_ID.test(id)) {
      io.warn(
        "Could not find the version before the current one. Run npm run cf -- versions list, and pass a version ID: npm run cf -- rollback <version-id>",
      );
      return 1;
    }
    io.print(`The version before the current one is ${id}.`);
  }
  const view = await runWrangler(["versions", "view", id, "--json"], ctx.wrangler);
  const version = view.code === 0 ? jsonOf(view.stdout, "{", "}") : null;
  if (!version || typeof version !== "object") {
    io.warn(
      `Could not read the version ${id}, so nothing changed. Run npm run cf -- versions list to see the version IDs.`,
    );
    return 1;
  }
  const level = tagLevel(version.annotations?.["workers/tag"]);
  // The schema level of this code, for a note only. Null when the folder cannot be read.
  let now = null;
  try {
    now = schemaLevel(`${dirname(deps.configPath)}/migrations`);
  } catch {
    now = null;
  }
  const beforeRules = level === null || level < LINK_RULES_LEVEL;
  const beforeApps = level === null || level < APP_HOLDS_LEVEL;
  io.print("");
  if (level === null) {
    io.print(
      `The version ${id} has no schema mark. npm run deploy marks each version since the link rules. A version without a mark is older, or another command made it (for example a secret change).`,
    );
  } else if (beforeRules) {
    io.print(
      `The version ${id} has the schema level ${versionTag(level)}. The link rules start at ${versionTag(LINK_RULES_LEVEL)}, and apps at ${versionTag(APP_HOLDS_LEVEL)}.`,
    );
  } else {
    io.print(
      `The version ${id} has the schema level ${versionTag(level)}: it knows the link rules.`,
    );
    if (beforeApps) {
      io.print(
        `It is from before apps, which start at ${versionTag(APP_HOLDS_LEVEL)}: it does not know the hold on the links that apps made.`,
      );
    }
    if (now !== null && level < now) {
      io.print(
        `It is older than this code (${versionTag(now)}). It ignores what later updates added. See "Update" in docs/setup.md.`,
      );
    }
  }
  // Each text is its own check: a version from before the link rules needs both.
  if (beforeRules && !(await typedConfirm(io, flags, LINK_RULES_PHRASE, LINK_RULES_WARNING))) {
    return 1;
  }
  if (beforeApps && !(await typedConfirm(io, flags, APP_HOLDS_PHRASE, APP_HOLDS_WARNING))) {
    return 1;
  }
  // wrangler shows the version and asks before it rolls back.
  const res = await runWrangler(["rollback", id], { ...ctx.wrangler, inherit: true });
  return res.code === 0 ? 0 : 1;
}

async function versionsCommand(sub, args, flags, deps) {
  const ctx = await context(deps);
  if (sub === "rollback") {
    const id = args[0];
    if (id !== undefined && !VERSION_ID.test(id)) {
      deps.io.warn("A version ID has letters a to f, digits, and hyphens.");
      return 1;
    }
    // `--yes` is not enough: the owner types "rollback" (or passes --confirm rollback).
    if (!(await typedConfirm(deps.io, flags, "rollback", ROLLBACK_WARNING))) return 1;
    return await rollback(id, flags, deps, ctx);
  }
  const res = await runWrangler(["versions", "list"], { ...ctx.wrangler, inherit: true });
  return res.code === 0 ? 0 : 1;
}

export async function runCf(argv, deps) {
  const { positional, flags } = parseArgs(argv);
  const [group, sub, ...args] = positional;
  const { io } = deps;
  try {
    if (group === "secrets" && ["list", "set", "delete"].includes(sub)) {
      return await secretsCommand(sub, args, flags, deps);
    }
    if (group === "vars" && ["list", "set"].includes(sub)) {
      return await varsCommand(sub, args, flags, deps);
    }
    if (group === "domains" && ["list", "add", "remove"].includes(sub)) {
      return await domainsCommand(sub, args, flags, deps);
    }
    if (group === "versions" && sub === "list") {
      return await versionsCommand("list", [], flags, deps);
    }
    if (group === "rollback") {
      return await versionsCommand("rollback", sub ? [sub] : [], flags, deps);
    }
    if (group === "replicas" && [undefined, "status", "on", "off"].includes(sub)) {
      return await replicasCommand(sub ?? "status", flags, deps);
    }
    io.print(USAGE);
    return group === undefined || group === "help" ? 0 : 1;
  } catch (error) {
    if (error instanceof CfError && error.kind === "permission") {
      io.warn(
        `Cloudflare refused: ${error.message}. Check the setup token's permissions in docs/setup.md.`,
      );
    } else {
      io.warn(error instanceof Error ? error.message : String(error));
    }
    return 1;
  }
}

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
  const io = createIo();
  const code = await runCf(process.argv.slice(2), {
    env: process.env,
    io,
    configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  });
  io.close();
  process.exit(code);
}
