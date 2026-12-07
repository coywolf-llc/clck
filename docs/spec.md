# CLCK specification

CLCK is a self-hosted URL shortener for Cloudflare Workers. Each person installs it in their own Cloudflare account. It is open source (MIT) and free. The project does not host data for other people.

This file is the source of truth for what to build. `AGENTS.md` has the rules for all code. `docs/setup.md` has the install steps. `docs/design/` has the screen mockups.

## 1. Goals

- Better UX than YOURLS. Common tasks take one screen.
- Better reports than YOURLS, with no plugins.
- Privacy by design. IP addresses are never stored.
- Runs on the Cloudflare Workers Free plan for personal use, and on the Workers Paid plan for real traffic (section 4).
- Installs with the Deploy to Cloudflare button, the command line (step by step, or `npm run setup` with a Cloudflare API token), or an AI coding tool.
- Imports from YOURLS, Bitly, and CSV files, and stays compatible with the YOURLS API.
- Lets a third-party app, and an AI client through a hosted MCP endpoint, get access to one domain with the user's approval (OAuth), with no token to paste.

## 2. Non-goals

- Hosting links for other people (no SaaS, no sign-up, no billing). OAuth is for apps that use the owner's own install. It is not a sign-up for other people, and the project keeps no directory of apps.
- Telemetry or update checks that send data. The update check of section 13 sends no data of the install, and the owner can turn it off.
- Ads, interstitial pages for money, or affiliate rewriting.
- A plugin system. Features are built in. An OAuth app is not a plugin: it runs outside CLCK and can do only what the REST API and the MCP tools allow. The MCP script (section 11) is not a plugin either: it is a client of the REST API, with a token of one domain.

## 3. Stack

| Part | Choice |
|---|---|
| Language | TypeScript (strict) |
| Runtime | One Cloudflare Worker |
| Router | Hono |
| Database | D1. SQL migrations in `migrations/`. Typed queries (Drizzle or hand-written). Read replicas are optional and off by default (`npm run cf -- replicas on`). Only the public reads reach them, through the Sessions API (section 8). |
| Scheduled jobs | Two Cron Triggers, daily: the main run at 06:17 UTC and the checks run at 06:47 UTC (section 13) |
| Passkeys | `@simplewebauthn/server` on the server. Native WebAuthn JSON methods in the browser, no client package. |
| TOTP | `otpauth` |
| Admin interface | Preact or React, built with Vite to `dist/admin`, served as static assets at `/admin/*` |
| QR codes | Made in the browser as SVG and PNG |
| Import CLI | Node.js scripts in `scripts/`: `npm run import:yourls`, `npm run import:csv` (a Bitly export or a CSV file), and `npm run import:stop` |
| OAuth server | Written by hand in the Worker (section 11). Codes, tokens, and apps are in D1 as hashes. No package. |
| MCP | A local script (`scripts/mcp.mjs`) and a hosted endpoint (`/api/mcp`), both with the tools of one core in `shared/mcp/`. No package at run time (section 11). |
| PDF reports | The browser's print dialog and "Save as PDF", from a report view of the admin. No PDF code in the admin or the Worker (section 14). |
| Tests | Vitest with `@cloudflare/vitest-plugin` and a local D1 database |

Do not use KV, Queues, Durable Objects, R2, or external databases. One Worker and one D1 database keep the install simple and inside the Free plan.

## 4. Configuration

`wrangler.jsonc` vars:

| Var | Use |
|---|---|
| `PRIMARY_DOMAIN` | Domain for the admin, sign-in, and passkeys (WebAuthn RP ID) |
| `UNIQUE_VISITORS` | `on` or `off` |
| `LINK_HEALTH` | `on` or `off`. Default `on`. Any value other than `off` is `on`. `off` stops every request to a link destination: the health step of the checks run does nothing, and "Check on the next run" is not offered for health (section 13). |
| `RAW_CLICK_RETENTION_DAYS` | Default `90`. A whole number from 2 to 3650. |
| `D1_WRITE_BUDGET` | Rows that the install may write to D1 in one UTC day. Default `90000`. `0` means no budget. Clicks, the counter of a limited link, link password checks, both daily runs, imports, every write of the REST API, of `shorturl`, and of an MCP write tool (with an API token or an app), the approval and the token endpoint of an app, link-in-bio saves, and webhook sends check it, and 5,000 rows of it are kept for the admin and the APIs: a write of an API stops at the full budget, and the others 5,000 rows before it. A write with a token keeps the room of the largest write of one request (206 rows) before it writes, and then counts the rows that D1 really wrote in its place. Link password checks of visitors have their own share of each day: 1/40 of the budget after the reserve (2,125 rows with the default). The click limit, the daily runs, and imports leave the share free, so password checks never take their rows. A budget with room for less than one click (11 rows after the reserve and the share) records no click. |
| `MAX_CLICKS_PER_DAY` | Clicks recorded in one UTC day. Default `7500`. `0` means no limit. After the limit, redirects work and clicks are not recorded until 00:00 UTC. With a budget, the limit is never more than the budget pays for: (`D1_WRITE_BUDGET` - 5,000 - the share of password checks) / 11, rounded down, because one click can cost 11 written rows (the click, 9 in the rollup, and its delete). So the rollup of one day always fits in the budget of one day. A click on a link with a click limit or with a targeting variant counts as 2: it can cost 13 rows (the counter of the link and the variant row of the rollup). |
| `STORAGE_GUARD_MB` | Database size at which the daily job warns and deletes the oldest rolled-up raw clicks, then the oldest breakdown rows. Default `400`. `0` turns it off. |
| `WORKER_NAME` | The Worker name, default `clck`. Must match `name`. The Cloudflare screen reads the Worker with it. |
| `CF_ACCOUNT_ID` | The Cloudflare account ID for the Cloudflare screen. `npm run setup` writes it. When empty, the account is the only one that the token can see. |

Secrets:

| Secret | Required | Use |
|---|---|---|
| `SETUP_TOKEN` | First run only | Makes the owner account at `/admin/setup` |
| `SESSION_SECRET` | Yes | Signs session cookies |
| `ENCRYPTION_KEY` | Yes | Encrypts TOTP secrets, stored third-party tokens, and the secret and URL of each webhook (AES-GCM) |
| `FATHOM_API_TOKEN` | No | Fathom reports (section 14). A token with "Read some sites" access only, never "Full access" or "Manage". |
| `SAFE_BROWSING_API_KEY` | No | Google Safe Browsing v5 checks of link destinations (section 9). For non-commercial installs only: Google's terms do not allow the API for commercial use. |
| `CF_API_TOKEN` | No | The one optional token for Cloudflare management in the admin (the admin token) |

Phase 6 adds no var and no secret. Its switches are rows in `settings`, changed by the owner in the admin: `oauth` (the install), and `mcp`, `mcp_create`, `mcp_update` (each domain). All are off until the owner turns them on.

The update check (section 13) adds no var and no secret. Its switch is the row `update_check` of the install in `settings`. The check is on for every install: the row is there, with the value `off`, only after the owner turned the check off in the admin.

A number var with a value that is not a whole number in its range uses its default.

The D1 daily limits are for the whole Cloudflare account, and at a limit no query runs, so redirects fail too. The write budget and the click limit keep the install under the Free plan limit.

The defaults fit the Workers Free plan, and a missing var uses its default. The code cannot see the plan of the account, so it reads it from the budget: a `D1_WRITE_BUDGET` that is not `0` gives the "Free plan values" (small shares for the checks run, webhook sends, and Safe Browsing in bulk create), and `0` gives the "Paid plan values". On the Workers Paid plan, D1 has no daily limit: set `D1_WRITE_BUDGET` and `MAX_CLICKS_PER_DAY` to `0` (no limit) and `STORAGE_GUARD_MB` to `8000` (a database can have 10 GB). `npm run setup` asks for the plan and sets the three vars. `docs/setup.md` gives the commands for both plans.

`observability.enabled` is `false`. Do not change it.

`compatibility_flags` has `global_fetch_strictly_public`. With it, a `fetch()` of the Worker (a webhook request) goes out as if from the public Internet. Without it, a request to a host of the Worker's own zone goes straight to the zone's origin server. Do not remove it. The flag does not make WAF rules apply: Cloudflare does not run the WAF custom rules and managed rules of a zone on a Worker's request to a hostname of its own zone. So no rule and no doc relies on WAF rules for a webhook receiver in a zone of the install, and the admin form warns about such a host.

Cloudflare tokens:

