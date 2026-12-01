// Runs in `npm run deploy`, before `wrangler deploy`.
//
// Why: `wrangler deploy` replaces the Worker's custom domains with the ones in
// `routes` (it publishes them with override_scope and replace_state). A custom domain
// that was attached in the dashboard or with the API, and is not in wrangler.jsonc, would
// be detached by the next deploy. This script adds the Worker's attached custom domains
// to `routes` first, with a text edit that keeps the comments, and says what it added.
//
// It needs CLOUDFLARE_API_TOKEN. Without it, it does nothing and says so.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJsonc } from "./jsonc.mjs";
import { CfError, createCf, listAccounts, workerDomains } from "./lib/cf-api.mjs";
import { addCustomDomainRoute, routePatterns } from "./lib/wrangler-config.mjs";

export async function syncRoutes({ configPath, token, accountId, fetch, print = console.log }) {
  if (!token) {
    print("Custom domain check skipped: CLOUDFLARE_API_TOKEN is not set.");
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
  const known = new Set(routePatterns(config));
  const missing = attached.map((d) => d.hostname).filter((h) => !known.has(h));
  if (missing.length === 0) return { added: [], skipped: false };
  let next = text;
  for (const host of missing) next = addCustomDomainRoute(next, host);
  writeFileSync(configPath, next);
  print(
    `Added to routes in wrangler.jsonc, so this deploy keeps them attached: ${missing.join(", ")}`,
  );
  print("Commit wrangler.jsonc to keep the change.");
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
  try {
    await syncRoutes({
      configPath: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    });
  } catch (error) {
    // Stop the deploy: without this check, the deploy could detach a live domain.
    const message = error instanceof CfError || error instanceof Error ? error.message : error;
    console.error(`The deploy stopped. The custom domain check failed: ${message}`);
    console.error(
      "Fix the token (it needs Workers Scripts Read or Edit), or run `npx wrangler deploy` yourself if you are sure that every custom domain is in routes.",
    );
    process.exit(1);
  }
}
