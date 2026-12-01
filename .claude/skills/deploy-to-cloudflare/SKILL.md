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
7. Set the required secrets. Do not show the values:

   ```sh
   openssl rand -base64 32 | tr -d '\n' | npx wrangler secret put SESSION_SECRET
   ```

   For `ENCRYPTION_KEY`, the user must keep a copy. If it is lost, every user must set up their authenticator app again. Tell the user to make the value (`openssl rand -base64 32`), save it in a password manager, then run `npx wrangler secret put ENCRYPTION_KEY` and paste it. Do not see or handle this value yourself.

   For `SETUP_TOKEN`, make the value, set it, and show it to the user one time only. The user needs it in step 10.

8. Ask the user if they want the optional integrations: Fathom (`FATHOM_API_TOKEN`), Safe Browsing (`SAFE_BROWSING_API_KEY`), adding domains from the admin (`CF_DOMAINS_API_TOKEN`). For each one they want, tell them to run `npx wrangler secret put <NAME>` and paste the value themselves.
9. Run `npm run deploy`. If it fails, read the error. Use the troubleshooting table in `docs/setup.md`.
10. Tell the user to open `https://<primary domain>/admin/setup`, type the setup token, and add a passkey. Wait for the user to say that this is done.
11. Delete the setup token: `npx wrangler secret delete SETUP_TOKEN`.
12. Test:
    - `curl -sI https://<primary domain>/_health` must return `200`.
    - Tell the user to make a test link and open it.
13. Ask the user where the root of the primary domain must go: a redirect URL, or not found (the default). Tell them to set it in the admin: **Domains and API** > **Settings** for the domain > **Root of the domain** > **Save settings**. Recommend 302 until they are sure about the target.
14. Tell the user what you did. Include the sign-in URL `https://<primary domain>/login`. Tell them to commit the changed `wrangler.jsonc` if they want to keep it.

## Update

1. Run `git status`. If there are uncommitted changes, ask the user what to do.
2. Run `git pull`, then `npm install`.
3. Run `npm run deploy`. It applies new D1 migrations before it deploys.
4. Run `curl -sI https://<primary domain>/_health`. It must return `200`.

## Add a domain

1. Ask the user for the domain. It must use Cloudflare DNS in the same account.
2. Check for a CNAME record on the hostname. If one exists, get approval before you delete it.
3. Add `{ "pattern": "<domain>", "custom_domain": true }` to `routes` in `wrangler.jsonc`.
4. Run `npm run deploy`.
5. Tell the user to open **Domains and API** in the admin. In **Add a domain**, they type the domain and select **Add domain**. That makes the domain's settings and API.
6. Ask the user where the root of the new domain must go. Tell them to set it in **Root of the domain**.

## Back up before risky changes

Before a migration that the user is unsure about, export the database:

```sh
npx wrangler d1 export clck --remote --output backup-$(date +%Y%m%d).sql
```

Do not commit the backup file. It contains the user's link data.
