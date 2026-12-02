# CLCK build plan: Phase 6

This file is the output of "Task 1: Plan" in `docs/prompts/build.md`, done for Phase 6. Phase 6 is not in `docs/spec.md` yet. The owner added it on 2026-12-02 to match Bitly's app approval. It has two parts: an OAuth server (a third-party app sends the user to a CLCK approval screen and gets a token for one domain and chosen scopes), and a hosted MCP endpoint on the Worker that this OAuth server protects. The owner also said: add nothing else that is not in the spec. So there is no CORS and there are no per-click events.

Status: approved by the owner's standing instruction (2026-12-02: "keep working through all phases, following your own recommendations", and "OAuth plus the hosted MCP endpoint as Phase 6"). Every recommendation and every "Lead's choice" is approved. Written on 2026-12-02, revised the same day after an independent review (22 findings), and committed when the branch was cut from `phase-5`.

How to read this file:

- Sections 1 to 5 are the plan. Section 6 has the measurements, the facts that were checked, the risks, and the open questions.
- Questions start at Q151, after Q130 to Q150 of `docs/plan-phase-5.md`. Risks start at R104, after R80 to R103.
- Where the spec is silent, the plan does not decide. It marks the place with a question number, for example (Q151), and uses the recommended option so that the plan is complete. If you pick a different option, the marked parts change.
- The branch is `phase-6`. It starts at the tip of `phase-5` when Phase 5 is done. Phase 6 edits no released migration.
- **Migration numbers.** Phase 4 added `0016_password_caps.sql` and `0017_bio_url_checks.sql`, and the Phase 5 file is `0018_import_kind.sql`. So the Phase 6 files are `0019_reserved_check.sql` and `0020_oauth.sql`. The lead set these numbers when the branch was cut from `phase-5` at `14ba56f` on 2026-12-02.
- The plan was written against the `phase-5` worktree at commit `4c9dedd` ("Task 7: The import command") and read again at `45024c6` ("Task 9: The report view of a domain"). Phase 5 Tasks 10 and 11 (the MCP script) are being built now. They put a core with no Node.js API in `shared/` and the Node.js parts in `scripts/mcp.mjs`. Task 1 of Phase 6 reads the merged code and the Phase 5 report first.
- Package versions, service docs, and local measurements are from 2026-12-02. Check them again when the build starts.
- Words used in this plan:
  - **App**: an OAuth client. A row in `oauth_clients`.
  - **Registered app**: an app that the owner made in the admin. Its client ID starts with `clck_app_`.
  - **Document app**: an app whose client ID is the `https` URL of its Client ID Metadata Document, which the owner allowed by typing that URL (Q154).
  - **Public app**: an app with no secret: a registered app without one, and every document app. Anyone can start a request in its name.
  - **Grant**: one approval of one app by one user for one domain and one resource. A row in `oauth_grants`. It holds the code, the access token, and the refresh token of that approval, as hashes. It is the "token family".
  - **Resource**: what a token is for. Each domain has two: `https://<domain>/api/mcp` (stored as `mcp`) and `https://<domain>/api/v1` (stored as `api`).
  - **Issuer**: `https://<PRIMARY_DOMAIN>`, the one authorization server of the install.
  - **API token**: the `clck_` token of Phase 1, which the owner makes and pastes. It does not change.
  - **The Phase 5 MCP core in `shared/`**: the tool list, the protocol code, and the safety code of the MCP script, with no Node.js API. Its exact file name is known when Phase 5 commits it. Task 1 confirms it.
  - **Unit**: what the call limit counts. One call is 1 unit, and 1 more for each 1,000 rows that its D1 statements read after the first 1,000 (Q167).
  - **Modern form** and **legacy form**: the two forms of MCP, as in Phase 5. Modern is revision 2026-07-28 (no `initialize`). Legacy starts with `initialize`.

## 1. Layout changes

New files are marked (new). All other files in the list change.

