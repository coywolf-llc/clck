# CLCK

A self-hosted URL shortener for Cloudflare Workers.

Website: [get.clck.io](https://get.clck.io)

You install it in your own Cloudflare account. Your links and click data stay in your account. Nothing is sent to the project or to any other service unless you connect it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/coywolf-llc/clck)

## Features

- Short links on one or more of your own domains. Each domain has its own settings and API.
- Click reports: referrers, countries, devices, browsers, and campaigns.
- UTM parameters: type them manually or use templates. One link for each channel is optional.
- Privacy by design. IP addresses are never stored or logged. Referrer data is kept for reports.
- Passkey sign-in. Authenticator-app (TOTP) codes and recovery codes as a fallback.
- QR codes (SVG and PNG).
- Link rules: an expiry, a click limit, a password, a preview page, path passthrough, and 301, 302, 307, or 308 redirects.
- Targeting by country and device, and A/B splits, with the clicks of each rule and variant.
- A link-in-bio page for the root of each domain: a title, a short text, and up to 50 links. Text only, no tracking.
- Optional: Fathom Analytics reports, Google Safe Browsing checks, EmDash integration through Coywolf Pack.
- Imports from YOURLS, Bitly, and CSV files, plus a YOURLS-compatible API (`/yourls-api.php`).
- PDF reports of a link or a domain, made by your browser's **Save as PDF**.
- An MCP server for AI tools on your computer, such as Claude Code and Claude Desktop. Read-only by default.
- Apps (OAuth), and an AI tools endpoint (MCP) for hosted AI tools such as claude.ai and Claude Code: an app or an AI tool gets access to one domain after a user approves it on CLCK's own approval screen, with no token to paste. The owner registers or allows each app, and each user sees and revokes their approvals in **Apps**. Off until the owner turns it on.

## Status

CLCK is built in phases. Phases 1 to 6 are done. Built:

