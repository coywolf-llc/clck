# Instructions for AI coding tools

This repository is CLCK, a self-hosted URL shortener for Cloudflare Workers. Each user installs it in their own Cloudflare account.

## Setup, update, and domains

If the user asks to install, deploy, update, or add a domain, follow `.claude/skills/deploy-to-cloudflare/SKILL.md`. It applies to all AI tools, not only Claude Code.

## Rules for all changes

- Never store, log, or send IP addresses. This includes the D1 database, `console.log`, queues, and calls to Fathom or other services.
- Do not remove or change referrer data. Reports use it.
- Keep `observability.enabled` set to `false` in `wrangler.jsonc`.
- Every table that holds links, clicks, tokens, or settings has a `domain_id` column. Every query must filter by `domain_id`.
- An API token works on one domain only. Check the token's domain against the request `Host`.
- Do not add telemetry, update checks that send data, or calls to services that the user did not configure.
- Calls to the Cloudflare API from the Worker happen only with the owner's token (`CF_API_TOKEN`) and only for owner actions. Never log the token, return it, or put it in an error message.
- The Worker never writes its own secrets, variables, code, versions, DNS records, or custom domains. Those changes happen on the command line (`npm run setup`, `npm run cf`) with the setup token in `CLOUDFLARE_API_TOKEN`, which is never stored. The admin token must never have Workers Scripts Edit. (To check that, the admin sends one request to delete a secret that does not exist. Cloudflare refuses it for a correct admin token.)
- Schema changes go in a new file in `migrations/`. Never edit a migration that is already released.
- Reserved paths on every domain: `/`, `/login`, `/admin/*`, `/api/*`, `/yourls-api.php`, `/_health`, `/robots.txt`, `/favicon.ico`. Compare them without case. Refuse them as slugs, in the UI, the API, and the importers. The list is in `shared/reserved.ts`.
- The root (`/`) of each domain follows that domain's root setting: redirect (301 or 302), link-in-bio page, or 404.
- `/login` and `/admin/*` work only on `PRIMARY_DOMAIN`. On other domains, redirect them to the same path on `PRIMARY_DOMAIN`.
- Keep the redirect path fast. It must not wait for the click write. Use `ctx.waitUntil()`.