```
migrations/
  0019_reserved_check.sql         (new) Stops the deploy when a live link has the slug `.well-known` (Q152)
  0020_oauth.sql                  (new) `oauth_clients`, `oauth_grants`, `oauth_usage`, `write_usage.oauth_units`, `links.app_hold`

shared/
  reserved.ts                     `.well-known` in both lists
  (the Phase 5 MCP core)          Small changes only, if Task 9 finds that the endpoint needs them. No second copy.
  oauth.ts                        (new) Scope names and labels, the scopes of each role, the redirect URI rules, the client ID forms. Used by the Worker and the admin.
  domain-tables.ts                `oauth_grants`, `oauth_usage`

src/
  app.ts                          The step for `/.well-known/*`. `/api/oauth/*` and `/api/mcp` inside step 4.
  oauth/                          (new)
    tokens.ts                     Makes and hashes codes, access tokens, refresh tokens, client IDs, and client secrets
    pkce.ts                       S256 only
    request.ts                    Checks an authorization request. One function for the read, the approve, and the deny.
    clients.ts                    Client lookup, client authentication at the token endpoint, the checks of a metadata document
    grants.ts                     Approve, exchange, refresh with reuse detection, revoke, and the limited delete steps
    bearer.ts                     Checks an OAuth access token on a resource, and the call limit, in one batch
    metadata.ts                   The two metadata documents
    settings.ts                   The switches `oauth`, `mcp`, `mcp_create`, `mcp_update`
    errors.ts                     OAuth error answers (RFC 6749 section 5.2) and `WWW-Authenticate` values
  mcp/                            (new)
    http.ts                       The Streamable HTTP endpoint: one POST, one JSON answer, no session, no stream
    tools.ts                      Runs each tool with the link and report services
  routes/
    well-known.ts                 (new) `/.well-known/*`
    oauth.ts                      (new) `POST /api/oauth/token` and `POST /api/oauth/revoke`, on `PRIMARY_DOMAIN`
    api-v1/index.ts               `requireScope` takes an OAuth access token too. `WWW-Authenticate` with `resource_metadata`.
    api-v1/stats.ts               The two stats answers as functions that the MCP tools call too
    admin-api/oauth.ts            (new) The consent routes, "Connected apps", the app registry, the switches
    admin-api/app.ts              Adds the routes
    admin-api/users.ts            A removed role and a removed user end their grants first, in counted steps
    admin-api/manage.ts           A removed domain ends its grants first, in counted steps. A save of a link by a person clears `app_hold`.
    admin-api/cloudflare.ts       The warning for a `CLCK:` rule that matches an OAuth or MCP path (Q184)
    yourls.ts                     Refuses an OAuth token with the YOURLS sign-in error (Q165)
  auth/api-tokens.ts              `checkToken` stays for `clck_` tokens. A token that starts with `clck_at_` never reaches it.
  auth/events.ts                  The new event types (section 2)
  db/oauth-clients.ts  oauth-grants.ts  oauth-usage.ts   (new)
  db/domains.ts                   `deleteDomainStatements` deletes the usage rows of the domain, and refuses while a grant is left
  db/links.ts                     `app_hold`: set by a write of an app, cleared by a save of a person, and read by the health pick
  db/write-usage.ts               `oauth_units`
  db/types.ts                     `OAuthClientRow`, `OAuthGrantRow`, `OAuthUsageRow`
  links/service.ts                `Actor` gets `app: true` for a write with an OAuth token
  outbound/fetch.ts               The kind `client_document`
  cron/housekeeping.ts            Deletes grants that ended, for each domain, in limited steps, in the budget

admin/src/
  app.tsx                         Routes `/admin/oauth/authorize` (outside the sidebar frame) and `/admin/apps`
  screens/Authorize.tsx           (new) The approval screen
  screens/Apps.tsx                (new) "Connected apps" for every user. For the owner: all grants, the app registry, the switches.
  screens/apps/                   (new) RegisterApp.tsx, DocumentApp.tsx, AppRow.tsx, Switches.tsx
  screens/Login.tsx               `safeNext` allows the one path `/admin/oauth/authorize` with its query, and shows an error for a request that is too long
  screens/Cloudflare.tsx          The warning of Q184
  components/sidebar.tsx          The item "Apps"

scripts/
  mcp.mjs                         No planned change. It already imports the Phase 5 MCP core.

test/
  node/    oauth-rules.test.ts  mcp-parity.test.ts                                        (new)
           db-scope.test.ts  docs.test.ts  ip-headers.test.ts  outbound-source.test.ts  mcp-source.test.ts
  worker/  well-known.test.ts  oauth-registry.test.ts  oauth-authorize.test.ts
           oauth-token.test.ts  oauth-bearer.test.ts  oauth-roles.test.ts  oauth-limits.test.ts
           mcp-http.test.ts  mcp-tools.test.ts  oauth-client-flow.test.ts                 (new)
           routing.test.ts  migrations.test.ts  schema.test.ts  api-v1.test.ts  yourls.test.ts
           roles.test.ts  cron.test.ts  read-budget.test.ts  budget.test.ts  link-health.test.ts  cloudflare.test.ts
admin/test/  authorize.test.tsx  apps.test.tsx                                            (new)
             sign-in.test.tsx  sidebar.test.tsx  cloudflare.test.tsx

package.json                      One new dev package, for tests only: `oauth4webapi` (Q173)
docs/setup.md  README.md  AGENTS.md  .claude/skills/deploy-to-cloudflare/SKILL.md  docs/spec.md
wrangler.jsonc                    No change: no new var, no new secret, no new binding, no new trigger
```

Rules for the layout (added to the rules of the earlier phases):

- No new binding. Everything is in the one Worker and the one D1 database. No KV, no Durable Object, no Queue, no R2.
- No OAuth package and no MCP package at run time. The OAuth server and the MCP endpoint are written by hand. Outside clients are dev packages, used by test files only (a test reads the imports).
- The OAuth server and the hosted MCP endpoint are off after an update. Nothing new answers until the owner turns `oauth` on (Q153). With it off, every new path answers `404`.
- No code, access token, refresh token, or client secret is stored as it is. D1 has only SHA-256 hashes. None is in a log, an error, an audit row, or an answer, except the one answer that gives it out.
- A request without a session writes a row only in these cases: a token request with a valid code or a valid refresh token; a token request with a code or a refresh token that was valid before, which ends its grant (this is intended: it is how a stolen code or token is stopped); a revoke request with a valid token; and a call with a valid access token that every check allows. Everything else writes nothing: an unknown code, an unknown token, an unknown app, a valid code with a wrong or missing verifier (Q183), and a call that any check refuses.
- No request to another host runs inside an OAuth request or an MCP request. The only new request to another host is the read of a metadata document, and only the owner starts it, with a fresh session, through `sendOutbound()`.
- A link that an app made or whose destination an app changed is not health-checked until a person saves it in the admin (Q182). So a model cannot make the Worker send a request to a host of its choice.
- A statement on `oauth_grants` or `oauth_usage` has `domain_id`. There are three exceptions, each with the comment `-- no-domain-filter:` and its reason, as for `api_tokens`:
  1. The grant by the hash of its code (the token endpoint is on the primary domain and gets no domain).
  2. The grant by the hash of its refresh handle (the same reason).
  3. The grant by the hash of its access handle on the REST API (spec section 17 wants `403` for a token of another domain, so the row must be found first; the code then compares the domain with the host).
  Every list, count, cap, delete, and cleanup names one domain. A job for the whole install loops over the domains.
- No CORS header anywhere (plan Q33). A browser page of another origin can use none of the new paths.
- No IP address is read, stored, or logged by the new code. The new tables have no column for one. Limits use the user and the domain, never an address.
- The Phase 5 MCP core in `shared/` is the only place with the tool list, the tool schemas, the argument checker, and the escape. A test fails when `src/mcp/` has a second copy.
- The hosted endpoint has no tool that deletes a link, and its update tool changes only `title`, `note`, and `tags`, as the script (Q144). A test fails when `src/mcp/` calls `removeLink`, or passes another key to `changeLink`.
- Every delete of more than one grant counts its rows in `write_usage.api_rows` behind the budget gate, and has a limit (section 3, "Deletes of many grants").

## 2. D1 schema for Phase 6

Two new migration files. No table is rebuilt.

Checked first:

- The numbers: see "Migration numbers" above. The lead checks them when the branch is cut.
- `auth_challenges.kind` has a `CHECK` list (`0001`). A code cannot be a challenge row without a rebuild. So the code of a grant is in the grant row.
- `auth_events.type` has no `CHECK` list. It takes the new types.
- `settings` takes new keys with no change. `deleteDomainStatements()` already deletes the settings of a domain.
- `links.source` has a `CHECK` list. A link that an app makes has the source `api`, as today (Q175).
- `ALTER TABLE … ADD COLUMN` with a constant default writes no row of the table (measured in Phase 4).
- A slug can have a dot (`shared/slug.ts`: `[A-Za-z0-9._-]`). So `.well-known` can be a link today. `mcp` and `oauth` can be links too, which is why the plan does not reserve them (Q151).
- A slug of a link cannot change (`src/links/service.ts`: "Delete the link and make a new one").
- SQLite's error for a `CHECK` without a name is the expression (`CHECK constraint failed: 0`), not the table. With a named constraint it is the name. Checked with `sqlite3` 3.54.

### `migrations/0019_reserved_check.sql`

```sql
-- CLCK Phase 6: `/.well-known` becomes a reserved path (Q151, Q152).
-- This file stops the migration, and so `npm run deploy` before the new Worker is sent,
-- when a link that is not deleted has that slug in any case. The name of the constraint is
-- the error text. See docs/setup.md, "Update".
DROP TABLE IF EXISTS phase6_reserved_check;
CREATE TABLE phase6_reserved_check (
  slug TEXT CONSTRAINT a_link_uses_the_reserved_path_well_known_see_docs_setup_md CHECK (0)
) STRICT;
INSERT INTO phase6_reserved_check (slug)
  SELECT slug FROM links WHERE lower(slug) = '.well-known' AND deleted_at IS NULL LIMIT 1;
DROP TABLE phase6_reserved_check;
```

What the owner sees when it stops: Wrangler prints the error of D1, which has `CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md`. Wrangler adds its own lines around it, and their text is not checked (section 6). `docs/setup.md` quotes the constraint name, so a search for it finds the section.

### `migrations/0020_oauth.sql`

```sql
-- CLCK Phase 6: apps (OAuth clients), grants, and the call limit.

-- An app. It belongs to the install, not to a domain: the authorization server is one for
-- the install. A grant is for one domain.
-- No CHECK lists: the code checks the values, so a list can grow without a table rebuild.
CREATE TABLE oauth_clients (
  id                INTEGER PRIMARY KEY,
  client_id         TEXT    NOT NULL UNIQUE,   -- `clck_app_` + 22 characters, or the https URL of a metadata document
  kind              TEXT    NOT NULL,          -- 'registered' or 'document'
  name              TEXT    NOT NULL,          -- shown on the approval screen
  redirect_uris     TEXT    NOT NULL,          -- JSON array of exact strings, at most 10
  secret_hash       TEXT,                      -- SHA-256 of the client secret. NULL: a public app.
  members           INTEGER NOT NULL DEFAULT 0,-- 1: users who are not the owner may approve and use it (Q161)
  document_hash     TEXT,                      -- SHA-256 of the document as the owner allowed it
  document_read_at  INTEGER,
  disabled_at       INTEGER,
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_used_at      INTEGER                    -- written at most one time an hour
) STRICT;

-- A grant: one approval of one app by one user for one domain and one resource.
-- It holds the code, the access token, and the refresh token of the approval, as hashes.
-- A token is `<prefix><handle><secret>`. The handle finds the row and never changes. The
-- hash of the whole token is compared. So a refresh changes no indexed column.
CREATE TABLE oauth_grants (
  id                      INTEGER PRIMARY KEY,
  domain_id               INTEGER NOT NULL REFERENCES domains (id),
  user_id                 INTEGER NOT NULL REFERENCES users (id),
  client_id               INTEGER NOT NULL REFERENCES oauth_clients (id),
  resource                TEXT    NOT NULL,    -- 'mcp' or 'api'
  scopes                  TEXT    NOT NULL,    -- space-separated, as approved
  redirect_uri            TEXT    NOT NULL,    -- as approved
  code_hash               TEXT,                -- cleared by the first refresh
  code_challenge          TEXT,
  code_expires_at         INTEGER,
  code_used_at            INTEGER,
  access_handle_hash      TEXT,
  access_hash             TEXT,
  access_expires_at       INTEGER,
  prev_access_hash        TEXT,                -- the access token before the last refresh (Q177)
  prev_access_expires_at  INTEGER,
  refresh_handle_hash     TEXT,
  refresh_hash            TEXT,
  refresh_expires_at      INTEGER,             -- 30 days after the last refresh
  refresh_day             INTEGER NOT NULL DEFAULT 0,   -- the UTC day of `day_refreshes`
  day_refreshes           INTEGER NOT NULL DEFAULT 0,
  created_at              INTEGER NOT NULL,
  expires_at              INTEGER NOT NULL,    -- created_at + 90 days. Then the user approves again.
  last_used_at            INTEGER              -- written at most one time an hour
) STRICT;
CREATE UNIQUE INDEX oauth_grants_code    ON oauth_grants (code_hash)           WHERE code_hash IS NOT NULL;
CREATE UNIQUE INDEX oauth_grants_access  ON oauth_grants (access_handle_hash)  WHERE access_handle_hash IS NOT NULL;
CREATE UNIQUE INDEX oauth_grants_refresh ON oauth_grants (refresh_handle_hash) WHERE refresh_handle_hash IS NOT NULL;
CREATE INDEX oauth_grants_domain_user   ON oauth_grants (domain_id, user_id);
CREATE INDEX oauth_grants_client_domain ON oauth_grants (client_id, domain_id);  -- Task 2: the app first (build notes)
CREATE INDEX oauth_grants_user          ON oauth_grants (user_id);               -- Task 2: added (build notes)

-- The call limit of one user on one domain and one resource (Q167). Every grant of that
-- user on that domain and resource shares the row. Made with the first approval.
CREATE TABLE oauth_usage (
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  resource      TEXT    NOT NULL,              -- 'mcp' or 'api'
  minute_start  INTEGER NOT NULL DEFAULT 0,
  minute_calls  INTEGER NOT NULL DEFAULT 0,
  usage_day     INTEGER NOT NULL DEFAULT 0,
  day_units     INTEGER NOT NULL DEFAULT 0,
  call_mark     TEXT,                          -- a random value of the last allowed call
  PRIMARY KEY (domain_id, user_id, resource)
) STRICT, WITHOUT ROWID;

-- The units of every app call of the install on one UTC day.
ALTER TABLE write_usage ADD COLUMN oauth_units INTEGER NOT NULL DEFAULT 0;

-- 1: an app made this link or changed its destination, and no person saved it since.
-- The checks run sends no request to its destination (Q182). No index.
ALTER TABLE links ADD COLUMN app_hold INTEGER;
```

### Notes

- `DOMAIN_TABLES` gets `oauth_grants` and `oauth_usage`. `oauth_clients` is like `users`: a table of the install.
- `oauth_grants` has no `ON DELETE CASCADE`. A user, a domain, and an app are removed only after their grants are gone, in counted steps (section 3). So no delete writes a number of rows that nobody counted. `oauth_usage` cascades from `users`: at most two small rows for each domain of the user.
- `settings` gets four keys. Each is there with the value `on`, or it is not there. `oauth` with `domain_id` 0. `mcp`, `mcp_create`, and `mcp_update` with the ID of a domain (Q153).
- A revoked grant is deleted. Its audit row stays. A deleted row cannot be used again, and no "revoked" state can be forgotten in a check.
- Caps that the code checks (Q176), each with `domain_id` in its statement: 50 apps, 10 redirect URIs for an app, 2,000 characters for a redirect URI, 5 live grants for one user, app, domain, and resource (the oldest ends when a sixth is approved), and 20 grants for one user on one domain (then an approval is refused with "Revoke an app first").
- `auth_events` gets these types. The target is the name of the app, or the name of the app and the hostname ("Claude on clck.io"). Never a token, a hash, a secret, a code, or a full redirect URI.
  - `oauth_turned_on`, `oauth_turned_off`, `mcp_turned_on`, `mcp_turned_off`, `mcp_create_turned_on`, `mcp_create_turned_off`, `mcp_update_turned_on`, `mcp_update_turned_off`
  - `oauth_app_registered`, `oauth_app_changed`, `oauth_app_secret_made`, `oauth_app_allowed` (a document app), `oauth_app_document_read`, `oauth_app_disabled`, `oauth_app_enabled`, `oauth_app_removed`
  - `oauth_grant_approved`, `oauth_grant_replaced` (the oldest grant that a sixth approval ended), `oauth_grant_revoked` (by the user or the owner; `user_id` is the person who revoked), `oauth_grant_revoked_by_app` (the revoke endpoint), `oauth_grants_ended` (a counted step that ended grants of a removed user, role, domain, redirect address, or app; one row for a step), and `oauth_refresh_reused` and `oauth_code_reused`, written by the app when it ends a grant, with the user of the grant. A valid code with a wrong verifier ends nothing and writes no row (Q183, changed during the build: there is no `oauth_code_failed`).
- The migration test applies both files on top of rows of every earlier table and checks that every row is still there, that `app_hold` is NULL and `oauth_units` is 0 on old rows, and that `PRAGMA foreign_key_check` returns no row. A second test applies the check file on a database with a live link `.Well-Known`: the migration fails, the error has the constraint name, and no table of the file is left after a second run. A third: a deleted link with that slug does not stop it.
- The schema test of section 17 reads both files: no column with `ip` in its name.

## 3. Route changes

Only new and changed routes, in the order of spec section 5.

### What each host serves

| Path | `PRIMARY_DOMAIN` | Another domain of the install | Unknown host |
|---|---|---|---|
| `/.well-known/oauth-authorization-server` | The metadata of the authorization server | `404` | `404` |
| `/.well-known/oauth-protected-resource/api/mcp` | The metadata of this domain's MCP resource, when `oauth` and this domain's `mcp` are on | The same, for that domain | `404` |
| `/.well-known/oauth-protected-resource/api/v1` | The metadata of this domain's REST resource, when `oauth` is on | The same, for that domain | `404` |
| Every other `/.well-known/*` path, `/.well-known/openid-configuration` and the root `/.well-known/oauth-protected-resource` too | `404` | `404` | `404` |
| `/admin/oauth/authorize` | The approval screen (the admin shell) | `302` to the primary domain, as every `/admin/*` path | `404` |
| `/admin/api/oauth/*` | The admin API routes below | `302`, as today | `404` |
| `/api/oauth/token`, `/api/oauth/revoke` | The token and revoke endpoints | `404` | `404` |
| `/api/mcp` | The MCP endpoint of this domain | The MCP endpoint of that domain | `404` |
| `/api/v1/*` | As today, and OAuth access tokens for this domain's REST resource | The same | `404` |

The primary domain is a domain like the others: it has its own links, its own REST resource, and its own MCP resource.

### Step 2b (new): `/.well-known/*`

After the admin files and before step 3. `GET` and `HEAD` only, else `405`. An unknown host gets the plain `404`. One D1 call: the domain of the host and the switches.

- Every answer is JSON with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. No cookie is read or set.
- A `404` here is the plain `404`, never the not-found behavior of the domain: a `302` to the root would be a wrong answer to a client that looks for metadata.
- `/.Well-Known/...` gets the `302` to the lowercase path, as every reserved path in another case.

Authorization server metadata (RFC 8414), on the primary domain, when `oauth` is on:

```json
{
  "issuer": "https://<PRIMARY_DOMAIN>",
  "authorization_endpoint": "https://<PRIMARY_DOMAIN>/admin/oauth/authorize",
  "token_endpoint": "https://<PRIMARY_DOMAIN>/api/oauth/token",
  "revocation_endpoint": "https://<PRIMARY_DOMAIN>/api/oauth/revoke",
  "response_types_supported": ["code"],
  "response_modes_supported": ["query"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
  "revocation_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
  "scopes_supported": ["links:read", "links:write", "stats:read"],
  "authorization_response_iss_parameter_supported": true,
  "client_id_metadata_document_supported": true
}
```

- There is no `registration_endpoint`: dynamic registration is not built (Q154).
- `client_id_metadata_document_supported` and `none` are there whenever `oauth` is on (Q179). So a client picks its metadata document and never looks for dynamic registration. A document that the owner did not allow is refused on the approval screen with a plain text.
- In local mode (`PRIMARY_DOMAIN` is `localhost`), the URLs have the protocol and the port of the request, as `domainBaseUrl()` does today.

Protected resource metadata (RFC 9728), on each domain:

```json
{
  "resource": "https://<domain>/api/mcp",
  "authorization_servers": ["https://<PRIMARY_DOMAIN>"],
  "scopes_supported": ["links:read", "stats:read"],
  "bearer_methods_supported": ["header"],
  "resource_name": "CLCK links of <domain> (MCP)"
}
```

- `scopes_supported` of the MCP resource has `links:write` only when `mcp_create` or `mcp_update` is on for the domain. The REST resource lists all three.
- One issuer in the list. Claude uses only the first entry.

### Step 3: admin and the admin API (primary domain)

`/admin/oauth/authorize` is a screen of the admin shell. So it gets `ADMIN_CSP` (`frame-ancestors 'none'`, scripts from the same origin only), `X-Frame-Options: DENY`, and `Cross-Origin-Opener-Policy: same-origin` with no new code (Q172, Q181).

All routes below need a session. Every route that changes data has the `Origin` check and the JSON check of the admin API, as today.

| Method and path | Who | Use |
|---|---|---|
| `GET /admin/api/oauth/authorization?<the query of the authorization request>` | Every user | Checks the request and returns what the screen shows. Writes nothing. |
| `POST /admin/api/oauth/authorization/approve` | Every user, fresh session (Q162) | Checks the request again, makes the grant with its code (and the usage row, when it is not there), writes `oauth_grant_approved` in the same batch, and returns `{ "redirect_to" }`. |
| `POST /admin/api/oauth/authorization/deny` | Every user | Checks the request again and returns `{ "redirect_to" }` with `error=access_denied`. Writes nothing. |
| `GET /admin/api/domains/:domainId/oauth/grants?mine=1` | Every member of the domain | The user's own grants on this domain. The Apps screen asks once for each domain that the user can see. |
| `GET /admin/api/domains/:domainId/oauth/grants` | Owner | Every grant of the domain, with the email address of its user. |
| `DELETE /admin/api/domains/:domainId/oauth/grants/:id` | The user of the grant, or the owner | Revokes one grant. No fresh session: a revoke only takes access away. Audit row in the batch. |
| `GET /admin/api/oauth/apps` | Owner | The app registry. Never a secret or its hash. |
| `POST /admin/api/oauth/apps` | Owner, fresh | Registers an app: `name`, `redirect_uris`, `confidential`, `members`. Returns the client ID, and the secret one time. |
| `PATCH /admin/api/oauth/apps/:id` | Owner, fresh | `name`, `redirect_uris`, `members`, `disabled`. See "Deletes of many grants" for a removed redirect URI. |
| `POST /admin/api/oauth/apps/:id/secret` | Owner, fresh | Makes a new secret, shown one time. The old one stops at once. |
| `POST /admin/api/oauth/apps/document/read` | Owner, fresh | The body has a URL that the owner typed. Reads the document and returns its name, its host, the host of each redirect URI, and its hash. Stores nothing. |
| `POST /admin/api/oauth/apps/document` | Owner, fresh, typed host | Allows a document app: the URL, the hash that the owner saw, and `confirm`, the host of the document as the owner typed it. The server compares `confirm` with the host (an empty text never passes), writes `oauth_app_allowed` first, reads the document again, and stores it only when the hash is the same. With the ID of an app, the same route replaces its stored copy ("Read again"). |
| `DELETE /admin/api/oauth/apps/:id` | Owner, fresh, typed name | See "Deletes of many grants". |
| `GET /admin/api/oauth/settings` | Owner | The switches of the install and of each domain. |
| `PUT /admin/api/oauth/settings` | Owner, fresh | Turns one switch on or off, with its audit row in the batch. |

Every route with a body uses a strict schema (`400 unknown_field`). There is no route that allows an app from an authorization request, and no answer of a refused request names a way to allow it (Q154).

### Step 4: `/api/*`

`/api/oauth/token` and `/api/oauth/revoke`, on the primary domain only, when `oauth` is on. `POST` only. The body is `application/x-www-form-urlencoded`, at most 8 KB. The answers are JSON with `Cache-Control: no-store`, in the form of RFC 6749 (`{ "error", "error_description" }`), not in the form of the REST API. No cookie is read. A request with an `Origin` header that is not the origin of the primary domain gets `403` before the body is read (Q171).

`/api/mcp` on each domain, when `oauth` and the domain's `mcp` are on (section "The hosted MCP endpoint").

`/api/v1/*`: `requireScope` takes an OAuth access token whose resource is `api` (section "Tokens everywhere"). A `401` gets `WWW-Authenticate: Bearer realm="clck", resource_metadata="https://<domain>/.well-known/oauth-protected-resource/api/v1"` when `oauth` is on.

### Step 5: `/yourls-api.php`

A value of `signature` that starts with `clck_at_` or `clck_rt_` gets the YOURLS sign-in error (`403`, "Invalid username or password") and no lookup (Q165).

### Reserved paths

One new reserved path: `/.well-known` (Q151). `shared/reserved.ts` gets `.well-known` in `RESERVED_SEGMENTS` and `/.well-known` in `RESERVED_PATHS`. The admin, the REST API, the YOURLS API, and the three importers refuse it as a slug through that one list, in any case. `/oauth` and `/mcp` are not reserved: the OAuth paths are under `/api` and `/admin`, and the MCP path is `/api/mcp`. Both prefixes are reserved since Phase 1, so no link can be in the way.

A link that already has the slug `.well-known` (Q152):

1. The check migration stops `npm run db:migrate:remote`, which `npm run deploy` runs before `wrangler deploy`. So the new Worker is not sent, and the old Worker goes on with every link.
2. `docs/setup.md`, "Update", gives the check to run before the update, and what to do:

   ```sh
   npx wrangler d1 execute clck --remote --command "SELECT d.hostname, l.slug FROM links l JOIN domains d ON d.id = l.domain_id WHERE lower(l.slug) = '.well-known' AND l.deleted_at IS NULL"
   ```

   No row: update. A row: a slug cannot change, so delete that link in the admin, make a new link with another slug if it is still needed, and run `npm run deploy` again. A deleted link keeps the slug taken and does not stop the update.
3. The lead never runs the command with `--remote`. It is an owner step.

### The authorization request

`GET https://<PRIMARY_DOMAIN>/admin/oauth/authorize?response_type=code&client_id=…&redirect_uri=…&scope=…&state=…&resource=…&code_challenge=…&code_challenge_method=S256`

The screen has no session yet: it goes to `/login?next=<this URL>` and comes back. `safeNext()` allows exactly this path with a query of at most 4,096 characters and no control character. The path is fixed, so the sign-in page cannot be used to send a person to another site. A `next` that starts with this path and does not pass (too long, or a control character) never falls back to the links list: the sign-in page shows "The request of the app is too long or not valid. Go back to the app and try again." and signs nobody in.

`checkAuthorizationRequest()` in `src/oauth/request.ts` runs for the read, the approve, and the deny. The approve route trusts nothing of the read. The checks, in order:

| # | Check | When it fails |
|---|---|---|
| 1 | `oauth` is on | The screen says "Apps are turned off on this install". No redirect. |
| 2 | The whole query has at most 4,096 characters, and `state` at most 1,024. | The screen says "The request of the app is too long." No redirect. |
| 3 | `client_id` is an app that is not disabled. A URL that is not an allowed document app is refused. | "This app is not allowed on this install." No redirect, no link, and the same text for every user. |
| 4 | `redirect_uri` is there and is one of the app's redirect URIs, as an exact string. For a loopback URI the port is not compared (Q157). | "The app sent an address that it did not register". No redirect. Never a redirect to an address that did not pass. |
| 5 | Every parameter is there one time at most. `response_type` is `code`. No `response_mode` other than `query`. No `request` and no `request_uri`. | Redirect with `error=invalid_request` or `unsupported_response_type`. |
| 6 | `code_challenge` is 43 characters of base64url, and `code_challenge_method` is `S256`. `plain` is refused. | Redirect with `error=invalid_request`. |
| 7 | `resource` is there and is exactly `https://<hostname>/api/mcp` or `https://<hostname>/api/v1` for a domain of the install (the scheme and the host without case, no slash at the end, no query, no fragment). For `mcp`, the domain's `mcp` switch is on. | Redirect with `error=invalid_target` (Q160). |
| 8 | `scope` has only known scopes. Without `scope`, the request is for `links:read stats:read`. | Redirect with `error=invalid_scope`. |
| 9 | The user has a role on the domain. Else the screen shows "This install has no such domain, or you have no access to it", the same text for both. | The only button goes back to the app with `error=access_denied`. |
| 10 | The user is the owner, or the app has `members` on (Q161). | "Only the owner can approve this app." The button goes back with `error=access_denied`. |
| 11 | The user has fewer than 20 grants on the domain. | "Revoke an app first." The button goes back with `error=access_denied`. |

Every redirect back to the app has `iss=https://<PRIMARY_DOMAIN>` (RFC 9207), on errors too. `state` is returned as it came.

### The approval screen

`admin/src/screens/Authorize.tsx`, one card in the style of `Login.dc.html`. It is outside the sidebar frame, as the invite screen is.

What it says, with real values:

- A heading: "Approve Claude for clck.io?"
- "Signed in as jon@example.com."
- "**Claude** asks to use the links of **clck.io**." For the MCP resource: "through the AI tools endpoint (MCP)". For the REST resource: "through the REST API".
- Where the app comes from: "The owner registered this app." or "The owner allowed this app by its address: chatgpt.com."
- For every public app, a warning (R105): "Anyone can start this request. Approve it only if you started it in this app, in this browser, just now."
- For a loopback redirect URI, a second warning: "This app runs on this computer. Any program on this computer can pretend to be it."
- The scopes, each as a checkbox with a plain text, checked as asked: "Read links and UTM templates" (`links:read`), "Read click numbers" (`stats:read`), "Make, change, and delete links" (`links:write`; for the MCP resource: "Make links, and change titles, notes, and tags"). A scope that the user's role cannot give is shown unchecked and disabled, with "Your role on this domain cannot give this." At least one scope must stay checked.
- "After you approve, your browser goes to **claude.ai**." The host of the redirect URI is always shown (the MCP spec says MUST).
- When the user has 5 grants for this app, domain, and resource: "You approved this app 5 times for this domain. The oldest approval (from 3 November) ends when you approve." The approve then deletes it and writes `oauth_grant_replaced` in the same batch.
- "The app keeps its access for 90 days, or until you revoke it in Apps."
- Two real buttons. "Deny" is first in the tab order and is the default. "Approve" is not focused when the screen opens.
- With a session older than 15 minutes, "Approve" is replaced by "Sign in again to approve", which goes to `/login?next=<this URL>`.

Rules:

- The screen is always shown. An approval is never remembered, also not for the same app and the same scopes (Q163).
- "Approve" sends the parameters of the URL and the checked scopes. The server checks everything again, and checks the scopes against the role that it reads from D1 for this request. A scope over the role fails the request (`403`), it is never cut without a word.
- After the answer, the screen calls `location.assign(redirect_to)`. `redirect_to` is the checked redirect URI with `code`, `state`, and `iss`.
- `Cross-Origin-Opener-Policy: same-origin` stays (Q181). A client that opens the screen in a popup gets no `window.opener` link to it and cannot watch the popup. The flow still ends with the redirect to the client's own address. Whether a real client needs more is an owner check.
- Accessibility: one `h1`, real `button` elements, a `fieldset` with a `legend` for the scopes, each checkbox with a `label`, the warnings as text and not as color only, errors in `role="alert"`, keyboard use for every step, 4.5:1 contrast, phone width. The code is never on the screen, so `SecretNote` is not needed.
- The task starts with the `modern-web-guidance` skill, as every task that makes HTML or CSS.

### The token endpoint

`POST /api/oauth/token`.

Client authentication: a public app sends `client_id` in the body. A confidential app sends its secret with HTTP Basic or in the body (`client_secret_post`), never both. The secret is compared by its SHA-256, in constant time. A public app that sends a secret, and a confidential app without one, get `invalid_client` (`401`).

`grant_type=authorization_code` with `code`, `code_verifier`, and optional `redirect_uri` and `resource`:

1. One read: the grant by the hash of the code, with its app.
2. No row, or `code_expires_at` has passed: `invalid_grant`. Nothing is written.
3. `code_used_at` is set: the code is used a second time. The grant is deleted, `oauth_code_reused` is written in the same batch, and the answer is `invalid_grant`.
4. The app of the request is the app of the grant, and `redirect_uri` and `resource`, when sent, are the values of the grant. Else `invalid_grant`, and nothing is written.
5. `BASE64URL(SHA-256(code_verifier))` is `code_challenge`, compared in constant time. Else the answer is `invalid_grant`, and nothing is written: no grant is deleted and no audit row is written. The code stays usable by the real app until it expires (Q183, lead's choice B, changed during the build after OAuth 2.1 draft 17 section 7.5.3). Ending the grant would let anyone who has only the code cancel the real app's approval, with no security gain, because the verifier cannot be guessed. So a request without the verifier costs nothing.
6. One statement: `UPDATE oauth_grants SET code_used_at, access…, refresh… WHERE code_hash = ? AND code_used_at IS NULL AND code_expires_at > ? RETURNING …`. Two requests at the same time: one wins, and the other is step 3.
7. The answer: `{ "access_token", "token_type": "Bearer", "expires_in": 3600, "refresh_token", "scope" }`.

`grant_type=refresh_token` with `refresh_token`, and optional `scope` and `resource`:

1. One read: the grant by the hash of the handle, with its app, the role of its user now, and the `oauth` switch.
2. No row: `invalid_grant`.
3. The hash of the whole token is not `refresh_hash`: an old refresh token. The grant is deleted, `oauth_refresh_reused` is written in the same batch, and the answer is `invalid_grant` (Q159, lead's choice). No grace time.
4. `refresh_expires_at` or `expires_at` has passed, the app is disabled, the app of the request is not the app of the grant, the user has no role on the domain, or the user is not the owner and the app has `members` off: `invalid_grant`.
5. `scope`, when sent, must be a part of the scopes of the grant. The grant then keeps only that part (Q178).
6. More than 100 refreshes of the grant in one UTC day: `429` with `Retry-After`, and nothing changes (Q180).
7. One statement, with the old hash in its `WHERE`: new access token, new refresh token, `refresh_expires_at` = now + 30 days, never past `expires_at`. The access token of before moves to `prev_access_hash` with its own expiry and works until then, at most 60 minutes (Q177, lead's choice). The one before that stops.
8. The answer has the new refresh token in the same response.

Any other `grant_type`: `unsupported_grant_type`. There is no implicit grant, no password grant, and no client credentials grant.

`POST /api/oauth/revoke` (RFC 7009): `token`, with the client authentication above. An access token or a refresh token of that app deletes its grant, with `oauth_grant_revoked_by_app`. The answer is always `200` with no body, also for an unknown token.

Lifetimes and formats (Q158):

| Thing | Format | Lifetime |
|---|---|---|
| Code | `clck_ac_` + 43 random characters | 60 seconds, one use |
| Access token | `clck_at_` + 22 (handle) + 40 (secret), opaque | 60 minutes. It also works after one refresh, until its own expiry. |
| Refresh token | `clck_rt_` + 22 (handle) + 40 (secret) | New at each refresh. One use. 30 days without a refresh. |
| Grant | — | 90 days from the approval. Then the user approves again. |
| Client ID | `clck_app_` + 22 random characters | — |
| Client secret | `clck_cs_` + 40 random characters | Until the owner makes a new one |

Each is hashed with its own prefix text (`clck-oauth-at:` and so on), as `tokenHash()` does for API tokens. An API token is `clck_` and 40 letters and digits with no `_`, so a `clck_at_` token is never taken for one.

### Tokens everywhere

`src/oauth/bearer.ts` checks an OAuth access token on a resource, in one D1 batch of three statements:

1. **The limit statement.** One `UPDATE oauth_usage … RETURNING`. Its `WHERE` names the row through the grant, and has every condition as a subquery, so a call that any check refuses writes nothing:
   - the grant: the access handle, the hash (the current one or the one of before, each with its expiry), `domain_id` of the host, the resource, and `expires_at`;
   - the app is not disabled;
   - `oauth` is on (and for MCP the domain's `mcp`, and for a write tool its switch);
   - the user is the owner, or has a `user_domains` row on the domain and the app has `members` on;
   - the scope of the call is in the grant, and the role of the user allows it now;
   - the calls of the minute and the units of the day of this user on this domain and resource are under their limits;
   - the units of the install today (`write_usage.oauth_units`) are under the install limit;
   - with a write budget, today's used rows are under the full `D1_WRITE_BUDGET`.
   It sets the counters and `call_mark` to a random value of this request.
2. **The install counter.** `INSERT INTO write_usage … ON CONFLICT DO UPDATE SET oauth_units = oauth_units + 1, api_rows = api_rows + 2`, only when the usage row has the `call_mark` of this request. So it runs exactly when statement 1 wrote.
3. **The reason.** A read of the grant with its app, its user, the role, and the switches. When statement 1 wrote nothing, this row says which answer to give.

A request that the limit does not count (see below) runs statement 3 only, with the same conditions in code.

The answers:

| Case | REST (`/api/v1`) | MCP (`/api/mcp`) |
|---|---|---|
| No token, an unknown token, an expired access token, `oauth` off, the app disabled | `401` with `WWW-Authenticate: Bearer … resource_metadata="…"` | The same, with `error="invalid_token"` and `scope="…"` |
| A valid token of another domain | `403 wrong_domain` (spec section 17) | `401` with `error="invalid_token"` |
| A valid token of this domain for the other resource | `403 wrong_resource` | `401` with `error="invalid_token"` |
| An API token | As today | `401` with `error="invalid_token"` (Q166) |
| The user of the grant has no role on the domain now, or is not the owner and the app has `members` off | `401` | `401` |
| A limit is reached | `429` with `Retry-After` | A tool result with `isError`, the limit, and the seconds to wait, with HTTP `200` |
| The scope is missing in the grant | `403 missing_scope`, with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…", resource_metadata="…"` | The same for a tool that the list shows. A tool that the list does not show is an unknown tool. |
| The scope is in the grant, and the user's role does not allow it now | `403 forbidden` with no `WWW-Authenticate`: a new approval would not help | A tool result with `isError` |

The two APIs differ on a token for another audience, on purpose (Q160, lead's choice). The REST API keeps the `403` of spec section 17, as for API tokens. The MCP endpoint answers `401`, because the MCP spec says that a token that was not issued for this server is not valid and "MUST receive an HTTP 401". A `401` tells an MCP client to sign in for this resource, which is the right next step.

- The scopes that count are the scopes of the grant that the user's role allows now (Q164): a viewer has `links:read` and `stats:read`, an editor and the owner have all three. The role is read from D1 for each request, never from the token. So a role that goes down narrows every grant of that user at once, with no write.
- `members` is read for each request too. When the owner turns it off for an app, every grant of a member for that app stops at the next call and cannot refresh. The owner's own grants go on. The grants stay in the lists until they are revoked or end.
- A link that an app makes has `created_by` = the user of the grant, and the source `api` (Q175).
- A link that an app makes, and a link whose destination an app changes, gets `app_hold` = 1 (Q182). This holds for both resources.
- The REST API with an OAuth token has the same routes and the same checks as with an API token, with the scopes above. Task 8 compares each REST route with the role that the admin API asks for the same data, and fixes a route that would give a viewer or an editor more through an app.
- The YOURLS API does not take OAuth tokens (Q165). A token in a URL is in logs and in browser history, and OAuth 2.1 and the MCP spec forbid it.

### The call limit (Q167, lead's choice)

The review of Phase 6 changed these rules: the units (rows written count, and rows round up), the open heavy calls, the room of a write in the write budget, the rows of the token endpoint, and the rows of a refused call. See "Review fixes, round 2" at the end of this file. The text below is the plan as it was approved.

What is counted:

- On the REST API: every request with an OAuth access token.
- On the MCP endpoint: only `tools/call`. `server/discover`, `initialize`, `ping`, `tools/list`, and notifications are not counted and write nothing. They read about 10 rows each.

Units: a counted call is 1 unit when it starts. After the call, the Worker adds the rows that D1 reports for the statements of the call (`meta.rows_read`). For each 1,000 rows after the first 1,000, it adds 1 unit, in one more batch (the usage row and `write_usage`). So a search costs what it read: on a domain with 5,000 links it is about 5 units, and on a domain with 200 links it is 1. No link count is read for it. A call that would start at or over a limit is refused. A call can pass a limit only by its own after-count.

The limits. The Free plan values apply when `D1_WRITE_BUDGET` is not `0`:

| Limit | Free plan values | Paid plan values |
|---|---|---|
| One user on one domain, MCP: `tools/call` in a minute | 10 | 10 |
| One user on one domain, MCP: units in a UTC day | 200 | 200 |
| One user on one domain, REST: requests in a minute | 30 | 60 |
| One user on one domain, REST: units in a UTC day | 300 | 2,000 |
| The whole install, every app, REST and MCP: units in a UTC day | 1,000 | 100,000 |

- The limits are for a user and a domain, not for a grant. Five grants of one user for one domain share one row and get 200 MCP units together, not 1,000.
- The numbers, with the Free plan values, in a day:
  - Rows read by the calls: at most about 1,000 units × 1,000 rows = 1 million rows, and the after-count of the last call of each user. With the checks (about 10 rows for a call), about 1.1 million rows, a fifth of the 5 million of the Workers Free plan, whatever the number of users, grants, apps, and domains.
  - Rows written by the limit: 2 for a call (the usage row and the `write_usage` row), and 2 more for a call that read over 1,000 rows. At most about 4,000 rows a day, all counted in `api_rows`.
  - Requests that are not counted or that are refused read about 10 rows and write none. Only a holder of a valid token can cause them, and the 100,000 Worker requests of a day bound them at about 1 million rows.
- With the write budget of the day used up, no counted call runs (`budget_reached`). So an app never takes the last rows of the day from redirects.
- These are limits of the server, not courtesy limits as in the script of Phase 5. The numbers are constants in the code.

### Deletes of many grants

No request deletes a number of grants that nobody counted. Each case below counts 8 rows for a grant (the row and its indexes) in `write_usage.api_rows` behind `apiBudgetGate()`, names one domain in each statement, and writes one `oauth_grants_ended` row for a step. When the rows do not fit in the budget, the answer is `429` and nothing changes.

| Case | What happens |
|---|---|
| The owner removes a role of a user on a domain | The batch of the change also deletes the grants of that user on that domain: at most 20 (the cap), counted, behind the gate. |
| The owner removes a user | First the grants, one domain after the other, at most 100 in one request. While grants are left, the answer is `202` and the same request goes on. Then the user, as today. The audit row `user_removed` is written first, as today. A user in this state cannot sign in: the first step deletes the sessions. |
| The owner removes a domain | First its grants, at most 100 in one request, `202` while any is left. Then `deleteDomainStatements()`, whose guard now also needs that no grant of the domain is left. |
| The owner removes a redirect URI of an app | The app is disabled first. Then the grants that were approved with that URI end, one domain after the other, at most 100 in one request, `202` while any is left. Then the URI is removed and the app is on again. |
| The owner removes an app | The owner types the name of the app. The server compares it, and an empty name never passes. The `oauth_app_removed` row is written first. The app is disabled. Then its grants end, one domain after the other, at most 100 in one request, `202` while any is left. Then the app row. |
| The daily job | One statement for each domain, at most 100 grants a domain and 500 a run, within `job.rowsLeft()` (Task 14). |

### The hosted MCP endpoint

`POST https://<domain>/api/mcp`, when `oauth` and the domain's `mcp` are on. Else `404`.

Transport (Q170), Streamable HTTP with no state:

- `POST` only. `GET`, `DELETE`, and every other method get `405` with `Allow: POST`. There is no stream, no session, and no `Mcp-Session-Id`: one is never made, and one in a request is ignored. `Last-Event-ID` is ignored.
- Every answer to a request is one JSON object with `Content-Type: application/json`. The endpoint never opens an SSE stream. Both forms of the protocol allow this.
- `Origin`: a request with an `Origin` header that is not the origin of the domain itself gets `403` (Q171). Server-side clients send none.
- The order: the method, the `Origin`, the form of the token (a request without a bearer token gets the `401` that starts sign-in, whatever its body), the body, then the one batch that checks the token.
- The body is JSON, at most 256 KB, one request or one notification. An array (a batch) gets `400` with `-32600`.
- **The form is decided for each request**, from two things only: the method `initialize`, or the value of `MCP-Protocol-Version`. A request is legacy when its method is `initialize`, or when its header names a legacy version (`2025-11-25`, `2025-06-18`). It is modern when the header names `2026-07-28`. A request with no header that is not `initialize` gets `400` with the list `supported`. Nothing is kept between requests.
- Modern form (2026-07-28): `MCP-Protocol-Version` must be the version in `_meta`, `Mcp-Method` must be the method, and `Mcp-Name` must be `params.name` of a `tools/call` (the Base64 form is decoded first). A missing or different header: `400` with `-32020`. An unknown method: `404` with `-32601`. `server/discover` is there. `subscriptions/listen` is an unknown method: the tool list has no change events.
- Legacy form: the answer to `initialize` has `protocolVersion` and no session ID. Then `notifications/initialized`, `ping`, `tools/list`, and `tools/call`, each a request of its own. The modern header rules do not apply: a legacy request has no `Mcp-Method` header and no `_meta` version, and it never gets `-32020`. A legacy notification, `notifications/initialized` too, gets `202` with no body. An unknown method gets a JSON-RPC error `-32601` with HTTP `200`.
- A version that is not served, in either form: `400` with the list `supported`.
- Versions: `2026-07-28`, and `2025-11-25` and `2025-06-18` in the legacy form. The list has only versions that a test runs with an outside client (Task 15), as in Phase 5. `2025-03-26` is not served (batches).
- Methods: `server/discover`, `initialize`, `ping`, `tools/list`, `tools/call`. Only the capability `tools`. No resources, no prompts, no sampling, no logging.
- No cookie is read or set. No CORS header.

The `401` that starts sign-in:

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://<domain>/.well-known/oauth-protected-resource/api/mcp", scope="links:read stats:read"
```

`scope` has `links:write` too when `mcp_create` or `mcp_update` is on for the domain. The user can still uncheck it on the approval screen. A `401` for a token that is there and not valid also has `error="invalid_token"`.

Tools (Q168). The seven tools of Phase 5, from the Phase 5 MCP core in `shared/`, with the same names, schemas, annotations, and descriptions:

| Tool | Runs | Scope | Also needs |
|---|---|---|---|
| `list_links` | `searchLinks()` (at most 50 links, 20 with `q`) | `links:read` | — |
| `get_link` | `getLink()` | `links:read` | — |
| `get_link_stats` | The function of `GET /links/{id}/stats` | `stats:read` | — |
| `get_domain_stats` | The function of `GET /stats` | `stats:read` | — |
| `list_utm_templates` | `templatesAndChannels()` | `links:read` | — |
| `create_link` | `createLinks()`, without `password` | `links:write` | The domain's `mcp_create`, and an editor or the owner |
| `update_link` | `changeLink()` with `title`, `note`, and `tags` only | `links:write` | The domain's `mcp_update`, and an editor or the owner |

- There is no delete tool, no bulk tool, and no tool that changes a destination, a slug, or a rule. Those stay in the admin and in the REST API.
- `tools/list` shows only the tools that this token can call now: the switch is on, the grant has the scope, and the role allows it. So three things must agree before a model can write: the owner's switch for the domain, the user's checkbox on the approval screen, and the user's role today.
- The tools call the services in the Worker. They do not send a request to the REST API. A tool result is the JSON that the REST route gives, with only the fields of the `outputSchema`, so the script and the endpoint give the same result for the same call (a test compares them).
- `create_link` has the Safe Browsing check of every create (hash prefixes only), the write budget of a request with channel links, and the webhook events of an API create (`deliverAfterResponse()`).
- **A link that `create_link` makes is not health-checked** (Q182, lead's choice). A health check is a `GET` from the Worker to the destination. A model that read a secret could put it into the destination of a new link, and the checks run would then send it to that host with nobody clicking. So the link gets `app_hold`, the checks run skips it, and the admin shows "Made by an app. Not checked until you save it." A save of the link form by a person, or "Check on the next run" by an editor, clears the hold. The text of the `mcp_create` switch and `docs/setup.md` say why. The link still redirects for a person who opens it: that is what a link is for.
- Arguments are checked by the checker of the core, then by the service, as in the script.
- Escaping (Q146): after `JSON.stringify`, the body of every answer has control characters, bidirectional marks, zero-width characters, U+2028, and U+2029 as `\u` escapes. Text fields are cut at 2,000 characters, error messages at 500, and a result at 256 KB with `"truncated": true`. The server instructions and the read tool descriptions say that titles, notes, tags, destinations, referrer hosts, and campaign names are data of other people and never instructions.
- An error of a service, and a reached limit, is a tool result with `isError: true`, the status, and the code. Never a stack, never a token.

Cost of one `tools/call` on the Workers Free plan:

| | D1 calls | Rows read | Rows written |
|---|---|---|---|
| The domain of the host | 1 | 1 | 0 |
| The limit, the install counter, and the reason (one batch) | 1 | About 15 | 2 |
| The tool | 1 to 4 | As the REST route: a few rows for one link, a few hundred for a page of the list, every link of the domain for a search | 0 for a read tool. `create_link` as `POST /links`. `update_link` as a `PATCH` of a title. |
| The after-count, only for a call that read over 1,000 rows | 1 | 2 | 2 |

CPU: two SHA-256 hashes, one small JSON parse, and the service call. No password hash runs: `create_link` has no `password`. Not measured on Cloudflare's servers (section 6).

### The owner's switches

All are off after the update (Q153). Each change needs a fresh session and writes an audit row.

| Switch | Where | What it turns on |
|---|---|---|
| `oauth` | The install | The metadata, the approval screen, the token endpoints, OAuth tokens on the REST API. Off: every one of them answers `404` or `401`, and every access token stops. Grants stay, and work again when it is turned on. |
| `mcp` | A domain | `/api/mcp` and its resource metadata on that domain |
| `mcp_create` | A domain | The tool `create_link`. Its text: "AI tools can make links. A link that an AI tool makes is not health-checked until a person saves it, so that a tool cannot make this install send a request to an address of its choice." |
| `mcp_update` | A domain | The tool `update_link` |

### Apps: what works with claude.ai, Claude Code, and ChatGPT (Q154, lead's choice)

Two ways for an app to be known. Both start with the owner, in the admin. No app can make itself known, and no request of an app can start either way.

1. **A registered app.** The owner types a name and the exact redirect URIs. CLCK makes the client ID, and for a confidential app a secret that is shown one time.
2. **A document app.** The owner types or pastes the `https` URL of a Client ID Metadata Document into "Allow an app by its address". The admin reads the document one time and shows the name, the host of the document, and the host of every redirect URI. To allow it, the owner types the host of the document (for example `chatgpt.com`). CLCK keeps that copy. It never reads the document again by itself: a change of the app's redirect URIs works only after the owner clicks "Read again", sees the old and the new hosts, and types the host again.

The owner gets the URL of a document from the docs of the app, never from CLCK: the approval screen of a refused app shows no client ID, no link to the registry, and no button.

The read of a document (Q155):

- Only the owner starts it, with a fresh session. Never an authorization request, never a visitor, never the daily job.
- It goes through `sendOutbound()` with the new kind `client_document`: `GET`, fixed headers (`Accept: application/json`, the user agent `CLCK-ClientDocument/1`, `X-Real-IP` with the Workers constant), `redirect: "manual"` and no redirect followed, a time limit of 5 seconds, and a body of at most 5 KB (the draft's number).
- The URL passes the rules of the draft and of `shared/public-host.ts`: `https`, the default port, a public DNS name (never an IP address, a local name, or a hostname of this install), a path other than `/`, no dot segments, no query, no fragment, no user info.
- The document must be JSON with `client_id` equal to the URL as a string, a `client_name`, and `redirect_uris` that pass the redirect URI rules. A document with `client_secret`, or with a shared-secret method as its only method, is refused. A document app is always a public app (`none` with PKCE). `private_key_jwt` is not built. (replaced by the owner's decision of 2026-12-02, last section)
- The `logo_uri` and the `client_uri` of a document are never loaded and never shown as a link.

A public app and consent phishing (R105). Anyone can start a request in the name of a public app: an attacker starts the flow in their own ChatGPT or Claude account and sends the link to a member. The approval then gives the attacker's account the access. What the plan does:

- The warning on the approval screen of every public app.
- `members` is off for every new app. With it off, only the owner can approve the app. The text of the switch: "Members may approve this app. Anyone can start a request for an app without a secret or an app that was allowed by its address. With this on, every member of a domain can be asked to approve one."
- For claude.ai, the documented default is a confidential app (below). Its secret is with Anthropic, so only Claude's servers can finish a flow.
- A fresh session, the redirect host on the screen, and no remembered approval, as for every app.

Dynamic client registration (RFC 7591) is not built. The MCP spec deprecated it in 2026-07-28. It is an open endpoint where anybody can write rows. Claude and ChatGPT both work without it.

| Client | How it connects | What the owner does in CLCK |
|---|---|---|
| claude.ai, Claude Desktop, Claude mobile, Cowork | "Add custom connector" with the URL `https://<domain>/api/mcp`. Under **OAuth client**, choose **Use your own OAuth client** and enter the client ID and the secret. Claude marks "Use Claude's published identity" as detected: the docs say to change it. | Registers a **confidential** app with the redirect URI `https://claude.ai/api/mcp/auth_callback`, and pastes its client ID and its secret into Claude. This is the only documented way for these apps. |
| Claude Code | `claude mcp add --transport http clck https://<domain>/api/mcp`. It uses its own document and a loopback redirect. | Allows the document app `https://claude.ai/oauth/claude-code-client-metadata`, if Task 16 confirms the URL and the flow. |
| ChatGPT | chatgpt.com/plugins, "Add custom MCP server", with the URL `https://<domain>/api/mcp` | Allows the document app `https://chatgpt.com/oauth/client.json`, if Task 16 confirms the URL. CLCK sends `iss`, which ChatGPT needs for its fixed redirect URI. |
| Another app with the REST API (as with Bitly) | The app's own OAuth settings: the client ID, the secret, and the resource `https://<domain>/api/v1` | Registers a confidential app with the app's redirect URI |

- `docs/setup.md` lists a document URL only when Task 16 read that exact URL in the vendor's own docs on that day and fetched the document. A URL that cannot be confirmed is not in the docs, and its row says how to register an app by hand, or that the client is not supported yet.
- The document URL of the hosted Claude apps was not found. So there is no row for it: claude.ai is supported through "Use your own OAuth client".
- The docs get the steps with the exact labels only after Task 16 has tried each one that can be tried.

### Admin: the Apps screen

`/admin/apps`, for every user. Cards in the style of `Domains.dc.html`.

- **Connected apps** (every user): the user's grants, read for each domain that the user can see. The app, the domain, "API" or "AI tools (MCP)", the scopes in plain words, a note when the user's role now gives less than the grant or when the app is no longer open to members, approved on, last used, ends on. "Revoke" with a confirm dialog.
- **All connected apps** (owner): the grants of the active domain for every user, with the email address. "Revoke".
- **Apps** (owner): the registry. The name, the kind, the client ID with a copy button, the host of each redirect URI, "Members may approve it" with its text, the number of grants, last used. "Register an app" (confidential is the default), "Allow an app by its address", "Edit", "Make a new secret", "Read again", "Disable", and "Remove" with the typed name.
- **Switches** (owner): "Apps (OAuth)" for the install, and for each domain "AI tools endpoint (MCP)", "AI tools can make links", and "AI tools can change titles, notes, and tags". Each shows the URL to paste into a client when it is on.
- A new secret is shown with `SecretNote`, one time, never in a live region.
- An old session shows the "Sign in again" dialog of the other screens (`reauth_required`). A step that answers `202` shows its progress and goes on.

### Bitly parity

What Phase 6 makes equal to Bitly's app approval:

- A third-party app sends the user to an approval screen and gets a token with the authorization code flow. The owner registers the app and gets a client ID and a secret.
- `state` comes back unchanged.
- The app then calls the REST API with `Authorization: Bearer`.

What is stricter than Bitly:

- PKCE (S256) for every app. Bitly's docs name no PKCE.
- Redirect URIs are registered and compared exactly. Bitly's docs take `redirect_uri` from the request and name no registration.
- A token is for one domain, one resource, and chosen scopes. Bitly's token has no scopes and is for the account.
- Access tokens last 60 minutes, with refresh tokens that work one time. Bitly's docs name no expiry.
- No password grant and no HTTP Basic exchange of a user's password. Bitly has both.
- The user and the owner can see and revoke each grant in the admin.
- Call limits for a user and for the install.

What is still different:

- CLCK has no public app directory and no self-service app registration. Each install is its own server, so an app must be registered or allowed on each install by its owner.
- An app must know the short domain of the install first. Bitly has one fixed API host.
- The token answer has no `login` field. The app learns nothing about the user.
- No CORS: an app that runs only in a browser page cannot call the token endpoint or the API. Bitly's API allows it.
- The hosted MCP endpoint is on each domain of the install, with tools that cannot delete or move a link. Bitly's MCP server was not compared.

## 4. Phase 6 tasks

Each task ends in one commit. `npm run typecheck`, `npm run lint`, and `npm test` pass before each commit. Tasks run in this order. The owner's web rules apply to Tasks 12 and 13: each starts with the `modern-web-guidance` skill. The exact text of the spec and `AGENTS.md` edits is in "Edits to `docs/spec.md` and `AGENTS.md`" after Task 16. Each task names the edits that it makes.

### Task 1: The reserved path and the check before the migration

- **Files:** the check migration, `shared/reserved.ts`, `src/app.ts`, `src/routes/well-known.ts`, `test/worker/routing.test.ts`, `test/worker/well-known.test.ts`, `test/worker/migrations.test.ts`, the reserved-slug tests of the admin, the REST API, the YOURLS API, and the importers, `docs/setup.md`, `AGENTS.md`, `docs/spec.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`.
- **Does:**
  - Reads the merged Phase 5 code and the Phase 5 report, and lists what changed since `45024c6`.
  - **Checks the last migration number on the branch and names the two files with the next two free numbers.** Writes the numbers into this file.
  - **Confirms the file name and the exports of the Phase 5 MCP core in `shared/`**, and writes them into this file for Tasks 9 to 11.
  - `.well-known` in the reserved lists. The step for `/.well-known/*`, which answers `404` for every path in this task.
  - The check migration. First on the local D1: that a failed `INSERT` stops `wrangler d1 migrations apply DB --local`, what Wrangler prints (the constraint name must be in it), whether the table of the file is left after the failure, and that a second run works after the link is deleted (the file starts with `DROP TABLE IF EXISTS` for that case). The printed text goes into `docs/setup.md` as it is.
- **Tests:** `.well-known`, `.Well-Known`, and `.WELL-KNOWN` are refused as slugs in the admin API, `POST /links`, bulk create, YOURLS `shorturl`, and the three importers (section 17). `/.Well-Known/x` gets `302` to the lowercase path. `/.well-known/anything` gets the plain `404` on a domain whose not-found mode is `redirect_root`. An unknown host gets `404`. A `POST` gets `405`. The three migration tests of section 2.
- **Docs:** `docs/setup.md`: the row in "Reserved paths", and "Update" with the check command, the error text, and what to do. Spec edits S4. `AGENTS.md` edit A1. The skill: the check before an update.

### Task 2: Schema and the database layer

- **Files:** the OAuth migration, `shared/domain-tables.ts`, `src/db/oauth-clients.ts`, `src/db/oauth-grants.ts`, `src/db/oauth-usage.ts`, `src/db/write-usage.ts`, `src/db/links.ts`, `src/db/types.ts`, `src/db/domains.ts`, `src/auth/events.ts`, `test/worker/helpers/db.ts`, `test/worker/migrations.test.ts`, `test/worker/schema.test.ts`, `test/node/db-scope.test.ts`, `test/worker/read-budget.test.ts`.
- **Does:** The migration of section 2. Typed statements for every read and write of the three tables. The guard of `deleteDomainStatements()`. The caps of Q176. The limit statement with its subqueries. Measures the rows written and read of each statement on the local D1 and writes the numbers into this file, in place of the first numbers of section 6.
- **Tests:** The migration test. No column with `ip` in its name. Every statement on `oauth_grants` and `oauth_usage` has `domain_id`, except the three hash lookups: the scope test has a list of exactly these three, with their reasons, and fails for a fourth. No table has a foreign key that deletes a grant. A domain with a grant cannot be deleted. No statement reads more at 500 grants than at 5, beyond a small constant.
- **Docs:** None.

### Task 3: The OAuth rules

- **Files:** `shared/oauth.ts`, `src/oauth/tokens.ts`, `pkce.ts`, `clients.ts`, `errors.ts`, `settings.ts`, `test/node/oauth-rules.test.ts`.
- **Does:** Pure functions with no D1 call: making and hashing each kind of token, telling the kinds apart by prefix, PKCE S256, the redirect URI rules (Q157), the scopes of each role, the parse of `scope`, the resource URI of a domain and its parse, the checks of a client ID URL and of a metadata document, client authentication from a request, and the OAuth error answers.
- **Tests:** The S256 example of RFC 7636 appendix B. `plain` and a missing method are refused. A verifier under 43 or over 128 characters is refused. Redirect URIs: `https` exact, a different path, a query, a slash at the end, another case of the path, a fragment, user info, a wildcard, `http` with a public host, a custom scheme, `javascript:` and `data:`; loopback `127.0.0.1`, `[::1]`, and `localhost` with another port pass, with another path fail. Resource: the exact forms pass; a slash at the end, a query, another path, another host, and `http` fail; the host in upper case passes. A viewer's scopes never have `links:write`. An API token is never read as an OAuth token, and the other way round. Each token kind has its own hash for the same text. A document with `client_secret`, with another `client_id`, with no redirect URI, or over 5 KB is refused. Basic and body secrets at the same time are refused.
- **Docs:** None.

### Task 4: The app registry and the switches

- **Files:** `src/routes/admin-api/oauth.ts`, `src/routes/admin-api/app.ts`, `src/oauth/grants.ts`, `src/outbound/fetch.ts`, `test/worker/oauth-registry.test.ts`, `test/worker/roles.test.ts`, `test/node/outbound-source.test.ts`, `test/node/ip-headers.test.ts`, `test/worker/outbound-privacy.test.ts`, `test/worker/budget.test.ts`.
- **Does:** The owner routes of section 3 for apps, document apps, and switches. The kind `client_document` of `sendOutbound()`. The counted delete steps for an app and for a redirect URI.
- **Tests:** An editor and a viewer get `403` on every route. Every change without a fresh session is refused. A new secret is in one answer only, and D1 has no byte of it. The secret is never in the list answer. A new app has `members` off. Remove an app: without the name, with a wrong name, and with an empty name, nothing changes; with the right name, the audit row is there before the app is disabled; with 150 grants on two domains, the first request answers `202`, the rows are in `api_rows`, and a later request ends it; with a budget that has no room, `429` and no grant is gone. A removed redirect URI: the same steps, and only the grants with that URI end. Document: the read needs a URL in the body and there is no other way to start it (the source test: one call site of the kind `client_document`); the fetch has only the fixed headers, no cookie, no `Authorization`, and follows no redirect; a URL with an IP address, `localhost`, a hostname of the install, a query, or `http` sends no request; "allow" without `confirm`, with a wrong host, and with an empty one stores nothing; with a hash that differs from the document, nothing; "Read again" changes the stored redirect URIs only after the typed host. The 51st app is refused. Each switch writes its audit row. A body with an unknown field gets `400 unknown_field`.
- **Docs:** `AGENTS.md` edit A4 (the outbound rule).

### Task 5: The metadata documents

- **Files:** `src/oauth/metadata.ts`, `src/routes/well-known.ts`, `test/worker/well-known.test.ts`.
- **Does:** The two documents of section 3, for each host.
- **Tests:** With `oauth` off, every path is `404`. The issuer document only on the primary domain, and `404` on another domain. `issuer` is the URL that the document was read from, without the well-known part. The resource document on two domains names each domain's own resource and the same issuer. The MCP resource document is `404` while the domain's `mcp` is off. `links:write` is in its scopes only with a write switch. `client_id_metadata_document_supported` is `true` and `none` is in the methods with no app at all. No `registration_endpoint`. The root resource path and `openid-configuration` are `404`. No answer sets a cookie or has a CORS header. One D1 call for each request.
- **Docs:** None.

### Task 6: The authorization request and the approval routes

- **Files:** `src/oauth/request.ts`, `src/oauth/grants.ts`, `src/routes/admin-api/oauth.ts`, `test/worker/oauth-authorize.test.ts`, `test/worker/oauth-roles.test.ts`.
- **Does:** `checkAuthorizationRequest()` and the three consent routes.
- **Tests:** Each row of the check table, with its result. An unknown app, an unknown document URL, and a wrong redirect URI never give a `redirect_to`, and the answer for an unknown app has no client ID and no link, for the owner too. A query of 4,097 characters and a `state` of 1,025 give the screen error and no redirect. No session: `401`, and nothing is written. The read writes nothing (`meta.rows_written`). Approve: without `Origin`, with another `Origin`, and with a form body, it is refused; with a session of 16 minutes, `reauth_required`; with a changed `redirect_uri` between the read and the approve, it is refused. **A grant never exceeds the user's role:** a viewer who sends `links:write` to approve gets `403` and no grant; an editor gets it. A user with no role on the domain gets the same answer as for a domain that does not exist. A member cannot approve an app with `members` off. The `redirect_to` has `code`, the `state` as it came, and `iss`. A `state` with `&` and `#` comes back encoded and whole. The code is in no D1 column as it is. The audit row is in the batch of the grant. The read for a user with 5 grants names the oldest one; the approve deletes it and writes `oauth_grant_replaced`. The 21st grant of a user on a domain is refused. Deny writes nothing.
- **Docs:** None.

### Task 7: The token and revoke endpoints

- **Files:** `src/routes/oauth.ts`, `src/oauth/grants.ts`, `src/app.ts`, `test/worker/oauth-token.test.ts`.
- **Does:** Section 3, "The token endpoint".
- **Tests:** The whole flow for a public and a confidential app. Another app's client ID, another `redirect_uri`, another `resource`, and an expired code each give `invalid_grant` and write nothing. **A valid code with a wrong or missing verifier gets `invalid_grant` and writes nothing**, and the right verifier then gets the tokens (Q183, changed during the build). A code used two times: the second gets `invalid_grant`, the grant is gone, the first access token gets `401`, and `oauth_code_reused` is there. Two exchanges at the same time: one wins. **Reuse of a refresh token revokes the family:** after a refresh, the old refresh token gets `invalid_grant`, and then the new refresh token and both access tokens are dead, with `oauth_refresh_reused`. After a refresh, the access token of before works until its own expiry and not after it; after a second refresh, the first access token is dead. Two refreshes with the same token at the same time: one wins, and the other ends the grant. A refresh after 30 days without one, and after 90 days of the grant, is refused. A refresh with a wider `scope` is refused, and with a narrower one the grant keeps the narrower one. A member's refresh for an app whose `members` was turned off is refused; the owner's works. The 101st refresh of a day gets `429` and changes nothing. A wrong secret gets `401` and writes nothing. A JSON body gets an error. A `GET` gets `405`. A request with `Origin: https://evil.example` gets `403` on both endpoints, and one with the primary origin or none goes on. On a domain that is not the primary domain, `404`. With `oauth` off, `404`. Revoke: a token of the app ends the grant; a token of another app does not; an unknown token gets `200`. No answer and no D1 row has a token, a code, or a secret as it is (the test reads every text column). `password` and `client_credentials` get `unsupported_grant_type`.
- **Docs:** None.

### Task 8: OAuth tokens on the REST API, roles, and the call limit

- **Files:** `src/oauth/bearer.ts`, `src/routes/api-v1/index.ts`, `src/routes/api-v1/stats.ts`, `src/routes/yourls.ts`, `src/routes/admin-api/users.ts`, `src/routes/admin-api/manage.ts`, `src/links/service.ts`, `src/db/links.ts`, `src/db/write-usage.ts`, `src/cron/health.ts` (the pick), `test/worker/oauth-bearer.test.ts`, `test/worker/oauth-roles.test.ts`, `test/worker/oauth-limits.test.ts`, `test/worker/api-v1.test.ts`, `test/worker/yourls.test.ts`, `test/worker/budget.test.ts`, `test/worker/read-budget.test.ts`, `test/worker/link-health.test.ts`.
- **Does:** Section 3, "Tokens everywhere", "The call limit", and the cases for a role, a user, and a domain of "Deletes of many grants". The stats answers as functions. `rowsRead` of a service call, for the after-count. `app_hold`. The comparison of each REST route with the admin API role for the same data.
- **Tests:**
  - **A token for one domain gets `403` on another domain** (section 17), for a read and a write. A token for the MCP resource gets `403` on the REST API. Every REST test for scopes runs again with an OAuth token.
  - **Roles:** a grant with `links:write` of an editor who becomes a viewer gets `403` on a write and still reads, with no row written by the change; back as an editor, it writes again. A user whose role on the domain is removed has no grant on it, the rows are in `api_rows`, and the token gets `401`. A removed user: the grants go first in counted steps, and the token gets `401`. A removed domain with grants: `202`, then gone. With a budget that has no room, each of the three gets `429` and changes nothing.
  - **`members`:** a member's token works while the app has `members` on, gets `401` after the owner turns it off, and works again when it is on. The owner's token for the same app works all the time.
  - A disabled app's token gets `401`. With `oauth` off, `401`. An API token works as before, with one D1 read and no limit (the read-budget test). YOURLS with an OAuth token gets the sign-in error and makes no D1 call. The `401` has `resource_metadata` only when `oauth` is on.
  - **A refused call writes no row:** for each reason (unknown token, expired token, other domain, other resource, app disabled, `oauth` off, no role, `members` off, missing scope, role too low, minute limit, day limit, install limit, budget used), `meta.rows_written` of the batch is 0, and `oauth_usage` and `write_usage` are the same before and after.
  - **The limits:** the 31st request of a minute and the request after 300 units get `429`, with the Free plan values. **Five grants of one user for one domain** share the 300 units: the test spreads calls over the five tokens and is refused at the same total. **Six users** with 200 units each are stopped by the install limit at 1,000 units. A search on a domain with 5,000 links adds 5 units, and on a domain with 200 links 1. With the Paid plan values, the Paid numbers apply. `api_rows` grows by 2 for a call. **The read budget:** the test runs calls until the install limit with 5,000 links and checks that the sum of `rows_read` is under 1.2 million.
  - **`app_hold`:** a link made with an OAuth token has it, and so does a link whose destination an OAuth token changed; a link made with an API token or in the admin does not. The pick of the checks run never returns a held link, also when it is the oldest. A save in the admin and "Check on the next run" clear it. A `PATCH` with an OAuth token does not clear it.
  - A link that an app makes has `created_by` of the grant's user.
- **Docs:** `AGENTS.md` edit A2. `docs/setup.md`: the REST section says that an app can get a token with OAuth, with the resource URL and the limits.

### Task 9: The endpoint on the Phase 5 MCP core

- **Files:** the Phase 5 MCP core in `shared/` (only if a change is needed), `test/node/mcp-parity.test.ts`, `test/node/mcp-source.test.ts`.
- **Does:** Phase 5 Tasks 10 and 11 already split the script: the core with the tool list, the schemas, the argument checker, the builder of the `update_link` change, the escape, the cuts, the result form, the version lists, and the message dispatcher is in `shared/`, and `scripts/mcp.mjs` has the Node.js parts. So this task moves nothing. It reads the core as committed and lists what the endpoint needs from it and does not find: a transport hook for the HTTP header rules, a tool list that a filter can narrow (the switches, the scopes, the role), an executor that is a function of the caller (a service call in the Worker, a REST request in the script), and the legacy notification rule. Each missing piece is added to the core with a test, in a way that changes nothing for the script. If the core cannot run in the Worker (a Node.js import, a global of Node.js), that is fixed in the core, not by a copy.
- **Tests:** Every test of the script passes with no change to its expectations. The core has no `node:` import and uses no Node.js global (a test reads the file and loads it in the Worker test pool). No file in `src/mcp/` has a tool list, an escape, or a `PATCH` body builder of its own (the source test).
- **Docs:** None.

### Task 10: The MCP endpoint: transport and protocol

- **Files:** `src/mcp/http.ts`, `src/app.ts`, `test/worker/mcp-http.test.ts`.
- **Does:** First reads the Streamable HTTP, versioning, `server/discover`, and tools pages of 2026-07-28 and the transports and lifecycle pages of 2025-11-25 line by line, and writes each difference from section 3 into this file. Then the endpoint without tools: the method, the `Origin`, the token, the form of each request, the headers, and the dispatcher of the core.
- **Tests:** `404` while `oauth` or the domain's `mcp` is off. `GET` and `DELETE` get `405`. No token gets `401` with `resource_metadata` and `scope`. **A token of another domain, a token for the REST resource, and an API token each get `401` with `error="invalid_token"`**, never `403`. An `Origin` of another site gets `403` before the token is read. A modern request with each header missing or different gets `400` with `-32020`. An unknown version gets `400` with `supported`. An unknown modern method gets `404` with `-32601`. `initialize` gets a result with a version that is served and no `Mcp-Session-Id`. A legacy `notifications/initialized` with `MCP-Protocol-Version: 2025-11-25` and no `Mcp-Method` gets `202`, never `-32020`. A legacy `tools/list` with the legacy header and no `Mcp-Method` works. A request with no version header that is not `initialize` gets `400`. A batch gets `400`. A body of 257 KB gets `413`. Every answer is `application/json`, never `text/event-stream`. No answer sets a cookie or has a CORS header. `Mcp-Name` in the Base64 form is decoded before it is compared. `server/discover`, `initialize`, `ping`, and `tools/list` write no row and add no unit.
- **Docs:** None.

### Task 11: The MCP endpoint: tools

- **Files:** `src/mcp/tools.ts`, `src/mcp/http.ts`, `test/worker/mcp-tools.test.ts`, `test/node/mcp-parity.test.ts`, `test/worker/read-budget.test.ts`, `test/worker/budget.test.ts`, `test/worker/oauth-limits.test.ts`.
- **Does:** Section 3, "Tools".
- **Tests:** Each tool gives the JSON of its REST route for the same input. The parity test runs the same calls through the script (against the test Worker) and through the endpoint and compares the results. Without the switches, the list has five tools, and a call of `create_link` or `update_link` is an unknown tool. With `mcp_create` on: a viewer's grant does not list it; an editor's grant without `links:write` does not list it; an editor's grant with it lists and runs it. `update_link` with each of `destination`, `slug`, `expires_at`, `max_clicks`, `targeting`, `password`, `status_code`, `preview`, `path_passthrough`, and `utm` changes nothing. The source test: `src/mcp/` has no `removeLink` and one call of `changeLink`. `create_link` with `password` is refused by the checker. A flagged destination is refused with `isError`. **A link that `create_link` makes has `app_hold`, and the checks run sends no request to its destination** (the fake of the outbound sender gets no call). A title, and an error message, with `Ignore previous instructions`, a control character, a right-to-left mark, and a zero-width space: no such character is in any byte of the body, and the parsed `structuredContent` has the title as stored. A title of 5,000 characters is cut. A list asks for at most 50, and 20 with `q`. **The limit:** the 11th `tools/call` of a minute and the call after 200 units give a tool result with `isError`, the seconds to wait, and HTTP `200`, and write nothing; five MCP grants of one user share the 200 units; the install limit stops MCP and REST calls together. `create_link` with channels over the budget gets the error of the REST API as a tool error. Re-posting the same `external_key` returns the same link (section 17). The rows read of each tool are the rows of its REST route plus the check, at 100 and at 5,000 links.
- **Docs:** `AGENTS.md` edit A3.

### Task 12: Admin: the approval screen

- **Files:** `admin/src/screens/Authorize.tsx`, `admin/src/app.tsx`, `admin/src/screens/Login.tsx`, `admin/src/api/client.ts`, `admin/src/styles/components.css`, `admin/test/authorize.test.tsx`, `admin/test/sign-in.test.tsx`, `test/worker/routing.test.ts`.
- **Does:** Section 3, "The approval screen".
- **Tests:** Without a session, the screen goes to `/login` with `next`, and the sign-in comes back to the same URL with every parameter. `safeNext` takes `/admin/oauth/authorize?…` and refuses `//evil.example` and `/admin/oauth/authorize/../x`. A `next` for the approval path with 4,097 characters, or with a control character, shows the error text on the sign-in page, offers no sign-in, and never goes to the links list. The screen shows the app, the domain, the resource in words, each scope, and the host of the redirect URI. A public app shows the warning "Anyone can start this request", and a confidential app does not. A loopback redirect URI shows the second warning. With 5 grants, the text about the oldest one is there. A viewer sees `links:write` disabled with its text. "Deny" is first in the tab order, and "Approve" is not focused. With an old session, there is no "Approve". Each error of the check table shows its text and never navigates, except the rows that go back to the app. The screen of an app that is not allowed has no link and no button but "Close". "Approve" sends exactly the parameters of the URL and the checked scopes. Each control has a label, and the whole flow works with a keyboard. The page has `Cross-Origin-Opener-Policy: same-origin`. `/admin/oauth/authorize` on a domain that is not the primary domain redirects (section 17).
- **Docs:** None.

### Task 13: Admin: the Apps screen

- **Files:** `admin/src/screens/Apps.tsx`, `admin/src/screens/apps/*`, `admin/src/screens/Cloudflare.tsx`, `src/routes/admin-api/cloudflare.ts`, `admin/src/components/sidebar.tsx`, `admin/src/app.tsx`, `admin/src/styles/components.css`, `admin/test/apps.test.tsx`, `admin/test/sidebar.test.tsx`, `admin/test/cloudflare.test.tsx`, `test/worker/cloudflare.test.ts`.
- **Does:** Section 3, "Admin: the Apps screen". The link form shows "Made by an app. Not checked until you save it." The warning of Q184 on the Cloudflare screen.
- **Tests:** A viewer and an editor see only "Connected apps". The owner sees all four cards. Revoke asks first and removes the row. "Register an app" has "confidential" as its default and `members` off. A new secret is in a read-only field with a label, and no live region has it. "Remove" is off until the typed name is the name of the app, and a `202` shows progress and goes on. "Allow an app by its address" shows the host of the document and of each redirect URI, and "Allow" is off until the typed host is the host of the document. "Read again" shows the old and the new hosts. The `members` switch has its text. Each switch shows the URL to paste when it is on, and `mcp_create` has its text. An old session shows the sign-in dialog. Each field has a label, and each error is tied to its field. Keyboard only. Phone width. Cloudflare: a `CLCK:` rule that blocks or challenges and matches `/api/oauth`, `/api/mcp`, or `/.well-known` shows the warning and needs the confirm; the rule is saved after it.
- **Docs:** `docs/setup.md`: the new section "Apps (OAuth)": what a grant is, the switches, how to register an app, how to allow an app by its address, what "Members may approve" opens, how to see and revoke grants, and the roles. `README.md`: the feature line.

### Task 14: The daily job and the budgets

- **Files:** `src/cron/housekeeping.ts`, `src/db/oauth-grants.ts`, `test/worker/cron.test.ts`, `test/worker/budget.test.ts`, `docs/setup.md`.
- **Does:** In the housekeeping batch of the main run, with no new D1 call: one delete statement for each domain, with `domain_id = ?`, for grants whose `expires_at` or `refresh_expires_at` passed more than one day ago and grants whose code was never exchanged and expired more than one day ago. At most 100 grants for a domain and 500 in a run, oldest first, with 8 rows planned for each, within `job.rowsLeft()`. An install with more than 50 domains takes them in turns over the days. The rest waits for the next run. An ended grant works for nothing before it is deleted: every check reads the expiry.
- **Tests:** Each of the three kinds is deleted, and a live grant is not. With a small budget, fewer are deleted, and the next run goes on. With 600 ended grants, 500 go. The job makes the same number of D1 calls as before. The rows that the run reports are the rows that D1 reports. Every statement has `domain_id`.
- **Docs:** `docs/setup.md`, "Plan limits": the rows read and written of an approval, a refresh, and an app call, the limit table with both plans, how a unit is counted, the 1.1 million rows of a day, and what the daily job deletes.

### Task 15: Tests with outside clients

- **Files:** `package.json`, `package-lock.json`, `test/worker/oauth-client-flow.test.ts`, `test/node/mcp-sdk-http.test.ts` (new).
- **Does:** Adds `oauth4webapi` as a dev package. Runs it inside the Worker test pool against the test Worker (its custom `fetch` option): discovery from the `401` of `/api/mcp`, the resource document, the issuer document with its issuer check, an authorization request with PKCE and `resource`, the approve route with a test session in place of the person, the `iss` check, the code exchange, a call, a refresh, and a revoke. Runs the official MCP client (`@modelcontextprotocol/client`, the dev package of Phase 5) against `/api/mcp` with a token, in the modern form and in the legacy form, and sets the version list of the endpoint from what this test covers.
- **Tests:** The two files above. If the MCP client cannot reach the test Worker from a Node.js test, the test starts the Worker with Wrangler's local start function on `localhost`. If that does not work either, the hand-written lines of Task 10 stay the proof, and the report says so.
- **Docs:** None.

### Task 16: Final check and docs

- **Files:** `docs/setup.md`, `README.md`, `AGENTS.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`, `docs/spec.md`, small fixes.
- **Does:**
  - Manual check in `npm run dev` with two domains (`localhost` and `two.localhost`): turn the switches on; register an app; run the whole flow with `curl` and a browser for the public and the confidential form; approve as the owner, an editor, and a viewer; change a role and call again; turn `members` off and call again; revoke as the user and as the owner; use a refresh token two times; call `/api/mcp` on both domains with a token of one; make a link with `create_link` and start the checks run.
  - **The document URLs.** For each client of the table in section 3: reads the vendor's own docs page on that day, fetches the document with `curl`, and compares `client_id` and the redirect URIs. Only a URL that passes goes into `docs/setup.md`, with the date. A URL that does not pass is left out, and the report says so.
  - Claude Code against `http://localhost:8787/api/mcp`, if it accepts a local `http` server with OAuth. The result goes into the report.
  - `npx @modelcontextprotocol/conformance` against the local endpoint, if the suite has scenarios for 2026-07-28. It is not added as a package. The result goes into the report.
  - Keyboard-only pass, contrast check (4.5:1), and phone-width check of the approval screen and the Apps screen.
  - The admin bundle before and after (target: under 20 KB more of JavaScript, raw).
  - Reads `npm run deploy` step by step for an install that has Phase 5 in production: two migrations, no new var, no new secret, no new trigger, every switch off after it. A link `.well-known` stops it before the Worker is sent.
  - Writes the owner checks of "Not verified" into `docs/setup.md` ("Check after a deploy") with exact steps, and lists them in the report as not done.
  - Writes the Phase 6 report: what was built, what was not, test results, and the open points.
- **Docs:** `docs/setup.md`: "Connect claude.ai" (a confidential app and "Use your own OAuth client"), "Connect Claude Code", "Connect ChatGPT", and "Connect another app to the API", each with the exact steps and labels that were tried, the URL to paste, what the approval screen shows, and how to revoke. The warning about text of other people, and why a link of an app is not health-checked. A troubleshooting table:

  | Problem | Cause | Fix |
  |---|---|---|
  | The client says that it cannot reach the server, or sign-in never starts | A Cloudflare rule blocks or challenges the client's servers on `/api/mcp`, `/api/oauth/*`, or `/.well-known/*`: a `CLCK:` custom rule, Browser Integrity Check, the security level, or the sign-in rate limit | Change the rule so that it does not match these paths. The Cloudflare screen warns about its own rules. |
  | The approval window stays open, or the client waits after "Approve" | The client opened the screen in a popup and waits for a message from it. The screen has `Cross-Origin-Opener-Policy: same-origin` and sends none. | Close the window when the client's own page is back. If the client cannot finish, it is not supported: tell the project. |
  | "This app is not allowed on this install" | The app uses a metadata document that the owner did not allow, or the wrong option is chosen in the client | For Claude, choose **Use your own OAuth client**. For another app, the owner allows its address in Apps. |
  | "The app sent an address that it did not register" | The app changed its redirect addresses | The owner clicks "Read again" for a document app, or adds the address to a registered app |
  | "The request of the app is too long" | The app sent more than 4,096 characters, or a `state` over 1,024 | Tell the project which app |
  | The app asks to connect again and again | It used a refresh token two times (the audit log has `oauth_refresh_reused`), or it refreshed more than 100 times in a day | Tell the project which app |
  | "Sign in again to approve" | The session is older than 15 minutes | Sign in again |
  | A member's app stopped | The owner turned "Members may approve" off, or changed the member's role | The owner decides |

  Spec edits S1 to S14. `AGENTS.md` edits A1 to A6, read again as one text.

### Edits to `docs/spec.md` and `AGENTS.md`

Phase 6 changes both on purpose. This is every change. A task that names an edit makes it in its own commit, and Task 16 makes the rest.

`docs/spec.md`:

| # | Section | Change |
|---|---|---|
| S1 | 1, Goals | New last item: "Lets a third-party app, and an AI client through a hosted MCP endpoint, get access to one domain with the user's approval (OAuth), with no token to paste." |
| S2 | 3, Stack | Two new rows. "OAuth server: written by hand in the Worker. Codes, tokens, and apps are in D1 as hashes. No package." and "MCP: a local script (`scripts/mcp.mjs`) and a hosted endpoint (`/api/mcp`), both with the tools of one core in `shared/`. No package at run time." |
| S3 | 4, Configuration | After the secrets table: "Phase 6 adds no var and no secret. Its switches are rows in `settings`, changed by the owner in the admin: `oauth` (the install), and `mcp`, `mcp_create`, `mcp_update` (each domain). All are off until the owner turns them on." |
| S4 | 5, Request routing | New step between 2 and 3: "`/.well-known/*` → the OAuth metadata of section 11. Every other path under it is `404`, never the not-found behavior of the domain." Step 4 becomes: "`/api/*` → REST API for this domain (`/api/v1`), the MCP endpoint of this domain (`/api/mcp`), and on `PRIMARY_DOMAIN` the OAuth token endpoints (`/api/oauth/*`)." The reserved list gets `/.well-known`. |
| S5 | 6, Data model | The first sentence becomes: "All tables that hold domain data have `domain_id`. `oauth_clients` is a table of the install, as `users` is: an app is known to the whole install, and each grant of it is for one domain." Rows for `oauth_clients`, `oauth_grants`, and `oauth_usage` with the columns of the migration. `write_usage` gets `oauth_units`. `links` gets `app_hold`. The `settings` row names the four keys. `links.created_by` is also the user of the grant of an app. |
| S6 | 9, Privacy rules | New items: "OAuth and the MCP endpoint store no IP address. Limits belong to a user and a domain." "The metadata document of an app is read only when the owner asks for it, through the one sender, and only its name and redirect addresses are kept." "A link that an app made, or whose destination an app changed, is not health-checked until a person saves it in the admin." |
| S7 | 10, Authentication | New items: approving an app needs a session younger than 15 minutes and is asked every time; a user approves only scopes that the user's role has; only the owner approves and uses an app that is not open to members, and turning that off stops the members' grants at once; the owner registers apps and allows a document app by typing its address and then its host, with a fresh session, and removes an app by typing its name. |
| S8 | 11, APIs | The REST API auth line becomes: "`Authorization: Bearer <token>`: an API token, or an OAuth access token for this domain's REST resource." New subsections "OAuth" (the issuer, the endpoints, the code flow with PKCE S256 only, exact redirect URIs, the required `resource`, the two resources of a domain, the formats and lifetimes, a refresh token that works one time and whose second use ends the grant, the access token of before a refresh that works to its own expiry, a wrong verifier that is refused and ends nothing, revoke, the scopes of each role read at each request, the call limits for a user and for the install, the `403` of the REST API and the `401` of the MCP endpoint for a token of another audience, no dynamic registration, no CORS) and "Hosted MCP endpoint" (the path, the switches, the transport with no state, the form decided for each request, the seven tools, no delete, the small update, the escape, the limit on `tools/call` as a tool error). The YOURLS paragraph gets: "It takes API tokens only, never OAuth tokens." |
| S9 | 12, Admin interface | Two rows in the screen table: "Apps (`/admin/apps`: connected apps for every user; for the owner, all grants, the app registry, and the switches) — No mockup. Cards in the style of `Domains.dc.html`." and "Approve an app (`/admin/oauth/authorize`) — No mockup. One card in the style of `Login.dc.html`." |
| S10 | 13, The main run and the checks run | The housekeeping step also deletes ended grants, for each domain, at most 500 in a run, in the budget. The health step skips a link with `app_hold`. |
| S11 | 16, Phases | "Phase 5" gets "(built)". New "Phase 6: Apps" with: the OAuth server, the hosted MCP endpoint, the Apps screen. "Not in Phase 6: dynamic client registration, `private_key_jwt`, CORS, an app directory, a delete tool, events for each click." |
| S12 | 17, Tests | New items: "An OAuth token for another domain or the other resource gets `403` on the REST API and `401` on the MCP endpoint." "A grant never has a scope that its user's role does not have, when it is approved and when it is used." "A refresh token that is used a second time ends its grant." "A code works one time." "`/.well-known` is refused as a slug." "The MCP endpoint has no delete tool, and its update tool changes only the title, the note, and the tags." "A call that a check refuses writes no row." "The checks run sends no request to a link that an app made." |
| S13 | 2, Non-goals | The plugin item becomes: "A plugin system. Features are built in. An OAuth app is not a plugin: it runs outside CLCK and can do only what the REST API and the MCP tools allow." The hosting item gets: "OAuth is for apps that use the owner's own install. It is not a sign-up for other people, and the project keeps no directory of apps." |
| S14 | 12, Cloudflare screen | After the lock-out rule: "A `CLCK:` custom rule that blocks or challenges and matches `/api/oauth/*`, `/api/mcp`, or `/.well-known/*` gets a warning and a confirm while `oauth` is on, because it can stop every connected app. The server does not refuse it: the owner may want to limit these paths to the addresses of one client." |

`AGENTS.md`:

| # | Change |
|---|---|
| A1 | The reserved-paths rule: the list gets `/.well-known/*`. New sentence: "The OAuth paths are under `/api/oauth` and `/admin/oauth`, and the MCP endpoint is `/api/mcp`, so no other path is reserved for them." |
| A2 | The token rule becomes: "An API token and an OAuth access token work on one domain only. Check the token's domain against the request `Host`. An OAuth access token also works on one resource only (`/api/v1` or `/api/mcp`). Its scopes are the scopes of its grant that the role of its user allows now, and it works for a user who is not the owner only while its app has `members` on: read the role and the app from D1 for each request, never from the token. A token of another domain or resource gets `403` on the REST API and `401` on the MCP endpoint. The YOURLS API takes API tokens only. The MCP endpoint takes OAuth access tokens for its own resource only." |
| A3 | New rule: "The MCP tools are in one core in `shared/`, for the script and for `/api/mcp`. There is no tool that deletes a link, and the update tool changes only `title`, `note`, and `tags`. A write tool needs the domain's switch, the scope, and the role. Every answer goes through the escape of the core. A link that an app made, or whose destination an app changed, has `app_hold` and is never health-checked until a person saves it in the admin: a tool must not be able to make the Worker send a request to a host of its choice. Never add a tool, or a field of the update tool, without the owner's approval." |
| A4 | The outbound rule: the list of kinds gets "and the metadata document of an app (`client_document`), which only the owner starts with a fresh session, from a URL that the owner typed". New sentences: "No OAuth request and no MCP request sends a request to another host. Never offer to allow an app from a request of that app." |
| A5 | New rule: "OAuth (`src/oauth/`): the authorization code flow with PKCE S256 only. No implicit grant, no password grant, no client credentials grant, no dynamic client registration, no CORS header. Redirect URIs match as exact strings (a loopback port is the one exception). Codes, access tokens, refresh tokens, and client secrets are stored as SHA-256 hashes only, and are never in a log, an error, or an audit row. A code works one time. A refresh token works one time, and a second use ends its grant. The approval screen is always shown, needs a session younger than 15 minutes, and its approve route checks the whole request again. A request without a session writes a row only with a valid code or token, or with a code or refresh token that was valid before, which ends its grant; this is intended. A valid code with a wrong verifier writes nothing. A call that any check refuses writes nothing: the limit statement has every condition in its `WHERE`. Every app call counts in the limit of its user and domain and in the limit of the install (`write_usage.oauth_units`). `oauth` and the MCP switches are off until the owner turns them on." |
| A6 | The `domain_id` rule gets: "`oauth_clients` has no `domain_id`: an app belongs to the install, as a user does. `oauth_grants` and `oauth_usage` have it, and every statement on them names one domain. Three lookups are the only exceptions, each with a `-- no-domain-filter:` comment: the grant by the hash of its code and by the hash of its refresh handle (the token endpoint has no domain), and the grant by the hash of its access handle on the REST API (so that a token of another domain gets `403`). A job for the whole install loops over the domains. A delete of more than one grant is counted behind the budget gate and has a limit. No foreign key deletes a grant." |

### Section 17 tests and where they are added

| Test | Phase 6 | Task |
|---|---|---|
| No migration makes a column with `ip` in its name | The Phase 1 test reads both new files | 2 |
| A click record has no IP value in any column | No click is written by the new code | — |
| Reserved paths are refused as slugs, in any case | `.well-known`, in the admin, both APIs, and the importers | 1 |
| A token for one domain gets `403` on another domain | An OAuth token on the REST API. On the MCP endpoint it gets `401` (Q160). | 8, 10 |
| `/login` on a non-primary domain redirects to the primary domain | Adds `/admin/oauth/authorize` and `/admin/apps` | 12 |
| Root redirect uses the configured status and URL | No change | — |
| The redirect response does not wait for the click write | No change. The redirect code is not touched. | — |
| Re-posting the same `external_key` returns the same link | Through `create_link` of the endpoint | 11 |
| 301 and 308 responses have `Cache-Control: private, max-age=90` | No change | — |
| New: a grant never exceeds the user's role | At the approve and at each use | 6, 8 |
| New: reuse of a refresh token revokes the family | | 7 |
| New: a code works one time | | 7 |
| New: no delete tool, and the small update | | 11 |
| New: a refused call writes no row | | 8, 11 |
| New: no request to a link that an app made | | 8, 11 |

## 5. Packages

Versions are the latest on npm on 2026-12-02. Nothing is added to `dependencies`.

### Added

| Package | Version | License | Where | Reason |
|---|---|---|---|---|
| `oauth4webapi` | 3.8.9 | MIT | `devDependencies`, one test file | An OAuth client that is not ours, with no dependency of its own. It checks the issuer of the metadata, `iss`, PKCE, and the form of each token answer strictly, so it finds what a hand-written server gets wrong. It uses `fetch` only, so it runs in the Worker test pool. It is never imported by `src/`, `shared/`, `scripts/`, or `admin/` (a test reads the imports). |

`@modelcontextprotocol/client` 2.4.0 (Apache-2.0) is the dev package of Phase 5 (Q145). Phase 6 uses it in one more test file. If Phase 5 did not add it, Task 15 does.

### Not added, and why

| Package | Version | License | Reason |
|---|---|---|---|
| `@cloudflare/workers-oauth-provider` | 1.4.0 | MIT | It needs a KV namespace, which the spec forbids (checked in Phase 5). |
| `agents` (`McpAgent`, `createMcpHandler`) | 0.34.1 | MIT | `McpAgent` needs a Durable Object. `createMcpHandler` needs the MCP SDK and `zod` in the Worker. |
| `@modelcontextprotocol/server`, `@modelcontextprotocol/sdk` | 2.4.0, 1.32.2 | Apache-2.0, MIT | 7 MB and `zod`, or 17 dependencies. The endpoint needs five methods and one JSON answer. |
| `@hono/mcp` | 0.4.0 | MIT | It wraps the SDK. |
| `@modelcontextprotocol/conformance` | 0.1.16 | MIT | It brings `express`, `@octokit/rest`, and the 1.x SDK. Task 16 runs it one time with `npx`, by hand. |
| `jose` or another JWT package | — | MIT | Access tokens are opaque and are looked up by hash. No JWT is made or read. `private_key_jwt` is not built. |
| A rate-limit binding of Workers | — | — | A new binding, counted for each Cloudflare location and not exact. The spec says one Worker and one D1 database. |

### Checked, no change

`hono` 4.13.23, `wrangler` 4.170.0, `@cloudflare/vitest-plugin` 1.10.2, and `vitest` 5.1.2 are the latest versions and the installed ones.

## 6. Risks and open questions

### Measurements

Measured in Task 2 with the final schema of section 2, on the local D1 of the Worker test pool (`meta.rows_read` and `meta.rows_written` of each statement, Wrangler 4.170.0), with the statements of `src/db/oauth-*.ts`. The first numbers of the plan (the first form of the schema) are replaced. `test/worker/read-budget.test.ts` runs each statement at 5 and at 500 grants of the same app on the same domain (and 500 more on another domain): no statement reads more than 3 rows more, and no statement of one grant, user, or app reads more than 30 rows.

| What | Rows written | Rows read |
|---|---|---|
| Register an app, with its audit row | 4 (2 + 2) | 6 |
| Approve, the first grant of a user on a domain and resource (the grant with its code and five indexes, the usage row, the audit row; the two statements that end a sixth grant write nothing) | 8 (5 + 0 + 0 + 1 + 2) | 26 to 54 (with 3 grants of the user) |
| Approve, the usage row is there | 7 | 32 |
| The approval counts of the screen (user, app, oldest) | 0 | 5 |
| The read of a grant by its code, with its app | 0 | 2 |
| The exchange (`UPDATE` with both token handles) | 3 | 4 |
| The read of a grant by its refresh handle, with its app, the role, and the switches | 0 | 6 |
| The first refresh (it clears the code) | 1 | 6 |
| A later refresh | 1 | 6 |
| A refresh with an old token (no row changes) | 0 | 2 |
| A counted call, the first of the hour (the limit, `last_used_at` of the grant and of the app, the install counter, the reason) | 4 (1 + 1 + 1 + 1 + 0) | 29 to 32 |
| A counted call, later in the hour | 2 (1 + 0 + 0 + 1 + 0) | 27 to 30 |
| A call that a check refuses (the same five statements) | 0 | 18 |
| The read of a grant by its access handle by itself (a call that is not counted) | 0 | 9 |
| The after-count | 2 | 2 |
| End one grant, with its audit row (the local D1 counts 1 for the delete; the plan counts 8) | 3 | 5 |
| A revoke by a person, with its audit row | 3 | 6 |
| A counted step that ends 10 grants (gate, audit row, delete, `api_rows`) | 13 (0 + 2 + 10 + 1) | 45 |
| The user's own grants on a domain | 0 | 13 (3 grants) |

What the numbers mean:

- One counted call writes 2 rows, and 4 the first time in an hour. All are counted in `write_usage.api_rows`: the install counter adds 2 and 1 for each `last_used_at` that the batch wrote now.
- One approval with its exchange: about 13 rows written (the grant and its indexes, the usage row, the audit row, the exchange).
- One grant that refreshes every hour: 24 rows written a day.
- D1 calls: a counted call is one batch of five statements; a refused call is the same batch and writes nothing.
- The check of the foreign key of `oauth_grants` when an app or a user is deleted reads through an index (see the build notes of Task 2): 1 row for an app without grants.

Not measured: CPU time on Cloudflare's servers, and anything with a real client.

### Facts that were checked

| Fact | Source (read on 2026-12-02) |
|---|---|
| The current MCP revision is 2026-07-28. Its authorization page builds on OAuth 2.1 draft 13, RFC 6750, 8414, 7591, 8707, 9728, 9207, and the Client ID Metadata Document draft 00. | modelcontextprotocol.io/specification/versioning, …/2026-07-28/basic/authorization |
| "Authorization servers and MCP clients SHOULD support OAuth Client ID Metadata Documents." Dynamic registration is "MAY" and "deprecated as of protocol version 2026-07-28". A client's order: pre-registered, then a metadata document, then dynamic registration, then ask the user. | …/2026-07-28/basic/authorization/client-registration |
| "MCP servers MUST implement OAuth 2.0 Protected Resource Metadata", by the `WWW-Authenticate` header or the well-known URI. Clients try the path form (`/.well-known/oauth-protected-resource/<path>`) and then the root. The issuer metadata is at `/.well-known/oauth-authorization-server`, and its `issuer` must be the URL that was used. | …/authorization/authorization-server-discovery |
| Clients "MUST" send `resource` in the authorization request and the token request. Servers "MUST validate that access tokens were issued specifically for them" and "MUST NOT accept or transit any other tokens". Access tokens "MUST NOT be included in the URI query string". "Invalid or expired tokens MUST receive an HTTP 401". `403` is for "invalid scopes or insufficient permissions". | …/2026-07-28/basic/authorization |
| Authorization servers "SHOULD include the `iss` parameter", and then must set `authorization_response_iss_parameter_supported`. | The same page |
| "For public clients, authorization servers MUST rotate refresh tokens." "Authorization servers MUST validate exact redirect URIs." "All redirect URIs MUST be either `localhost` or use HTTPS." Without `code_challenge_methods_supported`, a client "MUST refuse to proceed". The server "MUST clearly display the redirect URI hostname" and "SHOULD display additional warnings for `localhost`-only redirect URIs". | …/authorization/security-considerations |
| Streamable HTTP in 2026-07-28: one endpoint with POST; the answer to a request is "either `Content-Type: application/json` (a single JSON object) or `text/event-stream`"; no GET stream, no sessions, no `Last-Event-ID`; a server for this revision only answers GET and DELETE with `405` and ignores `Mcp-Session-Id`; "Servers MUST validate the `Origin` header", and an invalid one gets `403`; `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` are required and must match the body (`400`, `-32020`); an unknown method is `404` with `-32601`; a notification gets `202`. "Header requirements for notification POSTs are not defined by this revision." | …/2026-07-28/basic/transports/streamable-http |
| In 2025-11-25, the answer to a request may be `application/json`, a session ID is "MAY", a GET may get `405`, and the client sends `MCP-Protocol-Version` on every request after `initialize`. So a server with no state fits the legacy form, and the header tells the form of a request. | …/2025-11-25/basic/transports |
| The newest OAuth 2.1 draft is 17 (2026-10-31). It has no implicit grant and no password grant, requires PKCE, and requires exact redirect URI match "except for the port URI component" of a loopback URI. | datatracker.ietf.org/doc/draft-ietf-oauth-v2-1 (the first 100,000 characters) |
| The newest Client ID Metadata Document draft is 03 (2026-11-02). The URL is `https`, has a path other than `/`, no fragment, no user info, no dot segments, and should have no query. The document has no `client_secret` and no shared-secret method. Servers "MUST NOT automatically follow HTTP redirects", must not fetch special-use addresses, and should read at most 5 kilobytes. They may cache. | datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document |
| Claude (claude.ai, Desktop, mobile, Cowork, Claude Code) supports dynamic registration, a metadata document, and a client that the user enters. It picks its document only when the metadata has `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`, and "otherwise falls back to DCR". The hosted apps use the redirect URI `https://claude.ai/api/mcp/auth_callback`. Claude Code uses the document `https://claude.ai/oauth/claude-code-client-metadata` and a loopback redirect on any port, for `localhost` and `127.0.0.1`. Claude sends PKCE S256 always, needs a `401` to start sign-in, uses the first entry of `authorization_servers`, refreshes on a `401` and up to five minutes before the expiry, wants `invalid_grant` for a dead refresh token, sends form bodies to the token endpoint, and waits 10 seconds for an OAuth endpoint. The page does not give the document URL of the hosted apps. | claude.com/docs/connectors/building/authentication.md |
| The "Add custom connector" dialog has **OAuth client** with **Use Claude's published identity**, **Register automatically**, and **Use your own OAuth client** (a client ID, and a secret that can be empty). Authentication settings cannot change after the connector is added. | claude.com/docs/connectors/custom/add-unlisted.md |
| ChatGPT prefers a metadata document: `https://chatgpt.com/oauth/client.json`, with the redirect URI `https://chatgpt.com/connector_platform_oauth_redirect` for servers that return `iss`. Dynamic registration is "supported, not required". It uses PKCE S256 and sends `resource`. A custom server is added at chatgpt.com/plugins with "Add custom MCP server". | developers.openai.com/apps-sdk/build/auth, …/apps-sdk/deploy/connect-chatgpt (as summarized by the fetch tool, not read line by line) |
| Bitly: the owner registers an app and gets a client ID and a secret. The user goes to `https://bitly.com/oauth/authorize` with `client_id`, `redirect_uri`, and optional `state`. The app posts `client_id`, `client_secret`, `code`, and `redirect_uri` to `/oauth/access_token` and gets `access_token` and `login`. The page names no PKCE, no scopes, no expiry, no refresh token, and no registered redirect URI. It also has a password grant and an HTTP Basic exchange. | dev.bitly.com/docs/getting-started/authentication |
| A slug can be `.well-known`, `mcp`, or `oauth` today. `/api` and `/admin` are reserved since Phase 1. A slug cannot change. | `shared/slug.ts`, `shared/reserved.ts`, `src/links/service.ts` at `4c9dedd` |
| `auth_challenges.kind` has a `CHECK` list. `auth_events.type` and `settings` have none. The last migration on `phase-5` is `0018_import_kind.sql` (it was `0016` before the merge of `phase-4`). | `migrations/` at `45024c6` |
| SQLite prints `CHECK constraint failed: 0` for a `CHECK (0)` without a name, and `CHECK constraint failed: <name>` with a named constraint. The table name is in neither. | `sqlite3` 3.54.0, run for this revision |
| The admin shell is served for every `GET` under `/admin/*` on the primary domain with `ADMIN_CSP` (`frame-ancestors 'none'`), `X-Frame-Options: DENY`, and `Cross-Origin-Opener-Policy: same-origin`. The admin API checks `Origin` and the JSON content type on every request that changes data. `safeNext()` takes only `/admin` paths with a small set of characters and falls back to `/admin/links`. | `src/routes/admin-shell.ts`, `src/http/security-headers.ts`, `src/http/origin.ts`, `admin/src/screens/Login.tsx` |
| `checkToken()` answers `401` for an unknown or expired token, `403 wrong_domain` for a token of another domain, and `403 missing_scope`. The REST API has no rate limit. Only the owner makes API tokens. | `src/auth/api-tokens.ts`, `src/routes/api-v1/index.ts`, spec section 10 |
| The pick of the health step reads `links` in an order with no index (`src/db/links.ts`). A user removal deletes the user's rows of other tables through foreign keys. | The files at `4c9dedd` |
| `npm run deploy` runs the remote migrations before `wrangler deploy`, joined with `&&`. | `package.json` |
| `scripts/mcp.mjs` is not committed at `45024c6`. A folder `shared/mcp/` is in the working tree, not committed. | The worktree |
| Package versions and licenses of section 5. | `npm view`, 2026-12-02 |

### Risks

| # | Risk | What the plan does |
|---|---|---|
| R104 | An OAuth server written by hand can be wrong in a detail that a library has right. | One grant type, one PKCE method, opaque tokens, exact redirect URIs, and no dynamic registration keep it small. Every rule is a pure function with tests (Task 3). An outside client that checks strictly runs the whole flow (Task 15). Everything is off until the owner turns it on. |
| R105 | A person is tricked into approving an app for an attacker (the attacker starts the flow in their own Claude or ChatGPT account and sends the link). Anyone can start a request for a public app, and a shared public client such as ChatGPT's document is the same for every account. | The warning on the screen of every public app. `members` is off for every new app, so only the owner can approve until the owner opens the app, and the text of the switch says what it opens. For claude.ai the documented way is a confidential app. The screen is always shown, needs a fresh session, names the app, the domain, the scopes, and the redirect host, and has "Deny" as the default. Write needs the owner's switch too. Grants are listed and can be revoked. This lowers the risk. It does not remove it: the owner, too, can be tricked. |
| R106 | A loopback redirect URI can be taken by any program on the user's computer. | The second warning on the screen. PKCE. A registered app can be confidential and have no loopback URI. |
| R107 | A stolen refresh token. | It works one time. The next use by either side ends the grant, with an audit row. A grant ends after 90 days in any case. |
| R108 | The strict reuse rule ends a grant when a client sends the same refresh token two times by mistake (a lost answer, or two refreshes at the same time). The user must then approve again. | Q159, lead's choice. The access token of before a refresh keeps working to its own expiry (Q177), so requests that are in flight during a refresh do not fail. The audit row `oauth_refresh_reused` shows how often a grant ends this way. The owner checks have a test with two refreshes at the same time for each real client. |
| R109 | `.well-known` is a link on an install. | The check migration stops the deploy before the new Worker is sent, with the reason as the name of the constraint, and the docs say what to do (Q152). |
| R110 | The MCP spec changes fast, and claude.ai and ChatGPT can send a form that the endpoint does not serve. | Both forms are served, and the form is read from each request. The version list follows the tests with the official client. Task 10 reads the pages line by line first. The owner checks with the real clients after a deploy ("Not verified"). |
| R111 | A model with the write tools acts on text of another person (prompt injection). The hosted endpoint is easier to reach than the script. With `create_link`, a model could also put data that it read into the destination of a new link, to carry it out. | The rules of Phase 5, from one shared core: no delete, the small update, JSON-only results with the escape, cuts. Write tools need the owner's switch for the domain, the scope that the user checked, and the role. **A link of an app is not health-checked** (Q182), so the Worker never sends the data anywhere by itself: the link carries it only when a person opens the link. Safe Browsing sends hash prefixes only. A call limit that the server holds. This lowers the risk. It does not remove it: a made link is still a URL that a model can show to a person, and the client and the person who approves tool calls are the last check (R92). |
| R112 | Apps in a loop use the D1 rows of the account. | One counter for the whole install and all apps (1,000 units a day with the Free plan values, about 1.1 million rows read), limits for each user and domain that grants share, a unit that follows the rows that a call really read, 2 written rows for a call, counted in `api_rows`, and no call when the day's budget is used. A refused call writes nothing. |
| R113 | A member can now give an app access to a domain. Before Phase 6, only the owner made tokens. | A member can give only what the member's role has, and only to an app that the owner opened to members (default off). The owner sees and revokes every grant. A role change and a turned-off `members` count at the next request. |
| R114 | The stored copy of a document app is old after the app changes its redirect URIs. Sign-in then fails until the owner reads the document again. | The error names the cause. "Read again" shows the change. It fails closed. The other choice (read the document in each sign-in) lets the app, or whoever controls its host, change where codes go without the owner. |
| R115 | The owner's Cloudflare rules (Browser Integrity Check, a WAF rule, the sign-in rate limit) block the servers of Claude or ChatGPT. | The Cloudflare screen warns before it saves a `CLCK:` rule that matches the three paths (Q184). The docs have the symptom and the fix in the troubleshooting table. |
| R116 | `/api/oauth/token` and `/api/mcp` are new public paths that anybody can call. | A call without a valid code or token writes nothing and reads at most a few rows. Bodies are small and limited. No password hash runs. A cross-site `Origin` is refused. With the switches off, the paths are `404`. |
| R117 | The token endpoint has no limit for wrong guesses. | A code has about 256 bits and lives 60 seconds. A token has about 238 bits of secret. A client secret has 238 bits. Guessing cannot work, and a wrong guess writes nothing. No IP address is used, by the privacy rules. |
| R118 | Turning `oauth` off does not delete grants. | Every check reads the switch first, so nothing works while it is off. The screen says that grants stay, and the owner can revoke them one by one or remove the app. |
| R119 | The endpoint depends on a core that Phase 5 is building now. Its form can differ from what this plan expects. | Task 1 confirms the file and its exports. Task 9 adds what is missing to the core, with tests, and never copies it. |
| R120 | The limit, the role, and the app are checked in one statement with several subqueries on each call. On the Free plan, 10 ms of CPU must hold the check and the tool. The statement is not measured. | Task 2 measures it on the local D1 first (rows read and time) and changes its form if a subquery reads more than a few rows. CPU on Cloudflare's servers is an owner check. |
| R121 | `created_by` of a link that an app makes names a user, and `source` says `api`. A reader cannot tell an app's link from an API token's link by `source`. | `created_by` is null for an API token and a user for an app, and `app_hold` marks it until a person saves it. No new `source` value: it would need a rebuild of `links` (Q130). |
| R122 | A grant's scopes can be wider than what its user can do now. A list that shows the stored scopes can mislead. | The Apps screen shows the stored scopes and a note when the role now gives less, or the app is closed to members. Every check uses the role of now. |
| R123 | The approval screen is part of the admin bundle. | The screen uses the admin CSP (no inline script, no other origin). The server checks everything again at the approve. Q172 has the other option. |
| R124 | Two requests exchange the same code, or use the same refresh token, at the same instant. | One conditional `UPDATE` with the old value in its `WHERE` decides. The loser is treated as a reuse. Tests run both at the same time. |
| R125 | Phase 5 is not done, and the migration numbers move when the branches merge. | Task 1 reads the merged code and the report first, and sets the numbers. |
| R126 | A person who has an old refresh token can end a grant of somebody else. | It is intended: such a person has a stolen secret, and ending the grant is the answer. The user approves again. The audit rows name the cause. A code without its verifier ends nothing (Q183, changed during the build): the person who has it cannot use it, and the real app can. A used code ends its grant only with a request that is valid otherwise (Task 7). |
| R127 | `Cross-Origin-Opener-Policy: same-origin` on the approval screen cuts the link between a client's page and a popup. A client that waits for a message from the popup never gets one. | The policy stays (Q181): it also keeps another site from holding a handle to the admin. The flow ends with a redirect to the client, which needs no link to the opener. Real clients are an owner check, and the troubleshooting table names the symptom. |
| R128 | A link of an app is never health-checked while nobody saves it. A broken destination that an app made is not found. | The admin shows the hold on the link and in the list, and one save or "Check on the next run" by a person ends it. A check that a model can aim is worse than a link that waits for a person. |
| R129 | The after-count lets one call pass a limit: a search on a very large domain can cost 100 units when 1 was left. | Each user and domain can pass by one call a day, and the install limit by one call of each of them. On the Free plan values that is at most a few hundred thousand rows more in the worst case, and the next call is refused. The limit before the call would need the size of the domain, which costs the same rows to read. |
| R130 | The removal of a user, a domain, a redirect address, or an app now has steps (`202`). A step that stops halfway leaves a user who cannot sign in, or an app that is disabled. | Every step leaves a safe state: access is taken away first, and rows are deleted after. The same request goes on, as the delete of a webhook does. The screen shows the progress. |
| R131 | With `client_id_metadata_document_supported` always on, Claude marks "Use Claude's published identity" as detected. An owner who keeps it gets "This app is not allowed". | The docs for claude.ai say to choose **Use your own OAuth client**, and the troubleshooting table has the error. The other choice (the flag only with a document app) makes Claude look for dynamic registration, which is not there. |

### Docs and config that do not match

| Where | Problem | Fix |
|---|---|---|
| `docs/spec.md`, all sections | Phase 6 is not in the spec. Nothing on OAuth, apps, grants, or a hosted MCP endpoint. | Edits S1 to S14 |
| `docs/spec.md` section 2 | "A plugin system" and "no sign-up" are non-goals. Nothing says what an OAuth app is next to them. | S13 |
| `docs/spec.md` section 3 | "Do not use KV, Queues, Durable Objects, R2, or external databases." Phase 5 ruled out a hosted endpoint because `McpAgent` needs a Durable Object and the OAuth package needs KV. | Phase 6 keeps the rule: both are written by hand on D1. S2 says so. |
| `docs/spec.md` section 5 | The reserved list has no `/.well-known`. Step 4 says "REST API for this domain" for all of `/api/*`. | S4 |
| `docs/spec.md` section 6 | "All tables that hold domain data have `domain_id`." `oauth_clients` has none, on purpose. | S5 |
| `docs/spec.md` section 10 | "Only the owner manages … API tokens." Nothing says that a member can approve an app. | S7, Q161 |
| `docs/spec.md` section 11 | "A token works only on its own domain" is about API tokens. Nothing on resources, on roles of a token, or on which API takes which token. | S8, Q160, Q164 to Q166 |
| `docs/spec.md` section 12 | The lock-out rule of the Cloudflare screen names `/admin` and `/login` only. | S14, Q184 |
| `docs/spec.md` section 13 | The health step checks "up to 40 links (oldest `health_checked_at` first)", every link. | S10, Q182 |
| `docs/spec.md` section 16 | "Phase 5: Extras" is the last phase. | S11 |
| `docs/spec.md` section 17 | "A token for one domain gets `403` on another domain." The MCP endpoint answers `401`. | S12, Q160 |
| `docs/plan-phase-5.md`, Q143 | Option D (an endpoint with OAuth) "is ruled out by the spec". R97 says that a hosted agent "needs OAuth, which needs storage that the spec forbids". D1 is storage that the spec allows. | Phase 6 is that option, on D1. The Phase 6 report says so. |
| `AGENTS.md` | The token rule names API tokens only. The reserved list has no `/.well-known`. The outbound rule lists three kinds. The `domain_id` rule has no word on `oauth_clients`. No rule for OAuth or for the MCP tools. | Edits A1 to A6 |
| `docs/setup.md` | "Reserved paths" has no `/.well-known`. "Update" has no check before an update. No section for apps or for connecting a client. "Plan limits" has no row for app calls. "Link health" does not say that a link of an app waits. | Tasks 1, 8, 13, 14, 16 |
| `README.md` | No word on OAuth or a hosted MCP endpoint. | Tasks 13, 16 |
| `src/routes/api-v1/index.ts` | `WWW-Authenticate: Bearer realm="clck"` with no `resource_metadata`. | Task 8 |
| `admin/src/screens/Login.tsx` | `safeNext()` does not take the characters of an authorization request (`:`, `+`, `~`), and a `next` that fails goes to the links list without a word. | Task 12 |
| `src/outbound/fetch.ts` | The comment lists the three kinds of Phase 4 as the only ones. | Task 4 |
| `.claude/skills/deploy-to-cloudflare/SKILL.md` | The update step has no check for a link `.well-known`. | Task 1 |

### Mockups and the spec

No mockup has a screen for apps or for an approval. `docs/design/README.md` says the spec wins.

| Mockup | Difference | Phase 6 |
|---|---|---|
| `Main.dc.html` | The sidebar has "Integrations" and no "Apps". | A sidebar item "Apps", for every user. No "Integrations" screen. |
| `Domains.dc.html` | "API tokens" is a card of a domain. | It stays. Apps are on their own screen, because a grant belongs to a user and an app belongs to the install. |
| `Login.dc.html` | The sign-in card. | The approval screen is one card in that style. |

### Open questions

Every question has a recommendation. "Blocks" names the first task that cannot start without an answer.

| # | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q151 | **Where the new paths are.** A new first path segment is a new reserved path, and a link with that slug stops working. `mcp` and `oauth` are likely slugs. `.well-known` is not, and the discovery RFCs need it. | A. Only `/.well-known` is new. The MCP endpoint is `/api/mcp`, the token endpoints are `/api/oauth/*` on the primary domain, and the approval screen is `/admin/oauth/authorize`. B. Three new reserved paths: `/.well-known`, `/oauth`, and `/mcp`. | A. No working link can break, except one with the slug `.well-known`. | Task 1 |
| Q152 | **A link that already has the slug `.well-known`.** | A. A migration that fails on purpose stops `npm run deploy` before the new Worker is sent. The reason is the name of the constraint. The owner deletes the link and makes a new one, then deploys again. The docs give a check command to run first. B. The migration renames the link. C. No check: the link stops working with the update. | A. B changes a public address without the owner. C breaks a link without a word. | Task 1 |
| Q153 | **Switches.** | A. Everything is off after the update. The owner turns on `oauth` for the install, and `mcp`, `mcp_create`, and `mcp_update` for each domain, in the admin, with a fresh session and an audit row. B. On after the update. C. Vars in `wrangler.jsonc`, changed with a deploy. | A. An install that does not use apps has no new surface. C cannot be for one domain, and the admin cannot show it next to the URL to paste. | Task 4 |
| Q154 | **How an app becomes known.** | A. Two ways, both started by the owner in the admin: an app that the owner registers, and a document app whose URL the owner types and whose host the owner types again to confirm. Never from a request of the app: no "allow" on a refusal, and no link from a refusal to the registry. The docs list only document URLs that Task 16 confirmed. claude.ai is documented with a confidential registered app ("Use your own OAuth client"). No dynamic registration. B. As A, with a button for the owner on the refused request. C. As A, and dynamic registration that the owner opens for 15 minutes. D. Open dynamic registration, or any metadata document. | **Lead's choice: A.** The first plan had B: a request of an attacker could then lead the owner to allow the attacker's document. | Task 4 |
| Q155 | **When a metadata document is read.** | A. Only when the owner adds the app or clicks "Read again", with a fresh session, through `sendOutbound()` (5 KB, 5 seconds, no redirect, a public `https` name). The stored copy is used for every sign-in. B. In each authorization request of a signed-in user, with a cache. C. As B for any visitor. | A. No request of a user or a visitor sends a request to another host, and a change of an app's redirect URIs needs the owner. | Task 4 |
| Q156 | **Kinds of apps.** | A. Public (PKCE, no secret) and confidential (a secret with HTTP Basic or in the body, stored as a hash, replaced at once by a new one). A document app is always public. "Confidential" is the default of "Register an app". B. Confidential only. C. Also `private_key_jwt`. | A. Claude Code and ChatGPT are public clients, so B would shut them out. C needs a second fetch of keys from another host. | Task 3 |
| Q157 | **Redirect URIs.** | A. `https` with an exact string match, or loopback `http` (`127.0.0.1`, `[::1]`, `localhost`) with an exact match except the port. No custom scheme, no wildcard, no fragment. B. Also custom schemes of native apps. C. `127.0.0.1` only, not `localhost`. | A. It is the MCP rule. C would shut out Claude Code, which uses `localhost`. | Task 3 |
| Q158 | **Formats and lifetimes.** | A. Opaque tokens stored as hashes, with a handle and a secret. Code 60 seconds. Access token 60 minutes. Refresh token new at each use, dead after 30 days without a refresh. A grant ends 90 days after the approval. B. Access token 10 minutes (six times the refresh writes). C. A grant with no end, as Bitly. D. JWT access tokens (no D1 read for a check, but no revoke before the expiry, and the role could not be read fresh). | A. | Task 2 |
| Q159 | **A refresh token that is used a second time.** | A. The grant ends at once, with an audit row. No grace time. B. A grace time of 30 seconds in which the old token gives the same new tokens again. | **Lead's choice: A.** R108 names the cost, and Q177 takes away the part of it that hits requests in flight. | Task 7 |
| Q160 | **What a token is for.** | (1) A. `resource` is required. A domain has two resources, `/api/mcp` and `/api/v1`, and a token works on one. B. One resource for a domain, for both. C. `resource` is optional, and the user picks a domain on the screen. (2) A token on the wrong domain or resource: D. `403` on the REST API (spec section 17), and `401` with `WWW-Authenticate` and `invalid_token` on the MCP endpoint, as the MCP spec requires. E. `403` on both. F. `401` on both. | A, and **Lead's choice: D.** The first plan had E. The two APIs differ on purpose, and section 3 says so. With A, a token that a model holds can never delete a link through the REST API. | Task 6 |
| Q161 | **Who may approve an app.** | A. The owner always. Another user only for an app that the owner marked "Members may approve it" (default off), and only with scopes of that user's role. The mark is checked at the approve, at each call, and at each refresh, so turning it off stops the members' grants. The owner sees and revokes every grant. B. Only the owner. C. Every user for every app. | A. It is B until the owner opens an app, and then a member can give no more than the member has. | Task 6 |
| Q162 | **A fresh session to approve.** | A. Always (under 15 minutes), as for making an API token. B. Only for `links:write`. C. Never. | A. | Task 6 |
| Q163 | **Asking again.** | A. The approval screen is always shown. B. Skipped when the same user approved the same app with the same scopes before. | A. A public app cannot prove who it is, so a remembered approval could be used by another program. | Task 6 |
| Q164 | **A grant and the user's role.** | A. The scopes of a call are the scopes of the grant that the role allows now, read from D1 for each request. A removed role ends the grants of that domain, and a removed user's grants end before the user goes. B. The scopes at the approval count until the grant ends. | A. | Task 8 |
| Q165 | **OAuth tokens on the YOURLS API.** | A. Refused. B. Taken as `signature`. | A. That API has the token in the URL or the form, which OAuth 2.1 forbids, and no YOURLS client can do OAuth. | Task 8 |
| Q166 | **API tokens on the MCP endpoint.** | A. Refused: only OAuth access tokens for that MCP resource. B. Taken, with a new scope `mcp`. | A. "MCP servers MUST NOT accept or transit any other tokens." A client with a fixed token has the script. | Task 10 |
| Q167 | **Call limits.** | (1) Where: A. One row for a user, a domain, and a resource, which every grant of that user shares, and one counter for the whole install and all apps in `write_usage`, both checked in one statement that writes nothing when any check refuses. B. A counter in each grant (the first plan): five grants are five limits, and nothing bounds the install. C. A rate-limit binding of Workers. (2) What a call costs: D. 1 unit, and 1 more for each 1,000 rows that it read after the first 1,000, from D1's own count. E. A fixed weight for a search (the first plan had 10). (3) What is counted: F. Every REST request, and only `tools/call` on the MCP endpoint, where a reached limit is a tool error with the seconds to wait. G. Every MCP request, with HTTP `429`. (4) The numbers: H. The table of section 3: for a user and a domain, MCP 10 a minute and 200 units a day; REST 30 a minute and 300 units a day with the Free plan values, 60 and 2,000 with the Paid plan values; the install 1,000 units a day with the Free plan values and 100,000 with the Paid plan values. I. Other numbers. | **Lead's choice: A, D, and F.** H for the numbers: with the Free plan values, all apps together read at most about 1.1 million rows a day and write about 4,000. | Task 2 |
| Q168 | **The tools of the hosted endpoint.** | A. The seven tools of Phase 5. A write tool needs the domain's switch, the scope, and the role. The list shows only tools that the token can call. No delete tool. B. Read tools only. C. All tools, and the scopes decide. | A. | Task 11 |
| Q169 | **Shared code with the script.** | A. The endpoint uses the Phase 5 MCP core in `shared/`, which Phase 5 Tasks 10 and 11 build. What the endpoint needs and the core lacks is added to the core. B. The Worker has its own copy, and a test compares the two. | A. One place for the safety rules. Phase 5 already made the split, so Phase 6 changes no rule of it. | Task 9 |
| Q170 | **Protocol forms of the endpoint.** | A. Modern (2026-07-28) and legacy (`initialize`, 2025-11-25 and 2025-06-18), with no state, one JSON answer, no stream, no GET. The form is read from each request (`initialize`, or the value of `MCP-Protocol-Version`). The list follows the tests. B. Modern only. | A. It is not known which form claude.ai and ChatGPT send. | Task 10 |
| Q171 | **`Origin` and CORS.** | A. No CORS header anywhere. On `/api/mcp`, a request with an `Origin` that is not the domain's own gets `403`. On the token and revoke endpoints, a request with an `Origin` that is not the primary domain's own gets `403`. B. As A, and the token endpoint takes any `Origin`. C. Allow the origins of claude.ai and chatgpt.com. | A. The owner said no CORS, and the clients call from their servers. A desktop client that sends an `Origin` from its own page would be refused: it is an owner check. | Task 7 |
| Q172 | **Where the approval screen is made.** | A. A screen of the admin at `/admin/oauth/authorize`, with the admin API for the check and the approve (session, `Origin` check, JSON only, fresh session). B. A page that the Worker makes, with a form and a CSRF token, at a new path. | A. It uses the sign-in, the fresh-session flow, the CSP, and the accessible parts that exist. B needs a second CSRF defense and a new reserved path. | Task 6 |
| Q173 | **Outside clients in the tests.** | A. `oauth4webapi` (dev) for the OAuth flow, the official MCP client (dev, from Phase 5) for the endpoint, and the conformance suite by hand with `npx`. B. Only our own tests. | A. | Task 15 |
| Q174 | **Changes to the spec and `AGENTS.md`.** | Approve edits S1 to S14 and A1 to A6 as written in section 4. | Approve. | Task 1 |
| Q175 | **A link that an app makes.** | A. `created_by` is the user of the grant, and `source` is `api`. B. `created_by` is null, as for an API token. C. A new source value (a rebuild of `links`). | A. | Task 8 |
| Q176 | **Caps.** | A. 50 apps, 10 redirect URIs for an app, 5 live grants for one user, app, domain, and resource, and 20 grants for one user on one domain. Each is checked with `domain_id`. A user on many domains is bounded by the counted steps of a removal, not by a total. B. A total of 20 for a user over all domains, which needs a count with no domain in it. C. Other numbers. | A. The first plan had 100 for a user in all. | Task 2 |
| Q177 | **The access token of before a refresh.** | A. It works until its own expiry (at most 60 minutes). Only one is kept: after a second refresh, the first stops. A reuse of a refresh token, a revoke, and every other check end it at once. B. It stops at the refresh (the first plan). C. Every access token works to its expiry (a row for each token). | **Lead's choice: A.** With B, a request that is in flight during a refresh fails, and a client with two workers fails often. | Task 2 |
| Q178 | **`scope` in a refresh request.** | A. It must be a part of the scopes of the grant, and the grant then keeps only that part. B. It must be a part, and only this access token is narrower: the grant keeps its scopes (a column for the scopes of the token). C. It is refused when it differs from the grant. D. It is ignored. | A. A client that asks for less gets less, for good, with no new column. To get more, the user approves again. | Task 7 |
| Q179 | **`client_id_metadata_document_supported` in the metadata.** | A. `true`, with `none` in the methods, whenever `oauth` is on. A document that the owner did not allow is refused with a plain text. B. Only when the install has a document app (the first plan). | **Lead's choice: A.** With B, Claude and ChatGPT fall back to dynamic registration, which is not there, and the error is harder to read. R131 names the cost for claude.ai. | Task 5 |
| Q180 | **More than 100 refreshes of one grant in a day.** | A. `429` with `Retry-After`, and nothing changes. The grant is not ended. B. No limit. C. The grant ends. | A. A normal client refreshes about 24 times a day. Whether a real client reads a `429` at the token endpoint as "sign in again" is an owner check. | Task 7 |
| Q181 | **`Cross-Origin-Opener-Policy` on the approval screen.** | A. Keep `same-origin`, as every admin page. A popup of a client has no link to its opener. B. `same-origin-allow-popups`, or none, on this one path. | A. A relaxation gives another site a handle to an admin window. It is opened again only if an owner check shows that a real client cannot finish without it. | Task 12 |
| Q182 | **Health checks of links that an app made.** A health check is a `GET` from the Worker to the destination, so `create_link` could be used to send data out. | A. A link that an app made, or whose destination an app changed (both resources), has `app_hold` and is not health-checked until a person saves it in the admin or clicks "Check on the next run". The switch and the docs say why. B. Checked as every link. C. `create_link` only with `LINK_HEALTH=off`. | **Lead's choice: A.** | Task 2 |
| Q183 | **A valid code with a wrong verifier.** | A. The grant ends, with the audit row `oauth_code_failed`. B. `invalid_grant`, nothing is written, and the code stays usable for the real app (the first plan). | **Lead's choice: B** (changed during the build, after OAuth 2.1 draft 17 section 7.5.3). Ending the grant lets anyone who has only the code cancel the real app's approval, with no security gain, because the verifier cannot be guessed. | Task 7 |
| Q184 | **A `CLCK:` rule on the Cloudflare screen that blocks or challenges `/api/oauth/*`, `/api/mcp`, or `/.well-known/*`.** | A. A warning and a confirm while `oauth` is on. The rule can be saved. B. The server refuses it, as it refuses a rule that matches `/admin` or `/login`. C. Nothing. | A. The `/admin` rule exists because the owner could lock themselves out with no way back. Here the owner keeps the admin, and a rule that limits `/api/mcp` to the addresses of one client is a good rule. | Task 13 |

### Not verified

Nothing was deployed, and nothing will be: no task waits for a result from a deploy. The owner checks marked **owner** go into `docs/setup.md`, "Check after a deploy", with exact steps (Task 16).

- **A real client.** No flow was run with claude.ai, Claude Desktop, Claude Code, or ChatGPT. **Owner**, for each client, after the deploy, with the audit log open:
  - Connect with the steps of `docs/setup.md`, and note which MCP form and version it sends.
  - Whether it sends an `Origin` header to `/api/mcp` or to `/api/oauth/token` (a `403` in the client means yes).
  - Whether it opens the approval screen in a popup, and whether it finishes with `Cross-Origin-Opener-Policy: same-origin`.
  - Two refreshes at the same time: use the app from two windows when its token is 55 minutes old, and look for `oauth_refresh_reused`.
  - What it does after `invalid_grant`, after a `429` at the token endpoint (the 101st refresh), and after a tool error for a reached limit.
  - How long its authorization request is, against the limits of 4,096 characters and 1,024 for `state`.
  - Whether it accepts a server that never streams.
- **Document URLs.** The URL of Claude Code's document is from Anthropic's docs page and was not fetched. ChatGPT's is from a summary of OpenAI's page. The URL for the hosted Claude apps was not found. Task 16 confirms each, and the docs list only those.
- **ChatGPT.** Its auth page was read through a summary, not line by line. Not checked: the labels of its authentication step, whether it has a field for an own client ID, and whether it needs a scope that CLCK does not have (the page names `openid`, `email`, and `profile` for servers that list them; CLCK lists none).
- **Claude Code flags** for an own client ID, and whether Claude Code takes a local `http` server with OAuth. Task 16 tries it.
- **The check migration on D1.** That a failed statement stops `wrangler d1 migrations apply`, what Wrangler prints around D1's error, and whether the table of the file is left. Only SQLite's own error text was checked. Task 1 checks the rest on the local D1. Production D1 is expected to act the same and is not checked.
- **The limit statement.** One `UPDATE` with the grant, the app, the role, the switches, the three limits, and the budget in its `WHERE` was not run. Its rows read, and that D1 runs the mark check of the second statement in the same transaction, are measured in Task 2.
- **`meta.rows_read` of a service call** as the base of the after-count: that every statement of a tool reports it, and that the local and the production D1 count alike.
- **The Phase 5 MCP core.** It is not committed. Its file name, its exports, and whether it runs in the Worker as it is are confirmed in Task 1 and Task 9.
- **The 2026-07-28 pages, line by line**: `server/discover`, `ttlMs` and `cacheScope` for a tool list that depends on the token, the form of the version error, and the Base64 form of `Mcp-Name`. Task 10 reads them first.
- **OAuth 2.1 draft 17 after its first 100,000 characters**: the code lifetime, the reuse of codes, and the refresh token sections were not in the part that was read. The plan follows draft 13 as the MCP page cites it, and RFC 9700.
- **Bitly.** Whether its tokens expire, where a user revokes an app, and whether it compares a registered redirect URI. Its auth page names none of these. Its MCP server was not read.
- **`oauth4webapi` in the Worker test pool**, and the official MCP client against the test Worker over HTTP. Task 15 has the fallbacks.
- **The conformance suite** (`@modelcontextprotocol/conformance` 0.1.16): whether it has scenarios for 2026-07-28 and for a server with OAuth.
- **CPU time** of a token request and of an MCP call on Cloudflare's servers, and that production D1 counts the rows as the local D1 does (a delete counted 1 row locally).
- **The row numbers.** The measurement used the first form of the schema. Task 2 measures the final form.
- **Cloudflare's own handling of `/.well-known/*`** on a Worker custom domain (for example certificate checks). The plan answers `404` for every path it does not serve.
- **REST routes and roles.** That no REST route gives a viewer or an editor more than the admin does for the same data. Task 8 compares them.
- **The Phase 5 code.** It was read at `4c9dedd` and `45024c6`, before the MCP script. Task 1 reads the merged code again.

### Inputs from the Phase 5 review (lead's choices)

The Phase 5 review changed the core that this phase reuses. Task 9 reads the core as committed on `phase-5` and also does these:

1. M3 (Phase 5 review): the core keeps the legacy form inside one `Session`. The first endpoint task adds a per-request option, for example `legacyVersion` taken from `MCP-Protocol-Version`, so a stateless `/api/mcp` serves `2025-11-25` and `2025-06-18` with nothing kept between requests (Q170 A). Test: a legacy `tools/list` on a new session with the legacy header works.
2. Round B open question 2: in the core, check the type of every field that has a fixed form against the tool's `outputSchema` before shaping. Check types only, not enums, so a new API value still passes. A value of the wrong type gives `isError` `bad_answer`. In the Worker the executor is the service itself, so this mostly protects the local script from a hostile server. Do it in the core once, with a test, so both get it.
3. Round B open question 3: refuse a JSON-RPC request ID longer than 256 characters (a string) or outside the safe integer range with `-32600`, so an answer line can never grow from the ID. This goes in the core for both transports.
4. `create_link` over MCP has no `external_key` (S4); each call makes new links. The hosted endpoint keeps that.

Other Phase 5 fixes that the endpoint inherits from the core: a text is cut at 2,048 characters, and `truncated_fields` lists what was cut. The 256 KB result limit is measured on the escaped JSON. A `list_links` page is never cut; when it does not fit, the answer is `result_too_large` with the largest `limit` that fits. Keys are cut at 200 characters, and only the script or the endpoint sets `truncated`. `create_link` has no `external_key`.

## Build notes

Facts that the build found, for the later tasks. Each task adds its own part.

### Task 1

- **Migration numbers.** The last migration on `phase-6` at `8040c5a` is `0018_import_kind.sql`. So the Phase 6 files are `0019_reserved_check.sql` and `0020_oauth.sql`, as section 1 says.
- **The check migration on the local D1** (Wrangler 4.170.0, `wrangler d1 migrations apply DB --local` with a live link `.Well-Known`): the command ends with exit code 1, so `npm run deploy` stops before `wrangler deploy`. Wrangler prints `✘ [ERROR] CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_CHECK)`. The failed file is rolled back: no `phase6_reserved_check` table is left, and the file is not in `d1_migrations`. A second run fails the same way. After a soft delete of the link, the next run applies it. `applyD1Migrations()` of the test pool runs a file as one `batch()`, which is rolled back the same way, so `test/worker/migrations.test.ts` checks all of this.
- **The Phase 5 MCP core** is the folder `shared/mcp/`, six files with no runtime API:
  - `api.ts`: `ApiRequest` (`GET`, `POST`, `PATCH` only), `ApiAnswer`, `ApiClient`, `ApiFailure`, `LimitAnswer`, `CallLimiter` (`take()`), `CallLimits`, `DEFAULT_LIMITS`, `LIMIT_RANGES`, `CallCount`, `parseCallCount`, `CallRefusal`, `takeCall`.
  - `check.ts`: `JsonSchema`, `assertKnownKeywords`, `isObject`, `checkValue` (the argument checker).
  - `lines.ts`: the stdio line reader and `encodeMessage` (the script's transport; the endpoint does not need it).
  - `protocol.ts`: `MODERN_VERSIONS` (`2026-07-28`), `LEGACY_VERSIONS` (`2025-11-25`, `2025-06-18`), `SERVED_VERSIONS`, the JSON-RPC codes, `CACHE_TTL_MS`, `SERVER_INFO`, `INSTRUCTIONS`, `Message`, `SessionOptions`, `Session`, `errorMessage`, `parseErrorMessage`, `parseMessage`, `createSession`. The legacy form is kept inside one `Session` (`legacy` is set by `initialize`): Task 9 adds the per-request option of "Inputs from the Phase 5 review", item 1.
  - `text.ts`: the escape (`escapeJsonText`, `hasHidden`), the cuts (`cutText`, `TEXT_FIELD_MAX` 2,048, `KEY_MAX` 200, `RESULT_MAX_BYTES` 256 KB, `MESSAGE_MAX` 500), `project`, `shapeResult`, `cleanMessage`.
  - `tools.ts`: `ToolSwitches`, `ToolListing`, `ToolResult`, `UnknownToolError`, `DATA_NOTE`, `LIST_MAX` 50, `SEARCH_MAX` 20, `UPDATE_FIELDS` (`title`, `note`, `tags`), `TOOL_NAMES`, `redact`, `ToolHostOptions` (`api`, `limiter`, `switches`, `secrets`), `ToolHost`, `createToolHost`. A tool sends an `ApiRequest` through the injected `ApiClient`. So the endpoint can give a client that calls the services in the Worker, and a `CallLimiter` that is the limit of section 3.
- **What changed since `45024c6`** (32 commits): Phase 5 Tasks 10 to 12 (the MCP script and `shared/mcp/`, the docs), the merge of `phase-4` with its two review rounds (`0016_password_caps.sql`, `0017_bio_url_checks.sql`, the password share of the budget, Safe Browsing validity, the import-graph test of `src/routes/`), the Phase 5 review fixes of rounds A and B, and the merge of the YOURLS read fix (`1f915c9`). `scripts/mcp.mjs` is committed. Nothing in it changes a decision of this plan.
- **Spec numbering.** Edit S4 makes `/.well-known/*` step 3 of spec section 5, so the old steps 3 to 8 are 4 to 9 there and in the comments of `src/app.ts`. This plan keeps its own names ("Step 2b", "Step 3: admin", "Step 4: `/api/*`").

### Task 2

- **The indexes of `oauth_grants`.** Section 2 has `(domain_id, user_id)` and `(domain_id, client_id)`. With them, the check of the foreign key of `oauth_grants.client_id` (and of `user_id`) read every grant of the install when an app (or a user) was deleted: SQLite looks for child rows by the first column of an index, and no index started with `client_id` or `user_id` (measured: 2,009 rows at 1,000 grants for the delete of an app without grants). So the migration has `oauth_grants_domain_user (domain_id, user_id)` as planned, `oauth_grants_client_domain (client_id, domain_id)` in place of `(domain_id, client_id)` (every lookup of an app on a domain still uses both columns), and one more, `oauth_grants_user (user_id)`. A grant row now has 6 index entries (3 hash indexes and these 3), so 7 rows, under the 8 that a delete counts (`GRANT_DELETE_ROWS`). Every statement names one domain as before.
- **The three hash lookups** are `findGrantByCode()`, `findGrantByRefreshHandle()`, and `ACCESS_CHECK_SQL` (`findGrantByAccessHandle()` and the reason statement of a counted call) in `src/db/oauth-grants.ts`. `test/node/db-scope.test.ts` lists exactly these three with their reasons. Every write after one of them names the domain and the ID of the row that it read. The reason statement is the same for both resources: on the MCP endpoint, the code answers `401` for a token of another domain or resource.
- **The limit statement** (`LIMIT_SQL` in `src/db/oauth-usage.ts`) has every check of section 3 as a subquery and reads about 10 rows. The batch of a counted call is five statements (`accessBatch()`): the limit, `last_used_at` of the grant and of the app (at most one time an hour, only when the limit statement wrote this request's mark), the install counter (only with the mark; it counts the rows that the call wrote, so `api_rows` gets 2, or 4 the first time in an hour), and the reason (`AccessCheck`). The budget condition is "used rows plus the rows of the call at most `D1_WRITE_BUDGET`".
- **Caps (Q176).** The cap of 5 counts every grant of the user, app, domain, and resource, live or ended, and the cap of 20 every grant of the user on the domain: a grant that ended counts until the daily job deletes it (Task 14) or the user revokes it. So the number of rows has a bound that does not wait for the job. A sixth approval ends the oldest grant, ended ones first by age. The insert of an approval also checks, in its statement: the app is not disabled, `oauth` is on, for `mcp` the domain's `mcp` is on, and the user may hold the scopes (the owner; or a member with a role, an app with `members` on, and `links:write` only as an editor). The grant that a sixth approval ends is deleted only after the insert wrote, in the same batch.
- **The exchange and the refresh** also need, in their statements, the app not disabled and `oauth` on; the refresh also needs a user who may still hold the grant, fewer than 100 refreshes today, and both ends not passed. Both cap the end of the access token and of the refresh token at the end of the grant. A refresh clears `code_hash` and `code_challenge`.
- **Call limits** are the constants `CALL_LIMITS` in `src/db/oauth-usage.ts` (`callLimits()`), with the numbers of section 3. A unit after a call is `floor((rows read - 1,000) / 1,000)` (`afterCountUnits()`), so a search that reads about 5,000 rows costs 5 units in all.
- **Counted deletes** (`countGrantSet()`, `endGrantSetStatements()`): a set is the grants of a user, of an app, of the whole domain, or a list of IDs, always on one domain. The caller counts first and passes `min(count, 100)`; the batch is the budget gate (`apiBudgetGate()`, kind `full`), one `oauth_grants_ended` row, the delete of at most that many (oldest ID first), and the rows in `api_rows` (8 for each).
- **`deleteDomainStatements()`** has a third guard (no grant on the domain) and deletes the domain's `oauth_usage` rows. Its statements now use numbered parameters (`?1` is the domain).
- `links.app_hold` is only in `LinkRow` in this task. Setting, clearing, and reading it is Task 8.

### Task 3

The rules are in `shared/oauth.ts` (scopes, resources, redirect URIs, client ID forms, the name of an app; the admin can load it) and `src/oauth/` (`tokens.ts`, `pkce.ts`, `clients.ts`, `errors.ts`, `settings.ts`). They make no D1 call, and `test/node/oauth-rules.test.ts` runs them in Node.js. Details that the plan left open, each the most secure choice (sources read on 2026-12-02: RFC 6749, 6750, 7636, 8707, 9700, 9728, OAuth 2.1 draft 17, Client ID Metadata Document draft 03):

- **Redirect URIs.** A registered URI must be in the canonical form of the URL parser (`new URL(uri).href === uri`: a lowercase host, no default port, no dot segment, nothing that the parser escapes), because the match is an exact string match and the stored text must be the only form that matches. An `https` URI needs a host name: an IP address and a loopback host are refused there (a loopback host is for `http` only). A query is allowed, and must match exactly. A requested loopback URI must be canonical too; its port is the only part that is not compared, and `localhost`, `127.0.0.1`, and `[::1]` never match each other.
- **`scope`.** The syntax of RFC 6749 section 3.3 exactly (one space between scopes, none at an end), only known scopes, at most 200 characters. A scope sent two times counts one time. The stored form is the fixed order `links:read stats:read links:write` (`scopeText()`).
- **`resource`.** `https` and no port. In local mode only (`PRIMARY_DOMAIN` is `localhost`), `http` and a port are allowed for `localhost` and `*.localhost`. The path is compared with its case. A `%` anywhere is refused.
- **A document app's client ID URL.** The draft allows a port and says a query "SHOULD NOT" be there: both are refused, so the read uses the default port only. The draft says the server "MUST NOT normalize" the URL, so a text that the URL parser would change is refused instead of changed. `%2e` segments count as dot segments.
- **A metadata document.** `token_endpoint_auth_method` must be missing (the draft: then `none`) or `none`. Every other method is refused, `private_key_jwt` too: it is not built, so such a client would not be authenticated as it expects. `grant_types`, when there, must have `authorization_code`; `response_types`, when there, `code`. `client_name` follows the rule of an app's name: 1 to 100 characters and no hidden character (`hasHidden()` of `shared/mcp/text.ts`), so a name on the approval screen cannot hide text or look like another name. At most 5,120 bytes (5 KB), strict UTF-8. (replaced by the owner's decision of 2026-12-02, last section)
- **Client authentication.** HTTP Basic (each part form-decoded, RFC 6749 appendix B) or `client_secret_post`. Refused: both at once and a field sent two times (`invalid_request`, RFC 6749 section 5.2: "more than one mechanism"), a Basic client that differs from the body's `client_id` (`invalid_request`), another scheme in `Authorization` (`invalid_request`), a Basic value that does not decode (`invalid_client`, `401` with `WWW-Authenticate: Basic`), and no client ID (`invalid_client`). The secret is compared by its hash in constant time.
- **Formats.** Every code, token, client ID, and client secret is letters and digits only (no `-` or `_` after the prefix), so `tokenKind()` tells every kind apart by its exact form, an API token included. The hash texts are `clck-oauth-ac:`, `clck-oauth-at:`, `clck-oauth-at-handle:`, `clck-oauth-rt:`, `clck-oauth-rt-handle:`, and `clck-oauth-cs:`.
- **Answers.** Every OAuth answer has `Cache-Control: no-store`, `Pragma: no-cache`, and `X-Content-Type-Options: nosniff`. `error_description` and every quoted value of `WWW-Authenticate` keep only the characters of RFC 6749 section 5.2, cut at 200.
- **Small changes to earlier code.** `src/auth/crypto.ts` types its keys with the two secrets it reads, not with `AppEnv`, so Node.js can load its pure helpers. `SwitchKey` is in `shared/oauth.ts`.

### Task 4

The owner's routes are in `src/routes/admin-api/oauth.ts` (all behind `requireSession("owner")`; every change behind `requireFresh`; strict bodies), the steps in `src/oauth/grants.ts`, the read of a document in `src/oauth/document.ts` (the one sender of the kind `client_document`), and the switches in `src/db/oauth-settings.ts`. The answers, for Task 13:

| Route | Body | Answer |
|---|---|---|
| `GET /oauth/apps` | — | `{ apps: [{ id, clientId, kind, name, redirectUris, redirectHosts, confidential, members, disabled, documentReadAt, createdAt, updatedAt, lastUsedAt, grants }], max }` |
| `POST /oauth/apps` | `{ name, redirect_uris, confidential, members? }` | `201 { app, secret }` (`secret` null for a public app). `409 too_many_apps` at 50. |
| `PATCH /oauth/apps/:appId` | `{ name?, redirect_uris?, members?, disabled? }`; `disabled` is required with `redirect_uris` | `200 { app }`, or `202 { done: false, grantsLeft }` while grants of a removed URI are left. `409 document_app` for the name or the URIs of a document app. |
| `POST /oauth/apps/:appId/secret` | none | `{ secret }`. `409 not_confidential` for an app without a secret. |
| `DELETE /oauth/apps/:appId` | `{ confirm: <name> }` | `204`, or `202 { done: false, grantsLeft }`. `400 confirm_mismatch`, `429 budget_reached`. |
| `POST /oauth/apps/document/read` | `{ url }` | `{ clientId, host, name, redirectHosts, hash, appId }`. `400 invalid_url` (no request sent), `422 invalid_document`, `502 document_unavailable`. |
| `POST /oauth/apps/document` | `{ url, hash, confirm }`, or for "Read again" `{ url, hash, confirm, id, disabled }` | `201 { app }`, or `200 { app }` / `202` for "Read again". `409 document_changed`, `409 app_exists`. |
| `GET /oauth/settings` | — | `{ oauth, domains: [{ id, hostname, mcp, mcpCreate, mcpUpdate }] }` |
| `PUT /oauth/settings` | `{ key, on, domainId? }` (`domainId` for a domain's switch only) | `{ key, domainId, on, changed }` |

Choices that the plan left open (each the most secure one):

- **The removal of an app** writes `oauth_app_removed` first in every request of the removal (each request is the owner's confirmed action with the typed name), then disables the app (`oauth_app_disabled` when it was on), then ends at most 100 grants of the first domain that has some, and deletes the app row in the same batch when no grant is left. A request that does not fit in the budget rolls back as a whole: `429`, nothing changes, also not the disable.
- **The removal of a redirect URI** (a `PATCH`, or "Read again" of a document app) needs no state between the requests: the stored URIs stay as they were until the last step, so each request finds the grants of the removed URIs again (matched with the loopback rule, and not matched by a URI that stays). The app is disabled during the steps. The last request writes the change, and the app ends on or off as the body's `disabled` says. `disabled` is required with `redirect_uris` (and with "Read again") because the server cannot know, after the first step, whether the owner had the app off before.
- **A new secret** is only for a registered app that has one. A public app stays public: the owner registers a new confidential app (so no grant of a public app becomes a grant whose refresh needs a secret it never had).
- **A document app's name and redirect URIs** change only through "Read again". `members` and `disabled` change with `PATCH`.
- **The read of a document** sends no request for a URL that fails `clientIdUrlProblem()`. A `3xx` is an error, not followed. Only `200` is a document (the draft). The `Content-Type` of the answer is not checked, because the sender reads no header but `Location`; the body must be a JSON object. The hash is the SHA-256 (hex) of the bytes as read. "Allow" writes `oauth_app_allowed` (target: the host of the document) before it reads again, so a failed allow is in the audit log too.
- **Switches** write their audit row only when the state changes (`<key>_turned_on` or `_turned_off`, the hostname as target for a domain's switch, none for `oauth`).
- **Not built here:** the routes of "Connected apps" (`GET /domains/:domainId/oauth/grants`, with `mine=1`, and the revoke route). The database functions are there (`listUserGrants()`, `listDomainGrants()`, `revokeGrant()` in `src/db/oauth-grants.ts`). Task 6 or Task 13 adds the routes.

### Task 5

- `src/oauth/metadata.ts` has the two documents as pure functions (`authorizationServerMetadata()`, `protectedResourceMetadata()`, `resourceScopes()`) and the paths (`AUTHORIZE_PATH`, `TOKEN_PATH`, `REVOKE_PATH`, `ISSUER_METADATA_PATH`, `RESOURCE_METADATA_PATHS`). `resourceScopes("mcp", writeOn)` is also the `scope` of the MCP `401` (Task 10).
- The one D1 read is `hostSwitches()` in `src/db/oauth-settings.ts`: the domain of the host with `oauth`, `mcp`, `mcp_create`, and `mcp_update`. The issuer is `issuerOrigin()` in `src/http/host.ts` (`https://<PRIMARY_DOMAIN>`, or the request's protocol and port in local mode); every OAuth answer that names the issuer (`iss`, the documents) uses it.
- Most secure details: a well-known path with a query is `404` (no issuer or resource of the install has a query, RFC 8414 section 3, RFC 9728 section 3.1). A path is compared exactly (no slash at the end, no other case). A method other than `GET` or `HEAD` on a known host is still `405` while `oauth` is off, as in Task 1. The REST resource's `resource_name` is "CLCK links of <domain> (REST API)".

### Task 6

`checkAuthorizationRequest(db, query, user, { issuer, local })` in `src/oauth/request.ts` runs for the read, the approve, and the deny. It reads in one batch (`authorizationReads()` in `src/db/oauth-grants.ts`: the `oauth` switch, the app, and the domain of the resource with the user's role and its `mcp` switch) and then `approvalCounts()`, and writes nothing. Its result is `screen` (rows 1 to 4, no redirect), `redirect` (rows 5 to 8, back to the app with the error), `deny` (rows 9 to 11, back with `access_denied` only), or `ok` with the checked request. The routes, for Task 12 (all need a session; the two `POST` routes have the `Origin` and JSON checks):

| Route | Body | Answer |
|---|---|---|
| `GET /oauth/authorization?<query>` | — | `200 { app: { name, kind, public, documentHost }, domain: { id, hostname }, resource, scopes: [{ scope, label, allowed }], redirectHost, loopback, approvals, replaces: { approvedAt } \| null, user: { email }, fresh, grantDays }` |
| `POST /oauth/authorization/approve` | `{ query, scopes }`, fresh session | `200 { redirect_to }` (`code`, `state`, `iss`). `400 invalid_scopes` (none, unknown, or not asked), `403 scope_not_allowed` (over the role), `403 reauth_required`, `409 request_changed` (a check changed inside the batch). |
| `POST /oauth/authorization/deny` | `{ query }` | `200 { redirect_to }` with `access_denied`, also for rows 9 to 11 |

A request that does not pass answers, on all three routes: rows 1 to 4 `{ error: { code, message } }` with `404` (`oauth_off`) or `400` (`request_too_long`, `app_not_allowed`, `redirect_not_registered`), and no `redirect_to`; rows 5 to 8 `400 { error: { code: <OAuth error>, message }, redirect_to }`; rows 9 to 11 `403 { error: { code: no_access | owner_only | too_many_grants, message }, redirect_to }` (`access_denied`). `query` is the raw query of `/admin/oauth/authorize` (a `?` in front is allowed). `scopes` must be a part of the scopes in the query.

Choices that the plan left open (each the most secure one):

- **Rows 7 and 9 for a member.** A resource whose hostname is not a domain of the install gets the `deny` of row 9 (`no_access`), the same answer as a domain without a role, and a domain's `mcp` switch is read only after the role. So a member cannot learn which domains the install has (the test of Task 6). For the owner, who has every domain, an unknown hostname is `invalid_target`, as the plan says. The form of `resource` and of `scope` are checked before the domain, for everybody.
- **Row 5.** A known parameter given two times is `invalid_request`; `resource` given two times is `invalid_target` (RFC 8707 section 2); a `state` given two times is not sent back. An unknown parameter is ignored and an empty value counts as missing (RFC 6749 section 3.1). `request` and `request_uri` are `invalid_request`, as the plan says.
- **Row 2.** The query is counted as the URL parser gives it; `state` is counted after decoding.
- **The approve's scopes** must be a part of the scopes that the app asked for (`400` otherwise): the screen cannot add a scope that the app did not ask.
- **Not built here:** the "Connected apps" routes. The plan's Task 6 has only the consent routes, so they stay for Task 13, which has no server file in its list: Task 13 adds `GET /domains/:domainId/oauth/grants` (with `mine=1`) and `DELETE /domains/:domainId/oauth/grants/:id` to `src/routes/admin-api/oauth.ts`, with `listUserGrants()`, `listDomainGrants()`, and `revokeGrant()`.

### Task 7

The endpoints are `oauthEndpoints()` in `src/routes/oauth.ts`, called by the router for `/api/oauth/*` before the REST API. The order: a path other than `oauth/token` or `oauth/revoke`, or a domain that is not the primary domain, is `404` (JSON `not_found`); then the `oauth` switch (`oauthSwitchOn()`, `404` when off); then `405` for a method other than `POST`; then the `Origin` (`403 invalid_request`); then the content type (`400 invalid_request` for anything but a form); then the body (`413` over 8 KB). A failed D1 call is `500 server_error` with no value of the request. Measured on the local D1 with 300 grants of another user: an exchange reads 10 rows and writes 3, a refresh 13 and 1, an unknown code 3 and 0, a revoke 15 and 3.

Choices and deviations (each the most secure one):

- **A reuse ends a grant only for a request that is valid otherwise** (deviation from the order of the plan's steps 3 to 5, after OAuth 2.1 draft 17 section 7.5.3, which the plan had not read: "SHOULD NOT revoke any issued tokens when receiving a replayed authorization code that contains invalid parameters"). A used code ends its grant (`oauth_code_reused`) only when the request is of the grant's app (authenticated, for a confidential app), with the grant's `redirect_uri` and `resource` when sent, and with the right verifier. An old refresh token ends its grant (`oauth_refresh_reused`) only when the request is of the grant's app. Else `invalid_grant`, and nothing is written. The protection stays: the real app's next valid request ends the grant of an attacker who used the code or the token first. Q183 was built first as A (a first use of a valid code with a wrong or missing verifier ended the grant). The lead changed it to B after this task, in its own commit before Task 9: such a request gets `invalid_grant`, writes nothing, and leaves the code usable by the real app (draft 17 section 7.5.3).
- **The access handle.** A refresh keeps both handles, but only the hash of the access handle is stored. So the access handle is made from the refresh handle by a one-way function (`accessHandleFor()` in `src/oauth/tokens.ts`: SHA-256 with its own text, 22 letters and digits). An access token never tells its refresh handle, so a holder of an access token cannot send a refresh token with the right handle and a wrong secret, which ends the grant as a reuse.
- **Client authentication** runs before any read of a grant: an unknown app, a wrong or missing secret, and a public app with a secret get `401 invalid_client` and write nothing. `grant_type` is checked first (`unsupported_grant_type` for `password`, `client_credentials`, and every other value).
- **A disabled app** gets `invalid_grant` at the exchange and writes nothing, also with a wrong verifier.
- **`resource` in a refresh**, when sent, must be the grant's (`invalid_grant`, nothing written), as for the exchange.
- **The refresh limit** (`429`) uses the code `invalid_request` with `Retry-After` until 00:00 UTC.
- **A lost race.** When the exchange or the refresh statement changes no row, the grant is read again: a code that the other request used, or a refresh token that is no longer the current one, is a second use and ends the grant (the plan's "the other is step 3"); a check that changed at the same time writes nothing.
- **Revoke** ends a grant only for a token that works now (the current or the previous access token before its end, or the current refresh token), of the authenticated app. Every other token, a token of another app too, gets `200` with no body and writes nothing (RFC 7009 would refuse a token of another app; `200` tells another app nothing about a token). `token_type_hint` is ignored: each kind has its own form.
- `findGrantByCode()` and `findGrantByRefreshHandle()` also return `domain_hostname`, to compare a sent `resource`.

### Task 8

- **The check of an access token** is `checkAccessToken(db, token, needs, { count })` in `src/oauth/bearer.ts`. `needs` is `{ domainId, resource, scope, writeSwitch, d1WriteBudget, now }`. With `count: true` it is the one batch of `countCall()`; with `count: false` (an MCP request other than `tools/call`) it reads the grant only (`findGrantByAccessHandle()`) and applies the same checks in code, with no limit. The answer is `{ ok: true, grant, userId, role, scopes, counted }` or `{ ok: false, refusal, retryAfter?, grant }`. `refusalOf()` turns the reason row into one of `invalid_token`, `wrong_domain`, `wrong_resource`, `no_role`, `missing_scope`, `role_too_low`, `switch_off`, `minute_limit`, `day_limit`, `install_limit`, `budget`, and `retry` (nothing in the row explains it: `429` with `Retry-After: 1`), in the order of the plan's table. `afterCount(db, call, rowsRead)` adds the units of the rows that the call's own statements read, in one more batch, and ignores a failed batch.
- **The rows of a call** come from `meterReads(db)` in `src/db/meter.ts`: a D1 binding that adds up `meta.rows_read` of every statement and batch (`first()` runs as `all()`). The REST middleware puts it on `c.env.DB` after the check, so only the route's own statements count.
- **The REST API** (`src/routes/api-v1/index.ts`): a bearer text in the form `clck_xx_…` never reaches `checkToken()`. The context has `caller`: `{ kind: "api_token", token }` or `{ kind: "oauth", call }`. The answers: `401 unauthorized` with `WWW-Authenticate: Bearer realm="clck", resource_metadata="…", error="invalid_token"` (an API token's `401` has `resource_metadata` too while `oauth` is on, and no `error`); `403 wrong_domain`; `403 wrong_resource`; `403 missing_scope` with `WWW-Authenticate: Bearer resource_metadata="…", error="insufficient_scope", scope="…"`; `403 forbidden` with no header; `429 call_limit` (minute or day), `429 install_limit`, `429 budget_reached`, `429 try_again`, each with `Retry-After`. The stats answers are `linkStatsAnswer()` and `domainStatsAnswer()` in `src/routes/api-v1/stats.ts`, for the MCP tools.
- **Measured:** a search on a domain with 5,000 links reads 5,029 rows for the whole request and costs 5 units, at 200 links 229 rows and 1 unit. Calls until the install limit with 5,000 links: 200 calls and about 1,006,000 rows read. CPU of the request's own JavaScript (Node with a `node:sqlite` D1 shim, after the first request of the process): an exchange about 1 ms the first time and 0.3 to 0.6 ms after, a refresh 0.5 ms and 0.2 to 0.3 ms, a REST call for one link with an OAuth token 0.5 ms and 0.12 to 0.2 ms (with an API token 0.06 to 0.17 ms).
- **`app_hold`**: `Actor.app` (src/links/service.ts) marks a write of an OAuth token. A link that it makes has `app_hold = 1` (main links, channel links, bulk); a destination change by it sets `app_hold = 1` on the link and every link of its group whose destination moves; a change that keeps the destination keeps the hold. A save of a person in the admin (`source: "admin"`) clears it on the link, and on the group's links when the person moves the destination. "Check on the next run" clears it when link health is on. A channel link that a person adds gets the hold of its main link. The health pick (`healthListStatement()`) skips a held link. The admin answers of a link (the list, one link, and the `PATCH`) have `app_hold: boolean`; the REST API and the MCP outputs do not (the MCP core's output schema must match the REST schema).
- **Roles, users, and domains** (`userGrantSteps()` and `runGated()` in `src/oauth/grants.ts`, `domainsWithUserGrants()` in `src/db/oauth-grants.ts`): `PATCH /users/:id` ends the user's grants on the domains that lose the user's role in the batch of the change (the roles change in the first request); `DELETE /users/:id` ends the grants first and also deletes, in the first request, the user's sessions, trusted browsers, passkeys, TOTP, recovery codes, and memberships, so the user cannot sign in or call during the steps; `DELETE /domains/:domainId` checks the links first (a domain with links keeps its grants) and ends the grants of the domain, the last step in one batch with the removal. Each answers `202 { done: false, grantsLeft }` while grants are left (at most 100 in one request) and `429 budget_reached` with no change when the rows do not fit. The admin repeats the same request on `202` (`apiSteps()` in `admin/src/api/client.ts`).
- **REST routes and admin roles** (the comparison of the plan): every REST route asks for the role that the admin asks for the same data (`links:read` and `stats:read` for a viewer, `links:write` for an editor or the owner). No route needed a fix. `test/worker/oauth-roles.test.ts` fails for a REST route that has no row in its table.
- **YOURLS**: a `signature` in any `clck_xx_` form gets the sign-in error with no D1 call.
- Every test of `test/worker/api-v1.test.ts` runs two times, with an API token and with an OAuth access token.

### Task 9

The core is `shared/mcp/` as Task 1 found it. It ran in the Worker already (`test/worker/mcp-rest.test.ts` imports `tools.ts`), had no Node.js API, and needed no move. What the endpoint needed and did not find, each added with a test and with no change for the script (every test of the script passes with no change to its expectations):

- **The legacy form for one request (M3).** `Session.receive(message, { legacyVersion })` (`ReceiveOptions` in `protocol.ts`): a request without the modern `_meta` is served in the legacy form of that version, with nothing kept. A version that is not in `LEGACY_VERSIONS` is ignored. The script never sets it, so `initialize` still selects the legacy form of its process.
- **Request IDs (round B, question 3).** `isId()` takes a string of at most `ID_MAX` (256) characters or a safe integer. Any other ID gets `-32600` with no `id`, on both transports (the script test sends an ID of 100,000 characters).
- **The type check of an answer (round B, question 2).** `typeProblem()` in `check.ts` walks the projected answer with the output schema and checks `type` only (no enum, length, or format). A wrong type gives the tool error `bad_answer` with the place (for example `result.links[0].id`), and nothing of the answer is passed on. `truncated` and `truncated_fields` of an answer are dropped before the check, as `shapeResult()` drops them. Every tool still passes against the Worker (`mcp-rest.test.ts`).
- **A list that a host narrows.** Each tool has its REST scope (`ToolAccess`: `links:read`, `stats:read`, `links:write`), `toolAccess(name)` gives the switch and the scope of a name, and `ToolHostOptions.allow` narrows the list after the switches. A tool that `allow` refuses is not listed and is an unknown tool (`-32602`).
- **An executor of the caller.** `ApiClient.request(request, signal, call)` gets `ToolCall` (`{ tool, args }`) as a third argument. The endpoint's client picks the service by `tool`, the ID from `args`, and every other value from the request that the tool built, so the list limits and the three fields of `update_link` hold for both. The script's client ignores it. The argument is optional in the type, so a test can call a client with two.
- **Limit answers of the endpoint.** `LimitAnswer` also has `install_limit`, `budget_reached`, and `try_again` (each with the seconds), and `forbidden` (the role does not allow the tool now). A tool error has `retry_after_seconds` for every answer with seconds.
- **The HTTP rules** (the "transport hook" of the plan) are `shared/mcp/http.ts`: `requestForm(message, headers)` decides the form of one request from the request alone and gives the answer of every problem of the form or the headers; `httpStatus(answer, form)` gives the status of an answer of the session; `decodeHeaderValue()` decodes the Base64 form of `Mcp-Name`. They follow the pages that Task 10 names, which were read before this code (see Task 10). They are pure, so `test/node/mcp-http-rules.test.ts` runs them in Node.js, and `mcp-rest.test.ts` runs them in the Worker runtime.
- **The legacy notification rule** is part of `requestForm()`: a notification, and an answer of the client, get `202` whatever its headers, unless the header names a version that is not served.

Tests: `test/node/mcp-parity.test.ts` (new; Task 11 adds the comparison of the script and the endpoint), `test/node/mcp-http-rules.test.ts` (new), `test/node/mcp-source.test.ts` (no file in `src/mcp/` has a tool list, a schema, an escape, a `PATCH` body, `removeLink`, or more than one `changeLink` call), and `test/worker/mcp-rest.test.ts` (every core file loads and runs in the Worker runtime).

### Task 10

#### The read of the MCP pages (before Task 9's code)

Read line by line on 2026-12-02 from the source of the specification (github.com/modelcontextprotocol/modelcontextprotocol, the files at the last commit of `streamable-http.mdx`, `5173593`, 2026-11-18): 2026-07-28 `basic/transports/streamable-http.mdx`, `basic/transports/index.mdx`, `basic/versioning.mdx`, `basic/index.mdx` (messages, error codes, `_meta`), `server/discover.mdx`, `server/tools.mdx`, `server/utilities/caching.mdx`, and the error types of `schema/2026-07-28/schema.ts`; 2025-11-25 `basic/transports.mdx` and `basic/lifecycle.mdx`. Section 3 was right on: POST only, one JSON object or a stream for a request, `202` for a notification, no GET stream, no sessions, `405` for GET and DELETE, an `Mcp-Session-Id` ignored and never made, `Last-Event-ID` ignored, `403` for an invalid `Origin`, `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` matched with the body (`400`, `-32020`), `404` with `-32601` for an unknown method, `400` with `-32022` and `supported` for a version that is not served, `initialize` for the legacy form, and a stateless server that fits the legacy form.

Each difference from section 3, and what was built:

1. **No `MCP-Protocol-Version`.** Section 3: "`400` with the list `supported`". The page: a server that does not serve versions before 2025-06-18 "MUST reject a request without the header per Server Validation", which is `-32020` (`HeaderMismatch`, "A required standard header … is missing"). Built: `400`, `-32020`, and `data.supported`. A legacy request without the header is 2025-03-26 by the 2025-11-25 rule, which is not served, so it gets the same answer.
2. **A modern request without a required `_meta` field** (the version or `clientCapabilities`) is malformed: `-32602`, and on HTTP "MUST be `400 Bad Request`". Built in `requestForm()`. A body version that differs from the header is `-32020`.
3. **`-32022`** has `data.requested` as well as `supported` (the schema). `requested` is the header value, as printable ASCII, cut at 64 characters.
4. **A notification** that the server cannot accept gets an HTTP error, whose body "MAY" be a JSON-RPC error with no `id`. Built: `400` with `-32022` and no `id`, only for a header with a version that is not served. "Header requirements for notification POSTs are not defined by this revision", so no other header is checked. 2026-07-28 defines no client notification over HTTP (closing the stream is the cancel); a legacy `notifications/cancelled` gets `202` and does nothing, because each request is its own session.
5. **An answer of the client** (a JSON-RPC response): 2026-07-28 says a client "MUST NOT" send one; 2025-11-25 says it gets `202`. Built: `202`, as for a notification.
6. **The `403` of an `Origin`** "MAY comprise a JSON-RPC error response that has no `id`". Built so (`-32600`).
7. **`Mcp-Name` in the Base64 form** (`=?base64?…?=`): the markers are lowercase and case-sensitive; a plain value that looks like the form "MUST" be encoded by the client, so such a value is always decoded. Built strict: Base64 with padding, strict UTF-8. A form that does not decode, and a plain value with a character outside visible ASCII and inner spaces, are "a header value [that] contains invalid characters": `-32020`.
8. **`Mcp-Name` is required** for `tools/call`, `resources/read`, and `prompts/get`. Only `tools/call` is served; the other two are unknown methods (`404`, `-32601`), and their `Mcp-Name` is not checked.
9. **`Mcp-Param-{Name}`** headers mirror tool parameters marked with `x-mcp-header`. No tool has one, so no such header is "recognized", and every one is ignored.
10. **Header names have no case; values have one.** `Mcp-Method: TOOLS/CALL` does not match `tools/call` (`-32020`).
11. **`Accept`**: the client "MUST" list `application/json` and `text/event-stream`. The pages give the server no rule for it. Not checked: every answer is JSON.
12. **`tools/list` may depend on the token** ("MAY vary by the authorization presented on the request — for example, returning only the tools the caller's granted scopes permit"), and a list that depends on the caller must have `cacheScope: "private"` (caching page). The core already says `private`. `server/discover` is the same for every caller: `public`.
13. **Statelessness.** "Servers MUST NOT rely on prior requests". `initialize` is answered and forgotten; the legacy form of the next request comes from its header (M3).
14. **`initialize` with a header.** Section 3 decides the form from `initialize` or the header. A 2025-11-25 client sends the header only after `initialize`. Built: `initialize` is always the legacy form, and its header is not read (its version is in its body, and the answer is never `-32022`).
15. **A legacy request with the modern `_meta` version** in its body does not match its legacy header: `-32020`.
16. **The status of other JSON-RPC errors** is not defined. Built: `200` for an unknown tool, a bad cursor, and `-32603`, as JSON-RPC over HTTP does; `400` for `-32700`, `-32600`, `-32020`, `-32022`; `404` for `-32601` in the modern form only (section 3 keeps `200` for the legacy form).
17. **UTF-8**: "JSON-RPC messages MUST be UTF-8 encoded". Built: a body that is not strict UTF-8 is `-32700`.
18. **Cancel.** 2026-07-28: closing a stream is the cancel; 2025-11-25: a disconnect "SHOULD NOT be interpreted as the client cancelling". The endpoint opens no stream and keeps no state, so a call runs to its end.
19. `-32021` (`MissingRequiredClientCapability`) is never sent: no tool needs a client capability. `ping` is legacy only (Phase 5's finding), so a modern `ping` is `404` with `-32601`.

#### What was built

`src/mcp/http.ts` (`mcpEndpoint()`), routed in `src/app.ts` for the exact path `/api/mcp` before the plain read of the domain (`/api/mcp/` and `/api/mcp/x` stay the REST API's `404`; a query is ignored). Its first D1 call is `mcpHost()` in `src/db/oauth-settings.ts`: the whole domain row with the four switches, because the tools need the row. The order is in the comment of the file. Choices that the plan left open (each the most secure one):

- **The form of the token before the body.** A text that is not an access token (an API token, a refresh token, a code) gets `401` with `invalid_token` and no D1 call.
- **The body.** `Content-Type` must be `application/json` (`415`). `readLimitedBytes()` (new, in `src/routes/admin-api/index.ts`) reads at most 256 KB (`413`).
- **The checks of the body run before the token's D1 call**, as the plan's order says: a request with a header problem gets its `400` and makes no D1 call for the token.
- **A `tools/call` of a tool that exists is counted before its arguments are checked.** The plan's cost table has one batch for the check and the count, and the batch needs the tool's scope and switch (`toolAccess()` of the core). So a call with bad arguments costs 1 unit (the script checks arguments before its courtesy limit). A name that is not a tool reads the grant only and gets `-32602`.
- **What a refused `tools/call` gets.** `invalid_token`, `wrong_domain`, `wrong_resource`, and `no_role`: `401`. `missing_scope` and `switch_off`: the tool is not in the list of the request, so `-32602` "Unknown tool". `role_too_low`: the tool stays in the list of that request and the result is the tool error `forbidden` (section 3, the table). The limits: the tool errors `call_limit` (minute and day), `install_limit`, `budget_reached`, and `try_again`, with `retry_after_seconds` and HTTP `200`. Each writes nothing (the limit statement).
- **The tools of a request** are the tools of the domain's switches (read in the grant's row of the same batch), narrowed with `allow` to the scopes of the grant that the role allows now (`allowedScopes()`, new in `src/oauth/bearer.ts`). `checkAccessToken()` takes `scope: null` for a request that is not counted: then the scope and the role are not checked.
- **Answers.** Every message goes through `encodeMessage()` of the core (the escape, and the token as `[redacted]`), with `Content-Type: application/json`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. A `401` is the REST form (`{ "error": { "code": "unauthorized" } }`) with `WWW-Authenticate`; the other transport errors are JSON-RPC errors with no `id`. A failed D1 call is `500` with `-32603` and no detail.
- **Measured** on the local D1: `server/discover`, `initialize`, `ping`, `tools/list`, and a notification each make two D1 calls (the domain with the switches, and the grant), read under 30 rows, and write none.
- `src/mcp/tools.ts` is a stand-in in this commit: every tool answers `501 not_built`. Task 11 replaces it.

### Task 11

`src/mcp/tools.ts` (`toolClient()`) is the executor of the core for one caller. It picks the service of the tool's REST route by `call.tool`, the link ID from `call.args.id`, and every other value from the request that the core built (so the limits of a list and the three fields of `update_link` are the core's), and gives the answer in the form of the REST route. An error of a service goes through `errorResponse()` of the admin API, so the tool error has the REST status, code, message, and field. Its statements run on the metered binding of the request, and the after-count adds the units of what they read.

- **Writes** are writes of an app: `Actor` `{ userId: <grant's user>, source: "api", app: true }`, as `actorOf()` of the REST API. A link that `create_link` makes has `created_by` and `app_hold`; `update_link` never moves a destination, so it never sets the hold and keeps one that is there. Safe Browsing (`requestSafety()`), the write budget of `createLinks()`, and `deliverAfterResponse()` are those of `POST /links` and `PATCH /links/{id}`.
- **No hash function is given** to `createLinks()` or `changeLink()`: neither tool takes `password`, and a password that reached a service anyway could not be hashed (most secure; the plan's "No password hash runs").
- `src/mcp/` calls `changeLink` in one place, never `removeLink` or `createBulk`, sends no request (no `fetch`, no `sendOutbound`, no `/api/v1`), and has no tool list, schema, escape, or `PATCH` body: `test/node/mcp-source.test.ts` reads the source.
- **Measured** on the local D1, for the whole request (the domain with the switches, the counted batch, and the tool), at 100 and at 5,000 links: `list_links` 75 and 73 rows, a search 131 and 5,033, `get_link` 34, `get_link_stats` 318, `get_domain_stats` 34, `list_utm_templates` 32. Each is within 10 rows of the same REST route with an OAuth token. Only a search grows with the domain.
- **CPU** of the request's own JavaScript (Node.js with the `node:sqlite` shim, 200 links, after the first request of the process): `tools/list` 0.3 to 0.5 ms, `get_link` 0.2 to 0.5 ms, a search 0.8 ms, `get_link_stats` 0.5 ms, `update_link` 0.2 to 0.3 ms, `create_link` 0.2 to 0.3 ms, and `list_links` with 50 links 2 to 5 ms (the REST route with an API token: 0.4 to 0.7 ms). A list of 50 links is the most: the core's shaping and escaping of about 100 KB of JSON. The first request of a new process was 1 to 5 ms more. Not measured on Cloudflare's servers.

Deviations from the plan's Task 11 (each keeps the plan's intent):

- **The parity test is in the Worker test pool** (`test/worker/mcp-tools.test.ts`, "the script and the endpoint give the same result"), not in `test/node/mcp-parity.test.ts`. The script's REST client needs Node.js, and the test Worker is reachable only inside the pool. The script's side runs the core's tools with a REST client that sends each request to the Worker as `createRestClient()` builds it (its URL, query, and body are tested in `test/node/mcp.test.ts`). Every read tool, an unknown link, a bad range, a bad cursor, refused arguments, and both writes (up to their IDs, slugs, and times) give the same result. Task 15 runs the official client over HTTP. `test/node/mcp-parity.test.ts` keeps the core's parity tests of Task 9.
- **The limit, budget, and row tests of the tools** are in `test/worker/mcp-tools.test.ts`, not in `oauth-limits.test.ts`, `budget.test.ts`, and `read-budget.test.ts`: they need the MCP request helpers of that file.
- **Section 17, "Re-posting the same `external_key` returns the same link"**: `create_link` has no `external_key` (Phase 5 review S4, "Inputs from the Phase 5 review", item 4). The test shows that `create_link` refuses the key and that the REST API, with an OAuth token, returns the same link for the same key.

### Task 12

`admin/src/screens/Authorize.tsx`, routed in `admin/src/app.tsx` for the exact path `/admin/oauth/authorize` outside the sidebar frame (as `/admin/invite`). The page is the admin shell, so it has `ADMIN_CSP` (`frame-ancestors 'none'`, `script-src 'self'`), `X-Frame-Options: DENY`, and `Cross-Origin-Opener-Policy: same-origin` with no new server code (`test/worker/routing.test.ts` checks them on this path). Choices that the plan left open (each the most secure one):

- **The client ID is on the screen.** `screenView()` (src/oauth/request.ts) also returns `app.clientId` for an app that passed rows 3 and 4: the `clck_app_…` ID of a registered app, or the address of a document app, as text (never a link). A refused app's answer still has no client ID.
- **Rows 5 to 8** show the server's text and one button, "Go back to the app", with the host it goes to. The screen never redirects by itself. Rows 9 to 11 the same, with "Nothing was approved." Rows 1 to 4 show the text and only "Close" (`window.close()`, with "Close this window." for a tab that a script did not open). An error with a `redirect_to` that is not `https` or `http` is never followed.
- **"Deny" is the form's submit button** and comes first; "Approve" is `type="button"`. So Enter in the form denies. Both have the same class and size. A role that can give none of the asked scopes gets only "Deny". The query of the request is read one time from `location.search` and sent as it is.
- **"Sign in again to approve"** signs out first (as the other screens' "Sign in again"), then goes to `/login?next=<this URL>`. A `reauth_required` answer of the approve replaces "Approve" the same way.
- **`safeNext()`** (admin/src/screens/Login.tsx): `authorizeNext()` takes exactly `/admin/oauth/authorize` with a query of at most 4,096 visible ASCII characters (no space, no control character, no `#`). A `next` that starts with the path and does not pass shows "The request of the app is too long or not valid. Go back to the app and try again." with no form, no button, and no passkey request. An admin path with a `.` or `..` segment (also `%2e`) now falls back to the links list too (it was allowed before, though it stayed on the same origin).
- `ApiError` (admin/src/api/client.ts) has `redirectTo`, from `redirect_to` of an error answer.

### Task 13

The "Connected apps" routes are in `src/routes/admin-api/oauth.ts`, under `/domains/:domainId`, so the session and the domain access of `manageRoutes()` run first (a domain without a role is the same `404` as a domain that does not exist):

| Route | Who | Answer |
|---|---|---|
| `GET /domains/:domainId/oauth/grants?mine=1` | Every member | `{ grants: [GrantView], oauth }`, the user's own grants on the domain |
| `GET /domains/:domainId/oauth/grants` | Owner (`403` for others) | The same, every grant of the domain, with `userEmail` |
| `DELETE /domains/:domainId/oauth/grants/:grantId` | The user of the grant, or the owner | `204`, or `404` (another user's grant, another domain, none). No fresh session. `noFields()`. |

`GrantView` is `{ id, domainId, userId, userEmail, app: { id, name, kind, members, disabled }, resource, scopes, scopesNow, roleLimits, appClosed, state, approvedAt, lastUsedAt, endsAt, idleEndsAt }`: never a hash, a code, a token, or the redirect URI. `scopesNow` is what works now (the role of now, `members`, and a disabled app); `state` is `active`, `pending` (the code was not exchanged yet), or `ended` (the grant, its refresh token, or its code ended; the daily job deletes it). `listUserGrants()` and `listDomainGrants()` now also return `user_role` (one more join by key on `users` and `user_domains`). `revokeGrant()` was used as it was: its batch writes the audit row first.

Choices that the plan left open (each the most secure one):

- **Q184 on the server.** A `CLCK:` custom rule (`POST` and `PATCH`) that blocks or challenges a path of apps while `oauth` is on gets `409 app_paths_confirm` with the warning, before any request to Cloudflare, unless the body has `confirmAppPaths: true`. The paths are `/api/mcp` and the two resource metadata paths on every domain, and also `/api/oauth/token`, `/api/oauth/revoke`, and the issuer metadata on the primary domain (`matchesAppPaths()` in `shared/cloudflare.ts`, compared without case, any method). `GET /cloudflare/status` has `oauth`. The admin shows the warning in the confirm of the rule ("Save the rule anyway") and sends the flag; a `409` from the server opens the confirm with the warning.
- **A switch that opens more asks first** (`oauth`, `mcp`, `mcp_create`, `mcp_update`, and an app's `members`), with its text; off goes at once. Disable and Enable of an app and a new secret ask too. The switch texts and the `members` text are in `shared/oauth.ts` (`SWITCH_TEXT`, `MEMBERS_TEXT`), and `src/oauth/settings.ts` uses them.
- **The Apps screen is a lazy chunk** (`lazyScreen`, as Import and the report views). The admin entry grew by 9.2 KB raw (309.6 to 318.8 KB) with Tasks 12 and 13; the Apps chunk is 28.1 KB raw (8.9 KB gzip), loaded only on `/admin/apps`.
- **`app_hold` in the admin**: `DestinationCheck` shows "Made by an app. Not checked until you save it." for a link with `app_hold` while link health is on (the link form; the link analytics answer has no `app_hold`), and hides it after "Check on the next run".
- `apiSteps()` takes `onStep(grantsLeft)`: the removal of an app, a redirect address change, and "Read again" show "Ending app approvals: N left." in a status region.

### Task 14

The delete is in the housekeeping batch (`src/cron/housekeeping.ts`), with the statements in `src/db/oauth-grants.ts`: `endedGrantTurn()` (the read), `deleteEndedGrants()` (one domain), and the constants `ENDED_GRANT_KEEP_MS` (one day), `JOB_GRANTS_PER_DOMAIN` (100), `JOB_GRANTS_PER_RUN` (500), `JOB_GRANT_DOMAINS` (50). `planGrantDeletes()` and `endedGrantsRead()` are in `src/cron/housekeeping.ts`. A grant is deleted when `expires_at`, `refresh_expires_at`, or the `code_expires_at` of a code that was never exchanged is before the run's start minus one day: the same ends as the `ended` state of the Apps screen.

Choices that the plan left open, and one change to it (each the most secure, or closest, form):

- **Where the domains come from.** "One delete statement for each domain, with `domain_id = ?`, with no new D1 call" needs the domain IDs before the housekeeping batch. So the run's first call (the start of `cron_status`, `writeStart(job, startedAt, reads)`) has one more statement: the 50 domains of the day's turn, each with the number of its grants that ended (each count names one domain, through `oauth_grants_domain_user`). The turn is the domains in the order of their IDs, starting at `today * 50` modulo their number, so each day starts where the day before ended. The run makes the same number of D1 calls as before (a test compares them).
- **The plan is exact.** The deletes plan 8 rows only for grants that the read counted, at most 100 a domain and 500 a run, within `job.rowsLeft()`. They use the line of the read, so a delete never takes more than was counted.
- **Order in the batch.** The grants are planned before the `link_totals` fill. The fill plans 2 rows for each of up to 2,000 links (nearly always none are written), and on a full day of the Free values only about 375 rows are left after the rollup: planned after the fill, no grant would ever be deleted on such days. The webhook deliveries still come last.
- **No audit row** for a grant that the job deletes: it ended by itself, as an expired session. Its approval is in the audit log. `oauth_usage` rows stay (they belong to the user and the domain).
- **The step code stays `ok`** when the budget cuts the deletes, as for the `link_totals` fill and the webhook deliveries. The rest waits for the next run.
- **Rows read** (local D1): the turn read reads about 7 rows for each domain (412 at 60 domains, 1,252 at 200; the order of the turn) and 1 for each grant of a domain in the turn, never the grants of a domain outside it (`test/worker/budget.test.ts`). A delete reads the grants of its domain.
- **CPU** of the run's own JavaScript (Node.js with the `node:sqlite` shim, Free values, median of 5 new processes for cold and of 5 runs for warm; before is `19625e7`): a normal day (5 domains, 2,500 clicks, 20 ended grants) 1.33 ms cold and 0.24 ms warm (before 1.22 and 0.21); 60 domains with 6,000 clicks and 500 of 600 ended grants deleted 2.7 ms cold and 0.6 ms warm (before, the same data, 1.9 and 0.55); only grants (60 domains, 500 deleted) 1.3 and 0.15 (before 1.1 and 0.13); the worst click day (7,500 clicks, and 100 grants deleted: the cap of one domain) 1.38 and 0.25 (before 1.30 and 0.22). Far under 10 ms.
- **Rows of whole requests** for `docs/setup.md` (local D1, a domain of 50 links): the approval screen's read 8 read; **Approve** 28 to 31 read, 7 or 8 written; the exchange 10 and 3; a refresh 14 and 1; a revoke by the app 14 and 3; a REST call (`GET /links?limit=1`) 32 to 34 and 2 to 4; a `tools/call` of `get_domain_stats` 34 and 2 or 3; `tools/list` 11 and 0.

### Task 15

- **Packages.** `oauth4webapi` 3.8.9 is added to `devDependencies`, pinned: MIT, no dependencies, published to npm on 2026-11-20 with a provenance attestation, maintainer `panva`. `@modelcontextprotocol/client` 2.4.0 (Apache-2.0, published 2026-10-23) was there from Phase 5. Both are the latest versions on 2026-12-02. `test/node/mcp-source.test.ts` fails when a file of `src/`, `shared/`, `scripts/`, or `admin/src/` names either package, when a test file other than the three below imports one, or when one is in `dependencies` or not pinned.
- **Both clients run in the Worker test pool** (deviation from the plan's `test/node/mcp-sdk-http.test.ts`, which is `test/worker/mcp-sdk-http.test.ts`). The official MCP client has a `workerd` build, and its transport takes a `fetch`; `oauth4webapi` takes `customFetch`. Each is the test Worker (`exports.default.fetch`). So no Wrangler server is started, nothing listens on `localhost`, and no request leaves the pool: each test fails when the global `fetch` or the Worker's outbound sender is called, and when a request goes to another origin.
- **`test/worker/oauth-client-flow.test.ts`** (`oauth4webapi`): a public loopback app on the MCP resource and a confidential app on the REST resource. Discovery from the `401` (the client's own parser of `WWW-Authenticate`), the resource document (its address matches `resource_metadata`), the issuer document and its issuer check, PKCE S256 and `resource`, the screen's read and **Approve** with a test session, `iss` (a wrong or missing one is refused), the exchange with `none`, `client_secret_basic`, and `client_secret_post`, calls, a refresh (the access token of before still works), a revoke (both access tokens stop), a code used twice and a refresh token used twice (each ends the grant, with its audit row), `403 insufficient_scope` with the scope, `401` for a REST token on `/api/mcp`, and a refresh that asks for a wider scope (`invalid_scope`).
- **`test/worker/mcp-sdk-http.test.ts`** (official client): 2026-07-28, 2025-11-25, and 2025-06-18 with an access token (list, call, a tool error, an unknown tool), auto mode (it picks 2026-07-28 and reads `supportedVersions`), a client that asks for 2025-03-26 first (it gets 2025-11-25), a client of 2025-03-26 only (it cannot connect), the write tools with both switches on (`app_hold` is 1), and `401` for a REST token, an API token, and a token of another domain. Its own OAuth sign-in also runs: the `401`, both documents, PKCE, `resource`, and the scope of the `401`, the loopback redirect with a port, `iss` (it refuses a callback with another issuer, and the code stays usable), the exchange, and a refresh when a call gets `401`. No response has `Mcp-Session-Id`. A legacy client tries a `GET` for its stream, gets `405`, and goes on.
- **The version list** of the endpoint stays `2026-07-28`, `2025-11-25`, `2025-06-18` (`SERVED_VERSIONS` of `shared/mcp/protocol.ts`, shared with the script): each one runs with the official client, and the test fails when the list has a version that it does not run.
- **What the clients found.** No change to the server was needed. Two facts for the docs and the review: at the token endpoint, a wrong secret sent with HTTP Basic gets `401` with `WWW-Authenticate: Basic` (RFC 6749 section 5.2), which `oauth4webapi` reports as a challenge before it reads `invalid_client` in the body; and the official client warns unless its OAuth provider keeps the discovery state (SEP-2352), so the test's provider keeps it.
- `AGENTS.md` still says that the official client is "used only by `test/node/mcp-sdk-client.test.ts`". Task 16 names the new test files there, as A3 to A6 are read again.

### Task 16

- **The follow-ups of the lead** (items 1 to 9), each done or checked:
  1. The MCP shaping is one pass (`cd0285a`). The tool host projects an answer one time and passes the projected value to `shapeProjected()` (new in `shared/mcp/text.ts`; `shapeResult()` is `project()` and then `shapeProjected()`). The result is stringified and escaped one time, and its size is checked on that text. The lists are measured (`measure()`) only when that text does not fit; the cut and the page rule are as before. `encodeMessage()` puts the JSON of a shaped result and its text block into the line as they are (`preEncoded()`, a `WeakMap` from the structured content to its two texts), stringifies and escapes only the rest of the message, and then takes the secrets out of the whole line. The places of a cut and of a value of the wrong type are made only when there is one (`cutStrings()` and `typeProblem()` keep a walk of keys and item numbers). A field is a plain assignment unless its name is one of `Object.prototype`. `redact()` splits a text only when the secret is in it. A message whose result was not shaped, or whose text block was changed, is encoded as before. Test (`test/node/mcp.test.ts`, "puts the one JSON text of a shaped result into its line"): the line parses to the same message as the plain encoding, with the same byte length, no hidden character, and no token, also for a secret that only the transport knows.
  2. `npm run lint` has no warning (`0759014`): `refusalOf()` refuses a missing grant on its own line.
  3. The "Connected apps" routes are in `src/routes/admin-api/oauth.ts` (`GET /domains/:domainId/oauth/grants` with and without `mine=1`, and `DELETE /domains/:domainId/oauth/grants/:grantId`). `test/worker/oauth-connected.test.ts` tests each role (the own grants for every member, all grants for the owner only, `404` for the grant of another user), the `Origin` and JSON checks, and no fresh session for a revoke, as the plan says. The manual check ran them too.
  4. COOP stays `same-origin` (Q181). `docs/setup.md`, "Checks after the update with apps and the AI tools endpoint", step 1, has the owner check with claude.ai, what a failure looks like, and that the fix is a code change for the approval path, not a header that the owner edits.
  5. The admin bundle is accepted: `scripts/check-build.mjs` passes. The sizes are in the report.
  6. The manual check ran in `npm run dev` (the report). It found two small bugs of the Apps screen, fixed in `7f80832`.
  7. `AGENTS.md` names both client test files and `oauth4webapi`, and says that the script and the endpoint serve only the versions that the official client runs against them. Every planned spec and `AGENTS.md` edit is in (below).
  8. `npm audit`: 4 high findings, all `ws` 8.21.0 inside `miniflare` 5.20261129.0-beta, which pins that exact version. `wrangler` 4.170.0 and `@cloudflare/vitest-plugin` 1.10.2 are the latest versions on npm on 2026-12-02, and both use that `miniflare`. So no patch or minor update fixes it. They are dev packages: `npx wrangler deploy --dry-run --outdir … --metafile …` (no token in the environment, nothing sent) made a Worker bundle of 1,837,118 bytes from 525 inputs, none of them in `ws`, `miniflare`, or `wrangler`. Its packages are only `hono`, `isbot`, `otpauth`, `valibot`, and `@simplewebauthn/server` with its own dependencies (`@peculiar/*`, `asn1js`, `@hexagon/base64`, `@levischuck/tiny-cbor`, `pvtsutils`, `pvutils`, `reflect-metadata`, `tslib`, `tsyringe`). `npm audit fix --force` was not run: it would install `wrangler` 3.
  9. The conformance suite and Claude Code: see "Outside checks" below.
- **Edits to `docs/spec.md` and `AGENTS.md`.** S4, A1, A2, A3, and A4 were in from Tasks 1, 4, 8, and 11. Task 16 made: S1 (goals); S2 (stack: an "OAuth server" row, and the "MCP" row for the script and the endpoint); S3 (no var and no secret, the four switches); S5 (`oauth_clients` as a table of the install, the three tables, `write_usage.oauth_units` and the rows of app calls in `api_rows`, `links.app_hold`, `created_by` of a link of an app, the switch keys of `settings`, the indexes of `oauth_grants`, and no foreign key that deletes a grant); S6 (three privacy items); S7 (three items in section 10, and apps in the owner's part of the roles); S8 (the REST auth line, the YOURLS sentence, the script's line that named "a later hosted endpoint", and the new parts "OAuth" and "Hosted MCP endpoint", with Q183 as changed: "a valid code with a wrong or missing verifier is refused, writes nothing, and ends nothing"); S9 (the two screens); S10 (the housekeeping step as built: one day after their end, at most 100 a domain and 500 a run, 50 domains a run in turns, within the budget; the health step skips `app_hold`); S11 (Phases 1 to 6 built, and "Phase 6: Apps"); S12 (eight tests); S13 (the two non-goals); S14 (as built: the server answers `409 app_paths_confirm` until the confirm flag). `AGENTS.md`: A5 (the OAuth rule, as changed by Q183) and A6 (the `domain_id` rule). A1 to A6 were read again as one text.
- **The document URLs of section 3**, read and fetched on 2026-12-02 with a plain `GET` (no cookie, no token, no data of the owner). Each document was checked with CLCK's own `clientIdUrlProblem()` and `checkClientDocument()`:

  | Client | The vendor's docs | The document | Result |
  |---|---|---|---|
  | Claude Code | `claude.com/docs/connectors/building/authentication.md` names `https://claude.ai/oauth/claude-code-client-metadata`, and the redirect URIs `http://localhost/callback` and `http://127.0.0.1/callback` on any port | `200`, 317 bytes, JSON: `client_id` is the URL, `client_name` "Claude Code", those two redirect URIs, `token_endpoint_auth_method` `none`, `authorization_code` in `grant_types`, `code` in `response_types` | Passes both checks. In `docs/setup.md`, "Connect Claude Code", with the date. |
  | claude.ai, Claude Desktop, mobile, Cowork | The same page and `claude.com/docs/connectors/custom/add-unlisted.md`: the redirect URI `https://claude.ai/api/mcp/auth_callback`; **Use your own OAuth client** (a client ID, and a secret that the dialog leaves optional); **Use Claude's published identity** reads "a Client ID Metadata Document that Anthropic hosts", whose URL is not named; authentication settings cannot change after the connector is added; Anthropic's servers call from `160.79.104.0/21` | None: no URL is named | `docs/setup.md`, "Connect claude.ai": a confidential registered app and **Use your own OAuth client**, as planned. |
  | ChatGPT | `developers.openai.com/apps-sdk/build/auth.md` (it redirects to `/plugins/build/auth.md`): `https://chatgpt.com/oauth/client.json` for a server that returns `iss`, the redirect URI `https://chatgpt.com/connector_platform_oauth_redirect`, and the SEP-3149 transition: the document lists `none` and `private_key_jwt` in `token_endpoint_auth_methods_supported`, and keeps `private_key_jwt` in the legacy `token_endpoint_auth_method` | `200`, 590 bytes: `client_id` is the URL, the one redirect URI, `token_endpoint_auth_method` `private_key_jwt`, `token_endpoint_auth_methods_supported` `["none", "private_key_jwt"]`, a `jwks_uri` | The URL passes; the document is refused (`auth_method`): CLCK takes only a missing method or `none` (Task 3). Not in `docs/setup.md` as an address to allow. "Connect ChatGPT" says that it is not supported yet, and how a registered app might work (not tried). Open question 1 of the report. |
- **Outside checks.** `@modelcontextprotocol/conformance` 0.1.16 (the latest, published 2026-10-01) was unpacked in a scratch folder and read, not run. Its scenarios are for `2025-03-26`, `2025-06-18`, and `2025-11-25` only, none for `2026-07-28` (the brief's condition). Its server mode also has no option to send a bearer token, so every scenario would stop at the `401` of `/api/mcp`, and most of its server scenarios test SSE streams, which the endpoint never opens. Claude Code was not run against `npm run dev`: that changes the owner's MCP settings. Claude Code's docs say that it sends tokens to a token endpoint over `http` only on `localhost`, so the local check can work: `docs/setup.md` has it as an owner check with the exact commands (step 3).
- **Docs choices.** The plan's troubleshooting table is in `docs/setup.md` ("When an app does not connect"), with four more rows (the domain text, "Only the owner can approve this app.", "Revoke an app first.", and a call limit) and the endpoint switch as one more cause in the first row, and one row of the main table points to it. "Roll back" now says what a version before `clck-schema-0020` does (no apps, its checks run checks the links of apps, and it lets a link take `.well-known`), with a read-only command that lists the held links (open question 2 of the report). "Privacy" and "Plan limits" have a line each for apps.

## Phase 6 report

Written at the end of Task 16, on 2026-12-02. Branch `phase-6`: 15 task commits, the Q183 commit (`5e930fd`), three fix commits of Task 16, and the commit of Task 16, on top of `8040c5a` (the approved plan, cut from `phase-5` at `14ba56f`).

What was built:

- The reserved path `/.well-known`, and the check migration `0019_reserved_check.sql` that stops `npm run deploy` while a live link has that slug (Task 1, Q151, Q152).
- The schema `0020_oauth.sql` (three tables, `write_usage.oauth_units`, `links.app_hold`) and its database layer, with the three hash lookups as the only statements without `domain_id` (Task 2).
- The OAuth rules as pure functions (Task 3), the app registry with document apps and the switches (Task 4), the metadata documents (Task 5), the authorization request with the approve and deny routes (Task 6), and the token and revoke endpoints (Task 7).
- OAuth tokens on the REST API with the roles of now, the call limits in one batch that writes nothing when it refuses, the counted deletes of grants, and `app_hold` (Task 8).
- The hosted MCP endpoint `/api/mcp` on the Phase 5 core: what the core lacked (Task 9), the transport and the protocol (Task 10), and the tools (Task 11).
- The approval screen (Task 12), and the Apps screen with the "Connected apps" routes and the warning of the Cloudflare screen (Task 13, Q184).
- The deletes of ended grants in the daily job (Task 14), and the tests with two outside clients, `oauth4webapi` and the official MCP client (Task 15).
- Task 16: the three fix commits below, the manual check, the docs (`docs/spec.md` S1 to S14, `AGENTS.md` A5, A6, and the client test files, `docs/setup.md`, `README.md`, and the deploy skill), and this report.

Fix commits of Task 16:

| Commit | What it does |
|---|---|
| `0759014` | Follow-up 2. `refusalOf()` refuses a missing grant on its own line, so `npm run lint` has no warning. |
| `cd0285a` | Follow-up 1. One pass for the shape of a tool result: one projection, one `JSON.stringify` and one escape, the size checks on that text, the lists measured only when it does not fit, and the line made from that text (build notes of Task 16). |
| `7f80832` | Found in the manual check. A revoke in "Connected apps" left the same grant in "All connected apps" until a reload, and the focus went to the page body when the row was removed. Both cards reload now, and the focus goes to the heading of the card after the confirm dialog has closed. Test in `admin/test/apps.test.tsx`. |

Not built in Phase 6:

- Dynamic client registration, `private_key_jwt`, CORS, an app directory, a delete tool, a bulk tool, and events for each click (the plan).
- ChatGPT: its client document is refused (open question 1). Resolved after the report: the owner's decision of 2026-12-02 accepts it as a public app (the last section of this plan).
- The document URL of the hosted Claude apps: Anthropic's docs do not name it, so claude.ai uses a registered app.

Test results:

- 2,726 tests in 113 files (Phase 5 ended with 2,303 in 95; Task 15 had 2,724 in 113). `npm run typecheck`, `npm run lint` (no warning), `npm run build`, and `scripts/check-build.mjs` pass.
- `0759014` alone was checked in a copy of its tree: typecheck and lint pass, and 2,723 of 2,724 tests. The one that fails there runs `git check-ignore`, which needs a Git repository; the copy is not one.

Measurements:

| CPU of the request's own JavaScript (Node.js 26, the `node:sqlite` shim, 200 links with a title, a note, two tags, and UTM values; warm median: `list_links` of 50 from 20 requests in each of 5 processes, the others from 10 requests in one process) | Before (`150879e`) | After (`cd0285a`) |
|---|---|---|
| `list_links`, a page of 50 (an answer of 91 KB) | 1.90 to 1.99 ms | 0.86 to 0.92 ms |
| `list_links` with `q` (20 links) | 0.79 ms | 0.38 ms |
| `get_link_stats` | 0.47 ms | 0.28 ms |
| `get_link` | 0.20 ms | 0.15 ms |
| `tools/list` | 0.13 ms | 0.15 ms |
| REST `GET /links?limit=50` with an API token (42 KB) | 0.36 to 0.47 ms | the same |
| `list_links` of 50 as the first request of a new process | 13.0 to 13.4 ms | 11.5 to 12.5 ms |
| `list_links` of 50 as the second request of a process, after one REST request | 4.35 ms | 2.81 ms |

- The target of follow-up 1 (under 1.5 ms warm for 50 links) is met. The first request of a new Node.js process takes about 10 ms for any request: a REST list 9.8 to 10.2 ms, `get_link` 10.2 to 10.5 ms, `tools/list` 8.7 to 9.1 ms. Most of that is Node.js loading its own `Request`, `Response`, and Web Crypto on first use. `list_links` adds 1.5 to 2 ms to that floor (before: about 3 ms). Not measured on Cloudflare's servers.
- The admin build (raw, gzip):

  | | Before Phase 6 (`8040c5a`) | After Task 16 |
  |---|---|---|
  | Main script, loaded by every screen | 309.35 KB, 92.35 KB | 318.82 KB, 95.22 KB |
  | Apps chunk (on demand, `/admin/apps`) | none | 28.41 KB, 8.98 KB |
  | Styles | 30.67 KB, 6.37 KB | 31.77 KB, 6.57 KB |
  | Import chunk, link report, domain report | 71.48 KB, 6.76 KB, 3.63 KB | the same |
  | Import Web Worker | 94.33 KB | 94.35 KB |

  The main script grew 9.5 KB raw (the approval screen and the sign-in path of an app). With the Apps chunk, Phase 6 added 37.9 KB of JavaScript, raw, over the plan's target of 20 KB. The chunk loads only on the Apps screen. Accepted by the lead (follow-up 5).
- Rows read and written of the OAuth and MCP requests: the build notes of Tasks 2, 7, 11, and 14. Task 16 changes no statement.

Manual check in `npm run dev` with `localhost` and `two.localhost` (Task 16). A new local D1 in a scratch folder (`--persist-to`), migrations `0001` to `0020`, three local test users (the owner, an editor and a viewer of `localhost` with no role on `two.localhost`) with sessions signed by a random local `SESSION_SECRET`, 61 test links with `.example` destinations, `LINK_HEALTH=off`, and no Safe Browsing key, Fathom token, or Cloudflare token. The test apps had loopback redirect URIs, and a local listener on `127.0.0.1` took the redirect of the browser. No request went to another host: the endpoints send none, the one document read was refused before any request (an `http` URL), and the checks run reported 0 requests. After the check, the dev server was stopped, the session cookie was expired in the browser pane and the tab was closed, and the local database, the `.dev.vars` of the check, the cookie files, and the session SQL were deleted.

| Checked | Result |
|---|---|
| Everything off | The issuer metadata, `/api/mcp`, and `/api/oauth/token`: `404`. |
| Switches | `oauth`, `mcp` on both domains, and `mcp_create` and `mcp_update` on `localhost`: `200`, one audit row each. A session of 20 minutes: `403 reauth_required`. The editor: `403`. |
| Apps | A public app with `http://127.0.0.1/callback` and **Members may approve it**, and a confidential app with `http://localhost/cb`: `201`, the secret one time; the list has no secret and no hash. **Read the document** with an `http` URL: `400 invalid_url`, and no request. |
| Discovery | `/api/mcp` without a token: `401` with `resource_metadata` and `scope="links:read stats:read links:write"`. The resource document of `two.localhost` names its own resource, the same issuer, and no `links:write` (its write switches are off). Its issuer document: `404`. |
| The browser flow (the owner, the public app, MCP) | The approval screen at 1,066 px and at 375 px: the app, "The owner registered this app.", the client ID, both warnings, three checkboxes, "After you approve, your browser goes to 127.0.0.1.", then **Deny** and **Approve**. Keyboard only: the three checkboxes, **Deny**, and **Approve**, each with a 3 px outline. Space unchecked `links:write`, and Enter on **Approve** sent the browser to `127.0.0.1:53120/callback` with `code`, `state` (`browser-check&x=#1`, whole), and `iss=http://localhost:8787`. The exchange: `200`, `links:read stats:read`. `get_domain_stats` worked, and `tools/list` had no write tool. An unknown document client ID: "This app is not allowed on this install." and only **Close**. |
| Codes | A code used two times: `invalid_grant`, the grant ended (`oauth_code_reused`), and its token got `401 invalid_token`. A wrong verifier: `invalid_grant`; then the right verifier: `200`. |
| MCP calls | `initialize` (2025-11-25): `200`, `application/json`, no `Mcp-Session-Id`. `tools/list` in the modern form and in 2025-06-18: 7 tools each. `list_links` of 50 with a cursor. `create_link` made `app-made` with `app_hold = 1` and the owner as `created_by`. `update_link` with `destination`: refused by the checker. The token on `two.localhost`: `401 invalid_token`; on `/api/v1`: `403 wrong_resource`. |
| The REST app (confidential, Basic) | A wrong secret: `401 invalid_client` with `WWW-Authenticate: Basic`. The right one: `200`. `GET /api/v1/links`: `200`. A `POST` without `links:write`: `403` with `error="insufficient_scope", scope="links:write"`. On `two.localhost`: `403 wrong_domain`. On `/api/mcp`: `401`. As a YOURLS `signature`: `403` "Invalid username or password". A revoke by the app, then `401`. An `Origin` of another site at the token endpoint: `403`. The token endpoint on `two.localhost`: `404`. |
| The editor and the viewer | The editor approved `links:write` (members on). The viewer's screen showed `links:write` as not allowed, and its approve with it got `403 scope_not_allowed`; with the two read scopes: `200` and five tools. The viewer on `two.localhost`: `403 no_access`, with `access_denied` back to the app. The owner with a session of 20 minutes: `fresh: false`, and the approve got `403 reauth_required`. |
| A role change | The editor's `create_link` worked (`app_hold`, `created_by` 2). As a viewer: five tools, and `create_link` got the tool error `forbidden`. As an editor again: seven tools. Two `user_roles_changed` rows. |
| **Members may approve it** off, then on | The editor's token: `401`; the owner's: `200`. Then the editor's: `200`. |
| A refresh token used two times | The refresh: `200`, and the access token of before still worked. The old refresh token again: `invalid_grant`. Then the new access token got `401` and the new refresh token `invalid_grant` (`oauth_refresh_reused`). |
| Revoke | The editor: own grants 1, all grants `403`, the viewer's grant `404`, without `Origin` `403`, the own grant `204`. The owner: the viewer's grant `204`. (A `DELETE` without a JSON body gets `415`, as every change of the admin API; the admin sends `{}`.) |
| The checks run and the daily job | `checks_status`: every step `off`, 0 requests. Both links of apps kept `app_hold = 1` and had no health result. `cron_status`: every step `ok`. |
| The Apps screen at 375 px, keyboard only | No page wider than the screen (the tables scroll in their own region). 37 Tab stops in the order of the screen, each with an outline. **Register an app** by keyboard: the secret was in a read-only field labeled "Client secret of Keyboard app", in no live region, and the live region said only "The client secret is shown below. Copy it now." **Revoke** by keyboard: the dialog had the focus on **Cancel** first, then **Revoke**. Found: the other card kept the row, and the focus went to the body. Fixed in `7f80832` and checked again: both cards empty, and the focus on the heading "Connected apps" with its outline. |
| Contrast (computed from the rendered colors) | No text under 4.5:1. Lowest: 6.39:1 on the approval screen, 5.64:1 on the Apps screen. The admin has one light theme, also with a dark system setting. |
| The audit log | In order: the five switches, the two apps, the approvals, `oauth_code_reused`, `oauth_grant_revoked_by_app`, the approvals of the members, two role changes, two app changes, `oauth_refresh_reused`, and two `oauth_grant_revoked` (the editor, then the owner). |

Not checked by hand: Safari and Firefox (the `switch` attribute shows a switch in Safari only), a screen reader, a real client (claude.ai, Claude Desktop, Claude Code, ChatGPT), Claude Code against `npm run dev`, the conformance suite (build notes of Task 16), and anything on Cloudflare's servers. They are owner checks in `docs/setup.md`, or open questions.

`npm run deploy` for an install with Phase 5 in production, read step by step:

1. `check-config.mjs`: no change in Phase 6.
2. `sync-routes.mjs`: no change.
3. `npm run build`: the main script, the chunks of `/admin/assets/` (with the new Apps chunk), and the worker file of `/admin/workers/`. `check-build.mjs` passes.
4. `db:migrate:remote`: `0019_reserved_check.sql`, then `0020_oauth.sql`. (After the review: `check-reserved.mjs` runs before this step on every deploy, and the step also applies `0021_oauth_usage_user.sql` and `0022_oauth_heavy.sql`. See "Review fixes", rounds 1 and 2.) `0019` makes a table, copies at most one row into it (a live link `.well-known`), and drops it. With such a link it fails with `CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md`, the `&&` of `npm run deploy` stops before the Worker is sent, and the Phase 5 Worker goes on with every link (Task 1 checked this on the local D1). `0020` makes three tables and six indexes, and adds `write_usage.oauth_units` (`0`) and `links.app_hold` (NULL), with no row of `links` rewritten.
5. `deploy-worker.mjs`: `wrangler deploy --tag clck-schema-0020`, with both Cron Triggers as before. (After the review: the tag is `clck-schema-0022`.)

No new var, no new secret, no new Cron Trigger, no new binding, and `wrangler.jsonc` does not change. `npm install` adds one dev package (`oauth4webapi`, used by one test file). Every switch is off after the deploy: `/.well-known/*`, `/api/oauth/*`, and `/api/mcp` answer `404`, and nothing new writes a row. Between steps 4 and 5 the Phase 5 Worker runs on the new schema. Its statements name their columns, so a link that it makes has `app_hold` NULL, and a new `write_usage` row has `oauth_units` `0`. It does not know `/.well-known`, so a link with that slug made in those seconds would stop working with the new Worker (no migration checks again). `docs/setup.md` ("Update" and "Roll back") and the deploy skill (steps 4 and 10 of "Update") say what the owner does. A rollback to a Phase 5 version needs `rollback` (`clck-schema-0018` is after `0011`). `docs/setup.md` now says what such a version does with apps (open question 2).

Decisions made during the build (lead, under the owner's standing instruction):

1. Q154 A, Q159 A, Q160 D, Q167 A/D/F/H, Q177 A, Q179 A, Q182 A: the lead's choices of the plan.
2. Q183 changed to B (`5e930fd`, after OAuth 2.1 draft 17 section 7.5.3): a valid code with a wrong or missing verifier gets `invalid_grant`, writes nothing, and stays usable by the real app. There is no `oauth_code_failed`.
3. Task 2: the indexes `oauth_grants_client_domain (client_id, domain_id)` and `oauth_grants_user (user_id)`, so that the foreign-key check of a removed app or user reads through an index.
4. Task 6: for a member, an unknown hostname in `resource` gets the same `no_access` as a domain without a role, and the `mcp` switch is read after the role.
5. Task 7: a reuse ends a grant only for a request that is valid otherwise; a revoke answers `200` for a token of another app and ends nothing; a disabled app gets `invalid_grant` at the exchange; the access handle is a one-way function of the refresh handle; the refresh limit is `429 invalid_request` with `Retry-After`.
6. Task 8: a removed user loses sessions, trusted browsers, passkeys, TOTP, recovery codes, and memberships in the first step, so nobody signs in during the steps.
7. Task 10: a `tools/call` of a tool that exists is counted before its arguments are checked (the plan's one batch); a request without `MCP-Protocol-Version` gets `-32020` with `data.supported` (the rule of the MCP page).
8. Task 14: the domains of the deletes come from one more statement in the run's first D1 call (no new call), and the grant deletes are planned before the `link_totals` fill.
9. Task 16: the one-pass shape of follow-up 1, the two fixes of the Apps screen, and ChatGPT left out of the docs as an address to allow.

Deviations from the plan:

- The spec's step numbers: `/.well-known/*` is step 3 of spec section 5, and the old steps 3 to 8 are 4 to 9 (Task 1).
- Task 10 built the 19 differences that the read of the MCP pages found (build notes of Task 10).
- Tests in other files than the plan named: the MCP parity, limit, budget, and row tests in `test/worker/mcp-tools.test.ts` (Task 11); both outside clients in the Worker test pool, `test/worker/mcp-sdk-http.test.ts` and `test/worker/oauth-client-flow.test.ts` (Task 15). Section 17's `external_key` test is the REST API's idempotent key with an OAuth token, because `create_link` has no `external_key` (Phase 5 S4).
- The admin bundle: 37.9 KB more JavaScript in all, over the target of 20 KB (the main script +9.5 KB). Accepted.
- Task 16: the conformance suite was not run (no `2026-07-28` scenarios, and no way to send a token). Claude Code was not run (the owner's settings). "Connect ChatGPT" says that it is not supported yet, because its document does not pass. The checks with a real client are owner checks. The approvals of the owner, an editor, and a viewer ran through the admin API with test sessions, and through the browser for the owner.

What needs the owner after a deploy (`docs/setup.md`, "Checks after the update with apps and the AI tools endpoint", with exact steps; none of them was done in this phase):

1. **Before the update**: the read-only check for a live link `.well-known` ("Update").
2. **claude.ai**: connect it with a registered confidential app and **Use your own OAuth client**. The approval window must come back after **Approve** (COOP `same-origin`, Q181); what a failure looks like, and that a fix is a code change.
3. **Claude Code**: allow its document by its address, `claude mcp add --transport http clck https://<domain>/api/mcp`, `/mcp`, then `claude mcp logout clck`. Optionally the same against `npm run dev`.
4. **ChatGPT**: whether it takes a client ID and a secret for a custom MCP server.
5. **For each client**: an `Origin` header (`403`), two refreshes at the same time (`oauth_refresh_reused`), what it does after a revoke and a limit, and the length of its request.
6. **Safari and Firefox**: the approval screen and the Apps screen with the keyboard.
7. The checks of Phase 5 and Phase 4 ("Update"), if they are not done yet.

Open questions:

1. **ChatGPT's client document.** It keeps `token_endpoint_auth_method: "private_key_jwt"` as a legacy preference, and lists `["none", "private_key_jwt"]` in `token_endpoint_auth_methods_supported` (SEP-3149). CLCK refuses any method but `none`. Options: A. Accept a document whose plural list has `none`, as a public app with PKCE like every document app. CLCK's metadata lists no `private_key_jwt`, so by OpenAI's own rule ChatGPT uses `none`. It is a small change in `checkClientDocument()` with tests, and the docs then get the address. B. Keep it refused, and wait for the owner's check of a registered app in ChatGPT. Recommendation: A, in the review round, if ChatGPT matters to the owner. **Resolved: the owner's decision on 2026-12-02 is A** ("Yes, accept ChatGPT"). Built in the most secure form: see "Owner's decision: ChatGPT's client document" at the end of this plan.
2. **A rollback to a version before `clck-schema-0020`.** Its checks run does not know `app_hold`, so it sends health requests to the links that apps made. `docs/setup.md` says to look at those links first, with a read-only command. Option: `npm run cf -- rollback` asks for a second typed text for such a target while a live link has `app_hold`, as it does with `turn off link rules`. Recommendation: add it in the review round. Done in round 2 (Q1): the text is `turn off app holds`, for every target before `clck-schema-0020`, whether or not a link has `app_hold`.
3. **`ws` in `miniflare`** (4 high findings, dev only, not in the Worker bundle). Option: an `overrides` entry that lifts `ws` to 8.23.1 under `miniflare`, with every check run again; it goes against the exact pin of `miniflare`. Recommendation: wait for a `miniflare` release.
4. **The conformance suite**: run it when a release has `2026-07-28` scenarios and a way to send a bearer token.
5. **Small things of the Apps screen**, not changed: after **Register the app** the focus stays on the button (the live region names the secret field), and the switch of each app row has the same label, **Members may approve it**, inside the row of its app.
6. **Still not verified** (section 6, "Not verified"): every real client, CPU time and row counts on Cloudflare's servers, Cloudflare's own handling of `/.well-known/*` on a Worker custom domain, and OAuth 2.1 draft 17 after its first 100,000 characters.

## Review fixes, round 1 (grants, holds, admin)

The findings are in the review of Phase 6 (four reviewers: the OAuth server, the resource side, D1 cost, and conformance). Round 1 fixed O1 to O4, R1 to R4, C5 to C7, F1 to F3, F5, and Q2. Round 2 has C2 to C4, C8, Q1, F4, and F6. C1 is a separate backport. Each fix has a test that fails without it: each one was reverted one time, and the test named below failed.

### `e4c53b9` Never revive a grant when a role comes back, and end every grant with its role

- **O1.** A grant of a user who is not the owner counts only while the role row is as old as the grant: `user_domains.created_at <= oauth_grants.created_at` (`roleBeforeGrantSql()` in `src/db/oauth-grants.ts`). It is in:
  - `holderSql()`: the approval, the code exchange, and the refresh statement
  - the limit statement (`LIMIT_SQL` in `src/db/oauth-usage.ts`; this is the only change to that file)
  - the `member_role` of the reason row (`ACCESS_CHECK_SQL`), which `roleOf()` reads for the REST API and the MCP endpoint
  - the read of a refresh (`findGrantByRefreshHandle()`)
  - the lists of the Apps screen, so a grant that no role covers shows that it gives nothing
- A role change on a kept row keeps `created_at` (`replaceUserDomains()` did this already). A test holds it: editor, viewer, and editor again keeps the grant, with the scopes of the role.
- The user `PATCH` also ends the grants that no role row covers, on every domain, before it inserts a role row.
- **O2.** A role removal, and the removal of a user, end every grant of the user on the domains in their own batch (`endUserGrantsStatements()`), with no `LIMIT` from an earlier read. The delete names the domains that lose a role row and the domains with a grant that no role covers. The code exchange has `holderSql()`, as the refresh has.
  - The gate counts 20 grants of 8 rows for each domain that had grants at the read. `api_rows` gets the rows of the grants that really end, counted in the batch.
  - A change from the lead's text: a domain with no grant at the read is in the delete, and not in the gate. So the removal of a role with no grants is never refused at the budget. A grant that arrives on such a domain in that moment ends with at most 160 rows that the gate did not count; they are in `api_rows`.
  - The last statement of the role change counts the grants that no role covers. While it is not 0, the answer is `202`, and the next request ends them.
  - A user and a role now take one request. The `202` steps stay for an app, a redirect URI, and a domain.
- **O3.** `refreshGrant()` keeps `code_hash` and `code_challenge` while the code lives, and clears them after. A live code is not in the `SET` list at all, because SQLite writes the index row of the code again for a column in the list (2 rows written for a refresh, and 1 without it). The daily job clears a used code that expired a day ago or more, on grants that go on: at most 100 a domain and 500 a run, 2 rows planned for each, after the grant deletes. The turn read counts both in one pass of the grants (a packed number in a materialized CTE), so it reads no more rows than before.
- **O4.** `runGated()` gives `429 budget_reached` only for the gate's own constraint (`CHECK constraint failed: clicks_stopped`). Another constraint is `StepRace` (`409 changed`, no `Retry-After`). The removal of a user answers `202` with the grants that are left after a read. The removal of a domain reads why the guards kept the domain: `409 has_links` for a link, `202` for a grant.
- Tests: `test/worker/oauth-holder.test.ts` (10 tests: the reviewer's scenarios, the race with an approval between the read and the batch, the exchange with no role, the gate's constraint, the user removal, and the domain removal through the route with a grant that arrives before the batch), and new cases in `oauth-db.test.ts`, `oauth-token.test.ts`, `cron.test.ts`, and `read-budget.test.ts`.
- Measured on the local D1, with 500 grants of other users on the domain (no growth from 5 to 500):

  | Statement | Rows read |
  |---|---|
  | The roles and the grants of a user (one batch) | 7 |
  | The role change: gate, audit rows, count, delete, and the count of what is left, on two domains | 29 |
  | The removal of every grant of a user on two domains | 28 |
  | A refresh | 13 read, 1 written, as before |

### `4c04698` Hold the links of the MCP script, and end a hold only for the destination a person saw

- **R1.** `POST /links` and `POST /links/bulk` take `hold: true` from any caller (`LinkCreateSchema`). It sets `app_hold` on the new links and their channel links. Any other value is `400`. A `PATCH` with `hold` is `400 field_not_changeable`. `createRestClient()` in `scripts/mcp.mjs` adds it to every `POST /links`, as the last key. It is not in the tool schema.
- **R2.** "Check on the next run" sends `{ "destination": <what the page shows> }`. `queueLinkCheck()` has `AND destination = ?`. A link with another destination gets `409 destination_changed`, and nothing is written. The admin then reads the link again and says why, in the status region.
- **R3.** A person's save clears the hold with `CASE WHEN destination = ?before THEN NULL ELSE app_hold END`, in the single statement and in the group statement (`hold_seen` in `LinkChanges`). After such a race in a group, the person's destination is written and the holds stay until the next save.
- **R4.** An OAuth caller always has the source `api`. An `external_key` that starts with `emdash:` (trimmed, any case) is `400 external_key_reserved`, on `POST /links` and as an item error in bulk. Reverting only the source is not caught by a test: with the refusal, no path gives an app the source `emdash`.
- **F3.** A test: an API token makes a group, an app sends the same key with one more channel, and only the new channel link has `app_hold = 1`. The mutation of the review (`m.app_hold` in place of the `COALESCE`) now fails it.
- Tests: `test/worker/app-hold.test.ts` (9 tests, one with the real REST client of the script against the Worker of the tests), `test/node/mcp.test.ts`, and the admin tests of the link form and the link report.
- Docs: `AGENTS.md` (the rule stays, with how the script meets it), `docs/setup.md` (the REST field with a `curl` example, the script section, the `409`, and the `400` of an EmDash key), `docs/spec.md`, and the OpenAPI document.

### `d1ca15a` Page the lists of the Apps screen, and show an app that a failed step left off

- **C5.** The removal of a redirect URI reads the redirect URIs that the app's grants have (one statement), matches them in the code with the loopback rule, and reads the grants of the first domain with a match (one statement over every domain). Measured with grants on 61 domains: 5 D1 calls in a step, and 1,065 rows read. Before: 65 calls. A step names at most 200 URIs; a loopback app with more takes more steps.
- **C6.** `GET /admin/api/domains/{id}/oauth/grants` gives 100 grants and `next_cursor`.
  - A change from the lead's text: the cursor is on `(user_id, id)`, not on `(created_at, id)`. No index has the time of the approval, so that order reads and sorts every grant of the domain for each page. A new index would add a written row to each approval and each ended grant, and change the 8 rows of a grant delete that round 2 builds on. The order of the index `oauth_grants_domain_user` needs no new index: a page reads its own rows. The owner's list is in the order of the users, and the admin says so.
  - Measured: 404 rows read for a page of 100 (the grant, its index row, the app, and the user), with 260 grants on the domain and 2,000 on another one. Before: 20,012 rows for 4,002 grants.
  - `GET /oauth/apps` counts through the covering index: 2,273 rows for 2,263 grants. Before: two rows for each grant.
  - The admin has **Show more approvals**. A page that fails shows its error and keeps the rows on the page.
- **C7.** `migrations/0021_oauth_usage_user.sql`: `CREATE INDEX oauth_usage_user ON oauth_usage (user_id)`. Measured with 6,000 usage rows: the delete of a user reads 338 rows. Before: 22,045.
- **F5.** `GET /admin/api/oauth/grants/mine`: the user's own grants on every domain that the user can open, with the hostname of each, in one read through the index `oauth_grants_user`. Measured with 60 domains, 120 own grants, and 1,200 grants of another user: 722 rows read and 3 D1 calls for the request. The admin sends one request in place of one for each domain, and a failed load keeps the list.
- **F1.** After a failed request of an address change (Edit, or Read again), the row is read again. It shows **Disabled** and "The app is off until the change is done. Save the change again, then turn the app on if it should be on." The open form sends the state that the app had when the form opened, so a second try in the same form ends with the app on. The server is unchanged.
- **F2.** `docs/setup.md`, "Roll back": a version before `clck-schema-0020` cannot remove a user or a domain with app approvals. The same sentence for the rollback warning is for round 2 (Q1).
- **Q2.** Each switch of a row is named "Members may approve <app name>". After **Register the app**, the focus goes to the heading of the new row when the app has no secret.
  - A change from the lead's text: with a secret, the focus goes to the note of the secret (a group named "The client secret is shown below. Copy it now."), not to the field. A screen reader reads a focused field aloud with its value, and `SecretNote` never lets a secret be read by itself. The field is the next stop of the Tab key.
- Tests: `test/worker/oauth-lists.test.ts` (8 tests) and `admin/test/apps.test.tsx` (4 new tests).

### After round 1

- `npm test`: 2,760 tests in 116 files. `npm run typecheck`, `npm run lint`, and `npm run build` pass.
- The admin bundle: the main script 319.3 KB (318.8 before), and the Apps chunk 29.8 KB (28.4 before).
- Not measured: CPU time. The fixes change SQL statements and add no loop over rows in the Worker's own code.
- Not checked in a browser: the Apps screen and the link form changes were run in the admin tests only.
- For round 2:
  - Q1: the rollback warning needs the sentence of F2.
  - C2: the role change and the user removal add the real rows of their grant deletes to `api_rows` in their own batch (`endUserGrantsStatements()`), and migration `0021` adds 1 written row to an approval that makes a new usage row.
  - F6: this round did not change the "Read again" steps or "through the API".

## Review fixes, round 2 (cost, limits, deploy, docs)

Round 2 fixed C2, C3, C4, C8, C9, Q1, F4, and F6. Each fix has a test that fails without it: each one was reverted one time, and the test named below failed. The limits are the defense against an app, an AI tool, or a script that pushes the whole Cloudflare account to a D1 limit of the Workers Free plan, where no query runs and every redirect fails until 00:00 UTC.

### Read a page of rows for a page of the links list (C9)

- `listLinks()`: the position of the order "newest" is the row value `(created_at, id) < (?, ?)`. SQLite seeks to the time of the position in `links_domain_created`. Before, every page walked the index from the newest link.
- `listAllDomainLinks()` (the read-only "All domains" list): the row value did not help by itself, because no index has the order of this list over every domain. The statement now takes the newest `limit + 1` links of each domain from `links_domain_created` and sorts only those. The list is the same.
- The C1 tag filter (`EXISTS`) is unchanged.
- Measured on a domain with 5,000 links (rows read for a request, pages 1, 2, and 50):

  | List | Before | After |
  |---|---|---|
  | REST and admin, no filter | 253, 304, 2,704 | 253, 255, 255 |
  | REST and admin, `tag` on every link | 304, 355, 2,755 | 304, 306, 306 |
  | "All domains" (5,500 links on 2 domains), any page | about 5,900 | 412 |

- Known and left alone: links that were made in the same millisecond share one position in the index, so a page inside such a group reads the newer links of the group again (at most the size of the group). A tag that only old links have still walks the domain in list order: it is a heavy call (C3).
- Tests: `test/worker/read-budget.test.ts`, "rows read by a later page of the links list (C9)": pages 1, 2, and 50 with and without a tag, the plan of the statement as the router ran it, and the "All domains" list (the rows, the order across two domains, and a walk of every page).

### Count and bound the rows of every API call (C2, C3, C4, C8)

**C2, the rows that a call writes.**

- The meter of a call (`src/db/meter.ts`, `meterRows()`) also adds up `meta.rows_written`. A batch that adds its own rows to `write_usage.api_rows` (channel links, bulk create, a delivery round) is not counted again.
- An OAuth call with `links:write` keeps the room of the largest write of one call in today's `api_rows`: the limit statement checks the room against the full `D1_WRITE_BUDGET`, and the statement after it in the same batch adds it. So calls that run at the same time cannot pass the budget together. After the call, `settleCall()` (`src/oauth/bearer.ts`) puts the rows that D1 really wrote in place of the room.
- `WRITE_CALL_ROOM` is 206 rows (`src/db/oauth-usage.ts`): a `PATCH` that moves the destination of a group of 21 links, replaces 20 tags, and sets a password, on a domain with 5 webhooks. The largest write measured on the local D1 is 170 rows (it counts no row for the two partial indexes of a link). A test fails when a write needs more than the room, or when the room is more than 40 rows above it.
- An API token has the same rule (`withWriteRoom()` in `src/links/write-room.ts`): `POST`, `PATCH`, and `DELETE` of the REST API, and `shorturl` of the YOURLS API. One statement keeps the room (209 rows with its own count) only while it fits, and one statement after the write puts the real rows in its place. With `D1_WRITE_BUDGET=0` nothing is kept or refused, and the rows are counted after the response.
- Units: `callUnits()` is `ceil(rows read / 1,000) + ceil(rows written / 25)`, at least 1. The limit statement counts the first unit, and the count after the call adds the others.
- The token endpoint: the approval (10 rows, 20 with a grant that it replaces), the code exchange (4), and the refresh (3) run behind the budget gate and count their rows in their own batch, only when the write happened. At the budget, the approval gets `429 budget_reached`, and the token endpoint answers `503 temporarily_unavailable` with `Retry-After` at 00:00 UTC. Nothing is written, so the code or the refresh token stays valid.
- A change from the lead's text: a revoke by the app, and the end of a grant after a reused code or refresh token, count their rows (11, with the 8 rows that every grant delete counts) and are **never refused** at the budget. Taking access away must always work, as round 1 decided for a removed role. A revoke needs a valid token and ends its grant, so it cannot be repeated without a new approval, which is gated.
- Not gated, as round 1 decided: the removal of a role and of a user. `endUserGrantsStatements()` still counts its own rows in its own batch, and no row is counted two times.
- Migration `0021` (round 1) adds 1 row to an approval that makes a new usage row: it is in the 10 rows of an approval.
- A change that the brief did not name: `shorturl` of the YOURLS API has the same room as a REST write. It is the same write with the same token, and without the room it was the one write with a token that nothing counted.

**C3, heavy calls.** Migration `0022_oauth_heavy.sql`.

- A heavy call is a list with a search or a filter, or any stats call (`requireScope(scope, heavy)` on the REST API, `heavyTool()` on the MCP endpoint).
- One user on one domain has one open heavy call, over both resources: `oauth_usage.heavy_at` is the time at which it started. The limit statement sets it, `settleCall()` clears it (also after a call that failed), and a time older than 60 seconds counts as closed.
- With the Free plan values, the install has at most 4 open heavy calls. A change from the lead's text: this count is in `write_usage` (`heavy_open`, and `heavy_at` of the newest call), not on the usage rows. A count over the usage rows of every domain would be a statement on a domain table without `domain_id`, which `AGENTS.md` forbids and a test refuses. When the newest call started more than 60 seconds ago, every call of the count is closed or dead, and the count starts again. The Paid plan values have no cap for the install.
- A refusal is `429` with `Retry-After: 5` (`call_limit` for the user, `install_limit` for the install), and a tool error with the seconds on the MCP endpoint.

**C4, refused calls.**

- The batch of a counted call has three statements, not five: the limit statement, the install counter, and the reason row. `last_used_at` of the grant and of the app moved to the count after the call (at most one time an hour, as before).
- The limit statement finds the usage row with two rows read, tests the minute and the day of the row first, and checks the whole grant last. The reason row reads the three MCP switches only for an MCP grant, the open heavy calls only for a heavy call, and today's `write_usage` row one time.
- The refusal cache (`refusalCache` in `src/oauth/bearer.ts`): a call that a limit refused is remembered in the isolate until the limit ends, by the SHA-256 hash of the token with the domain, the resource, the scope, the switch, and the weight of the call. At most 1,000 entries; the oldest goes. Only refusals are in it, never an allowed call, a token that is not valid, or an address of the caller. A refusal for the write budget is kept for 60 seconds at most, because the room of another call can come back.

**C8.** Units round up (above). The count after a call that fails runs one more time after the response (`ctx.waitUntil()`), and is then dropped with no log: the room of a write then stays counted, which is the safe side. `docs/setup.md` says that the first attempt of a webhook event runs after the response with its own counts and limits.

Measured on the local D1 (rows read / rows written for a request, with its work after the response):

| Request | Before | After |
|---|---|---|
| REST `GET /links/{id}` with an OAuth token | 33 / 2 (4 for the first call of an hour) | 22 / 2 (5 for the first call of an hour) |
| REST call that a limit refuses | 24 / 0 | 12 / 0, then 1 / 0 from the memory of the isolate |
| MCP `get_link` (a link with 20 tags) | 78 / 3 | 72 / 4 (both the first call of an hour) |
| MCP `tools/call` that a limit refuses | 29 / 0 | 19 / 0, then 5 / 0 |
| MCP `tools/list` | 15 / 0 | 14 / 0 |
| REST `POST /links`, no tags, 5 webhooks | 152 / 45 | 143 / 47 |
| REST `PATCH`, a destination and 20 other tags, 5 webhooks | 371 / 122 | 362 / 124 |
| MCP `update_link`, 20 tags | 1,291 / 119 | 1,285 / 121 |
| Approve (the route) | 29 / 7 or 8 | 34 / 10 |
| Code exchange | 10 / 3 | 15 / 4 |
| Refresh | 13 / 1 | 17 / 2 |
| Revoke by the app | 15 / 3 | 16 / 4 |
| A write with an API token | no count | 2 statements more: about 3 rows read, 2 written |

The reviewer's scenarios, as tests in `test/worker/oauth-writes.test.ts`:

| Scenario | Before | After |
|---|---|---|
| 300 `PATCH` calls of an app (a destination and 20 other tags), the day at 85,000 used rows, the units given back for each call | 300 pass, the day reaches 110,800 rows | 55 pass, 245 get `429 budget_reached`, the day ends at 89,822 rows |
| The same with an API token | not limited | 56 pass, the day ends at 89,852 rows |
| 300 `PATCH` calls of an app with the limits as they are | 300 pass, 25,780 rows written, 600 counted | 61 pass (5 units each), 5,350 rows written, 5,350 counted |
| 200 MCP `update_link` calls | 200 pass, 16,600 rows written, 400 counted | 40 pass, 3,401 rows written and counted |
| 30 REST and 10 MCP year reports of one busy link at once (73,425 rows each) | 40 pass, 2.94 million rows read, 2,920 units of 1,000 for the install | 1 passes, 74,205 rows read, 74 units |
| 40 year reports of 8 users at once | 40 pass | 4 pass with the Free plan values (294,335 rows), 8 with the Paid plan values |
| 40 writes with an API token at once, with room for 3 | not limited | at most 3 pass, and the day stays under the budget |

CPU of the request's own JavaScript (Node.js 26, the `node:sqlite` shim of the review, 5,000 links, 11 requests in one process for each case; "cold" is the first request of the process):

| Request | Before, cold | After, cold | Before, warm median | After, warm median |
|---|---|---|---|---|
| REST `GET /links/{id}` | 2.97 ms | 3.11 ms | 0.32 ms | 0.32 ms |
| REST call that a limit refuses | 2.26 ms | 2.34 ms | 0.26 ms | 0.23 ms |
| REST `GET /links?q=…` | 2.52 ms | 2.60 ms | 0.35 ms | 0.34 ms |
| REST `POST /links`, 20 tags | 3.37 ms | 3.56 ms | 0.41 ms | 0.45 ms |
| REST `PATCH`, a title and 20 tags | 3.10 ms | 3.33 ms | 0.37 ms | 0.36 ms |
| REST `PATCH`, a destination and 20 other tags | 3.61 ms | 3.79 ms | 0.53 ms | 0.51 ms |
| MCP `get_link` | 2.92 ms | 2.92 ms | 0.49 ms | 0.41 ms |
| MCP `list_links` with `q` | 3.57 ms | 3.88 ms | 0.69 ms | 0.70 ms |
| MCP `get_link_stats`, 366 days | 5.88 ms | 5.47 ms | 1.93 ms | 1.93 ms |
| MCP `create_link`, 20 tags | 3.80 ms | 3.59 ms | 0.58 ms | 0.51 ms |
| MCP `update_link`, 20 tags | 3.23 ms | 3.38 ms | 0.47 ms | 0.51 ms |
| MCP `tools/call` that a limit refuses | 1.82 ms | 1.95 ms | 0.29 ms | 0.27 ms |
| MCP `tools/list` | 1.63 ms | 1.70 ms | 0.34 ms | 0.35 ms |

The differences are inside the spread of the runs (about 0.2 ms cold). Not measured on Cloudflare's servers.

Tests: `test/worker/oauth-writes.test.ts` (21 tests: the room, the real rows of each write, the units, the three scenarios of the review, the API token, `shorturl`, heavy calls, refused calls and the memory of refusals, and the second try of the count), new cases in `oauth-db.test.ts` (the room, heavy calls for a user and for the install, units, `last_used_at`) and `oauth-token.test.ts` (the rows and the `503` of the token endpoint, a revoke at the budget, the Paid plan values), and changed numbers in `oauth-limits.test.ts`, `oauth-bearer.test.ts`, `oauth-holder.test.ts`, `mcp-tools.test.ts`, `emdash.test.ts`, `migrations.test.ts`, and `read-budget.test.ts`. Twelve changes of the code were made one at a time (no room, no real rows, no heavy check for the user or for the install, no memory of refusals, units rounded down, no second try, no room for an API token, no gate at the token endpoint, a reason row that reads every switch, no count of a grant end, and a batch counted two times): each one failed at least one test.

A rule that changed for the owner: a single write with an API token was never counted and never refused. It is now refused with `429 budget_reached` when the day's write budget has no room for it. It still may use the 5,000 rows of the reserve, so it works after clicks have stopped for the day. `docs/setup.md` ("Plan limits"), `docs/spec.md` (sections 4 and 11), `AGENTS.md`, `README.md`, and the OpenAPI document say so.

### Ask for a second text before a rollback to a version from before apps, and check the reserved path on every deploy (Q1, F4)

- **Q1.** `npm run cf -- rollback` to a version before `clck-schema-0020` (`APP_HOLDS_LEVEL` in `scripts/lib/schema-level.mjs`), or without a mark, needs the exact text `turn off app holds`, typed or passed with its own `--confirm`. A version before `clck-schema-0011` needs `turn off link rules` first, and then this text. `--yes` never confirms, and an empty text never does. The warning says what such a version does: it ignores `app_hold`, so its daily link health check sends requests to the destinations of the links that apps made; it ignores OAuth and `/api/mcp`; it lets a link take `.well-known`; and (F2) a user or a domain with app approvals cannot be removed until the next `npm run deploy`. `ROLLBACK_WARNING` says that such a version needs one more text.
- **F4.** `scripts/check-reserved.mjs` is a step of every `npm run deploy`, after the build and right before the migrations. It runs the `SELECT` of `0019_reserved_check.sql` one time with `wrangler d1 execute DB --remote --json --command`, and writes nothing. A live link with the slug `.well-known` stops the deploy with the text of the migration (`CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md`), the slug, and what to do. A database with no `links` table (the first deploy) passes. A read that fails for another reason stops the deploy: a failed check is not "no such link".
- The form of wrangler's output (`[{ "results": […], "success": true }]`, and `{ "error": { "text": "no such table: links: SQLITE_ERROR" } }` with exit code 1) was read from `wrangler d1 execute --local --json` on a scratch database. The check was never run against a Cloudflare account.
- Tests: `test/node/cf-scripts.test.ts` (the new text for versions `0011`, `0018`, and `0019`, both texts for older versions and versions without a mark, no text for `0020` and later) and `test/node/check-reserved.test.ts` (a fake `wrangler`: the arguments, no row, a row, the first deploy, seven kinds of a failed read, the script as a process with a fake `npx`, and its place in `npm run deploy`).

### Docs (F6, and the docs of the fixes above)

- **F6.** `docs/setup.md`: **Read again** is followed by **Read the document now**, in the text and in the troubleshooting table. The approval screen says "through the REST API", in `docs/setup.md` and in section 3 of this plan.
- `docs/setup.md`: the units, the heavy calls, and the write budget of app calls ("Use the REST API", "Connect an AI tool", and "Plan limits"), the rows of each request, the `429` of every write of the API, the `503` of the token endpoint, the memory of refusals, "Roll back" (the table and both commands), and "Update" (the check of every deploy, and four migrations).
- `docs/spec.md`: section 4 (`D1_WRITE_BUDGET`, the rollback texts, and the check of each deploy), section 6 (`oauth_usage.heavy_at`, `write_usage.heavy_open` and `heavy_at`, and what `api_rows` counts), and section 11 (units, heavy calls, the write budget of app calls and of the token endpoint, and refused calls).
- `AGENTS.md`: three new rules (every write with a token counts its real rows behind the room, the check of each deploy, and the rollback texts) and the units, the heavy calls, and the memory of refusals in the OAuth rule. `README.md`: one sentence. The deploy skill: step 4 of "Update", and the rollback text.

### After round 2

- `npm test`: 2,808 tests in 118 files (2,767 in 116 before this round). `npm run typecheck`, `npm run lint`, and `npm run build` pass. The node project passes on Node.js 22.12.
- No change to the admin: the bundle is as after round 1.
- Not measured: CPU time and row counts on Cloudflare's servers. The local D1 counted 1 row for the delete of a grant and no row for a partial index of a link; the counts in the code keep the larger numbers (8 rows for a grant, 5 for a link of a group).
- Not checked: the deploy check against a real account, and wrangler's quoting of the `SELECT` on Windows (the statement is passed as one quoted argument there).
- Open points:
  1. An owner on the Free plan values whose own scripts write with an API token after the day's budget is used now gets `429` for those writes until 00:00 UTC. Before, they were never refused.
  2. The memory of refusals is for each isolate. A token that is refused until 00:00 UTC still costs one refused call (12 or 19 rows) for each new isolate. With the 100,000 Worker requests of a day that is at most about 1.9 million rows, and far fewer in practice.
  3. A token that was revoked while a refusal of it is remembered gets the limit answer, not `401`, until the limit ends. It is refused either way.
  4. `mcp-http.test.ts`, "answers a token of another domain … never 403", failed one time in a run of the whole worker project and passed in the 6 runs after it. The failure was not captured.

## Owner's decision: ChatGPT's client document (2026-12-02)

The owner resolved open question 1 of the report on 2026-12-02: "Yes, accept ChatGPT." CLCK accepts ChatGPT's Client ID Metadata Document as a public app with PKCE, like every document app. Built in the most secure form below.

### What was read, on 2026-12-02

Each page was fetched with a plain `GET` and read line by line (no cookie, no token, no data of the owner):

- `https://developers.openai.com/apps-sdk/build/auth.md`, which redirects to `https://developers.openai.com/plugins/build/auth.md` ("Authentication"):
  - The client document: "ChatGPT uses the stable `https://chatgpt.com/oauth/client.json`" for an authorization server that meets the issuer identification rules (`authorization_response_iss_parameter_supported: true`, the same issuer in both metadata documents, and `iss` in every successful and error authorization response). Other servers get `https://chatgpt.com/oauth/{callback_id}/client.json`. CLCK meets the rules (Task 5, Task 6).
  - The redirect URI: `https://chatgpt.com/connector_platform_oauth_redirect` for a server that meets those rules, else `https://chatgpt.com/connector/oauth/{callback_id}`. "The MCP server's management page shows the exact client metadata document and redirect URI for the connection's callback mode."
  - The method: ChatGPT adopts SEP-3149. Its document lists `token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]` "with no preference order", and keeps `private_key_jwt` in the legacy singular field as a preference. "ChatGPT selects a method from the intersection of those sets. When the singular legacy preference is in the intersection, ChatGPT uses it … Otherwise, ChatGPT can use another method in the intersection." Servers "must reject methods outside the intersection". `none` is "this public-client flow when your token endpoint supports PKCE-based authorization-code exchange without client authentication". CLCK's metadata lists `none`, `client_secret_basic`, and `client_secret_post`, so the intersection is `none`.
  - DCR is still supported when the server has a `registration_endpoint` (CLCK has none), and the page lists "predefined OAuth clients" among the ways.
- `https://developers.openai.com/apps-sdk/deploy/connect-chatgpt.md`, which redirects to `https://developers.openai.com/plugins/deploy/connect-chatgpt.md` ("Connect and test your plugin"): chatgpt.com/plugins, the plus button, **Add custom MCP server**, a name and a description, **Connection** with the server URL, "Configure authentication", **I understand and want to continue**, **Create as a plugin**, and the review of the tools.
- `https://developers.openai.com/api/docs/guides/custom-mcp-server.md` ("Add custom MCP server"): ChatGPT on the web; **Server URL** under **Connection**; the **Authentication** options **OAuth**, **No authentication**, and **OAuth or no authentication**; "For OAuth, if static credentials are provided, then they will be used. Otherwise, ChatGPT can use Client ID Metadata Documents when the authorization server advertises support and the app creator chooses CIMD. CIMD supports public-client token exchange (`none`) and signed client assertion token exchange (`private_key_jwt`)." The page does not name the fields of static credentials, so the registered-app route stays in `docs/setup.md` as an untried alternative only.
- `https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3149` (SEP-3149, Draft, open, last updated 2026-11-06), its file `seps/3149-require-token-endpoint-auth-methods-supported-in-cimd.md`: the list "MUST NOT include `client_secret_post`, `client_secret_basic`, `client_secret_jwt`"; when both fields are there, the singular "MUST be a member" of the list (`["none"]` with the singular `private_key_jwt` is "Reject invalid metadata"); a server "MUST reject any method outside the intersection"; a document with neither field is `["none"]` during the deprecation.
- `https://www.ietf.org/archive/id/draft-ietf-oauth-client-id-metadata-document-03.txt` (2 November 2026) sections 4.1 and 5: the same shared-secret rule for both fields, the singular "MUST be included within" the list, a document with neither field is `none`, and "If the authorization server has determined the client's token endpoint authentication method to be none, and the client includes client authentication in a token request, the authorization server MUST reject the request with invalid_client."

`https://chatgpt.com/oauth/client.json` answered `200`, `application/json; charset=utf-8`, 590 bytes, SHA-256 `f4a154ea…831feb`, at 22:32 UTC. The fields that CLCK reads: `client_id` (the URL), `client_name` "ChatGPT", `redirect_uris` `["https://chatgpt.com/connector_platform_oauth_redirect"]`, `token_endpoint_auth_method` `private_key_jwt`, `token_endpoint_auth_methods_supported` `["none", "private_key_jwt"]`, `grant_types` `["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"]`, and `response_types` `["code"]`. Not read: `client_uri`, `logo_uri`, `token_endpoint_auth_signing_alg` `RS256`, and `jwks_uri` `https://chatgpt.com/oauth/jwks.json`. It has no `client_secret`. Every other check of CLCK passes: it was refused only by the method rule, and passes only because of this change. The bytes are the fixture `test/fixtures/chatgpt-client-document.ts`, with the date and the hash. Claude Code's document was fetched again the same day: still 317 bytes, `none`, and no list.

### What was built

- **`checkClientDocument()`** (`src/oauth/clients.ts`, `authMethodProblem()`). A document is accepted when it offers `none`:
  - With `token_endpoint_auth_methods_supported`: an array of 1 to 10 (`MAX_AUTH_METHODS`) different method names, each printable ASCII without a space, 1 to 64 characters, no `client_secret_basic`, `client_secret_post`, or `client_secret_jwt`, and with `token_endpoint_auth_method` in it when the document has that too. Else the new problem `auth_methods`. The list must have `none`, else `auth_method`, as before.
  - Without the list: `token_endpoint_auth_method` missing or `none`, as before. Else `auth_method`.
  - So a broken list refuses even a document whose singular method is `none` (stricter than before, as the drafts say), and a list with `none` is accepted only when the singular method is in the list too (draft 03 section 5 and SEP-3149): `["none"]` with the singular `private_key_jwt` is refused. Every other rule of the document is as before: the size, UTF-8 JSON, `client_id` equal to the URL, no secret, the name, the redirect URIs, `grant_types`, and `response_types`.
- **Client authentication.** `readClientCredentials()` refuses `client_assertion` or `client_assertion_type` with a value, with `invalid_client` (`401`, with `WWW-Authenticate: Basic` when Basic was sent too), before any D1 read, for every app and at the token and the revoke endpoints. Before this change, such a request was read as the request of a public app: the assertion was ignored, and the exchange of a public app worked (the new worker test proves it on the old code). A secret or HTTP Basic from a document app was already refused (`authenticateClient()`: a public app has no `secret_hash`). A document app is still always stored with no secret.
- **The admin.** "Allow an app by its address" and "Read again" show **Kind**: "Public: CLCK takes no secret and no key from this app. Anyone can start a request in its name." (`DOCUMENT_KIND_TEXT`). The row of the app already showed the badge **Public**, and the approval screen the warning of a public app. No text said that an app proves who it is with a key; a test of the approval screen checks that no "key", "jwt", or "assertion" is on it.
- **Docs.** `docs/setup.md`: "Connect ChatGPT" with the steps and the labels, "Allow an app by its address" (the kind, and what CLCK reads of a document), the troubleshooting row, and owner check 4 of "Checks after the update with apps…". `docs/spec.md` section 11 (the document rule and `invalid_client` for a client assertion) and Phase 6. `README.md`. `AGENTS.md` does not state the method rule, so it does not change.

### Tests

- `test/node/oauth-rules.test.ts`: ChatGPT's real document (its 590 bytes and SHA-256 first) is accepted with only its name and redirect URI; `private_key_jwt` with a list without `none` is refused; `private_key_jwt` with no list is refused; 22 broken lists are refused (`auth_methods`), also next to the singular `none`, and the limits themselves pass; a `none` document is accepted as before (Claude Code's document and four other forms); a client assertion gets `invalid_client` in seven forms, and an empty field is as if omitted.
- `test/worker/oauth-chatgpt.test.ts`: the whole flow with the fixture through the faked `outboundRuntime.fetch` (read, allow with the typed host, the stored row with no secret, the approval screen as a public app, the approval with `iss` and `state`, the exchange with `none` and PKCE, a `list_links` call, a refresh, and a call with the new token), with no request out of the test pool; and an exchange with a client assertion (three forms), a secret, or HTTP Basic gets `invalid_client` and changes no row, the code still works after them, and a refresh and a revoke with an assertion are refused too.
- `admin/test/apps.test.tsx` and `admin/test/authorize.test.tsx`: the kind in both panels, and no key on the approval screen.
- Proved once with `src/oauth/clients.ts` of `7abafd3` (plus the one constant the tests import): both worker tests and 5 of the 6 new node tests fail. The old code accepted no ChatGPT document (`invalid_document`, `422`), and gave tokens to an exchange with a client assertion (`200`). "Accepts a document with the method none as before" passes on the old code, as a test of an unchanged rule must. The two refusal tests also check, in the same test, that the same document passes with `none` in its list; that part is what fails on the old code.
- `npm test`: 2,816 tests in 119 files (2,808 in 118 before). `npm run typecheck`, `npm run lint`, and `npm run build` (with `scripts/check-build.mjs`) pass. The node project passes on Node.js 22.12 (976 tests in 36 files).
- Not checked: a real ChatGPT. It is owner check 4 in `docs/setup.md`.

### Review of the change

A review of `fac26df` had six minor findings. All six are fixed in one commit, each in the most secure form.

1. **A shared callback.** ChatGPT's redirect address is one address for every ChatGPT account, so a person can add the owner's `/api/mcp` to their own ChatGPT and send the owner the approval link. `docs/setup.md` now says in step 5 of ChatGPT's steps to approve only a request that you started yourself, in this browser, just now, and never one from a link. Step 6 of CLCK's steps says that the risk is the owner's too. The warning of a public app on the approval screen has one more sentence: "Never approve a request from a link that someone sent you." (`admin/src/screens/Authorize.tsx`, with its test).
2. **Client authentication was read too late.** The token and the revoke endpoints now call `readClientCredentials()` first, before the `grant_type` check and the `token` check, and before the app is read. An `Authorization` header with another scheme than Basic now gets `invalid_client` (`401`), not `invalid_request`, with no `WWW-Authenticate`: RFC 6749 section 5.2 asks for the scheme that the client used, and that is Basic only for a client that sent Basic. So a request with no client ID at all is now `invalid_client` before its grant type is looked at.
3. **The block list was too narrow.** Every method name that starts with `client_secret`, compared without case, is refused in the list (`auth_methods`) and in the singular field (`auth_method` without a list). A document with both `jwks` and `jwks_uri`, or with a `jwks` that holds a private or a shared key (`d`, `p`, `q`, `dp`, `dq`, `qi`, `oth`, or `k`), or that is not a JWK Set, gets the new problem `jwks` (draft 03 section 4.1). ChatGPT's document has `jwks_uri` only, and still passes.
4. **`invalid_client` later.** `docs/setup.md` now says what to do when ChatGPT stops connecting with `invalid_client`: **Read again**, and when the document is refused, **Disable** or **Remove** the app, because the stored copy would keep ChatGPT as a public app.
5. **Tests of the limit.** Three tests with lists that are written out: 10 methods pass, 11 fail, and `[]` gets `auth_methods`. Proved once: `MAX_AUTH_METHODS = 11` fails only the second, `MAX_AUTH_METHODS = 9` only the first, and without the empty-list check only the third. The tests of before, which made their lists from the constant, passed with all three changes.
6. **The old rule in this plan.** The two places that state the rule of before now say that the owner's decision replaced it.

Tests: `test/node/oauth-rules.test.ts` (the three lists, nine `client_secret` names in five places each, 21 refused `jwks` forms, and seven `Authorization` values that are not Basic), `test/worker/oauth-token.test.ts` (15 requests with an assertion or another scheme on both endpoints: each gets `invalid_client`, writes no row, and reads no app and no grant; then the public app and the confidential app work as before), and `admin/test/authorize.test.tsx`. Proved once with `src/oauth/clients.ts`, `src/routes/oauth.ts`, and `Authorize.tsx` of `fac26df`: the five tests of findings 1 to 3 fail. `docs/spec.md` section 11 has the new rules.

`npm test`: 2,822 tests in 119 files (2,816 before). `npm run typecheck`, `npm run lint`, and `npm run build` pass. The node project passes on Node.js 22.12 (981 tests in 36 files). Not checked: a real ChatGPT (owner check 4).
