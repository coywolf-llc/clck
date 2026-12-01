# CLCK build plan

This file is the output of "Task 1: Plan" in `docs/prompts/build.md`. It covers the whole project layout and the Phase 1 work in detail.

Status: approved on 2026-12-01. Every recommendation in section 6 was approved as written. The spec, `docs/prompts/build.md`, and this plan were updated to match.

How to read this file:

- Sections 1 to 5 are the plan.
- Section 6 has the risks, the facts that were checked, and the open questions.
- Where the spec is silent or contradicts itself, the plan does not decide. It marks the place with a question number, for example (Q7), and uses the recommended option so that the plan is complete. If you pick a different option, the marked parts change.
- Package versions and Cloudflare limits were checked on 2026-12-01. Check them again when Task 2 starts.

## 1. Directory and file layout

Files marked (P2) to (P5) belong to later phases. They are listed so that the layout does not change later.

```
.claude/skills/deploy-to-cloudflare/SKILL.md
.dev.vars.example
.github/workflows/ci.yml          CI: typecheck, lint, test, build, "CI passed"
.gitignore
AGENTS.md  CLAUDE.md  LICENSE  README.md
biome.json                        Lint and format rules
package.json  package-lock.json
tsconfig.json                     Base config, strict
tsconfig.worker.json              Worker code and tests (Workers types)
vitest.config.ts                  Two projects: worker (Workers runtime) and admin (happy-dom)
wrangler.jsonc
worker-configuration.d.ts         Made by `wrangler types`. Not committed.

admin/                            Admin interface (Preact + Vite). Builds to dist/admin.
  index.html
  vite.config.ts                  base: "/admin/", outDir: "../dist/admin"
  tsconfig.json
  src/
    main.tsx                      Entry
    app.tsx                       Router, shell, focus and title on route change
    api/client.ts                 fetch wrapper for /admin/api, error mapping
    auth/webauthn.ts              WebAuthn calls, conditional UI, AbortController
    components/                   Button, Field, ErrorSummary, Dialog, Toast, DataTable,
                                  DomainSwitcher, Sidebar, CopyButton, StatusBadge
    screens/
      Login.tsx  SecondFactor.tsx  Setup.tsx  RecoveryCodes.tsx
      Links.tsx  LinkForm.tsx (new and edit)
      Domains.tsx (domains, root settings, API tokens)
      Account.tsx (passkeys, authenticator app, password, recovery codes, sessions)
      NotFound.tsx
      LinkDetail.tsx (P2)  Import.tsx (P2)  Templates.tsx (P3)  Reports.tsx (P2)
    styles/
      tokens.css                  Design tokens from docs/design/README.md
      base.css  layout.css  components.css
  test/                           Component tests (happy-dom)

shared/                           Code used by the Worker and the admin. No runtime APIs.
  reserved.ts                     Reserved paths, one list for UI, API, YOURLS API, importers
  slug.ts                         Slug rules and normalization
  utm.ts                          UTM field rules (lowercase, custom parameters)
  schemas.ts                      Request and response schemas (valibot)
  types.ts

src/                              The Worker
  index.ts                        export default { fetch, scheduled }
  app.ts                          Hono app. Routes in the order of spec section 5.
  http/
    host.ts                       Host header to domain row. Unknown host: 404.
    errors.ts                     JSON and HTML error responses
    security-headers.ts           CSP and other headers for HTML and admin responses
    origin.ts                     Origin check for requests that change data
    html.ts                       Small server-made pages (404 page)
  routes/
    health.ts
    admin-shell.ts                /login, /admin, /admin/* shell on PRIMARY_DOMAIN. 302 on other domains.
    admin-api/
      setup.ts  auth.ts  account.ts  domains.ts  links.ts  tokens.ts
      import.ts (P2)  reports.ts (P2)  templates.ts (P3)
    api-v1/
      index.ts (bearer auth, domain check)  links.ts  openapi.ts
      stats.ts (P2)  bulk.ts (P3)  utm-templates.ts (P3)
    yourls.ts                     shorturl, expand. Other actions (P2).
    root.ts                       Root setting of the domain
    reserved-files.ts             /robots.txt, /favicon.ico
    redirect.ts                   The hot path
    not-found.ts
  auth/
    crypto.ts                     HMAC, AES-GCM, HKDF, random IDs, timing-safe compare
    password.ts                   Hash and verify. Algorithm and parameters stored with the hash.
    sessions.ts  challenges.ts  lockout.ts  events.ts  ua-summary.ts
    webauthn.ts                   Wraps @simplewebauthn/server
    totp.ts                       Wraps otpauth
    recovery-codes.ts
    api-tokens.ts
  db/                             Hand-written typed queries. One file for each table group.
    domains.ts  users.ts  passkeys.ts  totp.ts  recovery-codes.ts  sessions.ts
    auth-challenges.ts  auth-events.ts  links.ts  link-tags.ts  destination-history.ts
    api-tokens.ts  settings.ts
    clicks.ts (P2)  stats.ts (P2)  salts.ts (P2)
  links/
    service.ts                    Create, update, delete, list. Used by admin API, REST API, YOURLS API.
    build-url.ts                  Final URL for a redirect (spec section 8, step 5)
  cron/index.ts                   No-op in Phase 1. Jobs arrive in P2 and P4.
  clicks/ (P2)  reports/ (P2)  importers/ (P2, P5)  webhooks/ (P3)
  integrations/ fathom.ts (P4)  safe-browsing.ts (P4)  cf-domains.ts (P5)
  bio/ (P4)  mcp/ (P5)

migrations/
  0001_init.sql                   Phase 1 schema (section 2)

scripts/
  check-config.mjs                Run by `npm run deploy`. Stops with a clear message if wrangler.jsonc still has placeholder values.
  import-yourls.mjs (P2)

test/                             Worker tests (run in the Workers runtime with a local D1)
  setup/apply-migrations.ts
  helpers/ request.ts  seed.ts  webauthn-authenticator.ts (software passkey for tests)
  fixtures/dist/admin/index.html  Stand-in for the built admin, so tests do not need a build
  *.test.ts

docs/
  spec.md  setup.md  plan.md  design/  prompts/
```

Rules for the layout:

- `dist/` holds only `dist/admin/`. No file at the root of `dist/` can exist, so no static file can take the place of a slug. A test checks the build output.
- Every function in `src/db/` that reads or writes a domain table takes `domainId` as its first argument. A test reads the SQL strings in `src/db/` and fails if a statement on a domain table has no `domain_id` condition.
- No file logs a request, a header, or an error object that can hold a request. Biome's `noConsole` rule is on for `src/` and `shared/`.

### Built layout (Task 16)

The build follows the layout above with these differences:

- Tests are in `test/worker/` (Workers runtime), `test/node/` (config, build, and SQL checks in Node.js), and `admin/test/` (happy-dom). `tsconfig.node.json` type checks the Node.js parts.
- `scripts/check-build.mjs` runs after `vite build`. `scripts/jsonc.mjs` reads `wrangler.jsonc`.
- `shared/` also has `build-url.ts` (the final URL, used by the redirect and the link form preview), `email.ts`, and `domain-tables.ts`.
- `src/http/context.ts` passes the domain to the REST and YOURLS APIs. The admin API routes are in `setup.ts`, `auth.ts`, `auth-password.ts`, `account.ts`, and `manage.ts` (domains, links, tokens).
- The admin keeps its state in `admin/src/state.tsx` and link types in `admin/src/links.ts`. Its components are `page.tsx`, `forms.tsx`, `dialog.tsx`, `copy.tsx`, and `recovery-codes.tsx`.

## 2. D1 schema for Phase 1

One migration: `migrations/0001_init.sql`. Times are UTC in integer milliseconds. No table has a column for an IP address.

The spec's Phase 1 table list is: domains, users, passkeys, totp, recovery codes, sessions, auth events, links, tags, destination history, api tokens, settings. The plan adds one table and some columns. They are marked `-- added` and listed in Q11.

`links` gets every column from spec section 6 now, also those that later phases use. Adding them later is possible, but one table definition is easier to check against the spec.