- Short links on one or more domains, with each domain's root and not-found settings.
- Passkey sign-in, authenticator-app codes, recovery codes, and a password as a fallback.
- The admin interface: links, new link with UTM fields, domains, API tokens, and account.
- The REST API (`/api/v1`) and the YOURLS-compatible `shorturl` and `expand` actions.
- Setup with one command and a Cloudflare API token (`npm run setup`), and `npm run cf` for secrets, variables, versions, rollback, and custom domains.
- An optional Cloudflare screen in the admin: domain checks, edge security, WAF and cache rules, the sign-in rate limit, cache purge, and the Worker's status.
- Click recording without IP addresses, with a bot filter and estimated unique visitors, and the daily job that rolls up clicks into daily totals.
- Invites and roles for each domain: the owner invites users by link and gives each a role (viewer or editor) on each domain.
- Click reports: totals for each domain, all-time clicks and a 14-day sparkline for each link, and link analytics with the all-time clicks (with the clicks from before an import named), clicks for each day or hour, the previous period, referrers, countries, devices, browsers, operating systems, the destination history, and CSV export. The REST API has `/links/{id}/stats` and `/stats`, and the YOURLS-compatible API has `url-stats`, `stats`, and `db-stats`.
- YOURLS import in the admin and on the command line (`npm run import:yourls`): the dump is read on your computer (IP addresses never leave it), a dry run with a report, then links and daily click totals inside the daily write budget. It can be resumed, run again, and removed.
- Bitly and CSV import in the admin and on the command line (`npm run import:csv`): the file of Bitly's "Export all links", or any CSV file with the columns `slug` and `destination` (and `title`, `tags`, `created_at`, `clicks`, and `note`). The file is read on your computer with a strict CSV reader, and only the known columns are read. A dry run lists every row that is skipped or changed, then the links go in batches inside the daily write budget. Links that are deleted at Bitly keep their slugs taken. See [docs/setup.md](docs/setup.md#import-from-bitly).
- UTM templates and channels for each domain, with their own admin screen. The new-link form has three UTM modes (none, template, manual), "Save as template", and one more link for each chosen channel, with a list of every link it makes before the save. Channel links share one destination, fold under their main link in the links list, and have a "Channel links" card with their clicks in the link analytics.
- "Quick shorten" on the links list: it makes one link and copies it.
- The EmDash contract in the REST API (`POST /links` with `template`, `channels`, and `external_key`), and bulk create (`POST /links/bulk`, up to 100 links in one request, all or nothing). See [docs/setup.md](docs/setup.md#connect-emdash-coywolf-pack).
- QR codes for each link, made in the browser, with SVG and PNG downloads and a choice of error correction, PNG size, and quiet zone. See [docs/setup.md](docs/setup.md#qr-codes).
- Webhooks: signed requests (Standard Webhooks) when links are made, changed, or deleted, and when a link passes 100, 1,000, or more clicks, with retries by later changes and by the daily job. The owner manages them in **Domains and API**. See [docs/setup.md](docs/setup.md#webhooks).
- A command palette (**Jump to**, ⌘K or Ctrl+K): it jumps to a link by the start of its slug, shortens a pasted URL, switches the domain, and opens the other screens. See [docs/setup.md](docs/setup.md#jump-to-command-palette).
- Link rules, in the admin and in the APIs: an expiry, a click limit, a password with a lock after wrong tries, a preview page (also with `~` after any slug), path passthrough, and the status codes 301, 302, 307, and 308. The links list shows the rules of each link and filters by state (active, expired, click limit reached). See [docs/setup.md](docs/setup.md#link-rules).
- Targeting rules by country and device, and A/B splits of 2 to 4 destinations by weight. Link analytics has the clicks of each rule and variant, with a CSV file. See [docs/setup.md](docs/setup.md#targeting-and-ab-tests).
- Link health: a daily checks run (a second Cron Trigger) sends a `GET` to a few link destinations each day, with fixed headers and no data of a visitor, and marks a link broken after two failed checks in a row. Never from a user's request. `GET /api/v1/links?health=broken` lists the broken links. `LINK_HEALTH=off` turns it off. See [docs/setup.md](docs/setup.md#link-health).
- Fathom Analytics (optional): with a token that can only read, the checks run reads the visits and conversions of your links' campaigns from Fathom each day, and the reports show them next to the clicks: a funnel from clicks to visits to conversions in link analytics, conversions for each channel link, a Fathom card for the domain, and `fathom` in the stats of the REST API. Nothing is sent to Fathom but the site, the event, and the dates. See [docs/setup.md](docs/setup.md#fathom).
- Google Safe Browsing (optional, for non-commercial installs only): with a key, the destinations of a link and of its targeting rules are checked before a save, with 4-byte hash prefixes only (never a URL), and again over time by the checks run. A match refuses the save. A flagged link shows a warning page while Google's answer is valid, then a neutral page until the next check, and a link that waits for its check for more than 24 hours shows a page before the destination. See [docs/setup.md](docs/setup.md#safe-browsing).

- A link-in-bio page for each domain, with its own admin screen (**Link-in-bio page**): a title, a short text, and up to 50 short links of the domain or URLs, in the order you set, with a preview. The owner makes it the root of the domain. The public page is made by the Worker: no script, no cookie, no view counter, and every value escaped. A short link on it counts its clicks like every click. See [docs/setup.md](docs/setup.md#link-in-bio-page).

- An MCP server for AI tools on your computer (`scripts/mcp.mjs`), for Claude Code, Claude Desktop, and other tools that start a local server. It calls the REST API of one domain with a token in a file that only you can read. Five read tools are always on. Making links, and changing the title, note, or tags of a link, each need their own switch. No tool deletes a link or changes where a link goes. Results are JSON only, with hidden characters escaped and long texts cut, and the script has a courtesy limit of calls. See [docs/setup.md](docs/setup.md#connect-an-ai-tool-mcp).

- PDF reports: a report view of a link or of a domain, for a range of days, made for paper. Your browser's **Save as PDF** makes the file: CLCK has no PDF code, and nothing is sent anywhere for it. Each chart is followed by a table with its numbers. Checked in Chrome 158: the PDF has accessibility tags. Firefox 157 made a PDF without tags, and Safari and Edge were not checked. See [docs/setup.md](docs/setup.md#save-a-report-as-a-pdf).

- Apps (OAuth) and an AI tools endpoint (`/api/mcp`) on each domain: an app or a hosted AI tool (claude.ai, Claude Desktop, Claude Code) gets a token for one domain after a user approves it on CLCK's own approval screen. PKCE, exact redirect addresses, tokens that last 60 minutes and refresh tokens that work one time, the scopes that the user's role allows at each request, and call limits for each user and for the install. The owner registers or allows each app, and turns on the endpoint and its write tools for each domain. No tool deletes a link, and a link that an AI tool makes is not health-checked until a person saves it. Each user sees and revokes their approvals in **Apps**. Everything is off until the owner turns it on. See [docs/setup.md](docs/setup.md#connect-an-app-or-a-hosted-ai-tool).

Not built yet: a read-only MySQL connection for the YOURLS import, and ChatGPT as a client (its client document asks for a sign-in method that CLCK does not build). See [docs/spec.md](docs/spec.md#16-phases).

## Cost

The app runs on the Cloudflare Workers Free plan and on the Workers Paid plan. It uses one Worker, one D1 database, and two Cron Triggers (the daily job, and the checks run for the requests to other hosts). A Workers Free account allows 5 Cron Triggers in all.

The Free plan has daily limits. The D1 limits are for the whole account: when the account reaches one, no D1 query runs until 00:00 UTC, so redirects stop too. The app stops recording clicks before the limit, so redirects go on. Writes of the APIs, of apps, and of AI tools are counted too, and they are refused before the limit. The limit is shared by every D1 database in the account. On the Free plan, the app records about 7,500 clicks each day, and a large YOURLS import takes several days.

For a domain with real traffic, we recommend the Workers Paid plan. Then turn off the daily limits of the app:

```sh
npm run cf -- vars set D1_WRITE_BUDGET 0 --no-deploy
npm run cf -- vars set MAX_CLICKS_PER_DAY 0 --no-deploy
npm run cf -- vars set STORAGE_GUARD_MB 8000 --no-deploy
npm run deploy
```

`npm run setup` asks for the plan and sets these values. See [Plan limits](docs/setup.md#plan-limits) and [Workers Paid plan](docs/setup.md#workers-paid-plan).

## Install

There are four methods. All four give the same result.

1. **Deploy button.** Click the button above. Then do the steps in [After the deploy](docs/setup.md#after-the-deploy).
2. **One command with a Cloudflare API token.** Make a setup token, then run `npm run setup`. It checks the domain, makes the database, sets the secrets, and deploys. See [Set up with a Cloudflare API token](docs/setup.md#set-up-with-a-cloudflare-api-token).
3. **Command line, step by step.** Follow [docs/setup.md](docs/setup.md).
4. **AI coding tool.** Open this repository in a tool that reads skills or `AGENTS.md` (for example Claude Code). Tell it: "Set this up on my Cloudflare account." It uses [.claude/skills/deploy-to-cloudflare/SKILL.md](.claude/skills/deploy-to-cloudflare/SKILL.md).

## What this project does not do

- It does not host links for other people. Each person installs their own copy.
- It does not collect telemetry.
- It does not charge money.

## License

MIT. See [LICENSE](LICENSE).

This project reads the YOURLS database and API formats for compatibility. YOURLS is also MIT-licensed.
