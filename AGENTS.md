# Instructions for AI coding tools

This repository is CLCK, a self-hosted URL shortener for Cloudflare Workers. Each user installs it in their own Cloudflare account.

## Setup, update, and domains

If the user asks to install, deploy, update, or add a domain, follow `.claude/skills/deploy-to-cloudflare/SKILL.md`. It applies to all AI tools, not only Claude Code.

## Rules for all changes

- Never store, log, or send IP addresses. This includes the D1 database, `console.log`, queues, and calls to Fathom or other services. The one exception: `src/webhooks/deliver.ts` writes the constant address of Cloudflare's Workers (`WORKERS_CLIENT_IP`) into the `X-Real-IP` and `CF-Connecting-IP` headers of every webhook request, so that no receiver gets the address of a person; it is never a value that was read, it must stay, and `test/node/ip-headers.test.ts` allows exactly these two writes.
- A webhook body has link data and numbers only. Never an IP address, a user agent, or a referrer. A webhook request goes only to a URL that passes `shared/webhook-url.ts`, with no redirect followed. The secret and the URL of a webhook are stored encrypted, and neither is logged or returned except as the webhook routes allow.
- Do not remove or change referrer data. Reports use it. Three exceptions only: a raw click keeps the `Referer` header cut to 1,024 characters. The daily totals keep the 20 referrer hosts with the most clicks for each link and day, and `(other)` for the rest. An imported YOURLS click log keeps referrer hosts only, in the daily totals.
- Keep `observability.enabled` set to `false` in `wrangler.jsonc`.
- Every table that holds links, clicks, tokens, or settings has a `domain_id` column. Every query must filter by `domain_id`.
- An API token works on one domain only. Check the token's domain against the request `Host`.
- Making an API token needs a session younger than 15 minutes, as making a webhook does. Each new token and each revoked token writes an `auth_events` row in the batch of the change, with the name of the token and the hostname of its domain. Never the token, its hash, or its prefix.
- A secret that shows one time (an API token, a webhook secret, an invite link) is never in a live region (`role="status"`, `role="alert"`, `aria-live`, `<output>`): a screen reader would read it aloud. Show it with `SecretNote` (`admin/src/components/secret.tsx`): a read-only field with a label, and a live region that says only that the secret is shown.
- The admin routes for UTM templates, channels, "Add channel", and webhooks refuse a field that they do not know with `400 unknown_field`. Use a strict schema (`v.strictObject`) or `onlyKnownFields()` for a new route.
- A statement for one link or one group must not read every link of the domain. Name the rows by ID (`+domain_id = ?1 AND id IN (...)`) or read the group from the index `links_group_channel`. Never write `domain_id = ? AND (id = ? OR group_id = ...)`: SQLite then walks the index on `domain_id`. `test/worker/read-budget.test.ts` measures `rows_read` of these requests. Add a new request to it.
- Do not add telemetry, update checks that send data, or calls to services that the user did not configure.
- Calls to the Cloudflare API from the Worker happen only with the owner's token (`CF_API_TOKEN`) and only for owner actions. Never log the token, return it, or put it in an error message.
- The Worker never writes its own secrets, variables, code, versions, DNS records, or custom domains. Those changes happen on the command line (`npm run setup`, `npm run cf`) with the setup token in `CLOUDFLARE_API_TOKEN`, which is never stored. The admin token must have only the permissions in `ADMIN_TOKEN_PERMISSIONS` (`shared/token-policy.mjs`). Never add an account-level write permission to that list, and never suggest one in docs or in the UI.
- Before every change to Cloudflare, the admin checks the token for that request: it verifies the token, reads the token's own policies, and compares every permission group and resource with the allow-list (`inspectAdminToken`). The check only reads. Never check a permission with a write request, and never change state on a `GET`. An extra permission, an unknown permission name, or a check that fails for any reason means no change. Do not store the result of the check. `npm run cf` and `npm run setup` use the same function before they store `CF_API_TOKEN`.
- A Cloudflare API answer is a permission error only when it is a JSON envelope with a known permission code. Every other failure is `unknown`, and callers treat it as unsafe.
- Never replace a whole ruleset entry point (no `PUT` of an entry point). Add, change, and delete one rule at a time. Create a missing entry point with `POST /zones/{zone_id}/rulesets`.
- A destructive change needs a typed name that the server (or the command) checks. `--yes` never satisfies it, and an empty name can never be confirmed. Write the `auth_events` row before the Cloudflare write. Deleting a webhook is a destructive change: the owner types the host of the webhook, and the `webhook_removed` row is written first.
- Schema changes go in a new file in `migrations/`. Never edit a migration that is already released.
- Reserved paths on every domain: `/`, `/login`, `/admin/*`, `/api/*`, `/yourls-api.php`, `/_health`, `/robots.txt`, `/favicon.ico`. Compare them without case. Refuse them as slugs, in the UI, the API, and the importers. The list is in `shared/reserved.ts`.
- The root (`/`) of each domain follows that domain's root setting: redirect (301 or 302), link-in-bio page, or 404.
- `/login` and `/admin/*` work only on `PRIMARY_DOMAIN`. On other domains, redirect them to the same path on `PRIMARY_DOMAIN`.
- Keep the redirect path fast. It must not wait for the click write. Use `ctx.waitUntil()`.
- Every code path that writes many rows (clicks, the daily job, imports, bulk create, requests that make channel links, webhook sends, and the delete of a webhook with its events) checks the write budget first (`src/budget.ts`), in the same batch as the write where it can. At a D1 daily limit no query runs, so every redirect fails. `0` means no limit (Workers Paid plan). Count the rows in `write_usage`. No statement of a request may write a number of rows that depends on how many rows a table has, without a `LIMIT`: turning a webhook off or on writes no row for its events, and the daily job ends them in limited steps.