```sql
-- migrations/0001_init.sql
PRAGMA foreign_keys = ON;

CREATE TABLE domains (
  id              INTEGER PRIMARY KEY,
  hostname        TEXT    NOT NULL UNIQUE,                 -- lowercase, no port
  is_primary      INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  case_sensitive  INTEGER NOT NULL DEFAULT 0 CHECK (case_sensitive IN (0, 1)),   -- default: Q19
  root_mode       TEXT    NOT NULL DEFAULT 'not_found'
                  CHECK (root_mode IN ('redirect', 'bio', 'not_found')),
  root_url        TEXT,
  root_status     INTEGER NOT NULL DEFAULT 302 CHECK (root_status IN (301, 302)),
  not_found_mode  TEXT    NOT NULL DEFAULT 'page'
                  CHECK (not_found_mode IN ('page', 'redirect_root')),
  default_status  INTEGER NOT NULL DEFAULT 301
                  CHECK (default_status IN (301, 302, 307, 308)),                -- default: Q19
  fathom_site_id  TEXT,
  created_at      INTEGER NOT NULL,
  CHECK (root_mode <> 'redirect' OR root_url IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX domains_one_primary ON domains (is_primary) WHERE is_primary = 1;

CREATE TABLE users (
  id                INTEGER PRIMARY KEY,
  email             TEXT    NOT NULL UNIQUE,               -- lowercase
  webauthn_user_id  TEXT    NOT NULL UNIQUE,               -- added: random WebAuthn user handle, base64url
  password_hash     TEXT,                                  -- algorithm and parameters are part of the value
  role              TEXT    NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  failed_attempts   INTEGER NOT NULL DEFAULT 0,
  locked_until      INTEGER,
  created_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE passkeys (
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id  TEXT    NOT NULL UNIQUE,                  -- base64url
  public_key     BLOB    NOT NULL,
  counter        INTEGER NOT NULL DEFAULT 0,
  transports     TEXT,                                     -- JSON array
  device_type    TEXT,                                     -- added: singleDevice or multiDevice
  backed_up      INTEGER NOT NULL DEFAULT 0,               -- added
  aaguid         TEXT,                                     -- added: display only
  name           TEXT    NOT NULL,
  created_at     INTEGER NOT NULL,
  last_used_at   INTEGER
) STRICT;
CREATE INDEX passkeys_user ON passkeys (user_id);

CREATE TABLE totp (
  user_id           INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret_encrypted  TEXT    NOT NULL,                      -- AES-GCM, key derived from ENCRYPTION_KEY
  confirmed_at      INTEGER,
  last_used_step    INTEGER                                -- added: stops reuse of a code in its time window
) STRICT;

CREATE TABLE recovery_codes (
  id         INTEGER PRIMARY KEY,                          -- added
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT    NOT NULL UNIQUE,
  used_at    INTEGER
) STRICT;
CREATE INDEX recovery_codes_user ON recovery_codes (user_id);

CREATE TABLE sessions (
  id_hash        TEXT    PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  ua_summary     TEXT                                      -- for example "Chrome on macOS". No IP address.
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- added (Q12): "Trust this browser". Kept after sign-out, ends after 30 days.
CREATE TABLE trusted_browsers (
  id_hash     TEXT    PRIMARY KEY,                         -- SHA-256 of the __Host-clck_trust cookie value
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ua_summary  TEXT
) STRICT;
CREATE INDEX trusted_browsers_user ON trusted_browsers (user_id);

-- added: one-time server state for WebAuthn challenges and for the step between
-- password and second factor. A row is deleted when it is used.
CREATE TABLE auth_challenges (
  id_hash     TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL
              CHECK (kind IN ('setup', 'passkey_register', 'passkey_auth', 'second_factor')),
  user_id     INTEGER REFERENCES users (id) ON DELETE CASCADE,
  challenge   TEXT,
  data        TEXT,                                        -- JSON: options that verify must enforce
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX auth_challenges_expires ON auth_challenges (expires_at);

CREATE TABLE auth_events (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  type        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  ua_summary  TEXT
) STRICT;
CREATE INDEX auth_events_user_time ON auth_events (user_id, created_at);

CREATE TABLE links (
  id                     INTEGER PRIMARY KEY,
  domain_id              INTEGER NOT NULL REFERENCES domains (id),
  slug                   TEXT    NOT NULL,                 -- lowercase on a case-insensitive domain
  destination            TEXT    NOT NULL,
  title                  TEXT,
  status_code            INTEGER NOT NULL CHECK (status_code IN (301, 302, 307, 308)),
  query_mode             TEXT    NOT NULL DEFAULT 'pass' CHECK (query_mode IN ('pass', 'drop')),
  path_passthrough       INTEGER NOT NULL DEFAULT 0 CHECK (path_passthrough IN (0, 1)),
  utm_source             TEXT,
  utm_medium             TEXT,
  utm_campaign           TEXT,
  utm_term               TEXT,
  utm_content            TEXT,
  utm_extra              TEXT,                             -- JSON object of custom parameters
  group_id               INTEGER,                          -- destination_groups arrives in P3
  password_hash          TEXT,
  preview                INTEGER NOT NULL DEFAULT 0 CHECK (preview IN (0, 1)),
  expires_at             INTEGER,
  max_clicks             INTEGER,
  note                   TEXT,
  source                 TEXT    NOT NULL DEFAULT 'admin'
                         CHECK (source IN ('admin', 'api', 'emdash', 'yourls-import', 'csv-import')),
  external_key           TEXT,
  imported_click_offset  INTEGER NOT NULL DEFAULT 0,
  health_status          TEXT,
  health_checked_at      INTEGER,
  created_by             INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  deleted_at             INTEGER
) STRICT;
CREATE UNIQUE INDEX links_domain_slug ON links (domain_id, slug);
CREATE UNIQUE INDEX links_domain_external_key ON links (domain_id, external_key)
  WHERE external_key IS NOT NULL;
CREATE INDEX links_domain_created ON links (domain_id, created_at DESC, id DESC);  -- list and cursor

CREATE TABLE link_tags (
  domain_id  INTEGER NOT NULL REFERENCES domains (id),     -- added, see Q11
  link_id    INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
  tag        TEXT    NOT NULL,                             -- lowercase
  PRIMARY KEY (link_id, tag)
) STRICT;
CREATE INDEX link_tags_domain_tag ON link_tags (domain_id, tag);

CREATE TABLE destination_history (
  id           INTEGER PRIMARY KEY,
  domain_id    INTEGER NOT NULL REFERENCES domains (id),   -- added, see Q11
  link_id      INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
  destination  TEXT    NOT NULL,
  changed_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  source       TEXT    NOT NULL,
  changed_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX destination_history_link ON destination_history (domain_id, link_id, changed_at);

CREATE TABLE api_tokens (
  id            INTEGER PRIMARY KEY,
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  name          TEXT    NOT NULL,
  prefix        TEXT    NOT NULL,                          -- first characters, shown in the admin
  token_hash    TEXT    NOT NULL UNIQUE,                   -- SHA-256 of the token
  scopes        TEXT    NOT NULL,                          -- space-separated
  expires_at    INTEGER,
  last_used_at  INTEGER,
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL                           -- added
) STRICT;
CREATE INDEX api_tokens_domain ON api_tokens (domain_id);

CREATE TABLE settings (
  domain_id  INTEGER NOT NULL DEFAULT 0,                   -- added, see Q11. 0 = the whole install.
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  PRIMARY KEY (domain_id, key)
) STRICT;
```

Notes:

- The hot path uses one query. It joins `domains` on `hostname` and `links` on `(domain_id, slug)`, and lowercases the slug in SQL when `case_sensitive = 0`. Both lookups use unique indexes. A second query runs only when there is no link (to read the not-found setting).
- `api_tokens.last_used_at` is written in `ctx.waitUntil()` and at most one time each hour for a token. This keeps D1 writes low.
- Expired `auth_challenges` and `sessions` rows are deleted when a new row of the same kind is made. The cron job takes this over in Phase 2.
- Tables for later phases (`user_domains`, `destination_groups`, `utm_templates`, `clicks`, `daily_*`, `salts`, `fathom_daily`, `bio_*`, `webhooks`, `import_runs`) come in new migration files in their phases.

## 3. Route table for Phase 1

The Worker runs first for every path except `/admin/assets/*` (see "Static assets" below). Hostnames are compared in lowercase without the port.

| Order | Method | Path | Host | Result | Auth |
|---|---|---|---|---|---|
| 1 | GET, HEAD | `/_health` | Any (Q16) | `200`, body `ok`. No database read. | None |
| 2 | GET, HEAD | `/admin/assets/*` | Any (Q4) | Static file from `dist/admin/assets`. The Worker does not run. | None |
| — | Any | Any other path | Not in `domains` and not `PRIMARY_DOMAIN` | `404` | None |
| 3a | Any | `/login`, `/admin`, `/admin/*` | Known domain, not primary | `302` to `https://<PRIMARY_DOMAIN>` plus the same path and query | None |
| 3b | GET | `/login`, `/admin`, `/admin/*` (not `/admin/api/*`) | Primary | Admin shell (`dist/admin/index.html`) with security headers. The client router shows the screen. | The client checks the session |
| 3c | See below | `/admin/api/*` | Primary | Admin API (JSON) | Session cookie. `Origin` check on every request that changes data. |
| 4 | See below | `/api/v1/*` | Known domain | REST API for this domain | Bearer token. Token domain must match the host. |
| 4 | Any | `/api/*` (other) | Known domain | `404` JSON | None |
| 5 | GET, POST | `/yourls-api.php` | Known domain | YOURLS-compatible API: `shorturl`, `expand` | `signature=<api token>` (Q9) |
| 6 | GET, HEAD | `/` | Known domain | Root setting: redirect with `root_status` to `root_url`, or not-found behavior. `bio` is P4 (Q20). | None |
| 6b | GET, HEAD | `/robots.txt`, `/favicon.ico` | Known domain | Reserved. Fixed responses (Q17). | None |
| 7 | GET, HEAD | `/<slug>`, `/<slug>/<rest>` | Known domain | Link redirect (spec section 8). No click recording in Phase 1. | None |
| 8 | Any | Else | Known domain | Not-found behavior: `404` page with up to 5 similar slugs, or `302` to the root | None |

Reserved first path segments are matched without case. A request for `/Admin` or `/LOGIN` gets a `302` to the lowercase path (Q18).

### Admin API (step 3c)

All paths start with `/admin/api`. Responses are JSON. Errors use `{ "error": { "code", "message" } }`.

