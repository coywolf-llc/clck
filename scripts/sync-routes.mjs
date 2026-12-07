// Runs in `npm run deploy`, before `wrangler deploy`.
//
// Why: `wrangler deploy` replaces the Worker's custom domains with the ones in
// `routes` (it publishes them with override_scope and replace_state). A custom domain
// that was attached in the dashboard or with the API, and is not in wrangler.jsonc, would
// be detached by the next deploy. This script adds the Worker's attached custom domains
// to `routes` first, with a text edit that keeps the comments, and says what it added.
//
// It needs CLOUDFLARE_API_TOKEN. Without it, it prints a loud warning and the deploy
// continues (so `wrangler login` still works). In a build of Cloudflare Workers Builds with
// build variables (scripts/ci-config.mjs), it stops the deploy instead: there, no person reads
// the warning in time.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildKind } from "./ci-config.mjs";
import { parseJsonc } from "./jsonc.mjs";
import { CfError, createCf, listAccounts, workerDomains } from "./lib/cf-api.mjs";
import { addCustomDomainRoute, routePatterns } from "./lib/wrangler-config.mjs";

export const NO_TOKEN_WARNING = [
  "",
  "==================================== WARNING ====================================",
  "CLOUDFLARE_API_TOKEN is not set, so the custom domain check did not run.",
  "This deploy DETACHES every custom domain of the Worker that is not in `routes` in",
  "wrangler.jsonc (for example a domain that was attached in the Cloudflare dashboard).",
  "Its short links then stop working until you attach it again.",
  "To avoid it: press Ctrl+C now, then either",
  "  - set CLOUDFLARE_API_TOKEN to your setup token and run npm run deploy again, or",
  "  - check that every custom domain of the Worker is in `routes` in wrangler.jsonc.",
  "The deploy continues.",
  "=================================================================================",
  "",
];

/** The stop of a build with build variables that has no token for the check. */
export const NO_TOKEN_IN_BUILD =
  'CLOUDFLARE_API_TOKEN is not set in this build, so the custom domain check cannot run. Add the build token as the build secret CLOUDFLARE_API_TOKEN (docs/setup.md, "Deploy from GitHub").';

export async function syncRoutes({
  configPath,
  token,
  accountId,
  fetch,
  print = console.log,
  warn = print,
  build = false,
}) {
  if (!token && build) throw new Error(NO_TOKEN_IN_BUILD);
  if (!token) {
    // The deploy still works with `wrangler login`. But this check cannot run, so say
    // clearly what can happen.
    for (const line of NO_TOKEN_WARNING) warn(line);
    return { added: [], skipped: true };
  }
  const text = readFileSync(configPath, "utf8");
  const config = parseJsonc(text);
  const cf = createCf(token, { fetch });
  let account = accountId || config.account_id || null;
  if (!account) {
    const accounts = await listAccounts(cf);
    if (accounts.length !== 1) {
      throw new Error(
        "Set account_id in wrangler.jsonc or CLOUDFLARE_ACCOUNT_ID, so the custom domains of the Worker can be checked.",
      );
    }
    account = accounts[0].id;
  }
  const attached = (await workerDomains(cf, account, { service: config.name })).filter(
    (d) => d.service === config.name,
  );
  const known = new Set(routePatterns(config).map((p) => String(p).toLowerCase()));
  const missing = attached.map((d) => d.hostname).filter((h) => !known.has(h));
  if (missing.length === 0) return { added: [], skipped: false };
  let next = text;
  for (const host of missing) next = addCustomDomainRoute(next, host);
  writeFileSync(configPath, next);
  print(
    `Added to routes in wrangler.jsonc, so this deploy keeps them attached: ${missing.join(", ")}`,
  );
  // In a build, the file is the build's own copy: the build variables are the place to keep it.
  print(
    build
      ? `Add ${missing.join(", ")} to the build variable CLCK_ROUTES, so that the list is complete.`
      : "Commit wrangler.jsonc to keep the change.",
  );
  return { added: missing, skipped: false };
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
  const build = buildKind(process.env) === "variables";
  try {
    await syncRoutes({
      configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      warn: console.error,
      build,
    });
  } catch (error) {
    // Stop the deploy: without this check, the deploy could detach a live domain.
    const message = error instanceof CfError || error instanceof Error ? error.message : error;
    console.error(`The deploy stopped. The custom domain check failed: ${message}`);
    console.error(
      build
        ? "Fix the build token (it needs Workers Scripts Read or Edit), then retry the build."
        : "Fix the token (it needs Workers Scripts Read or Edit), or run `npx wrangler deploy` yourself if you are sure that every custom domain is in routes.",
    );
    process.exit(1);
  }
}
