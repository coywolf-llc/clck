---
name: deploy-to-cloudflare
description: Install, update, or add a domain to CLCK, a self-hosted URL shortener, in the user's own Cloudflare account. Use when the user asks to set up, deploy, install, update, or add a domain.
---

# Deploy to Cloudflare

Use this skill to install this app in the user's own Cloudflare account, to update an installed copy, or to add a domain.

The full human guide is `docs/setup.md`. This skill follows it. If the two disagree, `docs/setup.md` is correct. Tell the user about the difference.

## Rules

- Never print, log, or commit a secret value. Make secrets with `openssl rand -base64 32` and send them directly to `wrangler secret put` through stdin.
- Never put a secret in `wrangler.jsonc`, `package.json`, or any file that Git tracks.
- Never set `observability.enabled` to `true`. Request logs can contain IP addresses.
- Never delete a D1 database, a DNS record, or a Worker without the user's approval in this conversation.
- Ask the user before each step that changes their Cloudflare account. These steps are: create the database, set a secret, deploy, attach a domain, delete a DNS record.
- Do not guess the primary domain. Ask the user.

- Never store, print, or commit a Cloudflare API token. Never store the setup token (`CLOUDFLARE_API_TOKEN`) in the Worker. The Worker's `CF_API_TOKEN` must be a separate admin token with exactly the permissions in `docs/setup.md`, and no account-level write permission.

## With a Cloudflare API token (preferred)

If the user has a Cloudflare API token, or wants to make one, use the tools in this repository. They do the same steps as below and keep the same rules.

1. Tell the user to make a setup token with the permissions in `docs/setup.md` ("The setup token"). The user puts it in their own shell. Do not ask them to paste it in the chat:

   ```sh
   read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
   ```

2. **Install:** ask for the primary domain, and ask if the account is on the Workers Free plan or the Workers Paid plan. Then tell the user to run `npm run setup` in their terminal. It asks before each change that can break something (deleting DNS records, replacing secrets), shows `ENCRYPTION_KEY` and `SETUP_TOKEN` one time, asks for an optional admin token, and asks for the Workers plan (`free` or `paid`), which sets the daily limits. Do not run it with `--yes` unless the user approved each step in this conversation. Then continue at step 10 of "Install" below.
3. **Add a domain:** `npm run cf -- domains add <domain>`. It asks before it deletes DNS records. Then step 5 of "Add a domain" below.
4. **Secrets, variables, versions:** `npm run cf -- secrets set <NAME>`, `npm run cf -- vars set <NAME> <VALUE>`, `npm run cf -- rollback`. Ask the user before each one. Changing `ENCRYPTION_KEY`, `SESSION_SECRET`, `CF_API_TOKEN`, or `PRIMARY_DOMAIN`, and a rollback, need the user to type the name. A rollback to a version from before the link rules, or to a version without a schema mark, also needs the user to type `turn off link rules`: such a version ignores link passwords, expiry dates, click limits, targeting, and Safe Browsing results ("Roll back" in `docs/setup.md`). A rollback to a version from before apps (before `clck-schema-0020`), or to a version without a schema mark, also needs the user to type `turn off app holds`: such a version ignores the hold on the links that apps made, so its daily health check sends requests to their destinations, it has no OAuth and no `/api/mcp`, and it cannot remove a user or a domain that has app approvals until the next `npm run deploy`. `--yes` never confirms them. Explain the warning it shows. Never pass `--confirm` for the user. Never run `npx wrangler rollback` or `npx wrangler deploy` directly.
5. **Update:** follow "Update" below (it checks the daily limits for the Workers plan), with the token in the shell for `npm run deploy`. The deploy keeps attached custom domains in `routes` first.
6. **Workers plan:** on the Workers Paid plan, the daily limits of the app must be off. Ask the user before you change them, then run:

   ```sh
   npm run cf -- vars set D1_WRITE_BUDGET 0 --no-deploy
   npm run cf -- vars set MAX_CLICKS_PER_DAY 0 --no-deploy
   npm run cf -- vars set STORAGE_GUARD_MB 8000 --no-deploy
   npm run deploy
   ```

   Before an account moves back to the Free plan, set `90000`, `7500`, and `400` the same way. See "Workers Paid plan" in `docs/setup.md`.
