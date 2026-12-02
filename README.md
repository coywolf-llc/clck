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
- Optional: Fathom Analytics reports, Google Safe Browsing checks, EmDash integration through Coywolf Pack.
- YOURLS import, plus a YOURLS-compatible API (`/yourls-api.php`).

## Status

CLCK is built in phases. Phase 1 of 5 is done, and Phase 2 is in progress:

- Short links on one or more domains, with each domain's root and not-found settings.
- Passkey sign-in, authenticator-app codes, recovery codes, and a password as a fallback.
- The admin interface: links, new link with UTM fields, domains, API tokens, and account.
- The REST API (`/api/v1`) and the YOURLS-compatible `shorturl` and `expand` actions.
- Setup with one command and a Cloudflare API token (`npm run setup`), and `npm run cf` for secrets, variables, versions, rollback, and custom domains.
- An optional Cloudflare screen in the admin: domain checks, edge security, WAF and cache rules, the sign-in rate limit, cache purge, and the Worker's status.
- Click recording without IP addresses, and the daily job that rolls up clicks into daily totals.
- Invites and roles for each domain: the owner invites users by link and gives each a role (viewer or editor) on each domain.
- Click reports: totals for each domain, all-time clicks and a 14-day sparkline for each link, and link analytics with clicks for each day or hour, the previous period, referrers, countries, devices, browsers, operating systems, the destination history, and CSV export. The REST API has `/links/{id}/stats` and `/stats`, and the YOURLS-compatible API has `url-stats`, `stats`, and `db-stats`.
- YOURLS import in the admin and on the command line (`npm run import:yourls`): the dump is read on your computer (IP addresses never leave it), a dry run with a report, then links and daily click totals inside the daily write budget. It can be resumed, run again, and removed.

Not built yet: UTM templates and channel links, QR codes, Fathom, Safe Browsing, link rules (expiry, password, preview), and link-in-bio pages. See [docs/spec.md](docs/spec.md#16-phases).

## Cost

The app runs on the Cloudflare Workers Free plan. It uses one Worker, one D1 database, and one Cron Trigger.

The Free plan has daily limits. When a limit is reached, the operations of that type fail until the limit resets at 00:00 UTC. Redirects continue to work when the click-write limit is reached, but those clicks are not recorded. For high traffic, use the Workers Paid plan. See [docs/setup.md](docs/setup.md#plan-limits).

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
