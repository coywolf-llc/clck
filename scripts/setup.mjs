// `npm run setup`: installs CLCK in your Cloudflare account with an API token.
//
// It reads your setup token from CLOUDFLARE_API_TOKEN (and CLOUDFLARE_ACCOUNT_ID if
// set). The token stays in your shell: setup never stores it, prints it, or writes it to
// a file. Every step is safe to run again. Setup asks before each change to your account
// that can break something (DNS records, secrets that exist). Flags for a run without
// questions: --domain <host> --account <id> --plan free|paid --yes. Others: --rotate,
// --skip-deploy.
// `--yes` never confirms a change of PRIMARY_DOMAIN or a new ENCRYPTION_KEY,
// SESSION_SECRET, or CF_API_TOKEN. Those need the name typed, or --confirm <NAME>.
//
// For the optional Cloudflare screen in the admin, setup asks for a separate admin token
// (or reads CLCK_ADMIN_TOKEN). It stores only a token whose permissions are all on the
// admin allow-list.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkAdminToken,
  PRIMARY_DOMAIN_WARNING,
  parseArgs,
  randomSecret,
  SECRET_RULES,
  sameHost,
  typedConfirm,
} from "./cf.mjs";
import { parseJsonc } from "./jsonc.mjs";
import {
  CfError,
  createCf,
  createD1,
  dnsConflicts,
  findD1,
  listAccounts,
  listZones,
  upsertSignInRule,
  verifyToken,
  workerDomains,
  workerSecretNames,
  zoneForHost,
} from "./lib/cf-api.mjs";
import { backupAndDeleteRecords, restoreDnsRecords } from "./lib/dns-backup.mjs";
import { normalizeHostname } from "./lib/hostname.mjs";
import { createIo } from "./lib/io.mjs";
import {
  ADMIN_TOKEN_PERMISSIONS,
  printPermissions,
  SETUP_TOKEN_PERMISSIONS,
} from "./lib/permissions.mjs";
import { childEnv, putSecret, run } from "./lib/wrangler.mjs";
import {
  routePatterns,
  setDatabaseId,
  setRoutes,
  setTopLevelString,
  setVar,
} from "./lib/wrangler-config.mjs";

const PLACEHOLDER_DOMAIN = "links.example.com";

export class SetupStop extends Error {}

function edit(ctx, change) {
  const text = readFileSync(ctx.configPath, "utf8");
  const next = change(text);
  if (next !== text) writeFileSync(ctx.configPath, next);
}

function config(ctx) {
  return parseJsonc(readFileSync(ctx.configPath, "utf8"));
}

function wranglerOptions(ctx) {
  return {
    spawn: ctx.spawn,
    cwd: dirname(ctx.configPath),
    env: childEnv(ctx.env, { token: ctx.token, accountId: ctx.accountId }),
  };
}