7. **Read replicas (optional, off by default):** do not turn them on during an install or an update. Only when the user asks for faster redirects for visitors far from the database, explain what `docs/setup.md` says in "Read replicas (optional)": a copy of the whole database is kept in every replica region, a link that changed a moment ago can redirect the old way for a moment, and turning them off takes up to 24 hours. Then tell the user to run `npm run cf -- replicas on`, which says the same and asks first. Never pass `--yes` for the user. `npm run cf -- replicas status` shows the mode, and `npm run cf -- replicas off` turns them off.

Without a token, use the steps below.

## Before you start

Find out which task the user wants:

- **Install:** there is no deployed Worker yet. Do "Install".
- **Update:** the app is installed. Do "Update".
- **Add a domain:** the app is installed. Do "Add a domain".

To find out if the app is installed, run `npx wrangler deployments list`. If the result is an error that says the Worker does not exist, the app is not installed.

## Install

1. Check the tools:
   - `node --version` must show 22.12 or later.
   - Run `npm install`.
2. Run `npx wrangler whoami`.
   - If the user is not signed in, run `npx wrangler login`. Tell the user to approve the access in the browser.
   - If there are several accounts, ask the user which account to use. Set `account_id` in `wrangler.jsonc`.
3. Ask the user for the primary domain. Tell them:
   - The domain must use Cloudflare DNS in the same account.
   - Passkeys are bound to this domain.
4. Check for a CNAME record on the primary hostname. If one exists, tell the user. Get approval before you delete it.
5. Create the database: `npx wrangler d1 create clck`. Copy the `database_id` from the output.
6. Edit `wrangler.jsonc`:
   - `d1_databases[0].database_id`: the value from step 5.
   - `vars.PRIMARY_DOMAIN`: the primary domain.
   - `routes`: one entry `{ "pattern": "<primary domain>", "custom_domain": true }`.
   - Ask the user if the account is on the Workers Free plan or the Workers Paid plan.
     - Free plan: keep the limits `D1_WRITE_BUDGET` (`90000`), `MAX_CLICKS_PER_DAY` (`7500`), and `STORAGE_GUARD_MB` (`400`) at their defaults. The D1 limits are for the whole account. If other D1 databases in the account write, tell the user to lower `D1_WRITE_BUDGET` (see "Edit `wrangler.jsonc`" in `docs/setup.md`).
     - Paid plan: set `D1_WRITE_BUDGET` to `"0"`, `MAX_CLICKS_PER_DAY` to `"0"`, and `STORAGE_GUARD_MB` to `"8000"`. `0` means no limit. Tell the user that the Paid plan is recommended for real traffic.
7. Set the required secrets. Do not show the values:

   ```sh
   openssl rand -base64 32 | tr -d '\n' | npx wrangler secret put SESSION_SECRET
   ```

   For `ENCRYPTION_KEY`, the user must keep a copy. If it is lost, every user must set up their authenticator app again. Tell the user to make the value (`openssl rand -base64 32`), save it in a password manager, then run `npx wrangler secret put ENCRYPTION_KEY` and paste it. Do not see or handle this value yourself.

   For `SETUP_TOKEN`, make the value, set it, and show it to the user one time only. The user needs it in step 10.

