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
- Schema changes go in a new file in `migrations/`. Never edit a migration that is already released.
- Reserved paths on every domain: `/`, `/login`, `/admin/*`, `/api/*`, `/yourls-api.php`, `/_health`, `/robots.txt`, `/favicon.ico`. Compare them without case. Refuse them as slugs, in the UI, the API, and the importers. The list is in `shared/reserved.ts`.
- The root (`/`) of each domain follows that domain's root setting: redirect (301 or 302), link-in-bio page, or 404.
- `/login` and `/admin/*` work only on `PRIMARY_DOMAIN`. On other domains, redirect them to the same path on `PRIMARY_DOMAIN`.
- Keep the redirect path fast. It must not wait for the click write. Use `ctx.waitUntil()`.
