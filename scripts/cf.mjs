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
import { parseJsonc } from "./jsonc.mjs";
import {
  attachWorkerDomain,
  CfError,
  canEditWorkers,
  createCf,
  deleteDnsRecord,
  detachWorkerDomain,
  dnsConflicts,
  listAccounts,
  listZones,
  verifyToken,
  workerDomains,
  zoneForHost,
} from "./lib/cf-api.mjs";
import { normalizeHostname } from "./lib/hostname.mjs";
import { createIo } from "./lib/io.mjs";
import { ADMIN_TOKEN_PERMISSIONS, printPermissions } from "./lib/permissions.mjs";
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
  rollback [<version-id>]

Custom domains:
  domains list
  domains add <hostname> [--yes]
  domains remove <hostname> [--confirm <hostname>]

Set CLOUDFLARE_API_TOKEN to your setup token first. See docs/setup.md.`;

/** Secrets that need care. */
export const SECRET_RULES = {
  ENCRYPTION_KEY: {
    noDelete: true,
    typed: true,
    showRandom: true,
    warning:
      "ENCRYPTION_KEY encrypts the authenticator-app secrets and is part of every password hash. A new value makes every authenticator app and every password stop working. Users then sign in with a passkey or a recovery code and set them up again. Keep a copy of the key in a password manager.",
  },
  SESSION_SECRET: {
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
  SETUP_TOKEN: { showRandom: true },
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
      if (key === "confirm" || key === "account" || key === "domain") {
        flags[key] = argv[i + 1];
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
  if (name === "RAW_CLICK_RETENTION_DAYS") {
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || n > 3650) {
      return "RAW_CLICK_RETENTION_DAYS is a whole number of days, 1 to 3650.";
    }
  }
  if (name === "PRIMARY_DOMAIN") {
    const host = normalizeHostname(value);
    if (!host || host !== value)
      return "PRIMARY_DOMAIN is a hostname, for example links.example.com.";
    if (!routePatterns(config).includes(host)) {
      return `${host} is not in routes. Attach it first: npm run cf -- domains add ${host}`;
    }
  }
  if (name === "WORKER_NAME" && value !== config.name) {
    return `WORKER_NAME must match "name" in wrangler.jsonc (${config.name}).`;
  }
  if (name === "CF_ACCOUNT_ID" && value !== "" && !/^[a-f0-9]{32}$/.test(value)) {
    return "CF_ACCOUNT_ID is a 32-character account ID, or empty.";
  }
  if (value.length > 1000) return "The value is too long.";
  return null;
}

/** Typed confirmation: the owner types the name, or passes --confirm <name>. */
async function typedConfirm(io, flags, expected, warning) {
  io.print("");
  io.print(`WARNING: ${warning}`);
  if (flags.confirm !== undefined) {
    if (flags.confirm === expected) return true;
    io.warn(`--confirm must be ${expected}.`);
    return false;
  }
  if (!io.interactive) {
    io.warn(`To confirm without a terminal, add --confirm ${expected}.`);
    return false;
  }
  return io.typed(expected);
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
 * Checks an admin token before it is stored in the Worker: it must work, it must not be
 * the setup token, and it must not be able to edit Workers scripts.
 */
export async function checkAdminToken(adminToken, { setupToken, accountId, worker, fetch }) {
  if (!adminToken) return "The token is empty.";
  if (adminToken === setupToken) {
    return "This is your setup token. The admin needs its own, narrower token.";
  }
  const cf = createCf(adminToken, { fetch });
  const info = await verifyToken(cf, accountId);
  if (!info.valid) return "Cloudflare does not accept this token.";
  const broad = await canEditWorkers(cf, accountId, worker);
  if (broad === true) {
    return "This token can edit Workers scripts. The Worker must never keep such a token. Make an admin token with the permissions in docs/setup.md.";
  }
  if (broad === null) return "Could not check the token's permissions. Try again.";
  return null;
}

async function readSecretValue(io, name) {
  const value = await io.askHidden(`Value for ${name} (input hidden):`);
  return value ?? "";
}

async function secretsCommand(sub, args, flags, deps) {
  const { io } = deps;
  const ctx = await context(deps);
  if (sub === "list") {
    const names = await secretNames(ctx.wrangler);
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
  if (name === "CF_API_TOKEN") {
    const problem = await checkAdminToken(value, {
      setupToken: ctx.token,
      accountId: ctx.accountId,
      worker: ctx.worker,
      fetch: deps.fetch,
    });
    if (problem) {
      io.warn(problem);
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
  if (name === "PRIMARY_DOMAIN" && value !== config.vars?.PRIMARY_DOMAIN) {
    if (!(await typedConfirm(io, flags, name, PRIMARY_DOMAIN_WARNING))) return 1;
  }
  writeFileSync(deps.configPath, setVar(text, name, value));
  io.print(`Changed ${name} in wrangler.jsonc.`);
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
      io.print(`${d.hostname}${routes.includes(d.hostname) ? "" : "  (not in routes)"}`);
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
    if (hostname === ctx.config.vars?.PRIMARY_DOMAIN) {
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
    if (conflicts.length > 0) {
      io.print(`These DNS records on ${hostname} stop a custom domain:`);
      for (const r of conflicts) io.print(`  - ${r.type} ${r.name} -> ${r.content ?? ""}`);
      const yes = flags.yes || (await io.confirm("Delete them?", false));
      if (!yes) {
        io.warn("Nothing changed. A custom domain needs these records gone.");
        return 1;
      }
      for (const r of conflicts) await deleteDnsRecord(ctx.cf, zone.id, r.id);
      io.print(`Deleted ${conflicts.length} DNS record(s).`);
    }
    await attachWorkerDomain(ctx.cf, ctx.accountId, {
      hostname,
      service: ctx.worker,
      zoneId: zone.id,
    });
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

async function versionsCommand(sub, args, deps) {
  const ctx = await context(deps);
  if (sub === "rollback") {
    const id = args[0];
    if (id !== undefined && !/^[0-9a-f][0-9a-f-]{7,}$/i.test(id)) {
      deps.io.warn("A version ID has letters a to f, digits, and hyphens.");
      return 1;
    }
    // wrangler shows the versions and asks before it rolls back.
    const res = await runWrangler(["rollback", ...(id ? [id] : [])], {
      ...ctx.wrangler,
      inherit: true,
    });
    return res.code === 0 ? 0 : 1;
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
    if (group === "versions" && sub === "list") return await versionsCommand("list", [], deps);
    if (group === "rollback") return await versionsCommand("rollback", sub ? [sub] : [], deps);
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