8. Ask the user if they want the optional integrations: Fathom (`FATHOM_API_TOKEN`, a token with "Read some sites" access only, never "Full access" or "Manage some sites", see `docs/setup.md`, "Fathom"), Safe Browsing (`SAFE_BROWSING_API_KEY`, for non-commercial installs only: Google's terms do not allow it for a business install, see `docs/setup.md`, "Safe Browsing"), the Cloudflare screen in the admin (`CF_API_TOKEN`, an admin token with exactly the permissions in `docs/setup.md`, never Workers Scripts Edit). For each one they want, tell them to run `npx wrangler secret put <NAME>` and paste the value themselves. For `CF_API_TOKEN`, tell them to run `npm run cf -- secrets set CF_API_TOKEN`, which checks the token's permissions before it stores the token.
9. Run `npm run deploy`. If it fails, read the error. Use the troubleshooting table in `docs/setup.md`.
10. Tell the user to open `https://<primary domain>/admin/setup`, type the setup token, and add a passkey. Wait for the user to say that this is done.
11. Delete the setup token: `npx wrangler secret delete SETUP_TOKEN`.
12. Test:
    - `curl -sI https://<primary domain>/_health` must return `200`.
    - Tell the user to make a test link and open it in a private browser window. Then tell them to select the slug in **Links** and check that the click shows in **Clicks per day**. Clicks of a signed-in admin on the primary domain and `curl` requests are not counted.
13. Ask the user where the root of the primary domain must go: a redirect URL, or not found (the default). Tell them to set it in the admin: **Domains and API** > **Settings** for the domain > **Root of the domain** > **Save settings**. Recommend 302 until they are sure about the target.
14. Tell the user what you did. Include the sign-in URL `https://<primary domain>/login`. Tell them to commit the changed `wrangler.jsonc` if they want to keep it.

## Update

An install that deploys from GitHub (Cloudflare Workers Builds, "Deploy from GitHub" in `docs/setup.md`) needs no computer: a new release in the user's repository starts the build, which runs `npm run deploy`. For such an install, tell the user to select **Sync fork** on GitHub (or to merge the release into their production branch), then to watch the build in **Deployments** of the Worker. Its settings are build variables (`CLCK_*`), not `wrangler.jsonc`: change a setting there, never in a commit of `wrangler.jsonc`. Never set a build variable, change the build settings, or start a build for the user unless the user asks for it. To set it up, follow "Deploy from GitHub" in `docs/setup.md`: the user makes the build token and sets the build variables. The steps below are for an update on a computer.

1. Run `git status`. If there are uncommitted changes, ask the user what to do. For a changed `wrangler.jsonc` (the user's settings), offer to commit it: `git commit -am "My settings"`. Without a commit, `git pull` stops.
2. Run `git pull`, then `npm install`. Check that `wrangler.jsonc` still has `"compatibility_flags": ["global_fetch_strictly_public"]`. If a merge removed it, put it back: webhook requests need it. Check that `triggers.crons` has both `"17 6 * * *"` (the daily job) and `"47 6 * * *"` (the checks run). If a merge left one, put back `"triggers": { "crons": ["17 6 * * *", "47 6 * * *"] },`: the Worker starts a run only for these exact texts, and `npm run deploy` stops without both. A Workers Free account allows 5 Cron Triggers in all.
3. Check the daily limits. Do this on every update, after the pull: `git pull` can add `D1_WRITE_BUDGET`, `MAX_CLICKS_PER_DAY`, and `STORAGE_GUARD_MB` to `wrangler.jsonc` with the Free plan values, also on an install that is on the Workers Paid plan. Read the three vars in `wrangler.jsonc`. If they are missing, or have the Free plan values (`D1_WRITE_BUDGET` `90000`, `MAX_CLICKS_PER_DAY` `7500`, `STORAGE_GUARD_MB` `400`), the app records at most 7,500 clicks each day. Ask the user which Workers plan the account has. Never guess the plan.
   - Paid plan: set the values of "With a Cloudflare API token", step 6, after the user approves. Tell the user to commit `wrangler.jsonc`.
   - Free plan: keep the values. Never set a limit to `0` on the Free plan: at a D1 daily limit, every redirect fails.
   - Other values: the user chose them. Keep them, and tell the user what they are.
4. Check for a link with the slug `.well-known`. `/.well-known` is a reserved path, so such a link does not redirect. `npm run deploy` makes this check by itself on every deploy, after the build and before the migrations (`scripts/check-reserved.mjs`: one read of the remote database), and stops while such a link exists. You can run the same read first, after the pull: `npx wrangler d1 execute DB --remote --command "SELECT d.hostname, l.slug FROM links l JOIN domains d ON d.id = l.domain_id WHERE lower(l.slug) = '.well-known' AND l.deleted_at IS NULL"`. With no row, go on. With a row, stop and tell the user: the slug of a link cannot change, so they delete that link in the admin, make a new link with another slug if they still need it, and then you run the update again. Never delete or change the link for the user. If `npm run deploy` stops with `CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md`, no migration ran, the new Worker was not sent, and the old one goes on: do the same. If it stops with "Could not check for a link with the slug .well-known", the check could not read the database (for example the token is missing): nothing changed. Fix the cause and run it again. Never skip the check, and never run the later steps of the deploy by hand.
5. Run `npm run deploy`. It applies new D1 migrations before it deploys. It prints a line that starts with `Daily limits:`. Show that line to the user, with any `WARNING` line.
6. Run `curl -sI https://<primary domain>/_health`. It must return `200`.
7. If this update is the first one with webhooks (the deploy applied the migration `0009_webhooks.sql`), tell the user to run both parts of "Check after a deploy" in the "Webhooks" section of `docs/setup.md` one time, before they add a webhook of their own. Part A makes and deletes two DNS records with the setup token. Part B needs a receiver of the user that shows request headers, and checks that no webhook request has the user's IP address. The user runs both. Do not run them for the user, and do not say that either was checked.
8. If this update is the first one with link checks (the deploy applied `0011_link_rules.sql` and the migrations after it, up to `0017_bio_url_checks.sql`), tell the user about "Checks after the first update with link checks" in the "Update" section of `docs/setup.md`: both Cron Triggers, health checks and private addresses, Safe Browsing (only with a key), Fathom (only with a token), and the password form in Safari and Firefox. Most of them need a day of runs. The user runs them. Do not say that any was checked. Tell the user that `LINK_HEALTH` is `on` by default, and that `npm run cf -- vars set LINK_HEALTH off` stops every request to a link destination.
9. If this update is the first one with the Bitly and CSV importers, PDF reports, and the MCP script (the deploy applied `0018_import_kind.sql`): it adds one column to `links` (`import_kind`, NULL on every existing link) and no var, secret, or Cron Trigger. Tell the user about "Checks after the update with Bitly and CSV import, PDF reports, and MCP" in the "Update" section of `docs/setup.md`: the header of a real Bitly export, the print dialog, the PDF in their other browsers, and the MCP script in their AI tool. The user runs them. Do not say that any was checked.
10. If this update is the first one with apps (the deploy applied `0019_reserved_check.sql` to `0022_oauth_heavy.sql`): it adds three tables and a few columns (`write_usage.oauth_units`, `links.app_hold`, and the columns of the open heavy calls of apps), and no var, secret, or Cron Trigger. Tell the user that everything new is off: `/.well-known/*`, `/api/oauth/*`, and `/api/mcp` answer `404` until the owner turns on **Apps (OAuth)** in **Apps** in the admin. Point them to "Connect an app or a hosted AI tool" and to "Checks after the update with apps and the AI tools endpoint" in `docs/setup.md`. Connecting claude.ai, Claude Code, or ChatGPT changes the settings of that tool: the user does it. Never turn a switch on, register or allow an app, or approve a request for the user, and do not say that any client was checked.

## Add a domain

1. Ask the user for the domain. It must use Cloudflare DNS in the same account.
2. Check for a CNAME record on the hostname. If one exists, get approval before you delete it.
3. Add `{ "pattern": "<domain>", "custom_domain": true }` to `routes` in `wrangler.jsonc`.
4. Run `npm run deploy`. Never run `npx wrangler deploy` directly: it detaches every custom domain that is not in `routes`.
5. Tell the user to open **Domains and API** in the admin. In **Add a domain**, they type the domain and select **Add domain**. That makes the domain's settings and API.
6. Ask the user where the root of the new domain must go. Tell them to set it in **Root of the domain**.

## Import from YOURLS

Follow "Import from YOURLS" in `docs/setup.md`. The owner imports in the admin (**Import**), or on the command line with `npm run import:yourls`. Ask the user for the dump file, the domain, `YOURLS_URL_CONVERT`, and the time zone of the YOURLS database. You can run the dry run (`--dry-run`) and explain the report. It writes nothing. The import itself asks the user to type the domain name, so tell the user to run it in their own terminal, with the setup token in their shell. Never commit the dump or the CSV report. They hold the user's link data.

## Import from Bitly or a CSV file

Follow "Import from Bitly" or "Import a CSV file" in `docs/setup.md`. The owner imports in the admin (**Import**), or on the command line with `npm run import:csv -- --file <file> --domain <host> --format bitly` (or `--format csv`). Every setting of the admin is an option (see "Import a Bitly or CSV file on the command line"). You can run the dry run (`--dry-run`) and explain the report. It writes nothing. The import asks the user to type the domain name (and a second time for `--clicks reset`), so tell the user to run it in their own terminal, with the setup token in their shell. A domain has one open import at a time: `npm run import:stop -- --domain <host>` stops it after the user types the domain name. Never commit the file or the CSV report.

## Back up before risky changes

Before a migration that the user is unsure about, export the database:

```sh
npx wrangler d1 export clck --remote --output backup-$(date +%Y%m%d).sql
```

Do not commit the backup file. It contains the user's link data.