/** Step 1: check the token, pick the account, and write account_id. */
export async function stepAccount(ctx) {
  const { io, cf } = ctx;
  const preset = ctx.flags.account || (ctx.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim() || null;
  const token = await verifyToken(cf, preset);
  if (!token.valid) {
    io.print("The setup token needs these permissions:");
    printPermissions(io, SETUP_TOKEN_PERMISSIONS);
    throw new SetupStop("Cloudflare does not accept the token in CLOUDFLARE_API_TOKEN.");
  }
  let accounts = [];
  try {
    accounts = await listAccounts(cf);
  } catch (error) {
    if (!preset) throw error;
  }
  let account = preset
    ? (accounts.find((a) => a.id === preset) ?? { id: preset, name: preset })
    : null;
  if (!account && accounts.length === 1) account = accounts[0];
  if (!account && accounts.length > 1) {
    io.print("The token can see these accounts:");
    accounts.forEach((a, i) => {
      io.print(`  ${i + 1}. ${a.name} (${a.id})`);
    });
    const answer = await io.ask("Which account? Type its number:");
    account = accounts[Number(answer) - 1] ?? null;
  }
  if (!account) throw new SetupStop("No account was chosen. Use --account <id>.");
  ctx.accountId = account.id;
  edit(ctx, (t) =>
    setVar(setTopLevelString(t, "account_id", account.id), "CF_ACCOUNT_ID", account.id),
  );
  io.print(`Account: ${account.name} (${account.id})`);
}

/** Step 2: the primary domain and its zone. */
export async function stepDomain(ctx) {
  const { io } = ctx;
  let value = ctx.flags.domain;
  if (!value) {
    io.print("The primary domain is where you sign in. Passkeys are bound to it.");
    io.print("It must use Cloudflare DNS in this account, for example links.example.com.");
    value = await io.ask("Primary domain:");
  }
  const hostname = normalizeHostname(value ?? "");
  if (!hostname || hostname === PLACEHOLDER_DOMAIN) {
    throw new SetupStop("Type your own domain name, for example links.example.com.");
  }
  // A change of the primary domain breaks every passkey. `--yes` does not confirm it.
  const current = String(config(ctx).vars?.PRIMARY_DOMAIN ?? "").trim();
  if (current && !sameHost(current, PLACEHOLDER_DOMAIN) && !sameHost(current, hostname)) {
    io.print(`The primary domain is ${current} now. You chose ${hostname}.`);
    if (!(await typedConfirm(io, ctx.flags, "PRIMARY_DOMAIN", PRIMARY_DOMAIN_WARNING))) {
      throw new SetupStop(
        `PRIMARY_DOMAIN stays ${current}. To change it, type the name when setup asks, or add --confirm PRIMARY_DOMAIN.`,
      );
    }
  }
  const zone = zoneForHost(await listZones(ctx.cf, ctx.accountId), hostname);
  if (!zone) {
    throw new SetupStop(
      `No zone in this account holds ${hostname}. Add the domain to Cloudflare in this account first, then run setup again.`,
    );
  }
  ctx.hostname = hostname;
  ctx.zone = zone;
  io.print(`Primary domain: ${hostname} (zone ${zone.name})`);
}

/** Step 3: DNS records that would stop the custom domain. Deleted only after a yes. */
export async function stepDns(ctx) {
  const { io } = ctx;
  const worker = config(ctx).name;
  const attached = (await workerDomains(ctx.cf, ctx.accountId, { hostname: ctx.hostname })).find(
    (d) => d.hostname === ctx.hostname,
  );
  if (attached && attached.service !== worker) {
    throw new SetupStop(
      `${ctx.hostname} is attached to another Worker (${attached.service}). Detach it there first.`,
    );
  }
  if (attached) {
    io.print(`${ctx.hostname} is already attached to the ${worker} Worker.`);
    return;
  }
  const conflicts = await dnsConflicts(ctx.cf, ctx.zone.id, ctx.hostname);
  if (conflicts.length === 0) {
    io.print(`No DNS record blocks ${ctx.hostname}.`);
    return;
  }
  io.print(`These DNS records on ${ctx.hostname} stop a Workers custom domain:`);
  for (const r of conflicts) io.print(`  - ${r.type} ${r.name} -> ${r.content ?? ""}`);
  const yes = ctx.flags.yes || (await io.confirm("Delete them?", false));
  if (!yes) {
    throw new SetupStop("The records were not deleted. Delete them, or choose another domain.");
  }
  // The backup stays in ctx: if setup stops before the domain is attached, the records
  // are made again (see `setup`).
  ctx.dnsBackup = await backupAndDeleteRecords({
    cf: ctx.cf,
    zone: ctx.zone,
    hostname: ctx.hostname,
    records: conflicts,
    dir: dirname(ctx.configPath),
    io,
    now: ctx.now?.(),
  });
}

/** After a failure: if the domain is not attached, put the deleted DNS records back. */
async function restoreDnsIfNotAttached(ctx) {
  const backup = ctx.dnsBackup;
  if (!backup || backup.deleted.length === 0) return;
  const { io } = ctx;
  try {
    const attached = (await workerDomains(ctx.cf, ctx.accountId, { hostname: ctx.hostname })).some(
      (d) => d.hostname === ctx.hostname,
    );
    if (attached) return;
  } catch {
    io.warn(
      `Could not check if ${ctx.hostname} is attached, so the DNS records were not restored. The backup is at ${backup.path}`,
    );
    return;
  }
  await restoreDnsRecords({ cf: ctx.cf, backup, io });
}

/** Step 4: the D1 database, PRIMARY_DOMAIN, WORKER_NAME, and routes. */
export async function stepDatabase(ctx) {
  const { io } = ctx;
  let db = await findD1(ctx.cf, ctx.accountId, "clck");
  if (db) io.print(`Database clck exists (${db.uuid}).`);
  else {
    db = await createD1(ctx.cf, ctx.accountId, "clck");
    io.print(`Made the database clck (${db.uuid}).`);
  }
  const c = config(ctx);
  const others = (c.routes ?? []).filter((r) => {
    const p = typeof r === "string" ? r : r?.pattern;
    return !sameHost(p, ctx.hostname) && !sameHost(p, PLACEHOLDER_DOMAIN);
  });
  edit(ctx, (t) => {
    let next = setDatabaseId(t, db.uuid);
    next = setVar(next, "PRIMARY_DOMAIN", ctx.hostname);
    next = setVar(next, "WORKER_NAME", c.name);
    const wanted = [{ pattern: ctx.hostname, custom_domain: true }, ...others];
    const same =
      JSON.stringify(routePatterns({ routes: wanted })) === JSON.stringify(routePatterns(c)) &&
      (c.routes ?? []).every((r) => typeof r !== "string" && r.custom_domain === true);
    return same ? next : setRoutes(next, wanted);
  });
  io.print("Updated wrangler.jsonc: database_id, PRIMARY_DOMAIN, WORKER_NAME, and routes.");
}

/**
 * Step 5: the required secrets. A secret that exists stays, unless --rotate. A new
 * ENCRYPTION_KEY or SESSION_SECRET also needs the name typed (or --confirm <NAME>).
 */
export async function stepSecrets(ctx) {
  const { io } = ctx;
  // The names come from the API. Only Cloudflare's "script not found" (code 10007) means
  // "no secrets yet". Any other failure stops setup, so a failed read never makes setup
  // replace ENCRYPTION_KEY.
  const names = await workerSecretNames(ctx.cf, ctx.accountId, config(ctx).name);
  const existing = names ?? [];
  ctx.existingSecrets = existing;
  const shown = [];
  for (const name of ["SESSION_SECRET", "ENCRYPTION_KEY", "SETUP_TOKEN"]) {
    if (existing.includes(name) && !ctx.flags.rotate) {
      io.print(`${name} exists. It stays as it is.`);
      continue;
    }
    const rule = SECRET_RULES[name] ?? {};
    if (existing.includes(name) && rule.typed) {
      if (!(await typedConfirm(io, ctx.flags, name, rule.warning))) {
        io.print(`${name} stays as it is.`);
        continue;
      }
    }
    const value = randomSecret(ctx.randomBytes);
    await putSecret(name, value, wranglerOptions(ctx));
    io.print(`Set ${name}.`);
    if (name !== "SESSION_SECRET") shown.push([name, value]);
  }
  for (const [name, value] of shown) {
    io.print("");
    if (name === "ENCRYPTION_KEY") {
      io.print("ENCRYPTION_KEY, shown one time only. Save it in a password manager now.");
      io.print("If you lose it, every authenticator app and every password stop working.");
    } else {
      io.print("SETUP_TOKEN, shown one time only. You type it at /admin/setup.");
    }
    io.print(value);
  }
  if (existing.includes("SETUP_TOKEN") && !ctx.flags.rotate) {
    io.print("If you do not have the SETUP_TOKEN, run setup again with --rotate.");
  }
}

/** Step 6: the optional admin token for the Cloudflare screen. Never the setup token. */
export async function stepAdminToken(ctx) {
  const { io } = ctx;
  const exists = (ctx.existingSecrets ?? []).includes("CF_API_TOKEN");
  if (exists && !ctx.flags.rotate) {
    io.print("CF_API_TOKEN exists. It stays as it is.");
    return;
  }
  if (
    exists &&
    !(await typedConfirm(io, ctx.flags, "CF_API_TOKEN", SECRET_RULES.CF_API_TOKEN.warning))
  ) {
    io.print("CF_API_TOKEN stays as it is.");
    return;
  }
  io.print("");
  io.print("Optional: the Cloudflare screen in the admin needs its own admin token.");
  io.print("Never use your setup token for it. Give the admin token only these permissions:");
  printPermissions(io, ADMIN_TOKEN_PERMISSIONS);
  let adminToken = (ctx.env.CLCK_ADMIN_TOKEN ?? "").trim();
  if (!adminToken && io.interactive) {
    adminToken = (await io.askHidden("Paste the admin token, or press Enter to skip:")) ?? "";
  }
  if (!adminToken) {
    io.print("Skipped. You can add it later: npm run cf -- secrets set CF_API_TOKEN");
    return;
  }
  const problem = await checkAdminToken(adminToken, {
    setupToken: ctx.token,
    accountId: ctx.accountId,
    fetch: ctx.fetch,
  });
  if (problem) {
    io.print(`The admin token was not stored: ${problem}`);
    return;
  }
  await putSecret("CF_API_TOKEN", adminToken, wranglerOptions(ctx));
  io.print("Stored the admin token as CF_API_TOKEN.");
}

/** Step 7: the optional sign-in rate-limiting rule. */
export async function stepRateLimit(ctx) {
  const { io } = ctx;
  io.print("");
  io.print("Optional: a Cloudflare rate-limiting rule for sign-in requests. Free plan: one rule");
  io.print("per zone, 10 requests in 10 seconds per address. See docs/setup.md.");
  const yes = ctx.flags.yes || (await io.confirm("Add the rule?", true));
  if (!yes) return;
  try {
    const result = await upsertSignInRule(ctx.cf, ctx.zone.id, ctx.hostname);
    io.print(result === "added" ? "Added the sign-in rule." : "Updated the sign-in rule.");
  } catch (error) {
    if (!(error instanceof CfError)) throw error;
    io.print(`The rule was not added: ${error.message}`);
    if (error.kind === "permission")
      io.print("The setup token needs Zone > Zone WAF > Edit for it.");
  }
}

/**
 * The daily limits for each Workers plan (docs/setup.md, "Plan limits"). On the Free plan,
 * the D1 limits are for the whole account, and at a limit every redirect fails, so the app
 * stops its own writes before that. On the Paid plan, `0` means no limit.
 */
export const PLAN_VARS = {
  free: { D1_WRITE_BUDGET: "90000", MAX_CLICKS_PER_DAY: "7500", STORAGE_GUARD_MB: "400" },
  paid: { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0", STORAGE_GUARD_MB: "8000" },
};

const PLAN_NAMES = { free: "Workers Free plan", paid: "Workers Paid plan" };

/**
 * `free` or `paid` when the three limit vars have the values of that plan, else `custom`.
 * A missing var has its Free plan default, as in src/config.ts.
 */
export function planOf(vars = {}) {
  for (const [plan, values] of Object.entries(PLAN_VARS)) {
    const same = Object.entries(values).every(
      ([name, value]) => String(vars?.[name] ?? PLAN_VARS.free[name]).trim() === value,
    );
    if (same) return plan;
  }
  return "custom";
}

/** The commands that set the limits of `plan`. */
export function planCommands(plan) {
  return [
    ...Object.entries(PLAN_VARS[plan]).map(
      ([name, value]) => `npm run cf -- vars set ${name} ${value} --no-deploy`,
    ),
    "npm run deploy",
  ];
}

/**
 * Step 8: the Workers plan of the account sets the three limit vars. `--plan free|paid`
 * answers without the question. Without an answer (or with `--yes` alone), the vars stay
 * as they are. So a new install keeps the Free plan limits: the safe choice, because
 * without them a busy day on the Free plan stops every redirect.
 */
export async function stepPlan(ctx) {
  const { io } = ctx;
  const current = planOf(config(ctx).vars);
  let plan = ctx.flags.plan ?? null;
  io.print("");
  io.print("CLCK keeps its D1 writes inside the daily limits of the Workers Free plan.");
  io.print("On the Workers Paid plan, it needs no daily limit.");
  if (!plan && io.interactive && !ctx.flags.yes) {
    const keep = current === "custom" ? "keep the values" : current;
    const answer = await io.ask(
      `Which Workers plan does this account have? Type free or paid [${keep}]:`,
    );
    const a = (answer ?? "").trim().toLowerCase();
    if (Object.hasOwn(PLAN_VARS, a)) plan = a;
    else if (a) io.print("That is not free or paid. The limits do not change.");
  }
  if (plan && plan !== current) {
    edit(ctx, (t) =>
      Object.entries(PLAN_VARS[plan]).reduce((next, [name, value]) => setVar(next, name, value), t),
    );
  }
  const now = plan ?? current;
  const values = Object.keys(PLAN_VARS.free)
    .map((name) => `${name}=${config(ctx).vars?.[name] ?? PLAN_VARS.free[name]}`)
    .join(", ");
  io.print(
    now === "custom"
      ? `The limits stay as they are: ${values}. See "Plan limits" in docs/setup.md.`
      : `Limits for the ${PLAN_NAMES[now]}: ${values}.`,
  );
  if (now !== "paid") {
    io.print("If the account is on the Workers Paid plan, turn the daily limits off with:");
    for (const line of planCommands("paid")) io.print(`  ${line}`);
  } else {
    io.print("If the account moves to the Workers Free plan, set the limits first with:");
    for (const line of planCommands("free")) io.print(`  ${line}`);
  }
}

/** Step 9: deploy, check /_health, and say what to do next. */
export async function stepDeploy(ctx) {
  const { io } = ctx;
  const notDeployed = (text) => {
    io.print(text);
    if (ctx.dnsBackup?.deleted.length) {
      io.print(
        `The DNS records on ${ctx.hostname} are deleted, and the domain is attached by the deploy. Until then the domain does not resolve. The backup of the records is at ${ctx.dnsBackup.path}`,
      );
    }
  };
  if (ctx.flags["skip-deploy"]) {
    notDeployed("Not deployed (--skip-deploy). Run npm run deploy when you are ready.");
    return;
  }
  const yes = ctx.flags.yes || (await io.confirm("Deploy now with npm run deploy?", true));
  if (!yes) {
    notDeployed("Not deployed. Run npm run deploy when you are ready.");
    return;
  }
  const res = await run("npm", ["run", "deploy"], { ...wranglerOptions(ctx), inherit: true });
  if (res.code !== 0) throw new SetupStop("npm run deploy failed. Read the error above.");
  ctx.deployed = true;
  const url = `https://${ctx.hostname}/_health`;
  let healthy = false;
  for (let attempt = 0; attempt < (ctx.healthTries ?? 20) && !healthy; attempt++) {
    try {
      const r = await ctx.fetch(url, { signal: AbortSignal.timeout(10_000) });
      healthy = r.status === 200;
    } catch {
      healthy = false;
    }
    if (!healthy) await ctx.sleep(15_000);
  }
  io.print("");
  io.print(
    healthy
      ? `${url} answers. CLCK is live.`
      : `${url} does not answer yet. The certificate can take a few more minutes.`,
  );
  io.print("Next:");
  io.print(`  1. Open https://${ctx.hostname}/admin/setup and type the SETUP_TOKEN.`);
  io.print("  2. Add a passkey and save the recovery codes.");
  io.print("  3. Delete the setup token: npm run cf -- secrets delete SETUP_TOKEN");
  io.print("  4. Commit wrangler.jsonc to keep the changes.");
}

export const STEPS = [
  stepAccount,
  stepDomain,
  stepDns,
  stepDatabase,
  stepSecrets,
  stepAdminToken,
  stepRateLimit,
  stepPlan,
  stepDeploy,
];

export async function setup(argv, deps) {
  const { flags } = parseArgs(argv);
  const { io } = deps;
  if ("plan" in flags) {
    flags.plan = String(flags.plan ?? "")
      .trim()
      .toLowerCase();
    if (!Object.hasOwn(PLAN_VARS, flags.plan)) {
      io.warn("--plan is free or paid. For example: npm run setup -- --plan paid");
      return 1;
    }
  }
  const token = (deps.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!token) {
    io.warn("Set CLOUDFLARE_API_TOKEN to a setup token first. It needs these permissions:");
    printPermissions({ print: io.warn }, SETUP_TOKEN_PERMISSIONS);
    io.warn("Or follow the manual steps in docs/setup.md.");
    return 1;
  }
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const ctx = {
    ...deps,
    flags,
    token,
    fetch: fetchImpl,
    cf: createCf(token, { fetch: fetchImpl }),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
  try {
    for (const step of STEPS) await step(ctx);
    return 0;
  } catch (error) {
    // Setup deleted DNS records and then stopped: if the domain was not attached, make
    // the records again from the backup.
    await restoreDnsIfNotAttached(ctx);
    if (error instanceof SetupStop) io.warn(`Setup stopped: ${error.message}`);
    else if (error instanceof CfError) {
      io.warn(`Setup stopped. Cloudflare refused: ${error.message}`);
      if (error.kind === "permission") {
        io.warn("Check the setup token's permissions:");
        printPermissions({ print: io.warn }, SETUP_TOKEN_PERMISSIONS);
      }
    } else io.warn(`Setup stopped: ${error instanceof Error ? error.message : error}`);
    io.warn("Fix the problem and run npm run setup again. Steps that are done are skipped.");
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
  const code = await setup(process.argv.slice(2), {
    env: process.env,
    io,
    configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
  });
  io.close();
  process.exit(code);
}