| Method | Path | Use |
|---|---|---|
| GET | `/setup/status` | Is setup available (no user exists and `SETUP_TOKEN` is set) |
| POST | `/setup/options` | Check the setup token and email. Return passkey creation options. |
| POST | `/setup/verify` | Verify the passkey. Make the owner, the primary domain row, 10 recovery codes, and a session. |
| POST | `/auth/passkey/options` | Passkey sign-in options (also used by conditional UI) |
| POST | `/auth/passkey/verify` | Verify. Make a session. `404` when the credential is unknown. |
| POST | `/auth/password` | Email and password. Starts the second-factor step. |
| POST | `/auth/second-factor` | TOTP code or recovery code, and "trust this browser". Make a session. |
| POST | `/auth/recovery` | **Added after review:** email and a recovery code, without a password. Same lock and same generic `401` as `/auth/password`. Make a session. No trust cookie. |
| POST | `/auth/sign-out` | Delete the session. Clear the cookie. |
| GET | `/me` | User, role, domains, which sign-in methods are set up |
| GET | `/account/passkeys` | List passkeys |
| POST | `/account/passkeys/options`, `/account/passkeys/verify` | Add a passkey |
| PATCH, DELETE | `/account/passkeys/:id` | Rename or delete. The last passkey cannot be deleted unless a password and TOTP exist. **Changed after review:** the last passkey can never be deleted (`409 last_passkey`), also when a password and TOTP exist. |
| POST | `/account/totp/start`, `/account/totp/confirm` | Set up an authenticator app |
| DELETE | `/account/totp` | Remove it (also removes the password) |
| PUT, DELETE | `/account/password` | Set or remove. Set works only after TOTP is confirmed. |
| POST | `/account/recovery-codes` | Make 10 new codes. Old codes stop working. |
| GET | `/account/sessions` | List sessions |
| DELETE | `/account/sessions/:id` | Sign out another session |
| GET, POST | `/domains` | List. Add a domain by hostname (Q6). |
| PATCH | `/domains/:domainId` | Root setting, not-found setting, slug case, default status |
| GET | `/domains/:domainId/links` | List and search: `q`, `tag`, `source`, `campaign`, `cursor` |
| POST | `/domains/:domainId/links` | Make a link |
| GET, PATCH, DELETE | `/domains/:domainId/links/:id` | Read, change, soft delete |
| GET | `/domains/:domainId/slug-check?slug=` | "Available", or the reason: taken, reserved, not valid |
| GET | `/domains/:domainId/utm-values?field=` | Values used before on this domain, for suggestions |
| GET | `/links?scope=all` | "All domains" view. Read only. |
| GET, POST | `/domains/:domainId/tokens` | List tokens. Make a token (shown one time). |
| DELETE | `/domains/:domainId/tokens/:id` | Revoke |

### REST API (step 4)