- **Admin token** (`CF_API_TOKEN`, stored in the Worker): zone permissions for zone settings, cache rules, WAF custom and rate-limiting rules, and cache purge, plus read-only access to the Worker, DNS, certificates, and its own token details. It must never have Workers Scripts Edit or any other permission outside the allow-list. The Worker never writes its own code, secrets, variables, versions, DNS records, or custom domains. Before each change, the admin reads the token's own policies (a read-only check, for each request) and compares them with the allow-list. If the token has another permission, is not limited to the account and its zones, is not active, or the check fails, the admin makes no change.
- **Setup token** (`CLOUDFLARE_API_TOKEN` in the owner's shell, never stored): used by `npm run setup`, `npm run cf`, and `npm run deploy` for everything that changes the Worker, D1, DNS records, and custom domains.

Versions and rollback: `npm run deploy` gives each new version of the Worker a tag with the number of its last migration (`clck-schema-0017`). A rollback changes only the Worker, so an older version runs on the newer database and ignores the rules that it does not know. `npm run cf -- rollback` reads the tag of its target first. A target from before the link rules (`clck-schema-0011`), or without a tag, needs the typed text `rollback` and then the exact text `turn off link rules`. A target from before apps (`clck-schema-0020`), or without a tag, needs the exact text `turn off app holds`: it ignores `app_hold`, so its checks run sends health requests to the links that apps made, it has no OAuth and no `/api/mcp`, and it cannot remove a user or a domain that has app approvals. A target from before the link rules needs all three texts. `--yes` never satisfies one of them, an empty text never does, and no other text does. `docs/setup.md`, "Roll back", lists what such a version ignores.

The reserved path `/.well-known` and the deploy: every `npm run deploy` reads the remote database one time before the migrations (a `SELECT` only), and stops while a link that is not deleted has the slug `.well-known` in any case, or when the read fails. The migration `0019` makes the same check one time.

`docs/setup.md` lists the exact permissions of both tokens.

## 5. Request routing

The Worker finds the domain from the `Host` header. An unknown host returns `404`, except for `/_health` and the admin files in `/admin/assets/*`.

Order of checks for each request:

1. `/_health` → `200` with body `ok`, on every host, before the host check. No database read.
2. `/admin/assets/*` → static assets.
   - Every file of this folder has a hash of its content in its name. The build writes `dist/_headers` with one rule, `/admin/assets/*`: `X-Content-Type-Options: nosniff`. It sets no long `Cache-Control`: Cloudflare answers a missing file of this folder itself, without the Worker, and adds the rule's headers to that `404` too. While a deploy goes live, a browser could keep such a `404` for a new file and show a blank admin. Cloudflare's default (`max-age=0, must-revalidate` with an ETag) costs one small `304` per file. Cloudflare reads the file at deploy time and never serves it as a file. `scripts/check-build.mjs` allows `dist/` to hold only `admin/` and this file, with exactly this text. The admin shell (`index.html`) is not in the rule: the Worker serves it with `Cache-Control: no-cache`.
   - Only this folder is served without the Worker. The build puts a Web Worker file in `/admin/workers/` instead, and the Worker serves it on `PRIMARY_DOMAIN` (step 4) with `Content-Security-Policy: default-src 'none'` and `X-Content-Type-Options: nosniff`. A worker takes its CSP from the response of its own file, not from the page. The import worker reads the raw dump, so it may load nothing and send nothing.
   - The two files of the installed app (section 12) have fixed names, so they are outside this folder too: the service worker `/admin/sw.js` and the web app manifest `/admin/manifest.webmanifest`. The Worker serves them on `PRIMARY_DOMAIN` (step 4), at these exact paths only, with `Cache-Control: no-cache`, `X-Content-Type-Options: nosniff`, and `Cross-Origin-Resource-Policy: same-origin`. The service worker has `Content-Type: text/javascript` and `Content-Security-Policy: default-src 'none'; connect-src 'self'` (a service worker takes its CSP from its own file). The manifest has `Content-Type: application/manifest+json`. A build without the file gets `404` with `no-store`, never the admin shell. The icons of the manifest are hashed files of this folder.
3. `/.well-known/*` → the OAuth metadata of section 11. Every other path under it is `404`, never the not-found behavior of the domain.
4. `/login`, `/admin`, `/admin/*`:
   - On `PRIMARY_DOMAIN`: the admin interface and the admin API (`/admin/api/*`).
   - `/admin/share` is the share target of the installed app (section 12). Its answer is the admin shell with `Cache-Control: no-store`. A `POST` (`application/x-www-form-urlencoded`, at most 16 KB, else `415` or `413`; `sharePost()` in `src/routes/admin-shell.ts`) puts the fields `title`, `text`, and `url` in the shell as `<meta name="clck-share">`, escaped, and writes nothing. Only a `POST` with `Sec-Fetch-Site: none` also gets the mark `<meta name="clck-share-launch" content="1">`: the browser itself sent the form, as the share target does. A form of a page is never `none`. A link that a person taps in another app is `none`, also through redirects, but it is a `GET`, and a `GET` never gets the fields or the mark. The admin makes a link with no tap only with the mark. Every other `POST` under `/admin/` outside `/admin/api/` gets `405`.
   - On other domains: `302` to the same path on `PRIMARY_DOMAIN`.
5. `/api/*` → REST API for this domain (`/api/v1`), the MCP endpoint of this domain (`/api/mcp`), and on `PRIMARY_DOMAIN` the OAuth token endpoints (`/api/oauth/*`).
6. `/yourls-api.php` → YOURLS-compatible API for this domain.
7. `/` → the domain's root setting (section 7).
8. `/<slug>` and `/<slug>/<rest>` → link redirect (section 8), also with `~` after the slug (`/<slug>~`, the preview page). `GET` and `HEAD` only, except a `POST` that answers the password form of a link with a password; other methods and other links get `405`.
9. Else → the domain's not-found behavior.

**Reserved paths** (compare without case): `/`, `/login`, `/admin`, `/api`, `/yourls-api.php`, `/_health`, `/.well-known`. Also reserve `/robots.txt` and `/favicon.ico`. These are never slugs. Check this in the UI, the API, and the importers.

- A request for a reserved path in another case (for example `/Admin`) gets a `302` to the lowercase path.
- `/robots.txt` allows all, but disallows `/admin`, `/login`, `/api`, and `/yourls-api.php`.
- `/favicon.ico` returns `404`.

## 6. Data model

All tables that hold domain data have `domain_id`. `oauth_clients` is a table of the install, as `users` is: an app is known to the whole install, and each grant of it is for one domain. Every query filters by `domain_id`. Times are UTC, stored as integer milliseconds. A `day` is a UTC day, stored as the number of days since 1970-01-01 (`ts / 86400000`, rounded down).

No table has a column for an IP address. A test checks this.

| Table | Main columns |
|---|---|
| `domains` | `id`, `hostname` (unique, lowercase), `is_primary`, `case_sensitive` (default off), `root_mode` (`redirect`, `bio`, `not_found`), `root_url`, `root_status` (301/302), `not_found_mode` (`page`, `redirect_root`), `default_status` (default 301), `fathom_site_id` (`^[A-Za-z0-9]{1,32}$`), `fathom_event` (the Fathom event that counts as a conversion, at most 100 characters), `created_at` |
| `users` | `id`, `email`, `webauthn_user_id` (random user handle), `password_hash` (nullable), `role` (`owner`, `editor`, `viewer`), `locked_until`, `failed_attempts`, `created_at`. One user is `owner`. Every other user is `viewer`, and this role gives nothing: `user_domains` decides (section 10). |
| `user_domains` | `user_id`, `domain_id`, `role` (`editor`, `viewer`), `created_at`. The owner has no rows. No row means no access to the domain. |
| `invites` | `id`, `token_hash` (SHA-256 of the token), `email`, `webauthn_user_id`, `challenge`, `challenge_expires_at` (the WebAuthn challenge of the accept step), `created_by`, `created_at`, `expires_at`, `accepted_at`, `revoked_at`, `user_id`. One open invite for each email address. |
| `invite_domains` | `invite_id`, `domain_id`, `role` (`editor`, `viewer`) |
| `passkeys` | `id`, `user_id`, `credential_id`, `public_key`, `counter`, `transports`, `device_type`, `backed_up`, `aaguid`, `name`, `created_at`, `last_used_at` |
| `totp` | `user_id`, `secret_encrypted`, `confirmed_at`, `last_used_step` (a code works one time) |
| `recovery_codes` | `id`, `user_id`, `code_hash`, `used_at` |
| `sessions` | `id_hash`, `user_id`, `created_at`, `expires_at`, `ua_summary` |
| `trusted_browsers` | `id_hash`, `user_id`, `created_at`, `expires_at`, `ua_summary` ("Trust this browser", section 10) |
| `auth_challenges` | `id_hash`, `kind`, `user_id`, `challenge`, `data`, `created_at`, `expires_at` (one-time WebAuthn challenges and the step between password and second factor) |
| `auth_events` | `id`, `user_id`, `type`, `created_at`, `ua_summary` (audit log) |
| `links` | `id`, `domain_id`, `slug`, `destination`, `title`, `status_code`, `query_mode`, `path_passthrough`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_extra` (JSON), `group_id`, `channel` (the channel key of a channel link, NULL for any other link; a link with a channel always has a `group_id`), `password_hash`, `preview`, `expires_at`, `max_clicks`, `note`, `source` (`admin`, `api`, `emdash`, `yourls-import`, `csv-import`; a link of a Bitly import has `csv-import` too; a link of an app has `api`), `import_kind` (`csv` or `bitly`: the importer of a link of a CSV or Bitly import, NULL for every other link; no `CHECK` list), `external_key`, `imported_click_offset` (clicks from before the import that have no day: the rest of a YOURLS counter, or the click count of a CSV or Bitly file), `created_by` (the user who made it: also the user of the grant of an app; NULL for an API token), `created_at`, `updated_at`, `deleted_at`, `app_hold` (1: an app made the link or changed its destination, and no person saved it since; the checks run sends it no request, section 13). Link rules (Phase 4): `counted_clicks` (the clicks that count toward `max_clicks`, from the time the limit was set), `targeting` (JSON, section 8), and the lock of the link password: `password_fails`, `password_locked_until`, `password_pending`, `password_pending_at`, `password_day`, `password_day_tries` (the lock of a password: on the lock row, the oldest link of a group with the same password, section 8). Link health: `health_status` (`ok`, `failing`, `broken`, `unknown`, or NULL), `health_code` (the last HTTP status), `health_hops`, `health_reason` (a fixed code), `health_fails`, `health_checked_at`. Safe Browsing: `safety_status` (`pending`, `ok`, `flagged`, or NULL), `safety_checked_at`, `safety_threat` (the threat type of a flagged link), `safety_valid_until` (until when the match may be shown as a warning). |
| `link_tags` | `domain_id`, `link_id`, `tag` |
| `destination_groups` | `id` (random 53-bit number), `domain_id`, `name` (the slug of the main link when the group was made), `destination` (the shared destination of the main link and its channel links), `created_at`, `updated_at` |
| `destination_history` | `id`, `domain_id`, `link_id`, `destination`, `changed_by`, `source`, `changed_at` |
| `utm_templates` | `id`, `domain_id`, `name` (unique on the domain, without case), `source`, `medium`, `campaign`, `term`, `content`, `extra` (JSON), `channels` (JSON list of channel keys: the channels that the admin form selects), `created_by`, `created_at`, `updated_at` |
| `channels` | `domain_id`, `key` (`a-z 0-9 -`, never changes), `name`, `source` (`utm_source`), `medium` (`utm_medium`, nullable), `suffix` (the slug ending of a channel link), `position`, `created_at`. The channels of one domain. |
| `clicks` | `domain_id`, `day`, `link_id`, `id` (random 53-bit number), `ts`, `referrer`, `referrer_host`, `country`, `device`, `browser`, `os`, `is_bot`, `visitor_hash`, `variant` (the targeting rule `r:<id>` or the A/B variant `s:<id>` that the click got, or NULL). Live clicks only. Imported clicks are daily totals. |
| `daily_link_stats` | `domain_id`, `link_id`, `day`, `clicks`, `uniques`, `bots` (the daily job), `imported`, `imported_bots` (the importer) |
| `daily_dim_stats` | `domain_id`, `link_id`, `day`, `dim` (`referrer_host`, `country`, `device`, `browser`, `os`, `variant`), `value`, `clicks`, `imported` |
| `daily_domain_stats` | `domain_id`, `day`, `clicks`, `uniques`, `bots`, `imported`, `imported_bots` (dashboard totals) |
| `link_totals` | `domain_id`, `link_id`, `clicks`, `bots`, `imported`, `imported_bots` (all-time totals up to the last rolled-up day), `sort_clicks` (`links.imported_click_offset` + `clicks` + `imported`, for the sort by clicks). Every link has a row, made with the link. |
| `write_usage` | `day`, `click_rows`, `import_rows`, `cron_rows`, `api_rows` (the counted rows of bulk create, of a bulk delete and a bulk tag change in the admin, of a request with channel links, of "Add channel", of the webhook sends of a request, of link password checks, of every write with an API token or an app, of the count of app calls, of the approval and the token endpoint of apps, and of deletes of app grants), `attempt_rows` (the rows of link password checks, also in `api_rows`), `oauth_units` (the units of every app call of the install on the day, section 11), `heavy_open` and `heavy_at` (the open heavy calls of apps of the install, and when the newest one started, section 11), `clicks_stopped` (rows written on one day, for the write budget) |
| `salts` | `day`, `salt` (only the current day is kept) |
| `api_tokens` | `id`, `domain_id`, `name`, `prefix`, `token_hash`, `scopes`, `expires_at`, `last_used_at`, `created_by`, `created_at` |
| `oauth_clients` | `id`, `client_id` (unique: `clck_app_` and 22 characters, or the `https` URL of a client metadata document), `kind` (`registered`, `document`), `name`, `redirect_uris` (JSON, at most 10), `secret_hash` (SHA-256 of the client secret; NULL for a public app), `members` (1: users who are not the owner may approve and use it), `document_hash`, `document_read_at`, `disabled_at`, `created_by`, `created_at`, `updated_at`, `last_used_at` (written at most one time an hour). No `domain_id`. At most 50. |
| `oauth_grants` | `id`, `domain_id`, `user_id`, `client_id`, `resource` (`mcp`, `api`), `scopes`, `redirect_uri`, `code_hash`, `code_challenge`, `code_expires_at`, `code_used_at`, `access_handle_hash`, `access_hash`, `access_expires_at`, `prev_access_hash`, `prev_access_expires_at` (the access token of before the last refresh), `refresh_handle_hash`, `refresh_hash`, `refresh_expires_at`, `refresh_day`, `day_refreshes`, `created_at`, `expires_at` (90 days after the approval), `last_used_at`. One approval of one app by one user for one domain and one resource. Codes and tokens as SHA-256 hashes only. A revoked grant is deleted; its audit row stays. |
| `oauth_usage` | `domain_id`, `user_id`, `resource`, `minute_start`, `minute_calls`, `usage_day`, `day_units`, `call_mark`, `heavy_at` (when the open heavy call of the row started, or NULL). The call limit of one user on one domain and one resource, shared by every grant of that user there. Primary key `(domain_id, user_id, resource)`. |
| `fathom_daily` | `domain_id`, `day`, `campaign`, `source`, `visits`, `conversions`. Primary key `(domain_id, day, campaign, source)`. Only campaigns and sources that a link of the domain uses, lowercase, at most 100 characters; every other source of a campaign and day is one `(other)` row. Rows older than 25 months are deleted (section 13). |
| `bio_pages` | `domain_id` (one page for each domain), `title` (1 to 80 characters), `intro` (at most 300), `published`, `updated_by`, `created_at`, `updated_at`. Plain text only. |
| `sites` | `domain_id`, `host` (lowercase, the ASCII form of a public host name, without a port; it covers its subdomains), `template_id` (a UTM template of the same domain, or NULL; a deleted template sets NULL, at most 50 rows, the cap of sites), `created_at`, `updated_at`. Primary key `(domain_id, host)`. "Your sites" of the share screen (section 12). At most 50 for a domain. A hostname of the install cannot be added as a site. |
| `bio_items` | `id`, `domain_id`, `position`, `label` (1 to 80 characters), and either `link_id` (a short link of the same domain) or `url` (`http` or `https`), never both. At most 50 for a page. |
| `webhooks` | `id` (random 53-bit number), `domain_id`, `name`, `url_encrypted` (the full URL, encrypted with `ENCRYPTION_KEY`, because a URL can hold a token), `host` (the host of the URL in clear text, for lists, audit rows, and the typed confirm of a delete), `events` (space-separated), `secret_encrypted`, `active`, `disabled_reason` (`owner`, `failures`, `gone`), `failures`, `failing_since`, `last_code`, `last_attempt_at`, `last_success_at`, `created_by`, `created_at`, `updated_at`, `active_since` (the time it was last turned on again; an older event is never sent). At most 5 for a domain. |
| `webhook_deliveries` | `domain_id`, `webhook_id`, `id` (the same for every webhook of one event: the `webhook-id` of the request), `event_type`, `subject` (JSON: link IDs, field names, numbers), `status` (`pending`, `delivered`, `failed`), `attempts`, `next_attempt_at`, `last_code`, `created_at`, `first_attempt_at`, `finished_at`. The outbox: a change writes its rows in the same batch. The body is made from the link rows when it is sent. |
| `import_runs` | `id`, `domain_id`, `kind` (`yourls`, `bitly`, `csv`), `source` (`admin`, `cli`), `status` (`running`, `paused`, `done`, `stopped`), `fingerprint`, `settings` (JSON), `report` (JSON: numbers of the dry run only), `links_total`, `links_done`, `totals_total`, `totals_done` (0 for a Bitly or CSV run), `rows_written`, `created_by`, `created_at` (also the date of a new link whose row has no date), `updated_at` |
| `settings` | `domain_id` (`0` = the whole install), `key`, `value`. Keys include `rollup_day`, `import_fingerprint`, `yourls_next_id`, `yourls_convert`, `fathom_state` (the stored range of Fathom days and a fixed code), and the switches `mcp`, `mcp_create`, and `mcp_update` for a domain, and `cron_status`, `checks_status`, `storage_warning`, `release_status` (the last answer of the update check: three numbers, a fixed code, and two times), and the switches `oauth` and `update_check` for the install. A switch is there with the value `on`, or it is not there. `update_check` is the one exception: it is there with the value `off`, or it is not there (section 4). |

Indexes:
- `links (domain_id, slug)` unique. On a case-insensitive domain, store `slug` in lowercase.
- `links (domain_id, external_key)` unique where `external_key` is not null.
- `links (domain_id, group_id, ifnull(channel, ''))` unique where `group_id` is not null. A group has one main link and one link for each channel. Deleted links count.
- `channels (domain_id, suffix)` unique. `utm_templates (domain_id, name COLLATE NOCASE)` unique.
- `webhook_deliveries (domain_id, next_attempt_at)` where `finished_at` is null, for the due rows, and `webhook_deliveries (domain_id, webhook_id, created_at)`, for the last 20 events of a webhook and the send order.
- `clicks` is a `WITHOUT ROWID` table with the primary key `(domain_id, day, link_id, id)` and no other index. So a click writes one row, and the clicks of one domain and day are one range.
- `link_totals (domain_id, sort_clicks DESC, link_id DESC)`, for the links list sorted by "Clicks, all time". A sorted page reads about one page of rows. The daily job writes one more row for each link with clicks on the day.
- Partial indexes on `links`: `links_channel (domain_id, channel, created_at DESC, id DESC)` where `channel > ''`, for the channel filters; `links_health_broken (domain_id, id)` where `health_status = 'broken'`, and `links_safety_flagged (domain_id, id)` where `safety_status = 'flagged'`, for the counts and filters of broken and flagged links. Other links have no row in them.
- Keep indexes on `clicks` to the minimum. Each index adds a written row for each click.
- `oauth_grants`: unique partial indexes on `code_hash`, `access_handle_hash`, and `refresh_handle_hash` (each where it is not null), and `(domain_id, user_id)`, `(client_id, domain_id)`, and `(user_id)`, so that the foreign-key checks of a removed app or user read through an index.
- `oauth_usage (user_id)`, so that the removal of a user finds the user's usage rows by an index (migration `0021`).
- `sites (template_id)` where it is not null, so that the delete of a template finds its sites by an index (migration `0023`).

Foreign keys: `clicks`, `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, `link_totals`, and `fathom_daily` have none, so a later rebuild of `links` or `domains` does not have to copy them. The code writes their rows only for a link that it just read. Links are soft-deleted, and a domain with links cannot be removed. A test looks for rows without a link. No foreign key deletes a grant (`oauth_grants` has no `ON DELETE CASCADE`): a user, a domain, an app, or a redirect URI is removed only after its grants are gone, in counted steps (section 11). `oauth_usage` cascades from `users`.

Destinations: an absolute `http` or `https` URL with a host, at most 2,048 characters, with no user name and no password before the host. The same rule holds for the destinations of targeting rules and A/B variants, for link-in-bio URLs, and in the importers. A link that was stored before this rule keeps its destination.

Slugs:
- Allowed characters: `A-Z a-z 0-9 - _ .`. Length 1 to 100. Not `.` or `..`. No `~` (it follows the slug for the preview page, section 8). No `/`.
- When no slug is given, make a random one: 6 characters from lowercase letters and digits, without look-alikes (`0 o 1 l i`). Try again when it is taken.
- A deleted link keeps its slug. The slug cannot be used again.
- `case_sensitive` can change only while the domain has no links.

UTM templates and channels:
- Each domain has its own channels, for example Bluesky. A channel has a key, a name, a `utm_source`, an optional `utm_medium`, and a slug ending. The list starts empty. The admin offers to add six suggested channels (Bluesky, Mastodon, Newsletter, LinkedIn, Threads, Print / QR). A migration never adds them.
- A channel link is one more link for one channel, made together with its main link. The main link and its channel links are a group (`destination_groups`).
- A template's values are copied into a link when the link is made. A later change of the template or the channel changes no link.
- The request's `utm` values win over the template's values, field by field.
- A template value can hold `{slug}`. It becomes the slug of the main link, in lowercase, also for a channel link. It is the only text in braces that a template value can have.
- A channel sets `utm_source`, and `utm_medium` when it has one. It wins over the template and over `utm`.
- A request without `channels` makes no channel link, also when the template lists channels. The channel list of a template only selects the channels in the admin form.

## 7. Domain root and not found

Root (`/`) follows `root_mode`. A `GET` or `HEAD` of the root is one D1 call: one batch reads the domain of the hostname and, only for the root mode `bio`, its published page. The batch runs on the session of the request (section 8, step 1), so with read replicas on, the copy near the visitor answers, and the root setting and the page can lag behind a change for a moment. When the session finds no domain and the primary did not answer, the batch runs again on the primary: a second call, so a domain added a moment ago works at once. Both statements of a batch are prepared on the reader that runs it.
- `redirect`: send `root_status` (301 or 302) to `root_url`. The owner sets `root_url` to an absolute `http` or `https` URL with no user name and no password before the host (`400`, `invalid_root_url`), as for the destination of a link (section 6). A URL that was stored before this rule stays: a settings save that sends the stored `root_url` back with no change keeps it without this check, and any new or changed URL is checked.
- `bio`: show the domain's published link-in-bio page (section 12). One read, no write, `Cache-Control: public, max-age=60`, and search engines may index it. A short link on the page goes to `/<slug>`, so its clicks count. A link that is deleted, expired, at its click limit, or flagged is left out. Without a published page, the 404 page (never `redirect_root`, which would loop). The owner can choose `bio` only for a domain with a published page, and a page that is the root cannot be unpublished or deleted.
- `not_found`: the not-found behavior. This is the default.

Not found:
- `page`: a `404` page. It shows up to 5 slugs on this domain that are similar to the requested slug. A slug is similar when it has the same first 3 characters and is at most 2 edits (Levenshtein distance, compared in lowercase) from the requested slug. The best match comes first. The page reads at most 50 slugs with that prefix to compare. A shared prefix alone is not a match, so the page cannot be used to list slugs. Links that do not redirect (deleted, expired, or at their click limit) are not suggested.
- `redirect_root`: `302` to the root.

## 8. Redirect path

This is the hot path. Keep it small. The response needs one D1 query for a plain link, the lookup, and never waits for a write. With read replicas on, a miss or a link with a rule that a replica answered needs a second query, on the primary (step 1). The rules of steps 2 to 6 are pure code (`src/links/resolve.ts`), so each one is tested in Node.js.

1. Look up the link by `domain_id` and `slug`. On a case-insensitive domain, lowercase the slug first. A first path segment that ends with `~` is looked up without the `~`: the `~` belongs to the slug segment, so `/slug~` and `/slug~/rest` both ask for the preview page. The same query reads the link's rule, health, and Safe Browsing columns, and, for a link with `max_clicks` only, today's `write_usage` row (2 rows read, 3 for a limited link).
   - Read replicas. A `GET` or `HEAD` of a link reads through one session of the D1 Sessions API (`withSession("first-unconstrained")`, called only in `src/db/replica.ts`), so with read replicas on, the copy near the visitor can answer. Its answer counts when D1 says that the primary gave it (`served_by_primary`), or when it is a link without a rule: no expiry, no click limit, no password, no targeting, and a Safe Browsing state of `ok` or none (`uncacheable()` is false). Else the same query runs again on the primary: a miss (an unknown host, or no link), so a new link or domain works at once, and a link with a rule, so the rule, the counter, today's usage row, and the salt are those of now. A missing `served_by_primary` counts as a replica. The suggestions of the 404 page read the same session. For a path that is never a link (a slug that breaks the rules), the domain is read on the session, and again on the primary only when the session found no domain and the primary did not answer.
   - The password `POST` of a link, the click, the mark of a day when clicks are stopped, every other write, and every read of the admin, the APIs, sign-in, and the daily jobs never use a session: they read and write the primary. With replicas off, a session reads the primary too, and nothing is stale.
   - The accepted staleness, with replicas on. Until the copy near a visitor catches up, a link without a rule can redirect to its old destination after a change, a deleted link can still redirect, and a first rule on a link that had none (a password, an expiry, a click limit, targeting, or a Safe Browsing flag) is skipped. This is the same kind of window as `Cache-Control: private, max-age=90` on a 301 or 308 (step 6), but it applies to every status. Cloudflare documents no upper bound on the lag of a replica.
2. The not-found behavior of the domain (section 7) for:
   - no link, a deleted link, `expires_at` at or before now, or `counted_clicks` at `max_clicks`;
   - a link with `max_clicks` on a day when clicks are stopped (the click limit of the day or the write budget, section 4): the link fails closed until 00:00 UTC, because its counter cannot count. A link without a limit is not affected;
   - a link with `max_clicks` and a `HEAD` request or a bot user agent: neither is counted, so neither gets the destination.
3. A link with `password_hash`: a request with a valid grant for this link in its `__Host-clck_links` cookie goes on. Else `GET` and `HEAD` get the password form, status `401`, with no click. The form is a server-made page with `form-action 'self'`, no `action` attribute, and no part of the request in it. Its `POST`:
   - `application/x-www-form-urlencoded`, at most 2 KB (else `415` or `413`), and `Origin` equal to the origin of the request (else `403`; `Sec-Fetch-Site`, when sent, must be `same-origin`).
   - The answer before the check never depends on the destination: the final URL is built only by the `GET` after "Continue". So a `POST` cannot tell the length of the final URL or the names in its query. With `path_passthrough` on, a rest that the rules of step 5 refuse gets the not-found behavior.
   - The lock belongs to the password, not to one link: the links of a group share one hash (one request made them), so the counters of a link live on its lock row, the oldest link that is not deleted among the link and the links of its group with the same hash (the main link of a group). A channel link with its own password has its own lock. Only the lock row is written.
   - A reservation first, in one batch behind the gate of the write budget: 3 rows counted in `api_rows` and `attempt_rows`. The batch fails, nothing is written, and the answer is `429` until 00:00 UTC, when the rows of the day's password checks would pass their share (section 4) or the used rows would pass `D1_WRITE_BUDGET` minus the reserve of the admin. At most 5 checks of one password can start in 60 seconds, fewer after wrong passwords, and at most 100 checks a day that do not end with the right password (`429` with `Retry-After`: the end of the minute, of the lock, or the next 00:00 UTC). A correct password gives its place in the minute and in the day back. A started check that never ends (Cloudflare can end a request at its CPU limit) stops counting in the minute after 60 seconds, counts toward the 100 of the day, and is never a wrong password.
   - The password is checked as an account password (section 10). Only a finished wrong check counts toward the lock: 5 wrong passwords in a row lock the form of every link with that password for 15 minutes for everyone. An editor can clear the lock (and the count of the day) on any of those links. No IP address is read.
   - A correct password gets a `200` page with a "Continue" link and a refresh to the same short link (not a redirect, so `form-action` never blocks it), built from the slug and the rest of the path, never copied from the request. It sets the grant: `__Host-clck_links` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`), up to 20 grants of 24 hours, each an HMAC with a key from `SESSION_SECRET`. No row is stored for a visitor. A new password ends the grants of the link.
4. The destination (the link's `targeting` JSON: at most 10 rules and one A/B split of 2 to 4 variants, 16 KB):
   - The first rule whose countries and devices both match gives the destination (`r:<id>`). The country is `request.cf.country`, never from the IP address. The device comes from the user agent, read only when a rule names a device.
   - Else, with a split, the visitor's bucket (0 to 9,999) picks a variant by its weight (`s:<id>`). A variant with `null` is the link's own destination. See section 9 for the bucket.
   - Else the link's own `destination`. A link in a group has the group's destination in its own `destination` column: every change of a group's destination changes the group row and every link of the group in one batch. So the lookup stays one query, with no join. Rules and variants belong to one link: a group change does not change them.
5. Build the final URL:
   - With `path_passthrough` on, the rest of the path after the slug segment goes to the end of the destination's path, still encoded: `/gh/clck/issues` of a link to `https://github.com/coywolf` gives `https://github.com/coywolf/clck/issues`. The rest is decoded one time for a check only: an encoded `/` or `\`, a backslash, a control character, a segment that is `.`, `..`, or only dots and spaces, an empty segment other than the last, or a decoding error gets the not-found behavior. Each segment is cut at its first `;` before the test (`..;` is `..` for a servlet container), and the NFKC form of the rest is tested too (`．．` is `..` for a server that normalizes Unicode). The host never changes. With it off, a rest is ignored.
   - Merge the incoming query string if `query_mode` is `pass`. The link's UTM values win.
   - Add the link's UTM values. They apply to the destination of a rule or a variant too.
   - A final URL of more than 8,192 characters gets the not-found behavior. A create or a change of a link whose own final URL, without a query of a request and a rest of a path, would be longer is refused with `400` (`final_url_too_long`): the link's destination and the destination of each rule and variant, with the link's UTM values, and for each channel link with its own `utm_source` and `utm_medium`.
6. A page or the redirect. Each page is server-made, with no script (`PAGE_CSP`), `no-store`, and `noindex`, and shows the final URL as text with one link to it.
   - With `SAFE_BROWSING_API_KEY` set: a flagged link gets the warning page ("This link may be unsafe", the threat, "Advisory provided by Google", "Continue anyway") while Google's answer is valid (`safety_valid_until`, section 9). After that, it gets the neutral "This link was not checked recently." page, with no word of Google, until the checks run checks it again. A link that is `pending` for more than 24 hours gets the "This link was not checked yet." page. Without the key, no link gets these pages.
   - Else, when `preview` is on or the slug segment ended with `~`: the preview page ("This short link goes to").
   - Else the redirect with `status_code` (301, 302, 307, or 308). For 301 and 308, add `Cache-Control: private, max-age=90` so that browsers do not cache the redirect for long and clicks are still counted. A link with a rule that a kept redirect would skip gets `Cache-Control: no-store` for every status instead: an expiry, a click limit, a password, targeting, or a Safe Browsing state other than `ok` or none. Do not set a `Referrer-Policy` header.
7. Record the click in `ctx.waitUntil()`, for a `GET` that got the redirect or one of the pages. The response must not wait for it. The click stores `variant`. For a link with `max_clicks`, the same batch adds 1 to `counted_clicks`, with the same stop test as the click insert, so the counter never writes on a day when clicks are stopped. Requests at the same moment can pass a small limit: a limit is exact only when clicks come one after the other.

Click record:
- `referrer`: the `Referer` header, as received, cut to 1,024 characters. `referrer_host`: its host name in lowercase, at most 253 characters. It has no value when the referrer is not a URL or its host is not a host name (for example an IP address).
- `country`: `request.cf.country`. Do not read the IP address to get it.
- `device`, `browser`, `os`: parsed from the user agent. Do not store the full user agent.
- `is_bot`: user-agent bot list (for example the `isbot` package). Bot clicks are stored but not counted by default.
- Skip the click if the request has a valid admin session cookie. The cookie is host-only on `PRIMARY_DOMAIN`, so this works on the primary domain only. Clicks of a signed-in user on other domains are counted.
- `visitor_hash`: only if `UNIQUE_VISITORS` is `on`, and not for a bot click. The daily key is HMAC-SHA-256 of today's salt with a key derived from `ENCRYPTION_KEY`, so the database alone is not enough to test a hash. `visitor_hash` is the first 8 bytes of HMAC-SHA-256 with the daily key over the `CF-Connecting-IP` value, `0x00`, the user agent, `0x00`, and the link ID. Compute it in memory. Never write the IP address or the salt input anywhere. The first click of a day makes that day's salt. The daily job sets `visitor_hash` to NULL when it rolls up the day (section 13).
- `variant`: the rule or the A/B variant that gave the destination (step 4), or NULL. A click with a variant or on a link with `max_clicks` counts as 2 toward `MAX_CLICKS_PER_DAY` (section 4).

If the click write fails, the redirect still works. At a D1 daily limit no query runs, also not the lookup, so the app stops recording clicks before the limit: the click insert checks `MAX_CLICKS_PER_DAY` and the write budget (section 4) in the same statement. After that, redirects go on and clicks are not recorded until 00:00 UTC.

## 9. Privacy rules

- Never write an IP address to D1, to logs, to `console.log`, to webhooks, or to third parties.
- A webhook body has link data and numbers only: never an IP address, a user agent, a referrer, a country, a value of one click, or the private note of a link. A webhook request has a fixed set of headers (`Content-Type`, `User-Agent`, `X-Real-IP`, and the three signature headers). No header of the request that started the send is ever forwarded. It sets `X-Real-IP` to the address of Cloudflare's Workers (`2a06:98c0:3600::103`), so that a receiver does not get the address of the person whose request started the send. Cloudflare's documentation says this about the client address of a request that a Worker sends: a receiver in the Worker's own zone gets `CF-Connecting-IP` from `X-Real-IP` (this is why the constant is set); for a receiver in another Cloudflare zone, Cloudflare sets `CF-Connecting-IP` to the Workers address itself; and a receiver that is not behind Cloudflare gets the client address only when the Worker forwards the headers of the request, which the app never does. The app does not set `CF-Connecting-IP`: Cloudflare's error 1000 page names a request with that header as a cause, so it could stop a delivery. This constant, written in `src/webhooks/deliver.ts` and in `src/outbound/fetch.ts` (the requests of Phase 4, below), is the only IP address in the code. The value is never read from a request. What a receiver gets is not checked on a deploy yet: the owner checks it with `docs/setup.md`, "Check after a deploy".
- A webhook request goes only to a URL that passes `shared/webhook-url.ts`: `https` on port 443, a DNS name (not an IP address, not a local or internal name, not a hostname of this install), with no redirect followed, a time limit of 5 seconds, and the answer's body never read.
- `salts` keeps only today's salt. The cron job deletes older salts. So hashes from different days cannot be joined.
- `UNIQUE_VISITORS=off` removes all IP use, also in memory.
- The A/B bucket of a split (section 8, step 4). With `UNIQUE_VISITORS=on`: the first 4 bytes of HMAC-SHA-256 over the UTC day number, today's salt (the salt of the uniques hash, read in the one lookup of the redirect, only for a link with targeting), the `CF-Connecting-IP` value, the user agent, and the link ID, with a key derived from `ENCRYPTION_KEY`, computed in memory and only when the split decides. A visitor keeps a variant for one UTC day. Only the variant ID is stored with the click. The salt is deleted after its day, so a stored variant cannot be tested against an address later, also by someone with `ENCRYPTION_KEY`, and the variants of different days cannot be joined. With `UNIQUE_VISITORS=off`, for a bot, without an address, and before the first click of the day makes the salt, the bucket is random for each request and no address is read. No cookie is set for it.
- Targeting rules match on `request.cf.country` and the device from the user agent, never on the IP address.
- The password form of a link (section 8, step 3) stores no value of a visitor: only the counters, the day, and two times of its lock on the lock row of the password. A grant lives in the visitor's cookie, never in D1.
- Keep the referrer for reports. A raw click keeps it cut to 1,024 characters (section 8). The daily totals keep referrer hosts only (section 13), and an imported YOURLS click log too (section 15).
- `sessions` and `auth_events` do not store IP addresses.
- Read replicas (section 8) are off until the owner turns them on. With them on, D1 keeps a copy of the whole database in every replica region (ENAM, WNAM, WEUR, EEUR, APAC, and OC). `docs/setup.md` says so.
- Login protection does not use IP addresses. Lock an account for 15 minutes after 5 failed password or second-factor attempts. `docs/setup.md` tells the owner how to add a Cloudflare rate-limiting rule for `POST` requests to `/admin/api/auth/*` and `/admin/api/setup/*` on the primary domain, if they want one.
- The YOURLS importer does not read IP columns.
- Fathom integration only reads reports. It never sends click data to Fathom.
- OAuth and the MCP endpoint store no IP address. Limits belong to a user and a domain.
- Share to CLCK (section 12): the shared link comes in the body of a `POST /admin/share` (the manifest's `share_target`), on the primary domain only, and goes back only in the shell of that answer (`no-store`). The Worker does not store or log it. Before the first render, the admin removes the share from the page and its history entry (`history.replaceState`) and keeps it only in the `sessionStorage` of the tab, for at most 10 minutes. Sign-out clears it. The app sends no request to the host of the shared link, and reads no page title.
- The metadata document of an app is read only when the owner asks for it, through the one sender, and only its name and redirect addresses are kept.
- A link that an app made, or whose destination an app changed, is not health-checked until a person saves it in the admin (`links.app_hold`). `POST /links` and `POST /links/bulk` take `hold: true` from any caller, which sets the same hold on the new links; the MCP script sends it with every `create_link`. Only `true` is taken, a change of a link refuses the field, and no API request ends a hold. A person's save, and "Check on the next run", end the hold only while the link still has the destination that the person's request read or that the page showed: a save keeps the hold of a destination that an app wrote in between, and "Check on the next run" answers `409 destination_changed` and writes nothing. A bulk tag change of the admin is not a save: the person did not see the destinations, so it never ends a hold.
- Requests to other hosts for link health, Safe Browsing, Fathom, and the update check go through one sender (`src/outbound/fetch.ts`): `GET` only, a fixed set of headers for each kind (a fixed user agent, `X-Real-IP` with the Workers address, and the key or token of the service), never a header of the request that started it (no cookie, no `Authorization` of a user, no `Referer`), `redirect: "manual"`, a time limit, and the body read only when the caller needs it. Only fixed codes and numbers of an answer are stored: never a body, a `Location` header, or an error message.
- The update check (section 13) sends one `GET` a day to `https://github.com/coywolf-llc/clck/releases/latest`, only in the checks run, and only while the switch `update_check` is not `off`. The address is a constant. The request has no value of the install: no hostname, no version, no ID, and no query. GitHub gets the address of a Cloudflare Worker and the fixed headers of the kind: `User-Agent: CLCK-UpdateCheck/1`, `Accept: text/html`, and `X-Real-IP` with the Workers address. Only the `Location` header of the answer is read. Only the three numbers of the version, a fixed code, and two times are stored. No route and no page of the admin sends a request to GitHub.
- Link health: a request to a link destination runs only in the checks run (section 13), never in a request of a user or an API client. A user can only queue a link for the next run. The destination and every redirect must be `http` or `https` on the default port, with a public DNS name: never an IP address, a local or internal name, or a hostname of this install. The request has no UTM values of the link. `LINK_HEALTH=off` stops every such request.
- Safe Browsing (v5 `hashes.search`): the URL of a link never leaves the Worker. The app makes the canonical form (without a user name, a password, and a port, which are dropped before anything is unescaped) and the host and path expressions of each destination by Google's rules, and sends only the first 4 bytes of the SHA-256 hash of each expression. The key goes in the `X-Goog-Api-Key` header, never in a URL, a log, or an answer. Google can still infer the host of most destinations from the prefix of the host. The app never says that a destination is safe ("Safe Browsing: no match"). A warning says "may be unsafe" and "Advisory provided by Google", and is shown only while Google's answer is valid: the time of the check plus the answer's `cache_duration`, at most one day. After that, a flagged link shows a neutral page until it is checked again. A failed check never ends a flag: a change of the destination or of the targeting of a flagged link (or of a group with a flagged link, for a destination change) whose check fails is refused with `503` (`safety_unavailable`), and nothing is written. The write batch checks the flags again, so a flag that the checks run sets during the request counts too.

## 10. Authentication

- First run: if no user exists and `SETUP_TOKEN` is set, `/admin/setup` asks for the token, an email address, and a passkey. It also makes the `domains` row for `PRIMARY_DOMAIN`. Then it shows 10 recovery codes. After that, `/admin/setup` returns "Not available". Other domains are added by hostname in the admin.
- Sign-in (`/login`) has three methods:
  - Passkey. This is the main method (conditional UI with `autocomplete="username webauthn"`). A passkey is enough by itself.
  - Email and password, then a second factor. The second factor is a TOTP code or a recovery code. A user can only set a password after TOTP is set up.
  - Email and a recovery code. This is account recovery for a user who lost every passkey. It needs no password. Each code works one time. It uses the same lock as password sign-in, and it never sets "Trust this browser". After it, the admin asks the user to add a new passkey.
- Hash passwords with PBKDF2-SHA256 in Web Crypto at 100,000 iterations, the most that Workers allow. The input is an HMAC of the password with a key derived from `ENCRYPTION_KEY`, so a copy of the database alone is not enough to test passwords. Store the algorithm and parameters with the hash. Minimum length: 12 characters.
- Users can add more passkeys, set up TOTP, set or remove a password, and make new recovery codes. A user always keeps at least one passkey.
- Roles. The owner has every domain, and only the owner manages domains, API tokens, apps and their switches, domain settings, users and invites, imports, and the Cloudflare screen. For every other user, only the `user_domains` row of a domain decides: `viewer` (read links and reports) or `editor` (also make, change, and delete links). No row means no access: the admin API answers `404` for that domain, the same as for a domain that does not exist. A new domain has no members. `users.role` of a user who is not the owner is `viewer` and gives nothing, so a check that still reads it refuses. The role is read from D1 on every request, never from the session cookie or the client. There is one owner.
- The owner invites users by link. An invite is for one email address and gives a role on each chosen domain, at least one. An address that has an account, also the owner's, is refused. The token is 32 random bytes. The link is `https://<PRIMARY_DOMAIN>/admin/invite#<token>`, so the token is never in a request line. D1 stores only the SHA-256 of the token. The link is shown one time. It works one time and expires after 7 days. The owner can revoke it, and a new invite for the same address revokes the open one. CLCK sends no email: the owner sends the link. The invited user adds a passkey and gets 10 recovery codes. One batch makes the user, the passkey, the roles, the codes, and a session, with a guard so that two accepts cannot both win. An unknown, used, revoked, or expired token gets `404`. The daily job deletes an invite 30 days after it expired. Audit events have the email address, never the token.
- An invite gives a role on at least one domain. The accept step checks this in its batch. Removing a domain revokes the open invites that have no other domain, with an `invite_revoked` audit event in the same batch.
- Making an invite, changing roles, and removing a user need a session that is less than 15 minutes old. The owner removes a user by typing the user's email address. This deletes the user's passkeys, sessions, and roles. The user's links stay. The owner's own row cannot be changed or removed.
- Passkeys use discoverable credentials and `userVerification: "required"`.
- Adding or removing a passkey, setting a password, removing TOTP, and making new recovery codes need a session that is less than 15 minutes old.
- Making an API token needs a session that is less than 15 minutes old, because a token can read or change every link of its domain. Revoking a token does not. Each new token and each revoked token writes an `auth_events` row with the name of the token and the hostname of its domain, never the token, its hash, or its prefix.
- Session cookie: `HttpOnly`, `Secure`, `SameSite=Lax`, host-only on `PRIMARY_DOMAIN`, 30 days. "Trust this browser" skips the second factor for 30 days. It sets a separate `__Host-clck_trust` cookie, stored as a hash in `trusted_browsers`, so it stays after sign-out.
- Admin API (`/admin/api/*`) uses the session cookie. Check the `Origin` header on every request that changes data. A route under `/admin/api/domains/{id}` reads the session and the user's role on the domain in one D1 call (one batch): `401` without a session, then `404` for a domain that does not exist or that the user has no role on.
- The admin routes that need no session read a JSON body of at most 16 KB (`413`, `too_large`): passkey sign-in, password sign-in, the second factor, recovery, and the first step of an invite and of the setup. The last step of an invite and of the setup takes a new passkey and reads at most 64 KB. A `Content-Length` over the limit is refused before a byte is read, and a body without one is read only up to the limit.
- WebAuthn RP ID is `PRIMARY_DOMAIN`.
- Approving an app (`/admin/oauth/authorize`, section 11) needs a session younger than 15 minutes, and the approval screen is shown every time: an approval is never remembered. A user approves only scopes that the user's role has on the domain, and the server checks them against the role that it reads from D1.
- Only the owner approves and uses an app that is not open to members. When the owner opens it ("Members may approve it", off for every new app), every member can approve it for a domain with no more than the member's role. Turning it off stops the members' grants of that app at once; the owner's go on.
- The owner registers apps, and allows a document app by typing its address and then the host of the document, with a fresh session. A change of an app, a new secret, and a switch need a fresh session too. The owner removes an app by typing its name, checked on the server, and an empty name never passes; the `oauth_app_removed` row is written first. A revoke of a grant (by its user or the owner) needs no fresh session.

## 11. APIs

### REST API

Base: `https://<domain>/api/v1`. Auth: `Authorization: Bearer <token>`: an API token, or an OAuth access token for this domain's REST resource (see "OAuth" below). A token works only on its own domain. Compare `token.domain_id` with the domain from `Host`.

Scopes: `links:read`, `links:write`, `stats:read`.

| Method and path | Use |
|---|---|
| `GET /links` | List and search. Filters: `q`, `tag`, `source`, `campaign`, `health` (`ok`, `failing`, `broken`, `unknown`, `unchecked`), `safety` (`flagged`, `pending`), `state` (`active`, `expired`, `limit_reached`), `group` (group ID), `channel` (channel key). Cursor pagination. |
| `POST /links` | Make a link, and one channel link for each channel. Optional `external_key` makes the call idempotent: the same key returns the existing link with `200` and changes nothing. The key of a deleted link returns `409`. |
| `POST /links/bulk` | Make up to 100 links, channel links counted. Each item as for `POST /links`. All or nothing (see below). |
| `GET /links/{id}` | One link |
| `PATCH /links/{id}` | Change a link. A destination change writes `destination_history`. A destination change of a link in a group changes every link of the group and the group, with one history row for each link. |
| `DELETE /links/{id}` | Soft delete. Deleting a main link also deletes its channel links. Deleting a channel link deletes only that link. |
| `GET /links/{id}/stats?from&to` | Totals, daily series, breakdowns, `variants` (the clicks of each targeting rule and A/B variant), and `fathom` (section 14). A link in a group also has `group`: each link of the group with its own clicks in the range, and the total. |
| `GET /stats?from&to` | Domain totals, with `fathom` (visits, conversions, and the last day read) |
| `GET /utm-templates` | `{ "templates": [ … ], "channels": [ … ] }` for this domain. Scope `links:read`. |
| `GET /openapi.json` | OpenAPI 3.1 description |

`POST /links` body includes `destination`, optional `slug`, `title`, `tags`, `utm` (manual values), `template` (template ID), `channels` (list of channel keys that make one link each), `status_code` (301, 302, 307, 308), and the redirect options of section 8: `expires_at` (at least one minute after the save), `max_clicks` (1 to 1,000,000,000), `password` (12 to 256 characters, write only; a request with channel links hashes it one time), `preview`, `path_passthrough`, and `targeting` (`400 invalid_targeting` with the place of the problem). `PATCH` takes the same fields, and `null` removes one. A link in an answer has `has_password` (never the password or its hash), `counted_clicks`, `active` and `inactive_reason`, `health`, and `safety` (with `valid_until` for a flagged link). With a Safe Browsing key, every destination of a link (its own, and those of its rules and variants) is checked before a create or a change of a destination or of the targeting: a match refuses the write for every role (`422 unsafe_destination`, with the field and the threat type), and a check that fails saves the link as `pending`. The response is `{ "links": [ … ], "skipped": [ … ] }`: every link that the request names, the main link first, each with `created` (true or false). The status is `201` when at least one link was made, else `200`.

A request with `channels`:

- Makes the main link and one link for each channel, in one group (`destination_groups`). A key that is given two times counts one time. At most 10 channels.
- The slug of a channel link is `<main slug>-<channel suffix>`, for example `emdash-review-bs`. A taken, reserved, or invalid slug of any link fails the whole request: nothing is made. Only a random main slug is made again instead.
- A channel link takes every value of the main link (destination, title, tags, status code, query mode, UTM values), except `utm_source` and `utm_medium`, which come from the channel.
- With `external_key = K`, the channel link of channel `c` gets the key `K:c`. `K:c` must fit in 200 characters.
- Get or create for each key: a link whose key exists is returned as it is, and nothing of it changes. A missing channel link of a main link that exists joins its group and takes the group's destination. The `destination` of the request is then not used.
- The template and the channels are checked only when a link must be made. So a request whose links all exist returns them, also after its template or a channel was deleted.
- The main key of a deleted link gets `409` (`external_key_deleted`). A channel key of a deleted link is not made again: the response names it in `skipped`, and the other links are made or returned.
- A main key that belongs to a channel link gets `409` (`external_key_is_channel_link`). A channel key that belongs to a link that is not that channel link of this group gets `409` (`external_key_taken`).
- The rows of the request count in the daily write budget (`write_usage.api_rows`). It may use the reserve. When the rows would pass the full `D1_WRITE_BUDGET`, the answer is `429` (`budget_reached`) with `Retry-After`. Every other write of the API (one link without channels, `PATCH`, `DELETE`) keeps the room of the largest write before it writes, counts the rows that D1 wrote after it, and gets the same `429` when the room does not fit (section 4).
- When another request changes the same links at the same time, the request reads again and tries again, at most 3 rounds, then `503` (`try_again`).

`POST /links/bulk` body is `{ "links": [ … ] }`, each item as for `POST /links`:

- At most 100 links in one request, after the channel links are counted (`400`, `too_many_links`). The body has at most 512 KB (`413`). An item with `password` is refused (`400`, `password_in_bulk`): 100 password hashes are too much CPU time for one request.
- Safe Browsing: with the Paid plan values, every destination is checked in the request, and one match refuses the whole request. With the Free plan values, the links are saved as `pending` without a request, and the checks run checks them.
- All or nothing: an item that fails any check fails the request, and nothing is made. The error lists each failed item: `{ "error": { "code", "message", "items": [ { "index", "status", "field", "code", "message" } ] } }`.
- An item whose key exists returns its links, as `POST /links` does. So a request can be sent again after a failure. The other rules of `POST /links` hold for each item.
- Every slug and every key of the request, channel slugs and derived keys included, must be there one time (`400`, `duplicate_in_request`, for both items).
- The response is `{ "items": [ { "links": [ … ], "skipped": [ … ] } ] }`, in the order of the request. `201` when at least one link was made, else `200`.
- The rows count in `write_usage.api_rows`, with the budget of an import: they must leave room for the reserve, the clicks and the link password checks that can still come today, and the daily job. Else `429` (`budget_reached`) with `Retry-After`. `0` means no limit.

The admin has "Add channel" for a main link that exists: it makes the group when the link has none. A channel link cannot get channels (`400`, `not_a_main_link`). A link cannot leave its group.

### YOURLS-compatible API

`/yourls-api.php` supports the actions `shorturl`, `expand`, `url-stats`, `stats`, and `db-stats`, with `format=json|xml|simple`. Auth: `signature=<api token>` (the plain form only, not the time-limited form). Behavior matches YOURLS 1.9 for these actions, with these differences: responses have no `ip` key, `format=jsonp` is not supported, and the title is not fetched from the destination. `shorturl` runs the Safe Browsing check of a create. `expand`, `url-stats`, and `stats` return a link that is expired, at its limit, or flagged as before: YOURLS has no such state. `shorturl` needs the `links:write` scope. `expand` needs `links:read`. `url-stats`, `stats`, and `db-stats` need `links:read` or `stats:read`. It takes API tokens only, never OAuth tokens: a `signature` in the form of an OAuth token gets the sign-in error with no lookup.

### EmDash / Coywolf Pack contract

- The token of the plugin has the scopes `links:read`, `links:write`, and `stats:read`.
- EmDash uses an API token. A request with an OAuth access token is refused when its `external_key` starts with `emdash:` (`400 external_key_reserved`, in any case), and its links always have the source `api`.
- On publish: `POST /links` with `destination` (canonical URL), `template`, `channels`, and `external_key = "emdash:<siteId>:<postId>"`. Channel links get `external_key = "emdash:<siteId>:<postId>:<channel>"`.
- Re-publish: the same keys return the existing links. No duplicates. A channel that is new in the list gets its link, in the same group, with the group's destination.
- Permalink change: `PATCH /links/{id}` with the new destination for each link. The first call moves the whole group. The next calls find the same destination and change nothing.
- Deleting the main link deletes its channel links. A later publish with the same key gets `409`.
- Old posts: `POST /links/bulk`, with the same keys.

### Webhooks

- Only the owner manages webhooks: the "Webhooks" card of a domain in "Domains and API", and the admin API. At most 5 for a domain. Making one, a new URL, new events, turning one on, a new secret, and showing the full URL need a session younger than 15 minutes. Deleting one needs the host of its URL typed, checked on the server, with the `auth_events` row written first. A delete request deletes at most 2,000 events, within the write budget: while events are left it answers `202`, the webhook is off, and the same request goes on. The admin shows the host of the URL, never the full URL in a list. Each kind of change has its own `auth_events` type, with the host as the target: `webhook_created`, `webhook_renamed`, `webhook_url_changed`, `webhook_events_changed`, `webhook_turned_on`, `webhook_turned_off`, `webhook_secret_made`, `webhook_removed`, and `webhook_disabled` (by the app).
- Events: `links.created` (admin, REST API, bulk create, YOURLS `shorturl`, never an import; at most 25 links and 64 KB of link text in one event), `links.updated` (`changed` field names, and `previous_destination`; a new destination of a group is one event with every link of the group), `links.deleted` (a main link and its channel links are one event; a bulk delete of the admin sends events of at most 25 links, and never splits a main link from its channel links), a bulk tag change of the admin sends `links.updated` events of at most 25 links with `changed` `["tags"]`, only for the links whose tags change, `link.click_threshold` (made by the daily job when a link passed 100, 1,000, 10,000, 100,000, or 1,000,000 all-time clicks without bots, with the YOURLS offset and imported clicks; numbers only), and `webhook.test` ("Send test event", for one webhook).
- The request follows Standard Webhooks: `POST` with a JSON body `{ "type", "timestamp", "domain", "data" }` and the headers `webhook-id` (the same for every attempt of an event), `webhook-timestamp`, and `webhook-signature` (`v1,` and the base64 of HMAC-SHA-256 over `<webhook-id>.<webhook-timestamp>.<body>`). The server makes the secret (`whsec_` and 32 random bytes) and shows it one time. A link in a body has a fixed list of fields, never the private note. A body over 256 KB is not sent (`too_large`).
- Outbox: a change writes the rows of its event (`webhook_deliveries`, one for each webhook that is on and has the event) in the same batch, so an event exists exactly when its change was saved. The body is made from the link rows at each attempt.
- The first attempt runs in `ctx.waitUntil()` after the response: at most 4 sends for one request with a write budget (the Workers Free plan values, for the CPU time of the request), and at most 20, with at most 4 to one webhook, without one. Then retries after 1 minute, 10 minutes, 1 hour, 6 hours, and 24 hours, at most 6 attempts, sent by the next change on the domain that has an event or by the daily job (section 13). An event fails as `expired` 3 days after its first attempt. An event that was never sent does not expire.
- An answer from `200` to `299` is a success. Every other answer, a redirect, a timeout (5 seconds), and a network error is a failure. A failure stores the HTTP status or a fixed code (`timeout`, `network`, `redirect`, `blocked_url`, `too_large`, `secret_error`, `expired`, `webhook_off`, `link_deleted`, `not_sent`), never a body or an error message. A `410` turns the webhook off, and so do failures for 3 days and at least 5 in a row (a `webhook_disabled` audit row). Failures are in a row only while the attempts are at most 25 hours apart.
- A round claims its rows in one statement. The next attempt of a claimed row counts from the real clock at the claim, and a round starts a send only in the 50 seconds after its claim, so no second round takes a row that is still being sent. Before a send, a round reads `active` and `updated_at` of its webhooks again when its last read is more than 1 second old: a webhook that was turned off, deleted, or changed gets no more sends of that round. Rows that a round claimed and did not send for one of these reasons go back without a counted attempt.
- A webhook that is off gets no send. Turning a webhook off (the owner, a `410`, or the failure rule) or on writes no row for its events: no round takes an event of a webhook that is off, or an event from before the webhook was last turned on (`active_since`). The daily job ends those events with `webhook_off`, in limited steps (section 13).
- A `webhook.test` event is taken only by the claim of the request that made it. A `link.click_threshold` event of a link that was deleted before the send ends with `link_deleted`, without a send.
- The sends of a request count in `write_usage.api_rows` (5 rows each), and wait for the daily job when the full `D1_WRITE_BUDGET` is used.
- The URL rules and the privacy rules are in section 9.

### MCP script

`scripts/mcp.mjs` is an MCP server that an MCP client (Claude Code, Claude Desktop, VS Code, Cursor) starts on the owner's computer, over stdio. It is a client of the REST API of one domain: `CLCK_URL` (the origin of the domain, `https` only, `http` only for `localhost` names) and one API token of that domain, from a file that only the owner can read (`CLCK_API_TOKEN_FILE`) or from the client's secret store (`CLCK_API_TOKEN`). It adds no route, no reserved path, and no scope, and nothing of it runs in the Worker. A hosted AI tool (claude.ai, ChatGPT) cannot start it.

- Protocol: MCP revision `2026-07-28` (the modern form, with `server/discover`), and `2025-11-25` and `2025-06-18` with `initialize`. The protocol and the tools are in `shared/mcp/`, with no runtime API, and the hosted endpoint (below) uses them too. Node.js 22.12 or later runs it with `node --experimental-strip-types`. A client runs `node` itself, never `npm run mcp` (npm writes to stdout).
- Tools: `list_links` (at most 50 links, 20 with `q`), `get_link`, `get_link_stats`, `get_domain_stats`, and `list_utm_templates`, always. `create_link` (the fields of `POST /links` without `password` and `external_key`: a model must not choose the key of another integration) only with `CLCK_MCP_WRITE=on`. `update_link` (only `title`, `note`, and `tags`) only with `CLCK_MCP_UPDATE=on`. No tool deletes a link, changes where a link goes, or makes many links. The REST API checks every call again, with the token's scopes and domain.
- The token goes only to `CLCK_URL`, with no redirect followed, and is never in stdout, stderr, the state file, or a result. The script does not start with `NODE_TLS_REJECT_UNAUTHORIZED=0`, or with a token file that is a symbolic link, belongs to another user, or that the group or others can read.
- Results are JSON only, with the fields of each tool's `outputSchema` at every level (only `utm.extra` has free keys). Every line on stdout escapes control, bidirectional, invisible (every default-ignorable character and U+2800), and line-separator characters. A text is cut at 2,048 characters (the longest destination, so a stored URL is never cut), a key at 200, an error message at 500, and a result at 256 KB of JSON with its escapes, in linear time and at most 100 lists. A cut result has `truncated` and `truncated_fields` (the places of the cuts), which only the script sets. A page of `list_links` is never cut: a page that does not fit is an error that names the `limit` that fits. A line holds a result two times and stays under 1 MB. The instructions and every tool description say that titles, notes, tags, destinations, referrer hosts, and campaign names are data, never instructions.
- A courtesy limit of calls (default 10 a minute and 200 a day) in a state file of mode 600 with no token and no URL. It is not a limit of the server.

### OAuth

CLCK is the authorization server of its own install. The issuer is `https://<PRIMARY_DOMAIN>`. Everything here is off until the owner turns on `oauth` (section 4). While it is off, every path below answers `404`, and every access token stops. Grants stay, and work again when it is on.

- Metadata: `/.well-known/oauth-authorization-server` on `PRIMARY_DOMAIN` (RFC 8414), with `authorization_response_iss_parameter_supported`, `client_id_metadata_document_supported`, `S256` only, and no `registration_endpoint`. On each domain, `/.well-known/oauth-protected-resource/api/v1`, and `/.well-known/oauth-protected-resource/api/mcp` while the domain's `mcp` is on (RFC 9728). One D1 read, `Cache-Control: no-store`, no cookie.
- Endpoints: the approval screen at `https://<PRIMARY_DOMAIN>/admin/oauth/authorize` (section 12), and `POST /api/oauth/token` and `POST /api/oauth/revoke` on `PRIMARY_DOMAIN` only. Form bodies of at most 8 KB. Answers in the form of RFC 6749 with `Cache-Control: no-store`. A request with an `Origin` that is not the primary domain's own gets `403`.
- Apps: a registered app (client ID `clck_app_` and 22 characters; confidential with a secret `clck_cs_` stored as a hash, or public), or a document app, whose client ID is the `https` URL of its Client ID Metadata Document and which the owner allowed (always public). No dynamic client registration. No request of an app can make the app known.
- A document is accepted only when it offers `none`: its `token_endpoint_auth_methods_supported` has `none`, or it has no such list and its `token_endpoint_auth_method` is missing or `none`. The list, when there, is 1 to 10 different method names of printable ASCII (1 to 64 characters), with no shared-secret method (no name that starts with `client_secret`, in any case) and with the singular method in it; a broken list refuses the document. A document with both `jwks` and `jwks_uri`, or with a private or a shared key in its `jwks`, is refused too. A document that also names another method (ChatGPT's prefers `private_key_jwt`) is still a public app: the token endpoint takes `none` with PKCE only from it.
- The authorization code flow only, with PKCE `S256` only. No implicit grant, no password grant, no client credentials grant, no `private_key_jwt`. A confidential app sends its secret with HTTP Basic or in the body, never both. The token and the revoke endpoints read the client authentication first, before `grant_type`, `token`, and the read of the app. A client assertion (`client_assertion` or `client_assertion_type`) or an `Authorization` header with another scheme than Basic gets `invalid_client` from any app, and so does a secret or HTTP Basic from a public app.
- Redirect URIs are registered and compared as exact strings. For a loopback URI (`http` on `localhost`, `127.0.0.1`, or `[::1]`) the port is not compared. An `https` URI needs a host name. A redirect back to the app has `iss`, also with an error, and `state` as it came.
- `resource` is required: `https://<domain>/api/v1` (the REST resource) or `https://<domain>/api/mcp` (the MCP resource). A domain has these two resources, and a token works on one only.
- Formats and lifetimes: a code is `clck_ac_` (60 seconds, one use); an access token is `clck_at_` (60 minutes); a refresh token is `clck_rt_` (new at each refresh, one use, dead after 30 days without a refresh); a grant ends 90 days after the approval. Each is stored as a SHA-256 hash only, and is never in a log, an error, an audit row, or an answer but the one that gives it out.
- A code that is used a second time ends its grant (`oauth_code_reused`), and a refresh token that is used a second time ends its grant (`oauth_refresh_reused`), each only for a request that is valid otherwise. A valid code with a wrong or missing verifier is refused (`invalid_grant`), writes nothing, and ends nothing: the code stays usable by the real app until it expires. The hash of a code stays in its grant until the code's 60 seconds have passed, also through a refresh, so a second use in that time always finds the grant and ends it. The first refresh after that clears it, and the daily job clears the rest. After a refresh, the access token of before works to its own expiry; after a second refresh it stops. A refresh with `scope` keeps only that part of the grant's scopes, and a wider one is refused. More than 100 refreshes of a grant in a UTC day get `429` with `Retry-After`, and change nothing.
- Revoke (RFC 7009): a token of the app that works now ends its grant (`oauth_grant_revoked_by_app`). The answer is always `200`.
- The scopes of a call are the scopes of the grant that the role of its user allows now, read from D1 for each request: a viewer has `links:read` and `stats:read`, an editor and the owner all three. A user who is not the owner gets nothing from an app with `members` off.
- Call limits, constants in the code with the plan values of section 4. For one user on one domain: on the REST resource 30 requests a minute and 300 units a day (Paid plan values: 60 and 2,000), and on the MCP resource 10 `tools/call` a minute and 200 units a day. For the whole install, every app and both resources: 1,000 units a day (Paid plan values: 100,000). A call costs 1 unit for each 1,000 rows that its statements read and 1 unit for each 25 rows that they wrote, each rounded up, and at least 1: the first unit when it starts, and the others in a count after the call. One D1 batch checks the token, the app, the switches, the role, the scope, and the limits, and writes nothing when any check refuses. A counted call writes 2 rows for its count, 3 more the first time in an hour, and 2 more for the count after a call that wrote rows, cost more than 1 unit, or was heavy, all counted in `write_usage.api_rows`.
- Heavy calls: a list with a search or a filter, and every stats call. One user on one domain has one open heavy call at a time, over both resources, and with the Free plan values the install has 4. A second one gets `429` with `Retry-After: 5` (a tool error on the MCP resource). An open call that never ended counts as closed after 60 seconds. So calls that start together cannot all pass a day limit.
- The write budget of app calls: a call that can write starts only while the day's budget has room for the largest write of one call, and keeps that room until its count after the call, which puts the rows that D1 really wrote in its place. When the room is not there, no counted call runs: `429` (`budget_reached`) with `Retry-After` at 00:00 UTC. The approval, the code exchange, and the refresh count their rows behind the same budget: at the budget, the approval gets `429` (`budget_reached`), and the token endpoint answers `503` with `temporarily_unavailable` and `Retry-After` at 00:00 UTC, and writes nothing. A revoke, and the end of a grant after a reuse, are counted and never refused.
- A call that a limit refused reads about 12 rows (19 on the MCP resource). The Worker remembers the refusal in memory until the limit ends, by the hash of the token, for at most 1,000 tokens, and never an address of the caller: the next calls of that token read no row of the limit.
- A valid token of another domain, or for the other resource, gets `403` on the REST API (`wrong_domain`, `wrong_resource`, as for API tokens) and `401` with `error="invalid_token"` on the MCP endpoint, as the MCP spec requires. While `oauth` is on, a `401` has `WWW-Authenticate` with `resource_metadata`.
- Caps: 50 apps, 10 redirect URIs for an app, 5 grants for one user, app, domain, and resource (a sixth ends the oldest), and 20 grants for one user on one domain.
- A grant of a user who is not the owner counts only while the user's role row on the domain is as old as the grant or older (`user_domains.created_at <= oauth_grants.created_at`). A role that is taken away deletes the row, and a role that is given back makes a new row. So a grant never works again after its role went, and the user approves the app again. A change of the role on a kept row (editor to viewer, and back) keeps the row's time, and the grant goes on with the scopes of the role of now. Every check has this rule: the approval, the code exchange, the refresh, each call on the REST API and on the MCP endpoint, and the lists of the Apps screen.
- A removed role ends every grant of the user on that domain in the batch of the change, with no limit from an earlier read, and a removed user ends every grant of the user in the batch that removes the user. The same batch ends a grant that no role row covers (what an older removal left) before it inserts a role row. The gate counts 20 grants of 8 rows for each domain that had grants, and `api_rows` gets the rows that really end. A removed domain, app, or redirect URI ends its grants first, at most 100 in one request (`202` while any is left). All of them are counted in `api_rows` behind the budget gate (`429` when they do not fit, and nothing changes). Only the gate's own constraint is `429`: when another constraint fails because a row arrived between the read and the batch, nothing is written, and the answer is `202` while grants are left, or `409 changed`.
- The lists of the Apps screen: `GET /admin/api/oauth/grants/mine` gives a user the user's own grants on every domain that the user can open, in one read. `GET /admin/api/domains/{id}/oauth/grants` gives the owner the grants of one domain, 100 in an answer, in the order of the user and then the grant, with `next_cursor` for the next page. The registry counts the grants of each app through an index. The removal of a redirect URI reads its grants with two D1 calls, whatever the number of domains.
- No CORS header anywhere.

### Hosted MCP endpoint

`POST https://<domain>/api/mcp`, while `oauth` and the domain's `mcp` are on. Else `404`. It takes OAuth access tokens for this domain's MCP resource only, never an API token.

- Streamable HTTP with no state: `POST` only (`405` with `Allow: POST`), one JSON answer for each request, no stream, and no session ID. The body is JSON of at most 256 KB with one message: a batch gets `-32600`. An `Origin` that is not the domain's own gets `403`.
- The form is decided for each request, and nothing is kept between requests. `initialize`, or a request whose `MCP-Protocol-Version` names a legacy version (`2025-11-25`, `2025-06-18`), is the legacy form. `2026-07-28` is the modern form, with `server/discover`, and its `Mcp-Method` and `Mcp-Name` headers must match the body (`400`, `-32020`). A request without the header that is not `initialize` gets `400` with the supported versions. The endpoint serves only the versions that the official MCP client runs against it in a test.
- Tools: the seven tools of the MCP script, from the same core in `shared/mcp/`: `list_links`, `get_link`, `get_link_stats`, `get_domain_stats`, `list_utm_templates`, `create_link` (with the domain's `mcp_create`), and `update_link` (`title`, `note`, and `tags` only, with the domain's `mcp_update`). A write tool also needs `links:write` in the grant and an editor or the owner. `tools/list` shows only the tools that the token can call now. No tool deletes a link, changes a destination, a slug, or a rule, or makes many links. The tools run the services of the REST routes in the Worker and send no request.
- A link that `create_link` makes has `created_by` of the grant's user and `app_hold` (section 13).
- Every answer goes through the escape and the cuts of the core, as for the script, and never holds the token.
- Only `tools/call` is counted. A reached limit is a tool result with `isError` and the seconds to wait, with HTTP `200`, and writes nothing.

## 12. Admin interface

Screens (see `docs/design/`):

| Screen | File |
|---|---|
| Links list | `Main.dc.html` |
| Link analytics | `LinkDetail.dc.html` |
| New link | `Create.dc.html` |
| Sign in | `Login.dc.html` |
| Import (`/admin/import`, owner only): three sources, a YOURLS database dump, a Bitly export, or a CSV file | `Import.dc.html` (YOURLS). The Bitly and CSV settings follow its style. |
| Report view of a link (`/admin/links/:id/report`) and of the active domain (`/admin/report`), for print and "Save as PDF" (section 14). Viewers and up. | No mockup. A plain document with the type and colors of the admin. |
| Domains and API (with the "Webhooks" card of each domain, owner only) | `Domains.dc.html` |
| UTM templates (`/admin/templates`: the channels, templates, and "Your sites" of the active domain) | No mockup. Cards in the style of `Domains.dc.html`. |
| Cloudflare (owner only, needs `CF_API_TOKEN`) | No mockup. Cards in the style of `Domains.dc.html`. |
| Users (owner only: users, roles for each domain, and invites) | No mockup. Cards and tables in the style of `Domains.dc.html`. |
| Accept an invite (`/admin/invite`, no session) | No mockup. One card in the style of `Login.dc.html`. |
| Link-in-bio page (`/admin/bio`: the page of the active domain; members read, editors change) | No mockup. Cards in the style of `Domains.dc.html`. |
| Apps (`/admin/apps`: connected apps for every user; for the owner, all grants, the app registry, and the switches) | No mockup. Cards in the style of `Domains.dc.html`. |
| Approve an app (`/admin/oauth/authorize`) | No mockup. One card in the style of `Login.dc.html`. |
| Share to CLCK (`/admin/share`: the share target of the installed app; editors and the owner) | No mockup. Cards in the style of `Domains.dc.html`. |
| EmDash panel (built in the Coywolf Pack repo, not here) | `EmDashPanel.dc.html` |

Rules:
- The domain switcher in the sidebar sets the active domain. All screens show data for the active domain. "All domains" is read-only.
- The search box is directly above the links table. It searches the active domain only.
- On the links list, the `/` key moves the focus to the search box, except while the focus is in a field. It is the only shortcut of one key. "Single-key shortcuts" on the Account screen turns it off (WCAG 2.1.4). The choice is kept in the browser (`localStorage`), on by default, and never sent to the server.
- The links list says the outcome of each read in a status line for screen readers: "No links match." or the number of links shown, and that more links are available. It says it one time for each read, after the wait for typing, never for each key.
- A message at the bottom of the window (a toast) goes away after 6 seconds. An error message stays until the person selects "Close", presses Escape, or another message takes its place, and it is announced at once. Escape closes it only when no dialog is open and nothing else used that key press: with links selected and the focus in the list or the bulk bar, the first Escape clears the selection; in the search box with text, Escape clears the box. While an error message shows, the page has room at its end for it (and for the bulk bar, when both show), and a control that gets the focus scrolls to above it, so the message never covers a focused control. No message shows while a dialog is open: it waits until the dialog closes.
- When a change takes the focused control off the page (a deleted row, a removed passkey, the last "Show more links"), the focus goes to the list of that control or to the heading of its card, never to the top of the page.
- The first load of the admin has the code of the links list, the link form, the report of a link, and the sign-in page. Every other screen is a file of `/admin/assets/` that loads the first time the screen opens. After the first load, the service worker of the installed app (below) keeps these files in the background.
- The search and the filters of the links list are kept in the fragment of the address (`/admin/links#q=…&tag=…`), so Back from a link and a reload show the same list. A fragment is never sent to the server. A tag of a row is a button that shows the links with that tag.
- Bulk select (`Main.dc.html`): a check box on each row of the links list, and one in the header that selects every row shown (never rows that are not loaded). Shift-click selects a range. The chosen rows are always rows on screen: a search or a filter drops the ones it hides, and another domain drops them all. Escape clears the selection. With at least one row chosen, a bar at the bottom of the window offers:
  - "Copy short links" and "Export CSV" (the short URL, slug, destination, title, tags, all-time clicks or the domain, and the creation time; never the note), for every role and in "All domains". Both work in the browser only.
  - "Delete", for an editor or the owner, on one domain (never in "All domains"): at most 100 links, channel links counted (a main link takes its channel links, as one delete does). The person types the number of links to confirm, and the server checks it: when the chosen links now delete another number (a channel link added since the list was read), the answer is `409 confirm_mismatch` and nothing is written. All or nothing, counted in the write budget, with one `auth_events` row (`links_bulk_deleted`, the number of links and the hostname, never a slug). IDs that are no longer live links of the domain are skipped and named in the answer. The admin API route is `POST /admin/api/domains/{id}/links/delete`; no REST route and no MCP tool deletes links in bulk.
  - "Edit tags", for an editor or the owner, on one domain: tags to add (typed, with the tags of the list as suggestions) and tags to remove (the tags of the chosen links), on at most 100 links, at most 5 tags to add and 5 to remove in one change, by the rules of a link's tags. Only the chosen links change: a channel link keeps its own tags, as with a change of one link. All or nothing, counted in the write budget, with no typed confirmation and no audit row (a change of one link's tags has none). A link that would have more than 20 tags fails the change, named by its slug. Links that already have the tags, and IDs that are no longer live links of the domain, are named in the answer. It changes the tags and `updated_at` only, never `app_hold`, health, or Safe Browsing (section 9). The admin API route is `POST /admin/api/domains/{id}/links/tags`; no REST route and no MCP tool changes tags in bulk.
- ⌘K (Ctrl+K) opens a command palette: jump to a link, make a link, switch domain. ⌘K works on Apple platforms and Ctrl+K on the others. A "Jump to" button in the sidebar opens it too. The palette jumps to links whose slug starts with the typed text (at most 8, a range on the slug index), and has "Search links for …" for the full search of the links list. For an editor or the owner, a typed `http` or `https` URL gives "Shorten …", which opens the new-link form with that destination. It also opens the screens that the user can use.
- The links list has "Quick shorten" (`Main.dc.html`): a URL, an optional slug, a template ("None" or a template of the domain), and "Shorten and copy". It makes one link and copies its short URL. The slug is random when the field is empty. The app does not fetch the page title.
- The new-link form has three UTM modes: none, template, manual. Manual has `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, and one or more custom parameters. Values are made lowercase. Fields suggest values used before on the domain.
- The template and manual modes have "Also make one link for each channel", with a checkbox for each channel of the domain (a template selects its channels). "Links to create" lists the short URL and the final URL of each link before the save, made with the server's own rules. Manual has "Save as template". A link is edited with the modes none and manual.
- Channel links fold under their main link in the links list ("4 channel links"), with a filter that shows only channel links. Link analytics has a "Channel links" card with the clicks of each link of the group, its share, and the total, and "Add channel" for editors. Deleting a main link names the channel links that go with it.
- Each link has a QR code, made in the browser from the short URL (no request leaves the browser): a dialog with "Download SVG", "Download PNG", and "Customize" (error correction, PNG size, quiet zone of at least 4 modules). Always black on white, with no colors and no logo. On the new-link form, the code is a preview, and its downloads work only after the save. The authenticator code on the Account screen uses the same drawing with no download.
- The slug field shows "Available" or the reason it is not (taken, reserved).
- The link form has a "Redirect rules" card (`Create.dc.html`): the status code (301, 302, 307, 308, each with a short text), the query string, "Expires" (Never, On a date, After a number of clicks; a link from the API with both shows both), "Password" (with the lock state and "Unlock now"; with the Free plan values, a note that Cloudflare can refuse some password checks for CPU time), "Preview page (~)", "Path passthrough", and the targeting rules and A/B split, with "Move up", "Move down", and "Remove". The domain's default status code stays 301 or 302.
- Under the destination, the form shows the stored results of the last checks run ("200 OK · no redirect chain", "Safe Browsing: no match", never "safe") with their times, and "Check on the next run" for an editor. It only queues the link: no request to a destination leaves from a user's request. The request names the destination that the page shows, and the server queues the link only while it still has it (`409 destination_changed`, and the page reads the link again). Nothing is asked when the field loses focus.
- The links list has the filters "N broken destinations" and "N flagged" (counts from the partial indexes), the "State" filter, row notes ("Destination returns 404", "Flagged by Safe Browsing", "Expires Jan 31", "37 of 100 clicks", "Password protected", "A/B test", …), a red warning for flagged links for every member with "Advisory provided by Google", the "Fathom conversions" card, and the owner's warnings of the checks run.
- Link analytics has the state and rules of the link, "Rules and variants" with the clicks of each, the destination checks, the Fathom cards and funnel, "Conversions" in the "Channel links" card, and "Clicks, all time" for a range of days: the number of the links list, with the imported clicks and the clicks from before the import named.
- The "Destination history" card of link analytics (`LinkDetail.dc.html`) has "Restore" on each old destination that is not the destination of the link now, for an editor or the owner. A dialog asks first. It names the old destination, the destination of now, and, for a link in a group, the number of links that change. For a link with targeting, it says that the rules and the A/B variants do not change.
  - "Restore" sends the old destination as a change of the link (`PATCH`, with `destination` only). This is the same change as a save of the link form, with no route and no field of its own. The destination rules and the Safe Browsing check apply. A link in a group moves its whole group (section 11).
  - Each link that changes (the link, and the links of its group that are not deleted) gets one history row. The hold of an app ends as with a save (section 9). The change makes a `links.updated` event.
  - As with the form, the server does not compare the destination with the one that the page showed. The destination that the link has at the request goes into the history.
  - While the change is sent, and until the report is read again, no other "Restore" starts. After the change, the focus goes to the heading of the card when the selected button is gone. An error shows after the dialog closes, with the text of the server.
- Link analytics has "Export PDF" next to "Export CSV", and the links list has "Export PDF" by the totals. Each opens a report view of the same range. "All domains" and the last 24 hours have no report view.
- The import screen asks for the source first. The settings, the dry run, "Needs a decision", the progress, "Pause after this batch", and "Stop this import" are on the same screen for each source. While a domain has an open import, the screen names it and offers to go on with it or to stop it.
- Domains and API has "Fathom site" (the site and the conversion event, from lists that the admin reads from Fathom, or typed; owner only) and "Link-in-bio page" as a root option, off until the domain has a published page.
- The link-in-bio editor: title, text, up to 50 items ("Add a short link" by the start of its slug, "Add a URL"), "Move up", "Move down", "Remove", "Published", and a preview with the markup of the public page. A save replaces every item in one batch behind the write budget. With a Safe Browsing key, each new or changed URL is checked, and so is each URL that was stored without a check (`bio_items.safety_checked_at` is NULL: it was saved while no key was set). A URL that Google lists is refused; a check that fails refuses a save with a new or changed URL, because a URL item has no stored result. With the Free plan values, one save checks at most 20 URLs: more new or changed URLs are refused with `400` (`too_many_urls`), and stored URLs without a check wait for the next save.
- All screens work at phone width.
- Accessible: real buttons, links, and labels; keyboard use; 4.5:1 text contrast; 3:1 for the border of a field.

Install the admin as an app (a PWA, as in the other Coywolf apps: Recollect, Essential Support, and Contact Garden):
- The manifest (`/admin/manifest.webmanifest`, section 5) has the name "CLCK", `id`, `start_url`, and `scope` `/admin/`, `display: standalone`, the brand color `#163592` for `theme_color` and `background_color`, `launch_handler` `navigate-existing`, `handle_links` `preferred`, one shortcut ("New link", `/admin/links/new`), `share_target` (a `POST` to `/admin/share`, `application/x-www-form-urlencoded`, with the params `title`, `text`, and `url`; `scripts/check-build.mjs` checks it), and full-bleed `any` icons and `maskable` icons (the art inside the safe zone), 192 and 512 px each, never one icon with `any maskable`. The `apple-touch-icon` is full-bleed and has no transparent corners. The scope is `/admin/`: a short link of the primary domain is never in the app, and the app never opens a short link in its own window. `/login` is outside the scope.
- The service worker is `/admin/sw.js` with the scope `/admin/`, never wider. So it never gets a request for a short link (`/<slug>`), the root of a domain, `/login`, or an API outside `/admin/`. It is made by `vite-plugin-pwa` (Workbox) from `admin/src/pwa/sw.ts`, in one file, with no other script. Its navigation routes come before the precache route, and the precache answers only the exact address of a build file (not `/admin/` and not an address without `.html`), so the precache never answers a navigation.
- It keeps only the files of the build (its precache): the shell, the scripts and styles, the import worker, and the two Latin font files. It never keeps an answer of the admin API or of any other request.
- A navigation of the admin (`admin/src/pwa/navigation.ts`) always goes to the network, so the page and its headers come from the deployed Worker. Only when the network fails (no connection) does the service worker answer with its kept shell, which then shows that the screen could not be read. `/admin/api/*`, `/admin/assets/*`, `/admin/workers/*`, the two app files, the approval screen of an app (`/admin/oauth/authorize`), and the share screen (`/admin/share`) never get the kept shell. A route of the service worker matches `GET` only, so the `POST` of a share always goes to the Worker. After a rollback to a version without the service worker, the installed app loads the older admin from the network.
- Updates (`clientsClaim`, and `skipWaiting` only when the page asks): a new service worker waits, so an open tab keeps the files of its own build. The page registers the service worker with the browser's API after the page loads. It asks for a new version every 5 minutes while it shows, and when it shows again or gets the focus, at most one time a minute: one request for `/admin/sw.js`, with no data and no D1 read, and `304` when the file did not change. When a new service worker waits, the page reads the deployed shell (`/admin/`) one time for that service worker, and again when another service worker takes over the page, and compares its entry script with its own. The same build: no bar, and the new service worker takes over when no tab of an older build is open. Another build: a bar at the top of the page says "A new version of CLCK is available." with "Update". When the page cannot read the shell (no connection), it shows nothing and compares again at the next check. The bar is in the flow of the page (it covers no control), shows only when no dialog is open, and its text is announced one time, when the page shows. "Update" activates the new service worker, which takes over every open tab, and loads the page again (again after 3 seconds if the browser does not report the change). A tab of another build that another tab updated does not reload: it shows the bar, and its "Update" only loads the page again. Print hides the bar.
- The Account screen has the card "Install the app": in the installed app, "You use the installed app on this device."; when the browser sent `beforeinstallprompt`, the button "Install CLCK", which shows the browser's install dialog; else the steps for Safari on iPhone, iPad, and Mac, Chrome and Edge on a computer, and Chrome on Android. The page does not call `preventDefault()` on the event, so the browser's own install button stays. Nothing is stored, and the user agent is not read for it. There is no install banner. The card also says that after the install CLCK is in the share menu of Android, and that the menu can need up to a day, or a new install, to show it.

The version of CLCK (`shared/version.ts`):
- A version is a numbered release, `MAJOR.MINOR.PATCH`. The number is in `shared/version.ts`, `package.json`, and `package-lock.json`, and a test compares them. A pull request that installs should take raises it. When it merges, `.github/workflows/release.yml` publishes the release `v<number>` on GitHub, with notes that GitHub makes. A merge that does not raise the number is not a new version. The workflow runs only on `main` of `coywolf-llc/clck`.
- The sidebar shows the version of the open page under "Sign out" ("CLCK 1.0.0"), for every user, in small muted text with no live region. At phone width it is in the menu panel.
- When the "Update" bar of the installed app offers a new build (above), the sidebar says "Version 1.1.0 is ready." (or "A new version is ready." when the shell does not name a number or names the same one) with the same "Update". The number comes from `<meta name="clck-version">` of the shell that the page already read for its compare (`admin/src/pwa/update-state.ts`). There is one check and one compare.
- For the owner, while the update check is on and GitHub has a release with a higher number than the Worker, the sidebar says "Version 1.1.0 is available." with the links "Release notes" (the page of the release on GitHub) and "How to update" (`docs/setup.md`, "Update", as it is in that release). A check that failed shows nothing there, and the release that an earlier check found stays. While the tab offers "Update" (above), only "Update" shows: the tab read `/me` before the deploy, so its release can be the one that the Worker runs now.
- The version is not a secret. The admin files that every visitor of `/login` loads have it, and so does the shell.
- The Account screen has the card "Updates" for the owner: the version of the Worker, the switch "Check GitHub for new versions" (on by default; a change needs a session younger than 15 minutes and writes the audit row `update_check_turned_on` or `update_check_turned_off`), and the time and the result of the last check, in plain text and never as a warning.
- `GET /admin/api/me` has `version` (the Worker's) for every user, and `update` (the switch, the latest release, whether it is higher, the times, and the code of the last check) for the owner. The Worker compares the versions. `PUT /admin/api/update-check` (`{ "on": true | false }`, owner only, strict body) changes the switch.

Share to CLCK (the share target of the installed app). Android shows CLCK in the share menu of every app after the app is installed from Chrome. Other systems have no share target for a web app; there the screen takes a pasted link.
- The screen finds the link: the `url` field, else the first `http` or `https` link in `text`, then in `title` (`sharedUrl()` in `shared/tracking.ts`). Before the first render, the admin keeps the share in the tab (section 9), so a sign-in on the way keeps it. A `GET` of `/admin/share?url=…` (a link or a bookmarklet) is read the same way, but it is never a launch.
- Tracking parameters (`stripTracking()` in `shared/tracking.ts`): every name that starts with `utm_`, `mtm_`, or `hsa_`; a fixed list of click IDs and of mail and ad parameters (`fbclid`, `gclid`, `msclkid`, `mc_eid`, and more); and for some sites only, `si` (YouTube, Spotify), `s` and `t` (a post on X), and `xmt` (Threads). Only the removed pairs and their `&` go: the rest of the URL stays character for character, also the other pairs in their order and the fragment. The screen names the parameters that it removed.
- A link of a hostname of the install is a short link already: the screen says so and makes nothing.
- A link whose host is not one of the user's sites: the screen removes the tracking parameters, makes a short link on the active domain (else the primary domain, else the first domain on which the user can make links), and copies it. It does this with no tap only for a share with the Worker's mark (section 5) or for a link that the person typed on the screen; else "Shorten and copy" comes first. A share that the tab made one time is never made again (a reload asks), and a second "Shorten and copy" before the screen changes does nothing. The link is checked as a destination without its tracking parameters.
- A link of one of the user's sites (its host or a subdomain; the longest site wins): the screen asks. "Remove the tracking parameters" (on, only when the link has some) and "UTM template" (the site's template first, "None", or another template of the domain), then "Shorten and copy". The link is made on the domain of the site, with the template in the request (`POST` of a link with `template`, section 11).
- The screen says "copied" only when the copy worked. Else the focus goes to "Copy", and the copy runs again one time when the page gets the focus back.
- A user who is a viewer on every domain gets a message and no form.
- "Your sites" is a card of the UTM templates screen: a site is a host name (a typed URL keeps its host) and a UTM template of the domain or "None: remove tracking only". Members read it, and editors and the owner change it. A hostname of the install is refused (`site_is_clck_domain`), a domain has at most 50 sites (`too_many_sites`), and a host is a site one time on a domain (`site_taken`). The admin API: `GET` and `POST /admin/api/domains/{id}/sites`, `PATCH` and `DELETE /admin/api/domains/{id}/sites/{host}`, with strict bodies, and `GET /admin/api/sites`, the sites of every domain on which the user can make links, in one read, for the share screen. A removed domain deletes its sites.

Domains and API with `CF_API_TOKEN`: "Add a custom domain" picks a zone from the Cloudflare account (the hostname is the zone apex or a subdomain the owner types) and shows four checks: zone found, no CNAME, A, or AAAA record on the hostname, attached to the CLCK Worker as a custom domain, and TLS certificate issued. The admin does not attach domains or change DNS records. It shows the command that does (`npm run cf -- domains add <host>`). Without the token, the manual "Add a domain" form stays. The owner can remove a domain that never had links (deleted links count) and that is not the primary domain, after typing its hostname.

Cloudflare screen (owner only):
- Connection: account, Worker, and the token permissions that are missing (from failed calls). A red warning, and no changes, when the token has a permission outside the allow-list or the token check fails. The warning lists the extra permissions or the error. An error when `WORKER_NAME` is not a Worker that the token can read.
- Worker, read only: deployed version, recent versions, secret names (never values), missing required secrets (`SESSION_SECRET`, `ENCRYPTION_KEY`), `SETUP_TOKEN` still present, and the variables with values. Each item shows the `npm run cf` command that changes it. No rollback button.
- For each zone that holds a CLCK domain: the edge security baseline (Always Use HTTPS, minimum TLS 1.2, HSTS with a 30-day max-age, without includeSubDomains and preload), security level, Browser Integrity Check, custom (WAF) rules, cache rules, and purge by hostname. Settings that the plan does not allow show as unavailable.
- The sign-in rate-limiting rule on the primary domain's zone (section 9).
- Only rules whose description starts with `CLCK:` can change. Other rules in the zone are read-only. Rules change one at a time, so other rules stay.
- Every change needs a session younger than 15 minutes and a confirm. Applying the edge security baseline, changing the security level, turning Browser Integrity Check off, deleting a rule, and purging also need the name typed, checked on the server. An empty name can never be confirmed.
- On the primary domain, a custom rule that blocks or challenges must not match `/admin`, `/admin/*`, `/admin/api/*`, or `/login`. The server refuses it, so the owner cannot lock themselves out.
- A `CLCK:` custom rule that blocks or challenges and matches `/api/oauth/*`, `/api/mcp`, or `/.well-known/*` gets a warning and a confirm while `oauth` is on, because it can stop every connected app. The server does not refuse it: it answers `409` (`app_paths_confirm`) with the warning until the request has the confirm flag, because the owner may want to limit these paths to the addresses of one client.
- An edit keeps a rule on or off. A missing entry point is created with `POST /zones/{zone_id}/rulesets`, never with a `PUT` of the entry point.
- Each change writes an `auth_events` row before the Cloudflare write, with the type and the name of the target, never a value or a token. A failed write adds a `cf_change_failed` row.

## 13. Scheduled jobs (two daily Cron Triggers)

Two Cron Triggers: `17 6 * * *` starts the main run (the daily job) and `47 6 * * *` starts the checks run. The `scheduled` handler compares the expression with these two texts exactly, and any other text starts nothing. Each run is its own invocation, with its own CPU time, requests to other hosts, and D1 calls, so a slow destination or a large Fathom answer can never stop the rollup.

### The main run

The job runs each day at 06:17 UTC. Run these steps in order. Do heavy work in SQL (`INSERT ... SELECT`), not in Worker code. The Free plan allows 10 ms of CPU and 50 D1 calls for each invocation. The job makes at most 40 D1 calls. A `db.batch()` is one call.

1. Write the start time to `cron_status` (`settings`, domain `0`), so a run that dies is visible.
2. Delete the salts of days before today. The day starts at 00:00 UTC, before the job runs, so the first click of a day makes that day's salt and deletes older salts (section 8). The job deletes them for a day with no clicks.
3. Roll up the raw clicks of past days that are not rolled up yet into `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, and `link_totals`. Then set the domain's `rollup_day` to the day. The domain that is the most days behind goes first. Today is never rolled up.
   - One domain-day is one transaction. Every statement checks that the day is after `rollup_day` and that the domain has no raw clicks between `rollup_day` and the day. So a day is rolled up one time only, and a failed transaction leaves no totals.
   - The rollup writes only `clicks`, `uniques`, and `bots`. It never writes the `imported` columns.
   - Bot clicks are not counted in the breakdowns. A click with no value counts as `''`.
   - For `referrer_host`, a link and day keeps the 20 hosts with the most clicks. The other hosts are one row with the value `(other)`. Clicks with no referrer (`''`) keep their own row.
   - After the uniques are counted, set `visitor_hash` to NULL on the raw clicks of the day, in the same transaction.
   - A domain with a webhook that is on and has `link.click_threshold` also gets the click-threshold events of the day, in the same transaction: one outbox row for each link, threshold, and webhook where the link's all-time clicks (`link_totals.sort_clicks`, with the day's clicks from `daily_link_stats`) passed the threshold on that day. At most 100 rows for a domain-day. A cut (an event is left that got no row) is counted in `thresholds_capped`. A day with exactly 100 events is not a cut. A second run of the same day makes no second row.
   - The rollup also writes the `variant` rows of `daily_dim_stats`, for clicks with a variant only.
   - Write budget: before each domain-day, estimate its rows: 10 for each raw click (9, and 1 for a variant), plus 3, plus 300 for the click-threshold events when the domain has such a webhook. When that does not fit in what is left of `D1_WRITE_BUDGET` after the reserve of 5,000 rows, count the rows that the day really writes. When that does not fit either, skip that domain for the rest of the run (its days go in order) and go on with the other domains. The step gets the code `budget`. "What is left" also keeps the rows that today's clicks can still need (the click limit minus the clicks counted today), as the import gate does, so the job never takes a row that a click of the same day needs.
4. Delete raw clicks older than `RAW_CLICK_RETENTION_DAYS` (with 90, day `today - 90` stays and day `today - 91` goes). Delete only days up to the domain's `rollup_day`. Take the oldest days first, while they fit in the budget.
5. Storage guard: when the database is larger than `STORAGE_GUARD_MB`, store `storage_warning` for the admin. Delete the oldest rolled-up day of raw clicks of each domain, never one of the last 7 days. When no raw clicks older than 7 days are left and the size is still above the guard, delete the oldest day of `daily_dim_stats` rows of each domain. Never delete link or domain totals. Stay within the budget.
6. Send the webhook events that are due (section 11, "Webhooks"), and the click-threshold events of step 3. One claim for the whole install, oldest first over all domains, so no loop over domains is needed.
   - A round is 3 D1 calls (claim, read, results). With a write budget (the Workers Free plan values), the run makes one round of at most 4 sends. Each send costs CPU time in the Worker (two AES-GCM decrypts, the body, and the HMAC signature), and the Free plan allows 10 ms of CPU. Without a budget (`D1_WRITE_BUDGET=0`), up to 5 rounds of 40 sends while D1 calls are left. A round sends at most 10 events to one webhook. A round starts only in the first 8 minutes of the run. A round that reads the state of its webhooks again (section 11) uses one more D1 call for each read, while the run has calls left. Without a call, the sends that are left wait.
   - Each send counts 5 rows in the budget. The first round also sets events whose first attempt is more than 3 days old to `failed` with the code `expired`, and ends the open events of webhooks that are off, and the events from before a webhook was turned on again, with the code `webhook_off`. Each of the two statements has a limit of 1,000 rows and stays within the budget.
   - All claims of a run compare with the start time of the run, so an event that only the job sends gets 4 attempts on 4 days. The next attempt of a claimed row counts from the clock of the run at the claim.
7. Housekeeping: delete expired sessions, trusted browsers, and sign-in challenges, invites that expired more than 30 days ago (section 10), `write_usage` rows older than 35 days, and webhook events 7 days after they finished. Delete the OAuth grants that ended (their 90 days, 30 days without a refresh, or a code that was never exchanged) one day after their end, for each domain, at most 100 a domain and 500 a run, oldest first, within the budget (8 rows planned for each). Clear the hash of a code that was exchanged and expired a day ago or more, on grants that go on, with the same limits (2 rows planned for each). The domains come from one more read in the run's first D1 call: 50 domains a run, in turns over the days. Insert the `link_totals` row of links made in the last 3 days that have none (a link that the Worker of an older release made during an update), for each domain, within the budget.
8. Write `cron_status`: the end time, the last time that every step ended with `ok`, the largest lag in days over all domains, one code for each step, and three numbers: `webhooks_due` (events still due after the run), `webhooks_failed` (events that failed for good in the run), and `thresholds_capped` (domain-days that reached the limit of 100 click-threshold events). The codes are `ok`, `budget` (stopped at the write budget), `calls` (stopped at the call limit), `late` (only for the webhook step: due events are left after its rounds), or `d1_error`. Store only these fixed codes and numbers, never an error message.

Every D1 call adds the rows that the job wrote to `write_usage.cron_rows`. Each step has its own error handling: a failed step gets its code, and the next step runs. Pruning and the storage guard never delete raw clicks of a day that is not rolled up. The job logs nothing.

The admin shows the owner a warning when the last run in which every step ended with `ok` is more than 36 hours old, when a domain is more than one day behind, when a step of the last run did not end with `ok`, or when one of the three webhook numbers is more than 0. A domain that stays behind at the write budget gets this warning only. There is no stronger alert.

With `D1_WRITE_BUDGET=0` (Workers Paid plan), the job has no write budget. It still makes at most 40 D1 calls, so one run rolls up at most 140 domain-days. It sends up to 200 webhook events, and a request sends up to 20.

### The checks run

The checks run starts each day at 06:47 UTC, 30 minutes after the main run. It makes the requests to other hosts of Phase 4, and the request of the update check. It saves its work in small steps, because Cloudflare can end it at any moment (the CPU limit), and the cheap steps with a fixed size come first:

1. One D1 call: `checks_status` (`settings`, domain `0`) gets the start time and the shares of the run. The same batch reads the last status, today's `write_usage`, the hostnames of the install, the links of the steps, and the switch and the last result of the update check.
2. The update check, unless the switch `update_check` is `off`: one request to GitHub (section 9), only when the write budget has room for its result. The answer is a redirect to the page of the latest release (`/releases/tag/v1.2.3`), or to the list of releases when there is none. It is not GitHub's REST API, so the limit of 60 requests an hour for an address, which Workers share, does not apply. GitHub can still refuse a request without a sign-in (`rate`). The codes are `ok`, `none` (no release yet), `rate` (`429` or `403`), `timeout`, `network`, `limit`, `invalid` (a redirect to any other address), and `error`. An answer without a version keeps the last version and the time of its answer. The result goes into the last D1 call of the run, as `release_status` (`settings`, domain `0`), so the step costs no D1 call. The step has no code in `checks_status`: it never changes `last_ok_at` and never makes a warning.
3. Fathom, yesterday (only with `FATHOM_API_TOKEN`, for each domain with a site, the one that is the most behind first): one call for the visits of the missing days up to yesterday, and one for the conversions of the domain's event, both grouped by day, `utm_campaign`, and `utm_source`, in UTC. One D1 call writes a domain, behind a gate that counts its real rows.
4. Safe Browsing (only with `SAFE_BROWSING_API_KEY`): flagged links first (each run checks them again, the oldest check first, with at most half of the hashes of the run), then `pending` links, then links with no result (imported, made without a key, or queued), then the oldest check. Sized by hashes. A link whose hashes do not fit waits, and the first link of a run is checked also when its hashes do not fit the share (one such link in a run, at most 450 hashes, and only in a run with the full share: after a run that Cloudflare ended, such a link is left out with the code `share` until the share is full again), so no link blocks the links behind it. One request, then one D1 call with its results. Every result names the destination and the targeting that were checked, so a link that changed during the check gets no result. A match stores `flagged`, the threat, and `safety_valid_until`.
5. Link health (only with `LINK_HEALTH=on`): never checked or queued first, then `failing`, then the oldest check. `GET`, the body not read, at most 5 redirects, 5 seconds a request and 15 a link. `2xx` is `ok`. `404`, `410`, `5xx`, no answer, the time limit, and too many redirects are a failed check: one makes `failing`, two in a row make `broken`. Every other status, and a URL that breaks the rules of section 9, is `unknown`. Only the link's own destination is checked, without its UTM values, and links with the same destination one time. A link with `app_hold` is never checked, also when it is the oldest: an app made it or changed its destination, and no person saved it since. Results are written in chunks, each before the next chunk starts, and each `UPDATE` names the destination that was checked.
6. Fathom, older days: with the calls that are left, the days before the stored range of a domain, back to 31 days. The step has its own share of answer bytes. An answer that is too long is asked again for half of the days, down to one day, and `fathom_state.span` keeps that number of days. Then the delete of `fathom_daily` rows older than 25 months.
7. One D1 call: `checks_status` with the end time, one fixed code for each step (`ok`, `off`, `budget`, `calls`, `late`, `limit`, `auth`, `rate`, `error`, `d1_error`, `share`, `too_large`), the shares, and the numbers of the run, and `release_status` when step 2 ran.

- Each step has its own error handling and its own code (the update check has its own row instead). Every D1 call adds its rows to `write_usage.cron_rows`, and a step whose rows do not fit the write budget waits for the next day. The run logs nothing.
- With the Free plan values (`D1_WRITE_BUDGET` is not `0`), a run has fixed shares, sized so that a run in a new isolate stays well under the 10 ms of CPU time of the Free plan: 20 health requests (a destination and each redirect count one each), 40 Safe Browsing hashes, 6 Fathom calls that read at most 96 KB of answers for yesterday and one answer more, 32 KB and one answer more for older days (192 KB in all at most), the one request of the update check, and 40 D1 calls. A run that has a start and no end halves the health and the Safe Browsing shares of the next run (at least 4 requests and 30 hashes), and each run that ends raises them again by a quarter.
- With the Paid plan values (`D1_WRITE_BUDGET=0`), a run is bounded by time: no new chunk of health checks and no new Safe Browsing request starts more than 10 minutes after its start, with ceilings of 5,000 health requests, 100,000 hashes, 200 Fathom calls (Fathom allows 600 calls an hour for an account), and 900 D1 calls.
- The admin warns the owner when `checks_status` was never written while a step is on (the second Cron Trigger may be missing), when the last run has no end or is older than 36 hours, or when a step failed.

## 14. Reports

- Totals: clicks, uniques (sum of daily uniques, shown as "estimated"), bots filtered, imported clicks, Fathom visits and conversions. Bot clicks are not counted unless the report asks for them (`bots=1`).
- Daily series with comparison to the previous period. A series has a row for every day of the range, also for days with no clicks.
- Link analytics also has the last 24 hours by hour, from the raw clicks, and the destination history as a list (in the admin with "Restore", section 12).
- Breakdowns: referrer host, country, device, browser, OS, and for a link with targeting the clicks of each rule and A/B variant (`variant`), named from the link as it is now, and by its ID for one that was removed.
- Links list: the all-time clicks of each link (`link_totals.sort_clicks` plus the raw clicks after the last rolled-up day, without bots) and a 14-day sparkline. Sort by "Newest" or "Clicks, all time".
- Link analytics (the admin API, not the REST API) also has `all_time` for a range of days: the clicks counted by CLCK, the imported clicks of the YOURLS click log, the clicks from before the import (`imported_click_offset`), and their total, which is the number of the links list. It reads the link's `link_totals` row and only the raw clicks that the report does not read itself.
- Channel links: clicks for each link in a group, and the total of the group. Each link keeps its own numbers: the report of a main link does not add the clicks of its channel links. The card has the Fathom conversions of each link (by its campaign and source).
- Fathom funnel: clicks → Fathom visits → conversions, each with its share of the step before. The checks run stores the visits and the conversions of each UTC day from the domain's Fathom site (`fathom_daily`, section 13). A conversion is the domain's one Fathom event (`fathom_event`).
  - Matching: a link with `utm_campaign` matches the rows of that campaign, and also of its `utm_source` when it has one. A link without a source gets every row of the campaign, `(other)` too. A link without `utm_campaign` has no Fathom numbers, and the card says how to get them.
  - The three numbers use the same days: the days of the range that are in the stored range of the domain. The funnel of a group's main link uses the clicks of the group, because the channel links share the campaign.
  - Link analytics has "Fathom visits" (with the share of clicks) and "Conversions" (with the event name). The links list has "Fathom conversions" for the domain. The screens say "updated daily at 06:47 UTC" and the last day read, and call the numbers "estimated": a visitor can block Fathom, a bot click is not a visit, and other links can use the same campaign. "Open in Fathom" opens Fathom in the owner's browser; CLCK sends nothing.
  - The admin API, `GET /links/{id}/stats`, and `GET /stats` have `fathom`, and the CSV export has a `fathom` file (day, source, visits, conversions).
- CSV export for any report. A cell that starts with `=`, `+`, `-`, `@`, a tab, or a carriage return gets a `'` in front, so a spreadsheet does not run a referrer as a formula.
- PDF: the browser makes it. "Export PDF" opens a report view, a page of the admin made for paper, with "Print or save as PDF" (`window.print()`). The owner picks "Save as PDF" in the print dialog. No PDF code is in the admin or the Worker, and no request leaves the browser for it.
  - Two report views, for a range of days (at most 366): a link (the link and its state, the range, the time it was made, the totals with the previous period, the all-time clicks, the clicks per day as a chart and a table, the five breakdowns with the 20 values with the most clicks and "Other", the rules and variants, the channel links of its group, and the Fathom numbers) and a domain (the totals, the clicks per day, and the Fathom totals). They read the stats routes of the screens and nothing else.
  - A report view is a document: one `h1`, an `h2` for each part, tables with a `caption` and header cells with a scope, no button and no link. A chart is inline SVG with `role="img"` and a text label, and a table with its numbers follows it. `document.title` names the report, and browsers use it for the PDF's title and file name. A print style sheet hides the sidebar and the toolbar, prints black text on white, and sets 14 mm margins and no paper size.
  - The PDF has the numbers that the viewer sees on the screen, and no IP address, user agent, or email address. Only browsers whose PDF was checked are named as making a tagged PDF (`docs/setup.md`). CLCK does not claim PDF/UA.

Days are UTC days. A range has at most 366 days. Reports read the `daily_*` tables and `link_totals` for days up to the domain's `rollup_day`, and `clicks` for the days after it (today, and yesterday before the daily job ran). So a report gives the same numbers before and after a rollup.

## 15. Importers

All importers use one interface: `detect`, `dryRun`, `import`, `sync`. All are idempotent. They match links on `domain_id` and `slug`.

Rules for every importer:

- The file is read in the browser's module Web Worker or by the CLI on the owner's computer. It never goes to the Worker: the Worker gets batches of at most 100 links. A column that the importer does not read (an IP column, for example) is never read.
- The owner imports. A start and a stop need a session younger than 15 minutes (the CLI: the typed domain name), and write their `auth_events` row first (`import_started`, `import_stopped`).
- The slug plan is the same for every importer: a reserved path in any case, characters that a slug cannot have, `.`, `..`, or a `~` at the end are skipped (the default) or renamed with a `-1` suffix; a slug over 100 characters is skipped; slugs that differ only in case on a domain that is not case-sensitive are a case collision, and the owner picks the one that keeps the slug before the import starts; a slug that YOURLS gave out and that is not a link is skipped. A destination that is not an absolute `http` or `https` URL with a host is skipped. `utm_*` parameters of a destination move to the UTM fields.
- A tombstone (a link that is deleted at the source) is never renamed: it is skipped when its key cannot be its slug. A renamed link that the owner deleted in CLCK is kept as deleted: no later run makes it again on another slug.
- A domain has at most one open run that writes, of any kind. The gate of every write batch refuses a batch while another run of the domain with another fingerprint is `running` or `paused`, and a start answers `409 import_open`. No run stops a run of another fingerprint: the owner finishes it, or stops it ("Stop this import", `npm run import:stop`). The same file and settings go on with the open run.
- Every batch checks the write budget in the same statement (section 4), counts its rows in `write_usage.import_rows`, and can be sent again without a second write. A run that reaches the budget pauses and goes on the next day. A run that goes on does not send a links batch again when its dry run found every link of the batch as imported with nothing to change (the same offset, the same date, and no tag to add), so the rows that an import reads do not grow with each day of it. The last links batch is always sent.
- The dry run reads the links of the domain by slug, in pages. It reads their tags only for a CSV dry run with "Add tags to links that exist".
- An import makes no webhook event and no `destination_history` row, and no Safe Browsing check: the checks run checks an imported link later, and it redirects before its check.

### YOURLS

Input: a `mysqldump` file (admin upload for small files, CLI for large files) or a read-only MySQL connection (CLI only).

| YOURLS | CLCK |
|---|---|
| `yourls_url.keyword` | `slug` (exact) |
| `yourls_url.url` | `destination`. Existing `utm_*` parameters move to the UTM fields. |
| `yourls_url.title` | `title` |
| `yourls_url.timestamp` | `created_at`. MySQL read the text of PHP in the MySQL time zone. The importer turns it back and reads it in the PHP time zone. |
| `yourls_url.clicks` | `imported_click_offset` (the counter minus the imported log rows) |
| `yourls_url.ip` | Not read |
| `yourls_log.*` | Daily totals in the `imported` columns of `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, and `link_totals`, never raw clicks. Breakdowns: referrer host and country, plus device, browser, and OS on request. `referrer` keeps its host only. `user_agent` is read to find bots and is not stored. `click_time` is read in the PHP time zone. `ip_address` is not read. |
| `yourls_options.active_plugins` | Report. Map known plugins to built-in features. |
| `yourls_options.next_id` | Reserve all sequential keywords already used. The domain stores `yourls_next_id` and `yourls_convert`, and the links service refuses a new slug whose YOURLS number is below `next_id` and that is not a link. |

Input in Phase 2: the `mysqldump` file only. The admin reads it in the browser (a module Web Worker), so the file and its IP columns never reach a server. The CLI reads it on the owner's computer and writes with the D1 `query` API and the setup token, never stored. The read-only MySQL connection is for a later phase.

Settings from the user: table prefix, `YOURLS_URL_CONVERT` (62 = case-sensitive, 36 = lowercase), the PHP time zone (default `UTC`, because YOURLS sets PHP to UTC), and the MySQL time zone of the YOURLS database (no default).

Dry-run report: counts, the span of days, sample rows of both time columns (in the dump, as read, and UTC), invalid destinations, reserved-path slugs, slugs with characters that CLCK does not allow, case collisions, slugs that are CLCK links already, counter mismatches, log rows without a link, unmapped plugins, reserved sequential keywords, and the rows to write. A CSV form of it goes through the same formula guard as the reports. Nothing is written until the user approves.

Choices: reserved or invalid slugs are skipped or renamed with a `-1` suffix. A case collision must be solved before the import starts. Destinations that are not `http` or `https` are skipped. A slug that is a CLCK link already keeps the CLCK link and gets no imported clicks.

Writes: links with `INSERT … ON CONFLICT (domain_id, slug) DO NOTHING`, and totals by setting the `imported` columns, never by adding. The importer never writes `clicks`, `uniques`, or `bots`. Every batch checks the write budget in the same statement (section 4). A run can stop at any time and resume with the same file. A domain holds the numbers of one YOURLS import (`import_fingerprint`); a Bitly or CSV run does not take it. Another file or other settings first remove the imported numbers (`clear`, with the domain name typed). The owner can also remove the imported clicks alone. Imported links stay.

Users from `config.php` are not migrated. The owner invites them.

### Bitly and CSV files: link-only runs

A Bitly run and a CSV run write links, tags, click offsets, and tombstones. They never write `clicks`, the daily tables, `link_totals.imported`, or the domain's `import_fingerprint`. So a domain that holds a YOURLS import keeps every imported number.

- A link of such a run has the source `csv-import` and the `import_kind` of the run (`csv` or `bitly`). The source and the kind come from the run's kind through one fixed map, never from a request.
- A slug matches only a link of the same import kind, with the same destination, that is not deleted. With the click counts set to 0 (`reset`), a link of the same import kind that is not deleted matches for its click offset also when its destination was changed in CLCK: only its offset changes. Then only its click offset (by the click-count setting) and its `created_at` (only when the file has a date) change, and its tags only with the setting "Add tags to links that exist" (off; never past 20 tags, and no tag is removed). The destination, the title, and the note never change: the owner may have changed them in CLCK. Any other link with the slug is kept as it is, and the dry run lists it.
- A new link without a date gets the `created_at` of its run row, so a batch sent again and a resumed run store the same date. A new link has a `link_totals` row with `sort_clicks` = its offset.
- Click counts, one setting with three values: `import` (the number of the file; an empty or bad cell keeps the number that the link has, and a new link gets 0), `keep` (a new link gets 0, a matched link does not change), and `reset` (every link of the file of the run's own kind goes to 0). `import` is the default when the file has a click column, else `keep`. `reset` needs the hostname typed, checked by the server (and by the CLI), and writes `import_offsets_reset` first. It is the undo of the counts of one kind. "Remove imported clicks" (`clear`) removes the numbers of a YOURLS import only, and is refused for a link-only run.
- The dry run lists every row that is renamed, kept, or skipped, the click counts that change (old and new), the rows without a readable count or date, the date samples, the columns that are not read, the rows to write and the days that they take, and, with a Safe Browsing key, the days that the checks run needs for the new links. Its CSV report goes through the formula guard of the reports. A run stores only numbers of its dry run.

The CSV reader (`shared/importers/csv-reader.ts`) is the only CSV reader of the project. It follows RFC 4180 and is strict: the file is UTF-8 (a UTF-8 byte order mark is removed), the separator is the comma, and a broken quote, a quote in a cell that does not start with one, text after a closing quote, a file that ends inside quotes, bytes that are not UTF-8, a UTF-16 file, a NUL, or another separator stop the dry run with the line. Nothing is guessed. A row with more or fewer cells than the header is skipped and listed. Limits: 64 MB in the admin, 200,000 data rows, 64 columns, and 65,536 characters in a cell. A cell is data, never a formula.

### Generic CSV

The first row names the columns, compared without case and without spaces at the ends. Other columns are not read, and the dry run lists their names. A header with the same name two times stops the dry run.

| Column | CLCK |
|---|---|
| `slug` (needed) | `slug`. An empty slug skips the row: no random slug is made. |
| `destination` (needed) | `destination` |
| `title` | `title`, cut to 200 characters |
| `tags` | Tags, split at `,` and `;`, in lowercase, empty ones dropped. More than 20 tags or a tag over 40 characters skips the row. |
| `created_at` | ISO 8601: a day, or a day and a time with or without an offset. A time with no offset is read in the time zone of the settings (default `UTC`). Empty, not readable, or after tomorrow: no date. |
| `clicks` | The offset: a whole number from 0 to 1,000,000,000,000. Empty or anything else: no number (keep). |
| `note` | `note`, cut to 1,000 characters |

### Bitly

The input is the CSV file of Bitly's "Export all links" (Bitly sends it by email). CLCK calls no Bitly API and asks for no Bitly token. The export has no tags, no clicks for each day, and no click log, so none is imported.

| Bitly | CLCK |
|---|---|
| `Link` or `Bitlink` (needed) | The host and the back-half. A link is made for the back-half. |
| `Custom Link` or `Custom Bitlink` | A second link for the custom back-half, with the same destination. The click count goes on it. When the import does not send that link (a reserved path, a case collision, a slug that is another CLCK link), the count goes on the other link of the row. When neither is sent, the dry run lists the row. |
| `Date Created` | `created_at`: the day at 12:00 UTC. `M/D/YYYY` and `YYYY-MM-DD`. A value with a first number over 12 makes the whole file day first, and a file with both forms stops the dry run. Else the setting decides (default month first). |
| `Title` | `title` |
| `Destination URL` or `Long URL` (needed) | `destination` |
| The first column whose name starts with `Engagements`, `Clicks for all time`, or `Clicks` | The offset |
| `Status` | `Deleted`: each back-half of the row is made as a tombstone (default), a deleted link whose slug stays taken, or the row is skipped. Never a live link. |

- The header row is the first of the first 10 lines with a link column and a destination column. A file with no such row is "not a Bitly export".
- A short link without a scheme (`bit.ly/abc`) is read the same way. A value with more than one path part, a query, or no host is skipped. The owner picks one short domain for a run (default: the CLCK domain's own name), and rows of other hosts are skipped. A `bit.ly` address cannot move to CLCK.
- Bitly back-halves are case-sensitive. On a domain that is not case-sensitive, the dry run lists each old address that will go to another destination after a case collision, and says that `case_sensitive` can change only while the domain has no links.
- Bitly's click number covers only the history of the Bitly plan. The dry run and `docs/setup.md` say so.

## 16. Phases

Each phase ends with tests that pass, updated docs, and a working `wrangler dev`.

Phases 1 to 6 are built.

### Phase 1: Core (built)

- Project layout, `wrangler.jsonc`, `package.json` scripts, TypeScript config, lint, tests.
- D1 schema and migrations for: domains, users, passkeys, totp, recovery codes, sessions, auth events, links, tags, destination history, api tokens, settings.
- Routing (section 5), reserved paths, domain root and not found (section 7).
- Redirect path (section 8) without click recording: lookup, deleted links, query modes `pass` and `drop`, UTM merge, and status codes 301, 302, 307, and 308 in the server. The admin offers 301 and 302.
- Setup, sign-in, passkeys, TOTP, recovery codes, sessions (section 10).
- Admin: links list with search above the table, new link (manual UTM fields), edit, delete; domains and root settings; API tokens.
- REST API for links (section 11), with idempotent `external_key` and `GET /openapi.json`. YOURLS-compatible `shorturl` and `expand`.
- `/_health`.
- Added after the Phase 1 review, on the owner's request (moved from Phase 5): `npm run setup` (install with a Cloudflare API token), `npm run cf` (secrets, variables, versions, rollback, custom domains), the custom-domain sync in `npm run deploy`, and Cloudflare management in the admin with the optional `CF_API_TOKEN` (section 12).

### Phase 2: Clicks, reports, import (built)

- Click recording, bot filter, uniques hash, salts.
- Daily cron: salts, rollups, pruning.
- Link analytics screen, dashboard totals, sparklines, CSV export.
- Remaining YOURLS-compatible actions.
- Invites and roles for each domain (`user_domains`).
- YOURLS importer: CLI and admin upload, with dry run. Click-log import.
- Added during the build, on the owner's request: the write budget and the click limit for the Workers Free plan, with the values for the Workers Paid plan (section 4), and the index for the sort by all-time clicks.
- Not in Phase 2: the read-only MySQL connection of the YOURLS importer (section 15).

After Phase 2, `clck.io` can move from YOURLS to CLCK.

### Phase 3: Campaigns (built)

- UTM templates, channel links, destination groups.
- QR codes.
- EmDash contract (uses the Phase 1 `external_key`), bulk create, webhooks.
- Command palette.
- Added from the mockups: "Quick shorten" on the links list (section 12).
- Not in Phase 3: conversions in the "Channel links" card and the EmDash panel (Phase 4, Fathom), the slug styles "From title" and "Words" of `Create.dc.html`, and "Restore" in the destination history (added after Phase 6).

### Phase 4: Link rules and integrations (built)

- Fathom pull and funnel report.
- Safe Browsing check on create. Daily link health check and the "broken destinations" filter.
- Expiry, click limits, password, preview page, path passthrough, and 307 and 308 in the admin.
- Country, device, and weighted A/B targeting.
- Link-in-bio pages.
- Added during the build (the approved plan, `docs/plan-phase-4.md`): a second Cron Trigger for the checks run (section 13), the var `LINK_HEALTH`, the Safe Browsing check of every destination of a link and again over time in the checks run, the warning page only while Google's answer is valid, the "not checked yet" and "not checked recently" pages, and a limited link that fails closed on a day when clicks are stopped.
- Not in Phase 4: an override of a Safe Browsing match by the owner, Google's Web Risk API for commercial installs, the page title from the destination (`Create.dc.html`), a "Link health" screen (it is a filter of the links list), images, colors, and more than one page for the link-in-bio page, and a split inside a targeting rule.

### Phase 5: Extras (built)

- Bitly and CSV importers.
- PDF report export.
- MCP server for the domain API.
- Added during the build (the approved plan, `docs/plan-phase-5.md`): `links.import_kind` (migration `0018`), one open import run that writes for each domain (for every kind, also YOURLS), tombstones for links deleted at Bitly, the three click-count values with `reset`, `npm run import:stop`, the report views with the browser's "Save as PDF", `all_time` in link analytics, and the MCP script as a local stdio client of the REST API.
- Not in Phase 5: the Bitly API as a source (and so Bitly tags), a hosted MCP endpoint with sign-in (Phase 6), a delete tool or a bulk tool in the MCP script, a report of all domains or of a campaign, PDF code in the admin or the Worker, and the read-only MySQL connection of the YOURLS importer.

### Phase 6: Apps (built)

- The OAuth server: the metadata documents, the approval screen, the token and revoke endpoints, registered apps and document apps, grants for one domain and one resource with the scopes of the user's role, and the call limits for a user and for the install (section 11).
- The hosted MCP endpoint (`/api/mcp`) on each domain, with the tools of the MCP script and the owner's switches (section 11).
- The Apps screen: connected apps for every user, and for the owner all grants, the app registry, and the switches (section 12).
- Added during the build (the approved plan, `docs/plan-phase-6.md`): the reserved path `/.well-known` with a migration that stops the update while a live link has that slug (`0019`), `links.app_hold` so that the checks run sends no request to a link of an app, the deletes of ended grants in the daily job, and the warning of the Cloudflare screen for a rule on the paths of apps.
- Added after the Phase 6 report, on the owner's decision (2026-12-02): ChatGPT's client document is accepted as a public app, because its `token_endpoint_auth_methods_supported` has `none`.
- Not in Phase 6: dynamic client registration, `private_key_jwt`, CORS, an app directory, a delete tool, and events for each click.
- Added after Phase 6, on the owner's request (2026-12-06): the admin as an installable app (a PWA, section 12), with the service worker and the manifest of section 5. The owner's decisions: navigations go to the network, and the kept shell is only for a page without a connection; "Install the app" is a card on the Account screen, with no banner.
- Added after Phase 6, on the owner's request (2026-12-06): "Restore" in the destination history of link analytics (section 12), for an editor or the owner. The owner's decisions: it is the destination change of the admin, with no change to the server, and a dialog asks first.
- Added after Phase 6, on the owner's request (2026-12-07): "Share to CLCK", the share target of the installed app on Android, with tracking parameters removed and "Your sites" (section 12), and the `sites` table (migration `0023`). The owner's decision: a site has one UTM template of its domain, or none.
- Added after Phase 6, on the owner's request (2026-12-07): the version of CLCK in the sidebar, "Update" in the sidebar for a tab of an older build, and the daily update check of GitHub (sections 9, 12, and 13), with numbered releases published by `.github/workflows/release.yml`. The owner's decisions: a version is a numbered release (`1.0.0` first), and a merge that does not raise the number is not one; the Worker asks GitHub one time a day in the checks run, on for every install ("they may not know to turn it on"), and the owner can turn it off.

## 17. Tests that must exist

- No migration makes a column with `ip` in its name.
- A click record has no IP value in any column.
- Reserved paths are refused as slugs, in any case.
- A token for one domain gets `403` on another domain.
- `/login` on a non-primary domain redirects to the primary domain.
- Root redirect uses the configured status and URL.
- The redirect response does not wait for the click write.
- Re-posting the same `external_key` returns the same link.
- 301 and 308 responses of a link without rules have `Cache-Control: private, max-age=90`. A link with an expiry, a click limit, a password, targeting, or a Safe Browsing state other than `ok` gets `Cache-Control: no-store`.
- An OAuth token for another domain or the other resource gets `403` on the REST API and `401` on the MCP endpoint.
- A grant never has a scope that its user's role does not have, when it is approved and when it is used.
- A refresh token that is used a second time ends its grant.
- A code works one time.
- `/.well-known` is refused as a slug.
- The MCP endpoint has no delete tool, and its update tool changes only the title, the note, and the tags.
- A call that a check refuses writes no row.
- The checks run sends no request to a link that an app made.
- The admin requests for a domain, for one link, and for `/me`, the root of a domain, and the public reads of a visitor (a plain link, a link with a rule, a miss, and an unknown host, with a read replica and without one) send no more D1 calls one after the other than `test/worker/round-trips.test.ts` counts.
- Only `src/db/replica.ts` calls `withSession`, and only the files of the public reads use it (`test/node/replica-source.test.ts`). A link with a rule, a missing link, and an unknown host that a stale replica answered are decided from the primary, and no write goes through a session (`test/worker/replicas.test.ts`).
- An admin route without a session answers `413` to a body over its limit.
- A root redirect URL with a user name or a password is refused.
- The service worker and the manifest of the installed app have their own headers, at their exact paths only, and a build without them gets `404`, never the shell (`test/worker/routing.test.ts`). The service worker answers only navigations of `/admin/`, never the API, a file, or the approval screen of an app, and waits for "Update" (`test/node/pwa-navigation.test.ts`, `scripts/check-build.mjs`).
- A share that a page or a link starts never makes a link with no tap: only a form `POST` of `/admin/share` with `Sec-Fetch-Site: none` gets the mark, never a `GET` (`test/worker/share-target.test.ts`), the service worker never answers `/admin/share` from its cache (`test/node/pwa-navigation.test.ts`), and the screen asks without the mark (`admin/test/share.test.tsx`).
- `stripTracking()` removes only tracking parameters and keeps the rest of the URL character for character (`test/node/tracking.test.ts`).
- The update check sends one request to its constant address with fixed headers, nothing while the owner has it off, stores only numbers, a fixed code, and times, and changes no code of the checks run (`test/worker/update-check.test.ts`). Only the checks run sends it (`test/node/outbound-source.test.ts`). `shared/version.ts`, `package.json`, and `package-lock.json` have the same version (`test/node/version.test.ts`).