Base: `https://<domain>/api/v1`.

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/links` | `links:read` | Filters `q`, `tag`, `source`, `campaign`. Cursor pagination. `health` is P4. |
| POST | `/links` | `links:write` | `destination`, optional `slug`, `title`, `tags`, `utm`, `status_code`, `external_key` (Q8). `template` and `channels` are P3. |
| GET | `/links/{id}` | `links:read` | |
| PATCH | `/links/{id}` | `links:write` | A destination change writes `destination_history`. |
| DELETE | `/links/{id}` | `links:write` | Soft delete |
| GET | `/openapi.json` | None | Describes the Phase 1 endpoints only (Q8) |

Token checks, in order: token exists (`401`), not expired (`401`), `token.domain_id` equals the domain from `Host` (`403`), scope (`403`).

`POST /links/bulk`, the stats endpoints, and `/utm-templates` are not in Phase 1.

### Static assets

The committed `wrangler.jsonc` has `"assets": { "directory": "./dist", "binding": "ASSETS" }`. With this config, Cloudflare serves any file in `dist/` before the Worker runs. So `/admin/index.html` would be served on every host, and a browser navigation to a path with no file would not reach the Worker in the usual way. That does not fit spec section 5.

Proposed config:

```jsonc
"assets": {
  "directory": "./dist",
  "binding": "ASSETS",
  "html_handling": "none",
  "not_found_handling": "none",
  "run_worker_first": ["/*", "!/admin/assets/*"]
}
```

Effects:

- The Worker runs first for every path. So unknown hosts get `404`, `/login` and `/admin/*` on other domains get `302`, and slugs never meet a static file.
- `/admin/assets/*` is served without the Worker. These requests are free and do not count against the 100,000 requests each day. Vite gives the files hashed names.
- The Worker serves the admin shell with `env.ASSETS.fetch()` for `/admin/index.html` and adds the security headers. `not_found_handling` is `none` because the Worker does the single-page fallback itself, on the primary domain only.
- One deviation from the spec: `/admin/assets/*` answers on every host, also on an unknown host. See Q4.

### Sessions, cookies, and headers

- Session cookie: `__Host-clck_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain`, 30 days. The value is a random ID plus an HMAC made with `SESSION_SECRET`. The database stores only the SHA-256 of the ID.
- Admin API requests that change data must have `Origin: https://<PRIMARY_DOMAIN>` and `Content-Type: application/json`. No state changes on GET.
- HTML responses from the Worker (admin shell, 404 page) get: a `Content-Security-Policy` with no third-party sources and no inline script, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `frame-ancestors 'none'`, and a `Permissions-Policy` that still allows passkeys.
- Redirect responses for links get no `Referrer-Policy` header (spec section 8).
- Passkeys: discoverable credentials, `userVerification: "required"` (Q23), attestation `none`, challenge stored on the server in `auth_challenges` and used one time. **Changed after review:** the passkey sign-in challenge is signed with the session key and holds its expiry, so the unauthenticated options call writes nothing. A "used" row is written only after a valid passkey, so a challenge still works one time. Setup and adding a passkey keep the stored challenge.

## 4. Phase 1 tasks

Each task ends in one commit. `npm run typecheck`, `npm run lint`, and `npm test` pass before each commit. Tasks run in this order.

### Task 1: Tooling and skeleton

- **Files:** `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.worker.json`, `biome.json`, `vitest.config.ts`, `wrangler.jsonc`, `.gitignore`, `src/index.ts`, `src/app.ts`, `src/routes/health.ts`, `src/cron/index.ts`, `admin/index.html`, `admin/vite.config.ts`, `admin/tsconfig.json`, `admin/src/main.tsx`, `scripts/check-config.mjs`, `test/health.test.ts`, `test/config.test.ts`, `test/fixtures/dist/admin/index.html`.
- **Does:**
  - Adds the packages from section 5. Adds scripts `lint`, `format`, `types` (`wrangler types`). `typecheck` runs `wrangler types` first.
  - Sets `engines.node` to `>=22.12` (Q3).
  - Sets the `assets` config from section 3.
  - Fixes `.gitignore`: it ignores `*.sql`, which also ignores `migrations/*.sql`. Adds `!migrations/*.sql` and `worker-configuration.d.ts`.
  - Makes a Worker that answers `/_health` and has a no-op `scheduled` handler. The cron trigger is already in `wrangler.jsonc`, and a trigger with no handler fails each day.
  - Makes an admin stub that builds to `dist/admin/`.
  - `check-config.mjs` runs at the start of `npm run deploy`. It stops if `database_id` is all zeros and says what to do (Q5).
- **Tests:** `/_health` returns `200` and `ok`. `wrangler.jsonc` has `observability.enabled` false, the `assets` config above, and no secret. The admin build writes only `dist/admin/`.
- **Docs:** `docs/setup.md` and the skill: Node.js version (Q3). `README.md`: none.

### Task 2: CI

- **Files:** `.github/workflows/ci.yml`.
- **Does:** Runs on pull requests and on pushes to `main`. Node.js 26, `npm ci`. Jobs: `typecheck`, `lint`, `test`, `build`. A last job named exactly `CI passed` with `if: always()`, `needs:` every other job, `timeout-minutes: 5`, and one step that reads `toJSON(needs)` with `jq` and fails unless every result is `success`. A comment says that every new job must be added to `needs`. `permissions: contents: read`. No secrets, no deploy.

  ```yaml
  ci-passed:
    name: CI passed
    if: always()
    # Add every new job to this list. If a job is not here, a failure in it does not block a merge.
    needs: [typecheck, lint, test, build]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Check the result of every job
        env:
          NEEDS: ${{ toJSON(needs) }}
        run: echo "$NEEDS" | jq -e 'all(.[]; .result == "success")'
  ```

- **Tests:** None. The workflow is the check.
- **Docs:** None.

### Task 3: Schema, database helpers, test harness

- **Files:** `migrations/0001_init.sql`, `src/db/*.ts` (typed row types and a small query helper), `test/setup/apply-migrations.ts`, `test/helpers/seed.ts`, `test/schema.test.ts`, `test/db-scope.test.ts`.
- **Does:** Adds the schema from section 2. Applies migrations in tests with `readD1Migrations()` in `vitest.config.ts` and `applyD1Migrations()` in a setup file.
- **Tests:**
  - Section 17: no migration makes a column with `ip` in its name. The test checks the migration text and also `PRAGMA table_info` for every table. It matches `ip` as a word part (`ip`, `ip_address`, `client_ip`, `remote_addr`), not inside words like `description`.
  - Every table in the list links, tokens, settings, tags, history has `domain_id`.
  - Every SQL statement in `src/db/` on a domain table has a `domain_id` condition.
  - The unique indexes work: slug on a domain, `external_key` on a domain, one primary domain.
- **Docs:** None.

### Task 4: Hosts, routing order, reserved paths, root, not found

- **Files:** `shared/reserved.ts`, `src/http/host.ts`, `src/http/errors.ts`, `src/http/html.ts`, `src/http/security-headers.ts`, `src/app.ts`, `src/routes/admin-shell.ts`, `src/routes/root.ts`, `src/routes/reserved-files.ts`, `src/routes/not-found.ts`, `src/db/domains.ts`, tests.
- **Does:** Finds the domain from `Host`. Builds the route order of section 3 with stubs for the parts that later tasks fill. Serves the admin shell on the primary domain and redirects on other domains. Root modes and not-found modes. The 404 page with up to 5 similar slugs (Q21). Local development host handling (Q15).
- **Tests:**
  - Section 17: `/login` on a non-primary domain redirects to the primary domain. Also `/admin` and `/admin/x?y=1`.
  - Section 17: the root redirect uses the configured status and URL (301 and 302).
  - An unknown host gets `404` on every path except `/_health` (Q16).
  - Reserved list: every entry, in lower, upper, and mixed case, is reported as reserved.
  - Root `not_found` with `page` gives `404`. With `redirect_root` an unknown slug gives `302` to `/`.
  - The admin shell has the security headers and no third-party source in the CSP.
- **Docs:** `docs/setup.md` "Reserved paths" table: add `/robots.txt` and `/favicon.ico` (Q22 covers `AGENTS.md`).

### Task 5: Links service

- **Files:** `shared/slug.ts`, `shared/utm.ts`, `shared/schemas.ts`, `src/links/service.ts`, `src/db/links.ts`, `src/db/link-tags.ts`, `src/db/destination-history.ts`, tests.
- **Does:** One service for create, read, update, soft delete, list, and search. All callers (admin API, REST API, YOURLS API) use it, so the rules are in one place: slug rules (Q14), reserved paths, lowercase on case-insensitive domains, random slug when none is given (Q14), destination must be `http` or `https`, UTM values made lowercase, tags, `destination_history` on a destination change, `external_key` (Q8).
- **Tests:**
  - Section 17: reserved paths are refused as slugs, in any case (service level).
  - A slug is taken on its own domain only. The same slug works on a second domain.
  - Case: `Abc` and `abc` collide on a case-insensitive domain and do not collide on a case-sensitive domain.
  - A destination change writes one history row. Other changes write none.
  - Search and cursor pagination return each link one time, in a stable order.
  - A link of domain A cannot be read, changed, or deleted with the ID of domain B.
- **Docs:** None.

### Task 6: Redirect path

- **Files:** `src/routes/redirect.ts`, `src/links/build-url.ts`, tests.
- **Does:** Spec section 8 without click recording, within the scope of Q7: lookup, deleted link gives not-found, build the final URL (destination, incoming query string by `query_mode`, link UTM values win), redirect with `status_code`. `Cache-Control: private, max-age=90` on 301 and 308. No `Referrer-Policy` header. `/<slug>/<rest>` finds the link by the first segment.
- **Tests:**
  - Section 17: 301 and 308 responses have `Cache-Control: private, max-age=90`. 302 and 307 do not.
  - The redirect response has no `Referrer-Policy` header.
  - UTM merge: link values win over the incoming query string. `drop` removes the incoming query string.
  - Deleted and unknown slugs give the not-found behavior of the domain.
  - The redirect makes one D1 query and no D1 write. This guards the hot path until the Phase 2 test "the redirect response does not wait for the click write".
- **Docs:** None.

### Task 7: Crypto, sessions, lockout, Origin check

- **Files:** `src/auth/crypto.ts`, `src/auth/password.ts`, `src/auth/sessions.ts`, `src/auth/challenges.ts`, `src/auth/lockout.ts`, `src/auth/events.ts`, `src/auth/ua-summary.ts`, `src/http/origin.ts`, `src/db/sessions.ts`, `src/db/auth-challenges.ts`, `src/db/auth-events.ts`, `src/db/users.ts`, tests.
- **Does:** Web Crypto only. HMAC with `SESSION_SECRET`. AES-GCM with a key derived from `ENCRYPTION_KEY` by HKDF, a new 12-byte IV for each value, and a version prefix. Password hashing by the answer to Q1, with the algorithm and parameters in the stored value. Session create, read, delete. One-time challenges. Lock for 15 minutes after 5 failed password or second-factor attempts, with no IP address. Audit events. A short user-agent summary (browser and OS only).
- **Tests:** Hash and verify, wrong password, parameters are read from the stored value. Encrypt and decrypt, a changed ciphertext fails. Cookie attributes. An expired session is refused. A used challenge cannot be used again. The fifth failure locks, and the lock ends after 15 minutes. A POST with a wrong or missing `Origin` gets `403`. No session or event row has an IP value (the tables have no such column, and the test sends `CF-Connecting-IP` and checks every stored value).
- **Docs:** None.

### Task 8: Setup and passkeys

- **Files:** `src/auth/webauthn.ts`, `src/auth/recovery-codes.ts`, `src/routes/admin-api/setup.ts`, `src/routes/admin-api/auth.ts` (passkey part, sign-out, `/me`), `src/db/passkeys.ts`, `src/db/recovery-codes.ts`, `test/helpers/webauthn-authenticator.ts`, tests.
- **Does:** First run with `SETUP_TOKEN`: token check with a timing-safe compare, owner account, passkey, primary domain row (Q6), 10 recovery codes shown one time. Passkey sign-in with discoverable credentials. The first user is made with one atomic statement, so two setups at the same time cannot both win. After the task, checks the Worker bundle size and start time with the WebAuthn package (see risk R3).
- **Tests:** The tests use a software passkey (P-256 key made with Web Crypto, attestation `none`).
  - Setup works one time. After that it returns "Not available". It is not available when `SETUP_TOKEN` is not set. A wrong token fails.
  - Passkey sign-in makes a session. A wrong challenge, a wrong origin, a wrong RP ID, and an unknown credential fail. An unknown credential returns `404`.
  - A recovery code is stored as a hash and works one time.
- **Docs:** `docs/setup.md` step 7 and the skill step 10, if the screen text or order differs.

### Task 9: TOTP, password, second factor, account

- **Files:** `src/auth/totp.ts`, `src/routes/admin-api/auth.ts` (password and second factor), `src/routes/admin-api/account.ts`, `src/db/totp.ts`, tests.
- **Does:** Authenticator app setup with a confirm step. Password set and remove (only after TOTP is confirmed). Sign-in with email and password, then a TOTP code or a recovery code. "Trust this browser" (Q12). More passkeys, rename, delete. **Changed after review:** a user always keeps at least one passkey, and a recovery code also signs in with the email address alone (`/auth/recovery`), so a user who lost every passkey can get back in. New recovery codes. Session list and sign-out of other sessions.
- **Tests:** A password cannot be set before TOTP is confirmed. Password sign-in without a second factor makes no session. A TOTP code works one time in its window. A recovery code works as the second factor, one time. Wrong codes count for the lock. An unknown email and a wrong password give the same answer. The last passkey cannot be removed (changed after review).
- **Docs:** `docs/setup.md`: a short "Sign-in methods" section. "Plan limits": a line about password sign-in and CPU time (Q1).

### Task 10: API tokens and REST API

- **Files:** `src/auth/api-tokens.ts`, `src/db/api-tokens.ts`, `src/routes/api-v1/index.ts`, `src/routes/api-v1/links.ts`, `src/routes/api-v1/openapi.ts`, tests.
- **Does:** Token format `clck_` plus random characters (Q24). Only the SHA-256 is stored. Bearer auth, domain check, scopes. The Phase 1 endpoints from section 3. OpenAPI 3.1 for these endpoints.
- **Tests:**
  - Section 17: a token for one domain gets `403` on another domain.
  - Section 17: re-posting the same `external_key` returns the same link (Q8).
  - Section 17: reserved paths are refused as slugs through the API, in any case.
  - Missing, wrong, and expired tokens get `401`. A token without the scope gets `403`.
  - `PATCH` with a new destination writes history. `DELETE` is a soft delete, and the short link then gives the not-found behavior.
  - `openapi.json` is valid JSON and lists every Phase 1 route.
- **Docs:** `docs/setup.md` "Connect EmDash": no change expected. Check the scope names.

### Task 11: YOURLS-compatible API

- **Files:** `src/routes/yourls.ts`, tests with response fixtures.
- **Does:** `action=shorturl` and `action=expand` with `format=json|xml|simple`, by GET and POST, with `signature=<api token>`. Response keys and status codes follow YOURLS 1.9 (Q9). Other actions return the YOURLS "unknown action" error until Phase 2.
- **Tests:** `shorturl` with and without `keyword`. A taken or reserved keyword gives `error:keyword` (reserved in any case, section 17). A missing URL gives `error:nourl`. `expand` found and not found (`404`). Each format. A token of another domain gets `403`. No response has an `ip` key.
- **Docs:** `docs/setup.md`: a short "Use the YOURLS-compatible API" section with what is supported in this phase.

### Task 12: Admin API for domains, links, and tokens

- **Files:** `src/routes/admin-api/domains.ts`, `src/routes/admin-api/links.ts`, `src/routes/admin-api/tokens.ts`, tests.
- **Does:** The endpoints from section 3 with session auth and role checks (Q10). Add a domain by hostname. Domain settings. Links through the links service. Slug check. UTM value suggestions. The "All domains" read-only list. Token create (the token is shown one time) and revoke.
- **Tests:** No session gets `401`. A viewer cannot change data. Domain settings: a redirect root needs a valid `http` or `https` URL, and the status is 301 or 302. The slug check gives the right reason for taken, reserved (any case), and not valid. Links of domain A never show in a list for domain B. "All domains" refuses changes. Suggestions come from the active domain only.
- **Docs:** `docs/setup.md` "Add more domains" and the skill "Add a domain": match the real screen text.

### Task 13: Admin interface: foundation and sign-in

- **Files:** `admin/src/main.tsx`, `app.tsx`, `api/client.ts`, `auth/webauthn.ts`, `components/*`, `styles/*`, `screens/Login.tsx`, `SecondFactor.tsx`, `Setup.tsx`, `RecoveryCodes.tsx`, `NotFound.tsx`, `admin/test/*`.
- **Does:**
  - Design tokens from `docs/design/README.md` as CSS custom properties. Inter and Space Grotesk are bundled with the build. The mockups load them from Google Fonts, which the app must not do.
  - Layout with a sidebar and the domain switcher. Only Phase 1 screens are in the navigation (Q26). Works at phone width.
  - Sign-in as in `Login.dc.html`: the passkey button, conditional UI on the email field (`autocomplete="username webauthn"`), email and password, then the code step with "Trust this browser", "Use a passkey instead", and "Use a recovery code".
  - Setup screen: token, email, passkey, then the recovery codes with copy and download.
  - Real `<form>` elements, labels, an error summary, `aria-invalid`, one polite live region, `<dialog>` for modal dialogs, focus on the `<h1>` and a new `<title>` on each route change.
- **Tests:** The sign-in form has the right `autocomplete` values. The code field is one input with `inputmode="numeric"` and `autocomplete="one-time-code"` (Q25). A failed sign-in shows the error and moves focus to it. The setup screen shows "Not available" when setup is closed. The conditional request is cancelled before the button starts a new request.
- **Docs:** `README.md`: none. `docs/setup.md`: a "Run it on your computer" section (copy `.dev.vars.example` to `.dev.vars`, set `PRIMARY_DOMAIN=localhost` there, `npm run db:migrate:local`, `npm run dev`).

### Task 14: Admin interface: links

- **Files:** `admin/src/screens/Links.tsx`, `LinkForm.tsx`, components, tests.
- **Does:** Links list as in `Main.dc.html` without the parts of later phases: the table, the search box directly above the table (active domain only, `/` moves focus to it), tag and source filters, copy button, edit, delete with a confirm dialog. New link and edit as in `Create.dc.html` within Phase 1: destination, slug with "Available" or the reason, UTM mode "None" or "Manual" with the five fields and custom parameters, lowercase values, suggestions from values used before, status code, tags, note. A preview of the final URL.
- **Tests:** The slug field shows "Available", "Taken", and "Reserved" (also for `Admin`). UTM values are made lowercase and the user is told. The search calls the API for the active domain. Delete asks first. In "All domains" the change controls are not shown.
- **Docs:** `docs/setup.md` step 9 "Test": match the screen text. Mark the click-report step as a Phase 2 item (see Q27).

### Task 15: Admin interface: domains, API tokens, account

- **Files:** `admin/src/screens/Domains.tsx`, `Account.tsx`, components, tests.
- **Does:** "Domains and API" as in `Domains.dc.html` within Phase 1: the domains table, add a domain by typing the hostname (the list from the Cloudflare account is P5), settings for the selected domain (root, unknown slug, slug case, default status code), API tokens (create with scopes and expiry, show one time, revoke). Account screen: passkeys, authenticator app (QR code and the secret as text), password, recovery codes, sessions.
- **Tests:** The root redirect needs a URL. A new token is shown one time with a copy button. Revoke asks first. The password section is not available until the authenticator app is set up. The reserved-paths note lists the same paths as `shared/reserved.ts`.
- **Docs:** `docs/setup.md` step 10 and "Add more domains": match the screen text. The skill steps 13 and "Add a domain" step 5: the same.

### Task 16: Final check and docs

- **Files:** `docs/setup.md`, `README.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`, small fixes found in the check.
- **Does:**
  - Reads `package.json` scripts, `wrangler.jsonc`, and `scripts/check-config.mjs`, and walks through `docs/setup.md` step by step for a clean account, without running a remote command. Fixes what does not match (Q5).
  - Manual check in `wrangler dev` of every Phase 1 item, with two domains (`localhost` and `two.localhost`).
  - Keyboard-only pass, contrast check (4.5:1), and phone-width check of every screen.
  - Writes the Phase 1 report: what was built, what was not, test results, open questions for Phase 2.
- **Tests:** Any test that the check shows is missing.
- **Docs:** All three, so that they match the built app.

### Section 17 tests and where they are added

| Test in spec section 17 | Phase 1 | Task |
|---|---|---|
| No migration makes a column with `ip` in its name | Yes | 3 |
| A click record has no IP value in any column | No, Phase 2. Task 7 checks the same for sessions and audit events. | — |
| Reserved paths are refused as slugs, in any case | Yes | 4 (list), 5 (service), 10 (REST API), 11 (YOURLS API), 12 (admin API), 14 (UI). Importers: Phase 2. |
| A token for one domain gets `403` on another domain | Yes | 10, 11 |
| `/login` on a non-primary domain redirects to the primary domain | Yes | 4 |
| Root redirect uses the configured status and URL | Yes | 4 |
| The redirect response does not wait for the click write | No, Phase 2. Task 6 adds a guard: one query, no write. | 6 (guard) |
| Re-posting the same `external_key` returns the same link | Yes, if Q8 is approved | 5, 10 |
| 301 and 308 responses have `Cache-Control: private, max-age=90` | Yes | 6 |

## 5. Packages

Versions are the latest on npm on 2026-12-01. No package sends data to a third party at run time.

### Worker

| Package | Version | Reason |
|---|---|---|
| `hono` | 4.13 | Router. Named in the spec. Small, made for Workers. |
| `@simplewebauthn/server` | 14.1 | Passkey options and verification. Named in the spec. Uses Web Crypto. |
| `otpauth` | 9.6 | TOTP. Named in the spec. One dependency (`@noble/hashes`). |
| `valibot` | 1.5 | Request validation. Small and tree-shakable. The schemas are shared with the admin. |
| `@hono/standard-validator` | 0.4 | Connects the schemas to Hono routes. |

Not used in the Worker: Drizzle (the spec allows hand-written queries; they keep `domain_id` visible in every statement and a test can check them), any password-hashing package (see Q1), any logging package.

### Admin interface

| Package | Version | Reason |
|---|---|---|
| `preact` | 11.2 | The spec allows Preact or React. Preact is smaller and the admin needs nothing that only React has. |
| `preact-iso` | 2.12 | Small router for Preact. |
| `@fontsource-variable/inter`, `@fontsource-variable/space-grotesk` | 5.3 | The fonts as files in the build. No request to Google Fonts. |
| `uqr` | 0.1 | QR code as SVG for authenticator app setup. No dependencies. Link QR codes are Phase 3. |
| `@simplewebauthn/browser` | 14.0 | Named in the spec. The plan recommends to not use it. See Q13. |

No UI kit, no CSS framework, and no state library. The interface uses plain CSS (`@layer`, custom properties, container queries) and native elements (`<dialog>`, `popover`, forms).

### Development

| Package | Version | Reason |
|---|---|---|
| `wrangler` | 4.170 | Dev server, D1 migrations, deploy, `wrangler types`. Needs Node.js 22.12 or later. |
| `typescript` | 7.0 | Type check. If a tool fails with 7, use 6.0.3. |
| `vite` | 8.4 | Builds the admin. Named in the spec. |
| `@preact/preset-vite` | 2.10 | JSX for Preact in Vite. Needs `@babel/core` (8.1) as a peer. |
| `vitest` | 5.1 | Test runner. Named in the spec. |
| `@cloudflare/vitest-plugin` | 1.10 | Runs tests in the Workers runtime with a local D1. It is the new name of `@cloudflare/vitest-pool-workers`, which is deprecated. See Q2. |
| `happy-dom` | 21.0 | DOM for the admin component tests. |
| `@testing-library/preact` | 3.2 | Component tests by role and label. |
| `@biomejs/biome` | 2.6 | Lint and format in one tool. `typescript-eslint` 8.74 does not support TypeScript 7 yet (its peer range ends below 6.1). |

Not added: `@cloudflare/workers-types` (the `Env` type and runtime types come from `wrangler types`), `isbot` (Phase 2).

## 6. Risks and open questions

### Facts that were checked

| Topic | Result | Source |
|---|---|---|
| PBKDF2 in Workers | Production Workers refuse more than 100,000 iterations. The issue is open since 2023. A user reported the error at 210,000 in January 2026, and the last comment (September 2026) says it is not fixed. The Web Crypto docs page does not state the limit. | `cloudflare/workerd` issue 1346 |
| PBKDF2 CPU cost | Measured in Node.js 26 on an Apple M5 Pro: SHA-256 at 100,000 iterations takes 7 ms of CPU. At 600,000 it takes 40 ms. Cloudflare servers are slower for each core, so expect more. | Local measurement |
| CPU limit | Free plan: 10 ms for each HTTP request and each Cron Trigger. Cloudflare allows a Worker to go over the limit when it happens infrequently. | Workers limits page |
| Subrequests | Free plan: 50 external and 1,000 to Cloudflare services for each invocation. | Workers limits page, changelog 2026-02-11 |
| Worker size | 64 MiB uncompressed on both plans. Start time limit: 1 second. | Workers limits page |
| D1 | Free plan: 5 million rows read and 100,000 rows written each day. 500 MB for each database, and 5 GB for all databases in the account. Time Travel keeps 7 days. Queries fail when a daily limit is reached. An index adds a written row. | D1 pricing and limits pages |
| Static assets | A matching file is served before the Worker unless `run_worker_first` is set. It accepts `true` or a list of patterns with `!` for exceptions. A list also turns off the `Sec-Fetch-Mode: navigate` rule. Asset requests are free. Requests where the Worker runs first count as Worker requests. | Static assets docs |
| Automatic provisioning | `wrangler deploy` can make a D1 database when the binding has no `database_id`, and it writes the ID to the config file. The Deploy button makes the resources and writes the IDs to the user's copy of the repository. | Wrangler configuration docs, Deploy button docs |
| Deploy button | It uses the `build` and `deploy` scripts in `package.json`. It reads secrets from `.dev.vars.example` and descriptions from `cloudflare.bindings`. The docs give `wrangler d1 migrations apply <BINDING> --remote` in the deploy script as the way to run migrations. The repository must be public. | Deploy button docs |
| Test package | `@cloudflare/vitest-pool-workers` is deprecated on npm: "renamed to `@cloudflare/vitest-plugin`". Version 1.10.2 supports Vitest 4.1 and 5. Config: the `cloudflareTest()` plugin in `vitest.config.ts`. | npm, Vitest integration docs |
| D1 in tests | `readD1Migrations(path)` in the config, a test-only `TEST_MIGRATIONS` binding, and `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)` from `cloudflare:test` in a setup file. | Vitest integration docs |
| Hostnames in tests | `exports.default.fetch("https://two.test/abc")` from `cloudflare:workers` calls the Worker with that URL, so the host is free to choose. It skips asset routing, so tests cannot check the `run_worker_first` patterns. Task 1 checks the config values instead. | Vitest integration docs |
| Hostnames in `wrangler dev` | When `routes` is set, local dev rewrites the URL and the `Host` header of every request to the host of the first route. The real host is in the `MF-Original-Hostname` header. | Miniflare source (4.168 copy on this computer), `--local-upstream` docs |
| Node.js | Wrangler 4.170 needs Node.js 22.12 or later. Vitest 5 needs 22.12, 24, or 26. Node.js 20 had its last release in March 2026. Node.js 26 is the current LTS line. | npm, nodejs.org |
| YOURLS 1.9 | `shorturl` returns `status`, `code`, `message`, `statusCode`, `url` (with `keyword`, `url`, `title`, `date`, `ip`), `title`, `shorturl`. An existing URL gives `fail`, `error:url`, status 400, and the existing short URL. A taken keyword gives `error:keyword`. `expand` returns `keyword`, `shorturl`, `longurl`, `title`, `message`, `statusCode`, or `errorCode` 404. The HTTP status follows `statusCode` or `errorCode`. | YOURLS 1.9.2 source |

### Risks

| # | Risk | Plan |
|---|---|---|
| R1 | Password sign-in can use more than 10 ms of CPU on the Free plan. | See Q1. Passkey sign-in is not affected. |
| R2 | The Deploy button was not tested. It is not known what it does with `routes` that point to `links.example.com`, or with the all-zero `database_id`. The repository is private now, and the button needs a public repository. | See Q5. Test the button on a spare account before the first release. |
| R3 | `@simplewebauthn/server` brings certificate and ASN.1 packages (about 870 KB unpacked before bundling). Size is not a problem (64 MiB), but start time could be. The CPU cost of one verification was not measured. It is one signature check and a small CBOR parse, so it should be far below 10 ms. | Task 8 measures the bundle and the start. If it is too slow, stop and ask. |
| R4 | The search uses `LIKE` on slug, destination, title, and UTM fields. Each search reads every link row of the domain. With 10,000 links, 500 searches use the 5 million rows-read limit of one day. | The search waits for a pause in typing and needs 2 characters. If this is not enough, add an FTS5 table in a later phase. |
| R5 | The lock after 5 failed attempts lets anyone who knows an email address block password sign-in for that account. | By design in the spec (no IP addresses). Passkey sign-in is never locked. `docs/setup.md` already points to a Cloudflare rate-limiting rule. |
| R6 | In local dev, the session cookie is `Secure` and has the `__Host-` prefix. Chrome and Firefox accept this on `http://localhost`. Safari may not. Passkeys with RP ID `localhost` work in Chrome. Safari was not checked. | Use Chrome for local checks. If Safari is needed, run `wrangler dev --local-protocol https`. |
| R7 | Toolchain versions are new (TypeScript 7, Vite 8, Vitest 5, Preact 11). A pair of them may not work together. | Task 1 finds out. Fallbacks: TypeScript 6.0.3, Vitest 4.1.12. |
| R8 | The mockups use sample data from later phases. The Phase 1 screens have fewer parts than the mockups. | See "Mockups and the spec" below and Q26. |
| R9 | A cron trigger is in `wrangler.jsonc` but Phase 1 has no jobs. | Task 1 adds a no-op `scheduled` handler. |

### Docs and config that do not match

These are found problems, not questions. The task in the last column fixes each one, unless a question says to wait.

| Where | Problem | Fix |
|---|---|---|
| `.gitignore` | `*.sql` also ignores `migrations/*.sql`. The migrations would never be committed. | Task 1 |
| `package.json`, `docs/setup.md`, skill | "Node.js 20 or later". Wrangler needs 22.12 or later. | Task 1 (Q3) |
| `wrangler.jsonc` | The `assets` config serves `dist/` before the Worker. | Task 1 (Q4) |
| `docs/spec.md` section 3 | Names `@cloudflare/vitest-pool-workers`, which is deprecated. | Q2 |
| `AGENTS.md`, `docs/setup.md` | The reserved-path lists do not have `/robots.txt` and `/favicon.ico`. The spec has them. | Task 4, Q22 |
| `AGENTS.md` and spec section 6 | `AGENTS.md`: every table that holds settings has `domain_id`. Spec: `settings` has only `key` and `value`. | Q11 |
| `docs/setup.md` step 9 | "Make sure that the click shows in the report." Clicks are Phase 2. | Task 14 (Q27) |
| `docs/setup.md` "Plan limits" | No line for D1 rows read. "Each click writes about 3 rows" is a Phase 2 fact. | Task 16 |
| `docs/setup.md` "Plan limits" | "D1 storage: 5 GB". On the Free plan, one database can hold 500 MB. 5 GB is the total for the account. | Task 16 |
| `docs/setup.md` "After the deploy" | Step 5 says the next build deletes dashboard values. This depends on Q5. | Task 16 |
| `.dev.vars.example` | The Deploy button reads this file as the list of secrets. So `PRIMARY_DOMAIN=localhost` for local dev must not be added to it. | Task 13 puts the local value in `docs/setup.md` only |
| `package.json` | `import:yourls` points to a script that arrives in Phase 2. | Leave it. Phase 2. |
| `docs/spec.md` | No empty line before the heading "## 11. APIs". | With the next approved spec change |

### Mockups and the spec

`docs/design/README.md` says the spec wins. These differences change what Phase 1 builds.

| Mockup | Difference | Phase 1 |
|---|---|---|
| All | Fonts load from Google Fonts. The spec forbids calls to services that the user did not configure. | Bundle the fonts. |
| `Login.dc.html` | Six one-digit inputs for the code. | One input (Q25). |
| `Login.dc.html` | "Accounts are invite-only." | Keep the text. Invites depend on Q10. |
| `Main.dc.html` | KPI cards, sparklines, the clicks column, sort by clicks, "broken destinations" filter. | Not shown. Phases 2 and 4. |
| `Main.dc.html` | "Quick shorten" form with a slug from the page title and a UTM template. | Not shown (Q26). |
| `Main.dc.html` | "Jump to anything ⌘K". Navigation items for Campaigns, Reports, UTM templates, QR codes, Link-in-bio pages, Link health, Integrations, Import, Settings. | Not shown (Q26). |
| `Create.dc.html` | Destination checks (status, Safe Browsing, fetched title), slug styles "From title" and "Words", "From template", channel links, QR code, password, preview, path passthrough, expiry, targeting, 307 and 308. | Not shown. Phase 1 has "Random" and "Custom" slugs, UTM "None" and "Manual", 301 and 302 (Q7). |
| `Domains.dc.html` | "Add a custom domain" picks from a list from the Cloudflare account. | A text field. The list is Phase 5. |
| `Domains.dc.html` | "Reserved on every domain: /login, /admin, /api, /yourls-api.php." The list is not complete. | Show the full list from `shared/reserved.ts`. |
| `Domains.dc.html` | "Members" column, "Fathom site" setting, "Link-in-bio page" root option. | Members and Fathom: not shown. Bio: Q20. |
| `Domains.dc.html` | Token prefix `sk_shrt_`. | Q24. |

Notes for later phases, found while reading:

- `LinkDetail.dc.html` says "updated daily at 06:00". The cron runs at 06:17 UTC.
- `Import.dc.html` says "Referrer, country and user agent are imported". The spec says the full user agent is not stored.
- At the Free plan's limit of about 30,000 clicks each day, 90 days of raw clicks is about 2.7 million rows. With indexes, that can pass the 500 MB limit for one database. Phase 2 must measure the row size and set the default retention to fit.
- Spec section 8 skips the click when the request has a valid admin session cookie. The cookie is host-only on the primary domain, so this can work only for links on the primary domain.

### Open questions

"Blocks" names the first task that cannot be finished without an answer. "No" means the build can go on with the recommendation, and the answer can change it later at low cost.

| # | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q1 | **Password hashing.** The spec asks for PBKDF2-SHA256 with at least 600,000 iterations, "or another algorithm that runs in Workers within the CPU limit". Workers refuse more than 100,000 iterations. Even 100,000 takes about 7 ms on a fast laptop, so it can pass 10 ms on the Free plan. | A. PBKDF2-SHA256 at 100,000, plus an HMAC with a key derived from `ENCRYPTION_KEY` (a "pepper"), so a copy of the database alone is not enough to test passwords. Below the OWASP number. B. Six chained runs of 100,000. Meets 600,000, but needs 40 ms or more of CPU, so it fails on the Free plan. C. No passwords. Sign-in is passkey only, with recovery codes. TOTP is dropped or changes role. This changes spec section 10. D. Argon2id or scrypt in JavaScript or WASM. More CPU than B. E. Stretch the password in the browser and hash it again on the server. Not a standard design. | A. The password is optional, always needs a second factor, and locks after 5 failures. The stored value has the parameters, so the count can go up when Cloudflare removes the cap. Add a minimum length of 12. Say in `docs/setup.md` that the number is below the OWASP advice and why. If you prefer no weak point at all, pick C. | Task 7 |
| Q2 | **Test package.** The spec names `@cloudflare/vitest-pool-workers`. npm marks it deprecated and renamed to `@cloudflare/vitest-plugin`. | A. Use `@cloudflare/vitest-plugin` and change the name in spec section 3 and in `docs/prompts/build.md`. B. Use the old package (0.23, Vitest 4.1 only, no updates). | A | Task 1 |
| Q3 | **Node.js version.** `engines` and the docs say 20. Wrangler 4.170 needs 22.12 or later. CI will use 26. | A. Require 22.12 or later (what the tools need). B. Require 24 or later. C. Require 26 or later. | A for users, and 26 in CI. It affects `docs/setup.md` and the skill: "Node.js 22.12 or later. Node.js 26 is recommended." | Task 1 |
| Q4 | **Static assets and unknown hosts.** With the proposed `assets` config, `/admin/assets/*` is served on every host, also on a host that is not in `domains`. The spec says an unknown host returns `404`. The files are public build output with no data. | A. Accept this. B. Set `run_worker_first` to `true` and let the Worker serve the files after the host check. Each asset request then counts against the 100,000 requests each day (about 5 to 10 for each admin page load). | A | Task 1 |
| Q5 | **`npm run deploy` on a clean account.** (1) Command line: it works when the user does steps 3 and 4 of `docs/setup.md`. If they forget step 4, `db:migrate:remote` fails with an unclear error, because the ID is all zeros. (2) Wrangler can now make the database itself when `database_id` is left out, but only in `wrangler deploy`, which runs after the migrations in our script. (3) Deploy button: Cloudflare makes the database and writes the ID to the user's copy, then runs `npm run deploy`. Not known: what the button does with the all-zero ID and with `routes` for `links.example.com`, which is not a zone in the user's account. | A. Keep the scripts and the config. Add `scripts/check-config.mjs` for a clear error. Test the button on a spare account before release, and change the config only if the test fails. B. Remove `routes` from the committed config (the user adds them in step 4), so that a first deploy cannot fail on `links.example.com`. The Worker then answers on `workers.dev` until a domain is added, and it shows "Set PRIMARY_DOMAIN" there. C. Remove `database_id` and let Wrangler make the database. This needs "deploy, then migrate" one time, which breaks the rule "migrations before deploy". | A now. The button test is yours to run or to approve. Do B only if the test shows that `routes` break the button. | Task 16 ("done" check). Not the earlier tasks. |
| Q6 | **How domain rows are made.** The spec does not say how the row for `PRIMARY_DOMAIN` is made, or how a hostname from `routes` becomes a row. | First row: A. `/admin/setup` makes it with the owner. Before that, the Worker treats `PRIMARY_DOMAIN` as a known host for `/login`, `/admin/*`, and `/_health`. `GET /admin/api/me` makes the row again if `PRIMARY_DOMAIN` was changed. B. The Worker makes it on the first request to that host. Other rows: C. The owner types the hostname in "Add domain" (this is what `docs/setup.md` method A says). The app does not check that the hostname is routed to the Worker. D. Read `routes` at build time and add rows by a script. | A and C | Task 4 |
| Q7 | **Redirect path in Phase 1.** Phase 1 says "Redirect path (section 8) without click recording". Phase 4 lists "expiry, click limits, password, preview page, path passthrough, query modes, 301/302/307/308". The section 17 test for 308 must pass in Phase 1. | A. Phase 1 does: lookup, deleted check, UTM merge, `query_mode` (`pass` and `drop`), all four status codes on the server, `Cache-Control`. The admin offers 301 and 302. Phase 4 adds expiry, click limits, password, preview, path passthrough, and the 307 and 308 choices in the admin. B. Phase 1 does all of section 8 except click recording and `max_clicks`. | A. Also confirm: `query_mode` values are `pass` and `drop`, and the default is `pass`. | Task 6 |
| Q8 | **`external_key` and OpenAPI in Phase 1.** Idempotent `external_key` is in the Phase 3 list ("EmDash contract"), but it is part of `POST /links` in section 11 and has a section 17 test. `GET /openapi.json` has no phase. | A. Both in Phase 1. The same key returns the existing link with `200` and changes nothing. A new key returns `201`. A key of a deleted link returns `409`. B. Both in Phase 3. | A | Task 5 |
| Q9 | **YOURLS-compatible API.** (1) Auth: YOURLS has a plain `signature=<token>` and a time-limited form, `signature=md5(timestamp + token)` with `timestamp`. The time-limited form needs the token in clear text on the server. We store only a hash. (2) YOURLS returns `fail` and `error:url` with the existing short link when the URL exists. CLCK allows many links for one destination. (3) YOURLS responses have an `ip` key. (4) YOURLS fetches the page title when none is given. (5) `format=jsonp`. (6) Scopes. | (1) A. Plain signature only. B. Also the time-limited form, with tokens stored encrypted. (2) A. Same as YOURLS: when a link with no UTM values and the same destination exists on the domain, return it with `error:url` and status 400. B. Always make a new link. (3) A. Leave the key out. B. Send an empty string. (4) A. No fetch in Phase 1, title is empty. (5) A. Not supported. (6) `shorturl` needs `links:write`, `expand` needs `links:read`. | (1) A, (2) A, (3) A, (4) A, (5) A, (6) as written. Say in `docs/setup.md` which parts differ from YOURLS. | Task 11 |
| Q10 | **Invites, `user_domains`, and roles.** Section 10 has invites. The Phase 1 list says "Setup, sign-in, passkeys, TOTP, recovery codes, sessions" and its table list has no `user_domains` and no invites table. No phase lists invites. Also, `users.role` and `user_domains.role` both exist, and the spec does not say which one wins. | A. Phase 1 has one user, the owner. No invites and no `user_domains` yet. Name the phase for invites (Phase 2 is a good place, before `clck.io` moves). B. Invites in Phase 1: adds an `invites` table, `user_domains`, an invite screen, and role checks on every screen. For roles: the owner sees every domain. For other users, `user_domains.role` is the role on that domain and `users.role` is the default for new domains. | A. The admin API checks `users.role` from the start, so option B later needs no rewrite. | Task 3 |
| Q11 | **Schema additions.** (1) `settings` has no `domain_id` in the spec, but `AGENTS.md` requires one. (2) `link_tags` and `destination_history` have no `domain_id`, so a query on them cannot filter by it. (3) The plan adds the table `auth_challenges`, because WebAuthn challenges must be stored on the server and used one time, and no user session exists before sign-in. (4) Added columns: `users.webauthn_user_id`, `passkeys.device_type`, `backed_up`, `aaguid`, `totp.last_used_step`, `recovery_codes.id`, `api_tokens.created_at`. | (1) A. `settings (domain_id, key, value)` with `0` for the whole install. B. Keep the spec and change `AGENTS.md`. (2) A. Add `domain_id` to both. B. Join through `links` in every query. (3) A. The new table. B. A signed cookie with the challenge (can be used again until it expires). (4) Approve or remove. | A for each, and approve the columns. Then update the table in spec section 6. | Task 3 |
| Q12 | **"Trust this browser".** The spec stores `trusted_until` on the session row. A session ends at sign-out or after 30 days, the same time as the trust. So the value can never skip a second factor. | A. A second cookie, `__Host-clck_trust`, for 30 days. Its hash is kept in a row that stays after sign-out. This needs a `trusted_browsers` table (user, hash, expiry, user-agent summary) in place of `sessions.trusted_until`. The account screen lists and removes them. B. Keep the session row after sign-out (set `expires_at` to now) and use `trusted_until` on it. No new table, but one row then has two meanings. C. Leave "Trust this browser" out. | A | Task 9 |
| Q13 | **`@simplewebauthn/browser`.** The spec names it. Your web rules say: native WebAuthn calls only on the client, with `parseCreationOptionsFromJSON()`, `parseRequestOptionsFromJSON()`, and `toJSON()` (Chrome 129, Firefox 119, Safari 18.4), no wrapper packages. | A. Native calls, no client package. Change spec section 3. B. Use the package as the spec says. | A. The server package stays. | Task 13 |
| Q14 | **Slug rules.** The spec does not give the allowed characters, the length, or how a slug is made when none is given. | Characters: A. `A-Z a-z 0-9 - _ .`, 1 to 100 characters, not `.` or `..`, no `~` at the end (the preview suffix), no `/`. Random slug: B. 6 characters from lowercase letters and digits without look-alikes (`0 o 1 l i`), with a new try when taken. C. A counter in base 36, like YOURLS. | A and B. YOURLS keywords fit in A, which the importer needs. | Task 5 |
| Q15 | **Hostnames in local dev.** `build.md` asks for `localhost` hostnames for the multi-domain checks. With `routes` in the config, `wrangler dev` rewrites every request to the first route host. The RP ID and the `Origin` check also need `localhost` in dev. | A. In `.dev.vars`, set `PRIMARY_DOMAIN=localhost`. When `PRIMARY_DOMAIN` is `localhost` or ends in `.localhost`, the Worker reads the host from `MF-Original-Hostname`, accepts `http`, and accepts the dev port. This mode cannot be on in production, because a real primary domain is never `localhost`. B. A second config file for dev without `routes` (two files to keep the same). C. Check multi-domain behavior only in the automated tests. | A, with a test that the header is ignored for any other `PRIMARY_DOMAIN`. **Changed in Task 1:** Wrangler 4.170 does not keep the real host in `MF-Original-Hostname`. `wrangler dev --infer-origin-from-routes=false` keeps the real URL, `Host`, and `Origin`, so `npm run dev` uses that flag and the Worker reads no special header. Local mode (http and any port) is on only when `PRIMARY_DOMAIN` is `localhost` or ends in `.localhost`. | Task 4 |
| Q16 | **`/_health` and unknown hosts.** The spec says an unknown host returns `404`, and then lists `/_health` as the first check. The skill calls `/_health` right after the first deploy, before a domain row exists. | A. `/_health` answers `200` on every host, before the host lookup, with no database read. B. `404` on unknown hosts. | A | No |
| Q17 | **`/robots.txt` and `/favicon.ico`.** They are reserved, but the spec does not say what they return. | `robots.txt`: A. Allow all, but disallow `/admin`, `/login`, `/api`, and `/yourls-api.php`. B. Disallow all. `favicon.ico`: C. `404`. D. A small CLCK icon. | A and C | No |
| Q18 | **Reserved paths in another case.** `/Admin` is reserved as a slug. The spec does not say what a request for `/Admin` returns. | A. `302` to the lowercase path. B. Not-found behavior. | A | No |
| Q19 | **Defaults for a new domain.** The spec gives no default for `case_sensitive` and `default_status`. | Slugs: A. Not case-sensitive (fewer look-alike links). B. Case-sensitive (first option in the mockup). Status: C. 301 (first in the mockup, same as YOURLS, and safe for counting because of the 90-second cache header). D. 302. Also: may `case_sensitive` change when the domain has links? | A and C. Allow the change of `case_sensitive` only while the domain has no links. | No |
| Q20 | **Root mode `bio` in Phase 1.** Link-in-bio pages are Phase 4. | A. Not offered in the admin until Phase 4. The server treats `bio` as not found. B. Offered, with an empty page. | A | No |
| Q21 | **"Similar slugs" on the 404 page.** The spec does not define "similar". The list also shows real slugs to anyone who tries a wrong one. | A. Up to 5 slugs that start with the first 3 characters of the request, by an index range read. B. No list for requests shorter than 3 characters. C. A setting to turn the list off (a third `not_found_mode`). | A and B now. Consider C if any links are private. **Changed after review:** A let anyone list slugs by prefix. The page now reads up to 50 slugs with the same first 3 characters and shows only those at most 2 edits (Levenshtein, in lowercase) from the request, best match first, at most 5. | No |
| Q22 | **`AGENTS.md`.** Its reserved-path list does not have `/robots.txt` and `/favicon.ico`. `AGENTS.md` holds rules, so the build should not change it without approval. | A. Add the two paths in Task 4. B. You change it. | A | No |
| Q23 | **User verification for passkeys.** The spec does not say. A passkey is enough by itself. | A. `required`. A security key without a PIN is refused. B. `preferred`. | A | No |
| Q24 | **Token format.** The mockup shows `sk_shrt_…`. | A. `clck_` plus 40 random characters. The first 10 characters are stored as the prefix. B. `sk_shrt_`. | A | No |
| Q25 | **Code input.** The mockup has six boxes. Your web rules say one input with `autocomplete="one-time-code"`, never six boxes. | A. One input. B. Six boxes. | A | No |
| Q26 | **Parts of the mockups from later phases.** | Navigation: A. Show only the Phase 1 screens. B. Show all items, with later ones not active. Quick shorten: C. Not in Phase 1 (the spec list has "new link" only). D. A short form with URL and slug. | A and C | No |
| Q27 | **`docs/setup.md` step 9.4** ("the click shows in the report") is not true until Phase 2. | A. Remove the step now and add it again in Phase 2. B. Keep it with "(from Phase 2)". | A | No |
| Q28 | **Sensitive account changes.** The spec does not ask for a new sign-in before a user adds or removes a passkey, sets a password, removes TOTP, or makes new recovery codes. | A. Allow them only in a session that is less than 15 minutes old. Else ask the user to sign in again. B. No extra check. | A | No |
| Q29 | **Deleted slugs.** The unique index covers deleted links, so a deleted slug cannot be used again. | A. Keep it this way. The slug check says "Taken by a deleted link". An old short link then never points to a new place by accident. B. Free the slug at delete (a partial index). | A | No |
| Q30 | **Root 301 and the cache header.** Section 8 adds `Cache-Control: private, max-age=90` to link redirects with 301 and 308. Section 7 does not say this for the root redirect, and the troubleshooting table tells users that browsers keep the root 301. | A. No header on the root redirect (as written). B. The same header. | A | No |
| Q31 | **Dark mode.** The design tokens are light only. | A. Light only in Phase 1. The CSS uses custom properties, so a dark set can be added later. B. Make a dark set now. | A | No |
| Q32 | **Delete a domain.** The spec does not say. | A. Not in Phase 1. B. Allowed when the domain has no links. | A | No |
| Q33 | **CORS on `/api/v1`.** | A. No CORS headers. The API is for servers and extensions. B. Allow any origin (auth is by bearer token). | A | No |
| Q34 | **Required secrets in the config.** Wrangler has `secrets.required`. With it, a deploy fails when `SESSION_SECRET` or `ENCRYPTION_KEY` is missing. Its effect on the Deploy button was not checked. | A. Not now. B. Add it after the button test (Q5). | A | No |
| Q35 | **Branch ruleset.** A ruleset on `main` that requires the `CI passed` check is a repository setting. | You add it after Task 2 is merged, or not. | Add it, with only `CI passed` as the required check. | No |

### Not verified

- What the Deploy button does with `routes` and with the all-zero `database_id` (Q5). The docs do not say.
- If `wrangler d1 migrations apply` works with a binding that has no `database_id` yet. The plan does not depend on it.
- The CPU time of one `@simplewebauthn/server` verification and one PBKDF2 run on Cloudflare's servers. Only local numbers exist. Measuring needs a deploy.
- Passkeys and `Secure` cookies on `http://localhost` in Safari (R6).
- That TypeScript 7, Vite 8, Vitest 5, Preact 11, and the Cloudflare test plugin work together (R7). Nothing was installed for this plan.
- The exact option names of `cloudflareTest()` for a different assets folder in tests. Task 1 reads the package types.
- That a request for a missing file under `/admin/assets/` reaches the Worker. The Worker returns `404` for that path in any case.
- The YOURLS error response for an unknown action. Task 11 reads the YOURLS source.

## Added after Phase 1 review: Cloudflare token

The owner asked for Cloudflare API tokens that set up and manage everything. It is optional: without a token, the manual steps in `docs/setup.md` still work. The owner also asked for the most secure option at each choice, so the work is split between two tokens.

What was built:

- `src/cloudflare/`: one small client for the Cloudflare API with an injectable `fetch`, a timeout on every call, no retries, and errors that name the missing token permission.
- Admin API under `/admin/api/cloudflare` (owner only, Origin check): status and missing permissions, the Worker read-only (secret names, variables, deployment, versions), zone list, the four-step domain check, edge security baseline, security level, Browser Integrity Check, cache rules, custom (WAF) rules, the sign-in rate-limiting rule, and purge by hostname. Every change needs a session younger than 15 minutes, a confirm in the UI, and a read-only check that every permission of the admin token is on the allow-list. Destructive changes need the name typed, checked on the server. Only rules whose description starts with `CLCK:` can change.
- `DELETE /admin/api/domains/:id`: removes a domain without links (not the primary domain) after the hostname is typed.
- `auth_events.target` (migration `0002`): the name of what a Cloudflare change or a domain removal changed. Never a value or a token.
- Admin UI: a **Cloudflare** screen, and "Add a custom domain" with the four checks on **Domains and API**.
- `npm run setup` (`scripts/setup.mjs`): install with the setup token. `npm run cf` (`scripts/cf.mjs`): secrets, variables, versions, rollback, and custom domains. `scripts/sync-routes.mjs` in `npm run deploy`: adds attached custom domains to `routes` before `wrangler deploy`, which would detach them.
- Secret `CF_DOMAINS_API_TOKEN` renamed to `CF_API_TOKEN`. New vars `WORKER_NAME` and `CF_ACCOUNT_ID`.

Decisions:

- The Worker never writes its own secrets, variables, code, versions, DNS records, or custom domains. To do that, its token would need Workers Scripts Edit, and then a stolen admin session could take over the app. Those changes happen on the command line with the setup token, which is never stored.
- The admin attaches no domains. The Workers custom domains API needs Workers Scripts Edit. A route plus a proxied DNS record would need DNS Edit and Workers Routes Edit in the Worker's token, and routes do not get their own certificate for deeper subdomains. So the admin checks the domain and shows `npm run cf -- domains add <host>`.
- The admin token has DNS Read, not DNS Edit. Deleting records that block a custom domain happens in `npm run cf -- domains add`, after a question.
- Variables change in `wrangler.jsonc` (`npm run cf -- vars set`), then deploy. A deploy writes the vars from the file, so the file is the source of truth and a later deploy does not undo the change. Secrets are not in the file and stay on deploy (wrangler sends `keep_bindings` for secrets).
- Bot Fight Mode is not in the admin. Its API (`PUT /zones/{zone_id}/bot_management`) replaces the whole bot configuration, and the mode can block API clients such as EmDash and YOURLS tools.
