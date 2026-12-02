# CLCK build plan: Phase 2

This file is the output of "Task 1: Plan" in `docs/prompts/build.md`, done for Phase 2. It covers clicks, the daily job, reports, the remaining YOURLS actions, invites and roles, and the YOURLS importer.

Status: approved on 2026-12-01. Every recommendation in section 6 was approved as written, except Q70: the owner chose B (the rollup clears the uniques hash). The plan below already uses B. After Task 8, the owner changed Q52: the sort by clicks uses an index (migration `0004`). The plan below uses it.

Phase 2 is built. See "Phase 2 report" at the end of this file.

How to read this file:

- Sections 1 to 5 are the plan. Section 6 has the risks, the facts that were checked, and the open questions.
- Questions start at Q36, so they do not clash with Q1 to Q35 in `docs/plan.md`. Risks start at R10.
- Where the spec is silent or does not fit the Free plan, the plan does not decide. It marks the place with a question number, for example (Q36), and uses the recommended option so that the plan is complete. If you pick a different option, the marked parts change.
- The branch is `phase-2`. It starts at `main`. Phase 1 is merged (pull request 1, merge commit `943525c`), and the Phase 2 pull request has `main` as its base. Migrations `0001` and `0002` are released. Phase 2 does not edit them.
- Package versions, Cloudflare limits, and local measurements are from 2026-12-01. Check them again when the build starts.
- A "day" in this plan is a UTC day. It is stored as the number of days since 1970-01-01 (`ts / 86400000`, rounded down).

## 1. Layout changes

New files are marked (new). All other files in the list change.

```
migrations/
  0003_clicks_reports.sql         (new) clicks, salts, daily totals, write usage
  0004_link_totals_sort.sql       (new) link_totals.sort_clicks and its index (Q52, changed by the owner)
  0005_users_invites.sql          (new) user_domains, invites, invite_domains
  0006_import_runs.sql            (new) import_runs

shared/
  day.ts                          (new) UTC day numbers, date ranges, `YYYY-MM-DD`
  link-rules.ts                   (new) The checks for a link (destination, slug, UTM, title), moved from src/links/service.ts
  csv.ts                          (new) CSV text with a formula guard, for every CSV that the app makes
  domain-tables.ts                Adds the Phase 2 domain tables
  slug.ts                         Import path gets the `.ts` extension (Q57)
  importers/                      (new) Used by the admin (browser) and the CLI (Node.js). No runtime APIs.
    types.ts                      The importer interface: detect, dryRun, import, sync
    mysqldump.ts                  Streaming reader for `mysqldump` files
    php-serialize.ts              Reads the `active_plugins` option
    timezone.ts                   The PHP and MySQL time zones of a YOURLS install to UTC (Intl, no package)
    fingerprint.ts                A chained SHA-256 over fixed-size chunks (Web Crypto), so a large file is never in memory
    yourls/
      detect.ts  map.ts  aggregate.ts  plugins.ts  keywords.ts  report.ts  index.ts
    batches.ts                    Splits links and totals into request-size batches
    sql.ts                        The import statements (`json_each`), one place for Worker and CLI

src/
  app.ts                          Calls the click recorder in `ctx.waitUntil()`
  config.ts                       (new) Reads and checks the vars (retention, write budget, click limit, storage guard)
  budget.ts                       (new) The write budget of the install: what is used today and what a writer may still write
  http/security-headers.ts        `worker-src 'self'` in the admin CSP
  env.ts                          No new secrets
  routes/
    redirect.ts                   Returns the link ID with the response
    yourls.ts                     Adds `url-stats`, `stats`, `db-stats`
    admin-shell.ts                No change. `/admin/invite` is an admin path.
    admin-api/
      app.ts                      Registers the new route files
      index.ts                    `requireDomainRole()`, membership check
      manage.ts                   Membership on every domain route. Link list with click numbers.
      auth.ts                     `/me` returns only the user's domains and roles
      reports.ts                  (new) Dashboard totals, link reports, CSV
      users.ts                    (new) Users, roles, invites (owner)
      auth-invite.ts              (new) Accept an invite (no session)
      import.ts                   (new) Import runs and batches (owner)
    api-v1/
      index.ts                    Registers the stats routes
      stats.ts                    (new) `GET /links/{id}/stats`, `GET /stats`
      openapi.ts                  Adds the stats routes
  clicks/                         (new)
    input.ts                      Reads what a click needs from the request. The only place that reads `CF-Connecting-IP`.
    ua.ts                         Device, browser, and OS from the user agent (no package)
    bot.ts                        Bot check (`isbot`) and prefetch headers
    referrer.ts                   Referrer and referrer host, with a length limit
    salt.ts                       Today's salt: read, make, delete older salts
    visitor-hash.ts               The uniques hash, in memory
    record.ts                     The deferred click write. Never throws.
  cron/
    index.ts                      Runs the steps in order
    salts.ts  rollup.ts  prune.ts  storage.ts  housekeeping.ts  status.ts   (new)
  reports/                        (new)
    range.ts                      `from` and `to` checks, previous period
    service.ts                    Totals, series, breakdowns. Daily tables plus raw clicks for days not rolled up. CSV through shared/csv.ts.
  auth/
    events.ts                     New event types
    api-tokens.ts                 `checkToken()` accepts a list of scopes (one of them is enough)
    invites.ts                    (new) Invite tokens, hashes, expiry
    access.ts                     (new) The role of a user on a domain
  db/
    clicks.ts  salts.ts  stats.ts  write-usage.ts  user-domains.ts  invites.ts  import-runs.ts   (new)
    domains.ts                    Domain removal also deletes memberships and import runs
    links.ts                      "All domains" list filtered by membership
    types.ts                      New row types
  importers/                      (new)
    write.ts                      Runs `shared/importers/sql.ts` on D1, counts rows written
  links/service.ts                Uses shared/link-rules.ts. Refuses reserved YOURLS keywords (Q54).

admin/src/
  app.tsx                         Collapsible sidebar. New routes: link analytics, users, import, invite.
  state.tsx                       Roles for each domain
  links.ts                        Click numbers on a link
  import-worker.ts                (new) A module Web Worker that reads and parses the dump
  components/
    sidebar.tsx                   (new) The sidebar with a disclosure button at phone width
    charts.tsx                    (new) Sparkline and bar chart as inline SVG, with a table for each chart
    date-range.tsx                (new)
  screens/
    Links.tsx                     Totals cards, clicks column, sparklines
    LinkDetail.tsx                (new) Link analytics
    Users.tsx                     (new) Users, roles, invites
    Invite.tsx                    (new) Accept an invite
    Import.tsx                    (new) YOURLS import
    Domains.tsx                   Members column
  styles/layout.css  components.css

scripts/
  import-yourls.mjs               (new) The CLI importer
  lib/d1-rest.mjs                 (new) D1 `query` calls with the setup token
  lib/cf-api.mjs                  No change expected

test/
  worker/  clicks.test.ts  clicks-privacy.test.ts  cron.test.ts  reports.test.ts  migrations.test.ts
           invites.test.ts  roles.test.ts  import-api.test.ts  budget.test.ts      (new)
           redirect.test.ts  yourls.test.ts  admin-api.test.ts  api-v1.test.ts  schema.test.ts  helpers/db.ts
  node/    importer-dump.test.ts  importer-yourls.test.ts  import-cli.test.ts  csv.test.ts   (new)
           db-scope.test.ts       Also reads `shared/importers/sql.ts`
  fixtures/yourls/                (new) Small dump files made by hand. No real data.
admin/test/  sidebar.test.tsx  link-detail.test.tsx  users.test.tsx  import.test.tsx   (new)

wrangler.jsonc                    Three new vars (Q38, Q48)
package.json                      `isbot`. `import:yourls` runs the new script.
docs/setup.md  README.md  .claude/skills/deploy-to-cloudflare/SKILL.md
docs/spec.md                      Only the changes that the answers in section 6 approve
```

Rules for the layout (added to the Phase 1 rules):

- Only `src/clicks/input.ts` reads the `CF-Connecting-IP` header. A test reads the source files and fails when another file names that header, `x-forwarded-for`, `x-real-ip`, or `true-client-ip`.
- `shared/importers/` has no Node.js and no Workers APIs. It runs in the browser, in Node.js, and in tests.
- `user_domains`, `invites`, `invite_domains`, `salts`, and `write_usage` are not in `DOMAIN_TABLES`. They hold access and install data, not link data. Queries on `user_domains` and `invite_domains` filter by `user_id`, `invite_id`, or `domain_id`.
- Every random value of the click path (the click ID, the 1-in-16 counter, the salt) and the clock come from one small object that tests replace. So no test depends on chance.
- New tables get no `CHECK` list on a column whose list can grow (click `device`, stats `dim`, import `kind` and `status`). The code checks these values. A `CHECK` list needs a table rebuild to change.

## 2. D1 schema for Phase 2

Four new migration files. They add tables, indexes, and one column (`link_totals.sort_clicks`, Q52). No Phase 1 table changes, and no table is rebuilt.

Two `CHECK` lists were checked first:

- `links.source` already has `yourls-import` and `csv-import`. Phase 2 adds no new link source. No rebuild.
- `auth_challenges.kind` has no kind for invites. The plan does not add one. The invite row holds its own WebAuthn challenge (Q45). No rebuild.

So Phase 2 needs no table rebuild. If a later phase needs one for `links`, see "Rebuild notes" at the end of this section.

### `migrations/0003_clicks_reports.sql`

```sql
-- CLCK Phase 2: clicks, salts, and daily totals.
-- Times are UTC in integer milliseconds. A day is ts / 86400000, rounded down.
-- No table has a column for an IP address.
-- The five large tables (clicks, the three daily tables, link_totals) have no foreign
-- keys (Q68). The code writes a row only for a link that it just read, and a test
-- looks for rows without a link.

-- One row for each recorded click (Q36). The primary key is the only index:
-- one written row for each click. Rows of one domain and day are stored together,
-- so the daily rollup and the pruning read and delete one range.
CREATE TABLE clicks (
  domain_id      INTEGER NOT NULL,
  day            INTEGER NOT NULL,                      -- ts / 86400000
  link_id        INTEGER NOT NULL,
  id             INTEGER NOT NULL,                      -- random 53-bit number, made in the Worker
  ts             INTEGER NOT NULL,
  referrer       TEXT,                                  -- the Referer header, at most 1,024 characters (Q47)
  referrer_host  TEXT,                                  -- lowercase host of the referrer, at most 253 characters, NULL when it is not a host name
  country        TEXT,                                  -- request.cf.country. Never from the IP address.
  device         TEXT,                                  -- desktop, mobile, tablet
  browser        TEXT,                                  -- name only, for example Chrome. No version.
  os             TEXT,                                  -- name only, for example macOS. No version.
  is_bot         INTEGER NOT NULL DEFAULT 0 CHECK (is_bot IN (0, 1)),
  visitor_hash   BLOB,                                  -- first 8 bytes of the uniques hash (Q37). NULL for bots and when UNIQUE_VISITORS is off.
  PRIMARY KEY (domain_id, day, link_id, id)
) STRICT, WITHOUT ROWID;

-- Only the current day is kept. A salt is made at the first click of a day (Q46).
CREATE TABLE salts (
  day   INTEGER PRIMARY KEY,
  salt  BLOB NOT NULL CHECK (length(salt) = 32)
) STRICT;

-- Totals for one link and day. The daily rollup writes only `clicks`, `uniques`, and
-- `bots`. An importer writes only `imported` and `imported_bots` (Q40). So neither
-- overwrites the other, and an import can run again or be removed.
CREATE TABLE daily_link_stats (
  domain_id      INTEGER NOT NULL,
  link_id        INTEGER NOT NULL,
  day            INTEGER NOT NULL,
  clicks         INTEGER NOT NULL DEFAULT 0,            -- without bots
  uniques        INTEGER NOT NULL DEFAULT 0,
  bots           INTEGER NOT NULL DEFAULT 0,
  imported       INTEGER NOT NULL DEFAULT 0,            -- without bots
  imported_bots  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain_id, link_id, day)
) STRICT, WITHOUT ROWID;

-- Breakdowns for one link and day. dim is referrer_host, country, device, browser, or os.
-- value is '' when the click had no value (for example no referrer). Bot clicks are not counted.
-- For referrer_host, a link and day keeps the 20 hosts with the most clicks. The other
-- hosts are one row with the value '(other)' (Q69).
CREATE TABLE daily_dim_stats (
  domain_id  INTEGER NOT NULL,
  link_id    INTEGER NOT NULL,
  day        INTEGER NOT NULL,
  dim        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  clicks     INTEGER NOT NULL DEFAULT 0,
  imported   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain_id, link_id, day, dim, value)
) STRICT, WITHOUT ROWID;

-- Added (Q39): totals for one domain and day. The dashboard reads 30 rows for 30 days,
-- not one row for each link and day.
CREATE TABLE daily_domain_stats (
  domain_id      INTEGER NOT NULL,
  day            INTEGER NOT NULL,
  clicks         INTEGER NOT NULL DEFAULT 0,
  uniques        INTEGER NOT NULL DEFAULT 0,            -- sum of the link uniques
  bots           INTEGER NOT NULL DEFAULT 0,
  imported       INTEGER NOT NULL DEFAULT 0,
  imported_bots  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain_id, day)
) STRICT, WITHOUT ROWID;

-- Added (Q39): all-time totals for one link, up to the last rolled-up day. One row for
-- each link that has clicks. The links list, the YOURLS actions, and (in Phase 4)
-- max_clicks read one row, not the history of the link.
CREATE TABLE link_totals (
  domain_id      INTEGER NOT NULL,
  link_id        INTEGER NOT NULL,
  clicks         INTEGER NOT NULL DEFAULT 0,
  bots           INTEGER NOT NULL DEFAULT 0,
  imported       INTEGER NOT NULL DEFAULT 0,
  imported_bots  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain_id, link_id)
) STRICT, WITHOUT ROWID;

-- Added (Q38): what this app wrote to D1 on one day, for the whole install. Every large
-- writer (clicks, the daily job, imports) checks it before it writes.
-- click_rows is an estimate (1 click in 16 adds 16). import_rows and cron_rows are exact.
-- Writes of the admin and the APIs are not counted. The budget keeps a reserve for them.
CREATE TABLE write_usage (
  day             INTEGER PRIMARY KEY,
  click_rows      INTEGER NOT NULL DEFAULT 0,
  import_rows     INTEGER NOT NULL DEFAULT 0,
  cron_rows       INTEGER NOT NULL DEFAULT 0,
  clicks_stopped  INTEGER NOT NULL DEFAULT 0 CHECK (clicks_stopped IN (0, 1))
) STRICT;
```

### `migrations/0004_link_totals_sort.sql`

Added after Task 8: the owner changed Q52 to an index. `0003` was committed already, so it does not change.

```sql
-- The all-time clicks of the link without bots: the YOURLS offset
-- (links.imported_click_offset), plus clicks, plus imported. Every writer of `clicks`,
-- `imported`, or the offset keeps it equal to that sum.
ALTER TABLE link_totals ADD COLUMN sort_clicks INTEGER NOT NULL DEFAULT 0;

-- From now on every link has a link_totals row, deleted links too. Before the index, so the
-- backfill writes no index rows.
INSERT INTO link_totals (domain_id, link_id, sort_clicks)
  SELECT l.domain_id, l.id, l.imported_click_offset FROM links l WHERE true
  ON CONFLICT (domain_id, link_id) DO UPDATE SET
    sort_clicks = link_totals.clicks + link_totals.imported + excluded.sort_clicks;

CREATE INDEX link_totals_sort ON link_totals (domain_id, sort_clicks DESC, link_id DESC);
```

Rules from `0004` on:

- Every link has a `link_totals` row. Every path that makes a link writes it in the same batch, with `sort_clicks` = the offset: the links service (admin, REST, YOURLS `shorturl`), and the importer (Task 12 and the CLI of Task 13, for each `created` link).
- Every writer of `clicks`, `imported`, or `imported_click_offset` keeps `sort_clicks` equal to `imported_click_offset + clicks + imported`, in the same statement or batch: the rollup (adds the day's clicks), and in Task 12 the change of the offset of a `matched` link, `clear` (subtracts `imported`), and `finish` (sets the sum).
- The backfill writes about 2 rows for each link (the row and its index row): 2,001 rows at 1,000 links, measured.

### `migrations/0005_users_invites.sql`

```sql
-- CLCK Phase 2: roles for each domain, and invites.

-- The role of a user on one domain. The owner has no rows: the owner has every domain.
-- No row means no access (Q44).
CREATE TABLE user_domains (
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  role        TEXT    NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, domain_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX user_domains_domain ON user_domains (domain_id);

-- An invite link (Q45). The token is shown one time. Only its SHA-256 is stored.
-- The row also holds the one-time WebAuthn challenge of the accept step, so
-- auth_challenges and its CHECK list do not change.
CREATE TABLE invites (
  id                    INTEGER PRIMARY KEY,
  token_hash            TEXT    NOT NULL UNIQUE,
  email                 TEXT    NOT NULL,              -- lowercase. The invite works for this address only.
  webauthn_user_id      TEXT    NOT NULL UNIQUE,       -- the user handle of the account that the invite makes
  challenge             TEXT,
  challenge_expires_at  INTEGER,
  created_by            INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,              -- created_at + 7 days
  accepted_at           INTEGER,
  revoked_at            INTEGER,
  user_id               INTEGER REFERENCES users (id) ON DELETE SET NULL
) STRICT;
-- One open invite for an email address.
CREATE UNIQUE INDEX invites_open_email ON invites (email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE invite_domains (
  invite_id  INTEGER NOT NULL REFERENCES invites (id) ON DELETE CASCADE,
  domain_id  INTEGER NOT NULL REFERENCES domains (id),
  role       TEXT    NOT NULL CHECK (role IN ('editor', 'viewer')),
  PRIMARY KEY (invite_id, domain_id)
) STRICT, WITHOUT ROWID;
```

### `migrations/0006_import_runs.sql`

```sql
-- CLCK Phase 2: importer runs. An import is for one domain, so the table has domain_id (Q39).
CREATE TABLE import_runs (
  id            INTEGER PRIMARY KEY,
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  kind          TEXT    NOT NULL,                      -- yourls
  source        TEXT    NOT NULL,                      -- admin or cli
  status        TEXT    NOT NULL,                      -- dry_run, running, paused, done, failed
  fingerprint   TEXT    NOT NULL,                      -- SHA-256 of the dump and the settings, to resume the same run
  settings      TEXT    NOT NULL,                      -- JSON: prefix, convert, timezone, choices. No file content.
  report        TEXT,                                  -- JSON: the dry-run report. No IP address, no user agent.
  links_total   INTEGER NOT NULL DEFAULT 0,
  links_done    INTEGER NOT NULL DEFAULT 0,
  totals_total  INTEGER NOT NULL DEFAULT 0,
  totals_done   INTEGER NOT NULL DEFAULT 0,
  rows_written  INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX import_runs_domain ON import_runs (domain_id, created_at);
```

### Notes

- `DOMAIN_TABLES` gets `clicks`, `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, `link_totals`, and `import_runs`. The Phase 1 test then checks every SQL statement on them for `domain_id`.
- The five large tables have no foreign keys (Q68). The reason is in "Rebuild notes": a foreign key from a table with millions of rows makes a later rebuild of `links` or `domains` not possible inside the write limit. Links are soft-deleted, and a domain can be removed only when it has no links, so no row can lose its link in normal use. A test helper runs one `LEFT JOIN` for each of the five tables and fails when a row has no link. The tests that write clicks, totals, or imports call it at their end.
- `user_domains`, `invite_domains`, and `import_runs` are small and keep their foreign keys. Domain removal also deletes the domain's rows in these three tables, with the same guard as the Phase 1 statements.
- `settings` gets these keys. No schema change. For each domain: `rollup_day` (the last day that is rolled up), `import_fingerprint` (the import whose numbers are in the `imported` columns), `yourls_next_id`, and `yourls_convert` (Q54). For the install (`domain_id = 0`): `cron_status` and `storage_warning`.
- The test helper `resetDb()` gets the new tables in an order that respects the foreign keys.

### Rebuild notes (for a later phase)

Checked in the SQLite and D1 documentation:

- D1 always enforces foreign keys. `PRAGMA foreign_keys = OFF` has no effect, because every query runs in a transaction.
- With foreign keys on, `DROP TABLE` first deletes every row of the table. That delete runs foreign key actions.
- `PRAGMA defer_foreign_keys = on` only moves the check to the end of the transaction. The D1 page says: "Deferring checks does not disable `ON DELETE CASCADE`. Dropping a parent table can still delete child rows."
- `wrangler d1 migrations apply` rolls back a migration that fails.

Tested in a local `sqlite3` (3.54) database on 2026-12-01: a parent table, one child with `ON DELETE CASCADE`, one child with no action, then `PRAGMA defer_foreign_keys = ON`, a copy of the parent, `DROP TABLE`, and `ALTER TABLE … RENAME TO`:

- The rows of the `CASCADE` child were deleted.
- The rows of the child with no action stayed, but `COMMIT` failed with `FOREIGN KEY constraint failed`. The rename does not clear the violations that the drop counted.

So a rebuild of `links` must do this in one migration: copy every child table (`link_tags`, `destination_history`) to a holding table, delete the child rows, drop and rename, and put the child rows back. Every row of every child is written two times. For a child with millions of rows, that does not fit the write limit of the Free plan. This is the reason for Q68: the five large Phase 2 tables have no foreign keys, so they take no part in a rebuild.

This test was in SQLite, not in D1. A later rebuild needs its own test with real child rows before it is released.

Task 1 adds a migration test (section 4). It applies `0001` and `0002`, adds rows to every table, applies every later migration, and checks that no row was lost. A later rebuild is then covered by a test that exists.

## 3. Route changes

Only new and changed routes. The order of spec section 5 does not change.

### Redirect path (step 7)

| Method | Path | Change |
|---|---|---|
| GET | `/<slug>`, `/<slug>/<rest>` | The response is the same as in Phase 1. After the response is made, `ctx.waitUntil()` records the click. |
| HEAD | `/<slug>` | The redirect works. No click is recorded (Q50). |

What runs, and when:

1. On the response path: the one lookup query of Phase 1. Nothing else. No header parsing for the click, no second query.
2. `ctx.waitUntil(Promise.resolve().then(recordClick).catch(ignore))`. The click function starts in a later microtask, after `waitUntil` was called. It never throws, and it never logs.
3. In the click function, in this order:
   - If the request has a `__Host-clck_session` cookie: check the signature and read the session (1 read). A valid admin session means no click. The cookie is host-only, so browsers send it only to the primary domain. Clicks of a signed-in user on other domains are counted (Q60).
   - Read the click values: referrer, referrer host, `request.cf.country`, device, browser, OS, bot flag. The user agent is cut to 512 characters before any pattern runs on it.
   - If `UNIQUE_VISITORS` is `on` and the click is not from a bot: get the salt of the click's day and compute the hash. If it is `off`, the code never reads `CF-Connecting-IP`.
   - One D1 batch: the click insert, with the click limit and the write budget inside the statement (Q38). For 1 click in 16, the batch also adds 16 to `write_usage.click_rows`.
   - If the insert wrote no row because a limit is reached: set `write_usage.clicks_stopped` (one write for each day).

The click insert:

```sql
INSERT OR IGNORE INTO clicks (domain_id, day, link_id, id, ts, referrer, referrer_host,
  country, device, browser, os, is_bot, visitor_hash)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
WHERE NOT EXISTS (
  SELECT 1 FROM write_usage
  WHERE day = ?2
    AND ((?14 > 0 AND click_rows >= ?14)
      OR (?15 > 0 AND click_rows + import_rows + cron_rows >= ?15 - ?16))
)
```

`?14` is `MAX_CLICKS_PER_DAY`, `?15` is `D1_WRITE_BUDGET`, and `?16` is the reserve for the admin and the APIs (5,000). `0` means no limit.

The salt of a day (spec sections 8, 9, and 13):

- The day starts at 00:00 UTC. The cron runs at 06:17 UTC. So the salt cannot come from the cron (Q46).
- The click function keeps `{ day, key }` in the memory of the isolate. When that day is not the day of the click (`D`), it runs one batch:

  ```sql
  DELETE FROM salts WHERE day < ?D;
  INSERT INTO salts (day, salt)
    SELECT ?D, ?random32 WHERE NOT EXISTS (SELECT 1 FROM salts WHERE day >= ?D);
  SELECT salt FROM salts WHERE day = ?D;
  ```

- A salt is only deleted when it is older than the day of the click. A salt is never made for a day that is older than the newest salt. So a late request of day `D`, in a new isolate just after midnight, cannot delete the salt of `D + 1` and cannot make a second salt for `D`. Its `SELECT` finds no row, and that click is stored without a hash.
- Two isolates at the same moment get the same stored salt, so one day has one key.
- The older salt is deleted at the first click of the new day. The cron deletes it too (`day < today`), for a day with no clicks.
- The hash (Q37): the daily key is `HMAC-SHA-256(key from ENCRYPTION_KEY, salt)`, made one time for each isolate and day. `visitor_hash` is the first 8 bytes of `HMAC-SHA-256(daily key, IP + 0x00 + user agent + 0x00 + link ID)`. The IP address is a local variable in one function. It is not stored, not logged, and not put in an error.
- Two days have two salts, and the older salt is deleted. So hashes of two days cannot be joined. No query compares `visitor_hash` values of different days: uniques are counted for one link and one day.
- When `ENCRYPTION_KEY` is missing, no hash is made.
- The rollup of a day sets `visitor_hash` to NULL in the same transaction, after the uniques are counted (Q70). So a hash lives in the database only until its day is rolled up.

### Write budget

Cloudflare counts the daily D1 limits for the account, not for one database. At the limit, no query runs, also no read. Then every redirect fails until 00:00 UTC (R10). So the app must stay under the limit by itself. One budget covers every large writer.

| Var | Default | Use |
|---|---|---|
| `D1_WRITE_BUDGET` | `90000` | Rows that this install may write to D1 in one UTC day. 10,000 rows under the Free limit are left for other databases in the account. Lower it when the account has other D1 databases that write. `0` means no budget (Workers Paid plan). |
| `MAX_CLICKS_PER_DAY` | `7500` | Recorded clicks in one UTC day. `0` means no limit. (`8000` before Q52 changed.) |

Rules, all in `src/budget.ts`:

- Used today = `click_rows + import_rows + cron_rows` of today's `write_usage` row.
- Reserve for the admin and the APIs: 5,000 rows. Their writes (links, sign-ins, tokens) are small and are not counted. They are never refused by the budget.
- Clicks stop when `click_rows` reaches `MAX_CLICKS_PER_DAY`, or when the used rows reach the budget minus the reserve. Redirects go on.
- The daily job checks the budget before each domain-day and before pruning (Task 4). What does not fit waits for the next day.
- An import may write what is left after the reserve, after the clicks that can still come today (`MAX_CLICKS_PER_DAY - click_rows`), and after the daily job when it has not run today (9 rows for each click of yesterday; 10 since Phase 4, for the `variant` row of a click, `docs/plan-phase-4.md` Q110). The check is in the same batch as the import rows (Task 12).
- The default click limit comes from the worst case. One click costs 1 row today, up to 8 rows in the rollup of the next day (7 for the totals and 1 for the index of the sort by clicks, Q52), 1 row when the rollup clears its hash (Q70), and 1 row at pruning. A steady day is `11 × clicks`. `11 × 7,500 = 82,500`, which is under `90,000 - 5,000`. With the usage counter (1 row for 16 clicks), it is 82,969. 7,685 clicks is the exact limit, so 7,500 is the largest round number that fits. An owner whose clicks go to few links can raise `MAX_CLICKS_PER_DAY`. The daily job then still stops at the budget, and the admin shows the lag.

### YOURLS-compatible API (step 5)

Read from the YOURLS 1.9.2 source (`includes/functions-api.php`, `functions.php`, `functions-shorturls.php`).

| Action | Scope | Parameters | Response keys |
|---|---|---|---|
| `url-stats` | `links:read` or `stats:read` | `shorturl` (slug or full short URL) | `statusCode` 200, `message` `success`, `link` (`shorturl`, `url`, `title`, `timestamp`, `clicks`). Not found: `statusCode` 404, `message` `Error: short URL not found`. |
| `stats` | `links:read` or `stats:read` | `filter` (`top`, `bottom`, `rand`, `random`, `last`; other values mean `top`), `limit`, `start` | `links` (`link_1`, `link_2`, … each with `shorturl`, `url`, `title`, `timestamp`, `clicks`), `stats` (`total_links`, `total_clicks`), `statusCode` 200, `message` `success`. With no `limit`, or `limit` 0, there is no `links` key, as in YOURLS. |
| `db-stats` | `links:read` or `stats:read` | none | `db-stats` (`total_links`, `total_clicks`), `statusCode` 200, `message` `success` |

- The scopes are those of spec section 11: one of `links:read` and `stats:read` is enough. `expand` keeps `links:read` (Phase 1, Q9).
- `format=simple` returns `Need either XML or JSON format for stats` for all three, as in YOURLS.
- No response has an `ip` key. `timestamp` is `Y-m-d H:i:s` in UTC.
- `clicks` is `imported_click_offset` plus the all-time clicks and imported clicks of the link, without bots (Q51). The Phase 1 `shorturl` answer for an existing URL uses the same number.
- `limit` is at most 100 (Q51). `top` and `bottom` read `link_totals`: about two rows for each link of the domain, not the click history. They do not use the index of Q52: their number also counts the raw clicks after `rollup_day` (today), which are not in `sort_clicks`, so the order of the index would change their answer.

### REST API (step 4)

| Method | Path | Scope | Notes |
|---|---|---|---|
| GET | `/links/{id}/stats?from&to` | `stats:read` | Totals, daily series, breakdowns. `from` and `to` are `YYYY-MM-DD` (UTC). Default: the last 30 days. At most 366 days. `bots=1` adds bot clicks. |
| GET | `/stats?from&to` | `stats:read` | Domain totals and the daily series |
| GET | `/openapi.json` | None | Adds the two routes |

The token checks do not change: the token's domain must be the domain of the host (`403`).

### Admin API (step 3c)

All paths start with `/admin/api`. "Member" means the owner, or a user with a `user_domains` row for the domain. A user who is not a member gets `404` for the domain, so the answer does not show that the domain exists.

| Method | Path | Who | Use |
|---|---|---|---|
| GET | `/me` | Session | Changed: `domains` has only the user's domains, each with `role` |
| GET | `/domains` | Session | Changed: only the user's domains. Adds `members` (owner only). |
| GET | `/domains/:domainId/links` | Member | Changed: `stats=1` adds for each link the all-time clicks and the clicks of the last 14 days |
| POST, PATCH, DELETE | `/domains/:domainId/links…` | Editor on the domain | Changed: the role comes from `user_domains` |
| GET | `/links?scope=all` | Session | Changed: only links of the user's domains |
| GET | `/domains/:domainId/stats?from&to` | Member | Dashboard totals: clicks, estimated uniques, bots filtered, the daily series, the same for the previous period, and the usage notes (click limit reached, storage warning; owner only) |
| GET | `/domains/:domainId/links/:id/stats?from&to&bots&range` | Member | Link analytics: totals, daily series, previous period, five breakdowns, destination history. `range=24h` returns an hourly series from raw clicks. |
| GET | `/domains/:domainId/links/:id/stats.csv?report&from&to&bots` | Member | CSV. `report` is `daily`, `referrer_host`, `country`, `device`, `browser`, or `os`. |
| GET | `/domains/:domainId/stats.csv?from&to` | Member | CSV of the domain's daily series |
| GET | `/users` | Owner | Users with their domains and roles |
| PATCH | `/users/:id` | Owner, fresh session | Change the roles for each domain. Not for the owner's own row (`409`). |
| DELETE | `/users/:id` | Owner, fresh session | Remove a user. The owner types the user's email address. The owner's own row cannot be removed (`409`). |
| GET, POST | `/invites` | Owner. POST needs a fresh session. | List invites (no token). Make an invite: email and a role for each chosen domain. The link is in the response one time. An address that has an account, also the owner's, gets `409`. |
| DELETE | `/invites/:id` | Owner | Revoke an invite |
| POST | `/auth/invite/options` | Invite token | Check the token. Return the email address and passkey creation options. |
| POST | `/auth/invite/verify` | Invite token | Verify the passkey. Make the user, the passkey, the roles, 10 recovery codes, and a session. |
| GET, POST | `/domains/:domainId/import/runs` | Owner. POST needs a fresh session. | List runs. Start a run with the dry-run report, the settings, and the fingerprint. |
| GET | `/domains/:domainId/import/runs/:runId` | Owner | Status and counters, to resume |
| POST | `/domains/:domainId/import/runs/:runId/links` | Owner | At most 100 links for each call. Checked with the rules of the links service. |
| POST | `/domains/:domainId/import/runs/:runId/totals` | Owner | At most 1,000 daily total rows for each call |
| POST | `/domains/:domainId/import/runs/:runId/clear` | Owner, fresh session | Set the `imported` numbers of the domain to 0, in steps. The owner types the domain name. Needed before a run with a new fingerprint. |
| POST | `/domains/:domainId/import/runs/:runId/finish` | Owner | Compute the imported totals again for links and days, in steps. Then mark the run as done. |

- Session younger than 15 minutes: start an import, make an invite, change roles, remove a user. Revoking an invite needs no fresh session, because it only takes access away.
- The invite paths are under `/admin/api/auth/`, so the sign-in rate-limiting rule of `docs/setup.md` covers them with no change to the rule.
- CSV responses have `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
- The reports responses have `Cache-Control: no-store`, like every admin API response of Phase 1 (`json()` in `src/http/errors.ts`). The admin keeps a report in the memory of the tab for 60 seconds, so a change of screen and back reads nothing from D1. A reload of the page reads again.

### Admin screens

| Path | Screen | Who |
|---|---|---|
| `/admin/links/:id/stats` | Link analytics (`LinkDetail.dc.html`) | Member |
| `/admin/users` | Users and invites | Owner |
| `/admin/import` | YOURLS import (`Import.dc.html`) | Owner |
| `/admin/invite#<token>` | Accept an invite. No session. | Anyone with the link |

`/admin/invite` on a domain that is not the primary domain gets the Phase 1 `302` to the primary domain. Browsers keep the `#<token>` part on a redirect.

## 4. Phase 2 tasks

Each task ends in one commit. `npm run typecheck`, `npm run lint`, and `npm test` pass before each commit. Tasks run in this order. The owner's web rules apply to every admin task (tasks 7, 8, 10, and 12).

### Task 1: Schema for clicks and reports, config, migration test

- **Files:** `migrations/0003_clicks_reports.sql`, `shared/domain-tables.ts`, `shared/day.ts`, `src/config.ts`, `src/db/types.ts`, `wrangler.jsonc`, `test/worker/helpers/db.ts`, `test/worker/migrations.test.ts`, `test/worker/schema.test.ts`, `test/node/config.test.ts`.
- **Does:**
  - Adds the schema of section 2 (file `0003`).
  - Adds the vars `D1_WRITE_BUDGET` (default `90000`), `MAX_CLICKS_PER_DAY` (default `8000`, both Q38; `7500` since Q52 changed), and `STORAGE_GUARD_MB` (default `400`, Q48) to `wrangler.jsonc`. `src/config.ts` reads them and `RAW_CLICK_RETENTION_DAYS` (a whole number from 2 to 3650, else 90).
  - After approval of Q36 to Q39 and Q68: updates spec sections 4 and 6.
- **Tests:**
  - Migration test: drops every table in the test database, applies `0001` and `0002`, adds rows to every table (domains, users, passkeys, links, `link_tags`, `destination_history`, tokens, settings, sessions, events), applies every later migration, and checks that every row is still there, with the same values, and that `PRAGMA foreign_key_check` returns no row.
  - Section 17: the Phase 1 test "no migration makes a column with `ip` in its name" now also reads the new files.
  - Every new domain table has `domain_id`.
  - Config: values that are not numbers fall back to the defaults.
- **Docs:** `docs/setup.md`: the three vars in "Edit `wrangler.jsonc`".

### Task 2: Click values from a request

- **Files:** `src/clicks/input.ts`, `ua.ts`, `bot.ts`, `referrer.ts`, `package.json` (`isbot`), `test/worker/clicks.test.ts`, `test/node/ip-headers.test.ts`.
- **Does:** Pure functions, no database.
  - `ua.ts`: device (`desktop`, `mobile`, `tablet`), browser, and OS from the user agent, in the style of `src/auth/ua-summary.ts`, with the `Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform` headers when the browser sends them. Names only, no versions. `ua-summary.ts` then uses `ua.ts`, so there is one parser (Q58).
  - `bot.ts`: `isbot` on the user agent. An empty user agent is a bot (Q50). A request with `Sec-Purpose` or `Purpose` that starts with `prefetch`, or `X-Moz: prefetch`, is stored as a bot click, because no person opened the link (Q50).
  - `referrer.ts`: the `Referer` header as received, at most 1,024 characters (Q47). The host is in lowercase and at most 253 characters. It is NULL when the value is not a URL or the host has a character that a host name cannot have.
  - `input.ts`: the only reader of `CF-Connecting-IP`, and only when `UNIQUE_VISITORS` is `on` and the click is not a bot click.
- **Tests:** A table of user agents (current Chrome, Safari, Firefox, Edge, Samsung Internet, in-app browsers, iPad, bots, `curl`, empty). A 100,000-character user agent returns in under 5 ms. Referrer forms: normal, `android-app://`, not a URL, too long. With `UNIQUE_VISITORS=off`, a header reader that records every name never sees `CF-Connecting-IP`. No file in `src/` except `input.ts` names an IP header.
- **Docs:** None.

### Task 3: Record clicks on the redirect path

- **Files:** `src/clicks/salt.ts`, `visitor-hash.ts`, `record.ts`, `src/db/clicks.ts`, `src/db/salts.ts`, `src/db/write-usage.ts`, `src/app.ts`, `src/routes/redirect.ts`, `test/worker/redirect.test.ts`, `test/worker/clicks.test.ts`, `test/worker/clicks-privacy.test.ts`.
- **Does:** The redirect path of section 3.
- **Tests:**
  - Section 17, "The redirect response does not wait for the click write": the test wraps `env.DB`. The first statement (the lookup) runs as usual. Every later statement and every `batch` waits for a gate that the test holds. The test calls `handleRequest()` with `createExecutionContext()`. The `301` must arrive while the gate is closed. Then the test opens the gate, calls `waitOnExecutionContext(ctx)`, and finds one row in `clicks`.
  - The Phase 1 guard "makes one D1 query and no D1 write" changes to "the response needs one query, and every other statement runs inside `waitUntil`". The test records, in order, each `prepare`, each `batch`, and each `waitUntil` call. It expects: one `SELECT`, then `waitUntil`, then the click statements. `exec` still throws. A second check uses a context whose `waitUntil` keeps the promise and a database whose writes never finish: the response still arrives.
  - A database whose writes fail with the D1 "daily row write limit" error: the redirect still returns `301`, `waitOnExecutionContext` ends without an error, and nothing is logged.
  - Section 17, "A click record has no IP value in any column": the request has `CF-Connecting-IP`, `X-Forwarded-For`, `X-Real-IP`, and `True-Client-IP` with known IPv4 and IPv6 values. After the write, the test reads every row of every table and checks every value: text as it is, and BLOB values as text, as hex, and against the packed bytes of the address. With `UNIQUE_VISITORS` `on` and `off`.
  - Uniques: the same visitor, link, and day give the same hash. Another link gives another hash. After the day changes, the hash changes and `salts` has one row. With `off`, `visitor_hash` is NULL and `salts` stays empty. A bot click has no hash.
  - The day border, with two click functions that each have their own memory (two fake isolates) and a fake clock: A records a click on day D. B records a click on day D + 1. Then A, with an empty memory, records a late click of day D. Expected: the salt of D + 1 is still the same row, `salts` has one row, the late click has no hash, and a next click of D + 1 gets the same key as before.
  - A valid admin session cookie on the primary domain means no click row. A forged cookie does not skip the click.
  - `HEAD` records nothing. A deleted or unknown slug records nothing.
  - The limits, with the random source replaced by a fixed one: with `MAX_CLICKS_PER_DAY=3` and `click_rows` at 3, no row is written and `clicks_stopped` is 1. With `D1_WRITE_BUDGET=6000`, the reserve of 5,000, and `import_rows` at 1,000, no row is written. With both at `0`, there is no limit. Exactly every 16th click of the fixed source adds 16 to `click_rows`.
  - Section 17: the Phase 1 tests for `Cache-Control` on 301 and 308, and for no `Referrer-Policy`, still pass.
- **Docs:** `docs/setup.md`: step 9 gets "Make sure that the click shows in the report" again (Q27), after Task 8. "Privacy": remove "(Phase 2, with click reports.)" and add the limits of the own-click filter (Q60).

### Task 4: Daily job

- **Files:** `src/cron/index.ts`, `salts.ts`, `rollup.ts`, `prune.ts`, `storage.ts`, `housekeeping.ts`, `status.ts`, `src/budget.ts`, `src/db/stats.ts`, `package.json`, `test/worker/cron.test.ts`.
- **Does:** In this order.
  1. Status: write `cron_status` with the start time, so a run that dies is visible.
  2. Salts: delete every salt with `day < today`.
  3. Work list, one `db.batch()` of reads: every domain with its `rollup_day`, the next day that has raw clicks after it (a seek on the primary key), the number of raw clicks of that day, and today's `write_usage` row.
  4. Rollup: the domain that is the most days behind comes first. For each domain-day, the job first estimates the rows: 9 for each raw click of the day (7 for the totals, 1 for the index row of the sort by clicks, Q52, and 1 for the hash clear), plus 3 (the domain row and `rollup_day`, measured). If the estimate does not fit in what is left of the budget (after the reserve), the rollup stops for this run and goes on the next day. Up to 5 domain-days go into one `db.batch()` (one transaction), and a run makes at most 30 of these calls. So 150 domain-days fit in one run, and a second pass takes more days of the same domain while calls and budget are left.
     - The statements of one domain-day: `INSERT … SELECT … GROUP BY` into `daily_link_stats`, five into `daily_dim_stats` (the one for `referrer_host` keeps the 20 hosts with the most clicks for each link and puts the others in `(other)`, Q69), one into `daily_domain_stats`, one that adds the day to `link_totals`, and the new `rollup_day`. They set only `clicks`, `uniques`, and `bots`, never the `imported` columns. After the uniques are counted, the last statement before `rollup_day` sets `visitor_hash` to NULL on the raw clicks of that domain-day (Q70).
     - The guard, in every statement: the day is after `rollup_day`, and the domain has no raw clicks between `rollup_day` and this day. With no `rollup_day` row, the guard reads it as "the day before the earliest raw click of the domain", so the first run starts at the first click. The last statement of the group writes `rollup_day`. All statements are in one transaction: a day is marked as done only together with its totals. A second run of the same day changes nothing.
  5. Prune: raw clicks of days before `today - RAW_CLICK_RETENTION_DAYS`, and only days up to `rollup_day`. The job takes the size of each day from `daily_domain_stats` (clicks plus bots) and adds days, oldest first, only while they fit in what is left of the budget. All deletes of the run are one `db.batch()`.
  6. Storage guard (Q48): read `meta.size_after` from the last statement. Above `STORAGE_GUARD_MB`: store `storage_warning`. With what is left of the budget, delete the oldest rolled-up day of raw clicks for each domain (never the last 7 days). When raw clicks are down to 7 days and the size is still above the guard, delete the oldest day of `daily_dim_stats` rows. Link and domain totals are never deleted. `0` turns the guard off.
  7. Housekeeping, one batch: delete expired sessions, trusted browsers, and challenges, invites that expired more than 30 days ago (Q45), and `write_usage` rows older than 35 days. This takes over the Phase 1 cleanup in the sign-in path.
  8. After each batch, add `meta.rows_written` to `write_usage.cron_rows`.
  9. Status: write `cron_status` again with the end time, the last time that all steps ended well, the largest lag in days over all domains, and one code for each step: `ok`, `budget`, `calls`, or `d1_error`. Only these fixed codes are stored, never an error message, because a message can hold data.
- **Errors:** Each step has its own `try`. A failed step sets its code and the next step runs, with one exception: pruning and the storage guard never delete a day that is not rolled up. Nothing is logged.
- **For the owner:** `GET /domains/:domainId/stats` returns the status for the owner. The links screen shows a warning when the last good run is more than 36 hours ago, when a domain is more than one day behind, or when a step has a code that is not `ok`. `docs/setup.md` says what each code means.
- **CPU:** The Worker code only builds statements. The grouping runs in D1. The job makes at most about 40 D1 calls, under the 50 of the Free plan.
- **`npm run dev`** gets `--test-scheduled`, so the job can be started by hand.
- **Tests:** With `createScheduledController()` and `waitOnExecutionContext()`.
  - Rollup numbers for clicks, uniques, bots, and each dimension. After the rollup, no raw click of that day has a `visitor_hash` (Q70). 25 referrer hosts on one link and day give 20 host rows and one `(other)` row with the right sum.
  - A second run on the same day changes no number. A missed day is rolled up by the next run.
  - No `rollup_day` row: the first run starts at the earliest click day, writes the totals, and then writes `rollup_day`. A domain with no clicks gets no row.
  - A batch that fails in its last statement leaves no totals and no new `rollup_day`.
  - A day that is not rolled up is never pruned, also when it is older than the retention, and also when the storage guard runs.
  - Budget: with two days to roll up and a budget for one, the job rolls up the older day, sets the code `budget`, and prunes nothing. The next run does the second day. With `RAW_CLICK_RETENTION_DAYS` lowered from 90 to 30, the backlog of 60 days is pruned over several runs, and no run passes the budget.
  - 60 domains with one day each are all rolled up in one run, with fewer than 50 D1 calls (the test counts them).
  - Retention: day `today - 90` stays and day `today - 91` goes.
  - The storage guard with a fake size: first raw clicks, then dimension rows, never link totals.
  - A database that fails on the rollup: `cron_status` has `d1_error`, no message, and the housekeeping still ran.
  - Every statement of the job filters by `domain_id`. Old salts are deleted. The rollup does not change an `imported` column.
- **Docs:** `docs/setup.md` "Plan limits" and "Troubleshooting": the new numbers of section 6, the shared account limit, and the status codes. `wrangler.jsonc`: the comment on the cron line.

### Task 5: Reports service, admin API, REST API

- **Files:** `src/reports/range.ts`, `service.ts`, `shared/csv.ts`, `src/routes/admin-api/reports.ts`, `src/routes/admin-api/manage.ts`, `src/routes/api-v1/stats.ts`, `openapi.ts`, `test/worker/reports.test.ts`, `test/worker/budget.test.ts`, `test/node/csv.test.ts`.
- **Does:**
  - One service for all reports. Past days come from the daily tables. Days after `rollup_day` (today, and yesterday before 06:17 UTC) come from `clicks`, with one query that groups by the five dimensions.
  - Totals: clicks, uniques (sum of daily uniques, named "estimated"), bots filtered, imported clicks. The daily series has a row for every day of the range, also for days with no clicks. The previous period has the same length.
  - Link list: all-time clicks from `link_totals` and a 14-day series for the links of the page (at most 50 range reads).
  - CSV, in `shared/csv.ts`: values that start with `=`, `+`, `-`, `@`, a tab, or a carriage return get a `'` in front, because a referrer is text from a stranger and a spreadsheet would run it as a formula. Quotes are doubled. Line ends are CRLF. Every CSV of the app uses this one function: the reports, and the dry-run report of the importer in the browser and in the CLI.
  - Sort "Clicks, all time" (Q52, changed by the owner after Task 8: with an index). The query walks `link_totals_sort (domain_id, sort_clicks DESC, link_id DESC)` from the cursor (a row value, `(sort_clicks, link_id) < (?, ?)`) and joins each link (`CROSS JOIN`, so `link_totals` stays the outer table). A page reads one index row and one link for each link of the page, however many links the domain has. Deleted links and the filters are checked on each link that the walk reaches. The cursor stays `(clicks, id)`. Built first without the index (a temporary B-tree, about three rows read for each link of the domain).
- **Tests:** Numbers match seeded clicks, on the day border, and before and after a rollup (the same answer both times). A link of domain A gives `404` on domain B. Section 17: a token of another domain gets `403` on the stats routes. A token without `stats:read` gets `403`. A range of more than 366 days gets `400`. CSV: a referrer of `=HYPERLINK(…)` is made safe. Budget tests: on a seeded domain (5,000 links, 3,000 clicks today, 90 days of totals), the sum of `meta.rows_read` stays under a fixed number for each call: link list page 2,500, the link list sorted by clicks 2,500 (with the index of Q52; it was 16,000 without it), dashboard 3,500, link analytics 30 days 2,500. A test reads `EXPLAIN QUERY PLAN` of the sorted page: a search in `link_totals_sort` and no temporary B-tree.
- **Docs:** `docs/setup.md` "Connect EmDash": the `stats:read` scope now has routes.

### Task 6: The remaining YOURLS actions

- **Files:** `src/routes/yourls.ts`, `src/auth/api-tokens.ts`, `test/worker/yourls.test.ts`.
- **Does:** `url-stats`, `stats`, and `db-stats` as in section 3, with `format=json|xml|simple`.
- **Tests:** Each action in each format, against response fixtures written from the YOURLS 1.9.2 source. `stats` with each filter, `limit`, and `start`. `url-stats` for an unknown slug gives `404`. No response has an `ip` key. A token with only `links:write` gets `403`. A token with `links:read` or with `stats:read` works. Section 17: a token of another domain gets `403`. `stats` with `filter=top` reads no row of `clicks` from past days.
- **Docs:** `docs/setup.md` "Use the YOURLS-compatible API": the three actions, the limit of 100, and how `clicks` is counted. Remove the line "The other actions arrive with click reports".

### Task 7: Admin: collapsible sidebar, totals, clicks, sparklines

- **Files:** `admin/src/components/sidebar.tsx`, `charts.tsx`, `date-range.tsx`, `admin/src/app.tsx`, `state.tsx`, `links.ts`, `screens/Links.tsx`, `styles/layout.css`, `components.css`, `admin/test/sidebar.test.tsx`, `admin/test/links.test.tsx`.
- **Does:**
  - Sidebar at phone width (below `48rem`): one row with the brand and a `<button aria-expanded aria-controls>` named "Menu". The domain switcher, the navigation, and "Sign out" are in the panel that the button opens. The panel is closed at first, and it is hidden with `display: none`, so it is out of the tab order and out of the accessibility tree. `Escape` closes it and moves focus to the button. A route change closes it. At wider widths the button is not shown and the panel is always open. The skip link still goes to the page title.
  - Links list, as in `Main.dc.html` within Phase 2: three totals cards (clicks in 30 days with the change from the previous 30 days, estimated unique visitors, bot clicks filtered), a "Clicks" column, and a 14-day sparkline for each link. The sparkline is inline SVG with a text label ("Clicks in the last 14 days: 124"). The owner sees a note when clicks were stopped today (click limit or write budget), when the storage warning is set, or when the daily job is late or has a step that failed (Task 4).
  - Navigation: adds "Import" and "Users" for the owner. "Domains and API" is shown to the owner only (Q65).
- **Tests:** The menu button toggles `aria-expanded` and the panel. `Escape` closes and moves focus. A route change closes. The cards show the numbers of the API. Each sparkline has a text label. "All domains" shows no cards and no change controls.
- **Docs:** None.

### Task 8: Admin: link analytics and CSV export

- **Files:** `admin/src/screens/LinkDetail.tsx`, `components/charts.tsx`, `admin/src/app.tsx`, `admin/test/link-detail.test.tsx`.
- **Does:** `LinkDetail.dc.html` within Phase 2: the link header, the ranges "24 h", "7 days", "30 days", "90 days", and "Custom", "Compare with previous period", "Include bots", totals cards (clicks, estimated unique visitors, bot clicks, imported clicks when there are any), the chart of clicks for each day with a "Show as table" button, four breakdown cards plus OS, the destination history as a list (Q53), and "Export CSV" for each report. A note says: "Days are in UTC. Totals for past days update each day at 06:17 UTC." A referrer is shown as text, never as a link.
- **Tests:** The range buttons call the API with the right dates. The chart has a table with the same numbers. "Include bots" changes the request. The export link has the range of the screen. A viewer sees the screen and no edit button.
- **Docs:** `docs/setup.md` step 9: the click check. `README.md`: move click reports to "built".

### Task 9: Invites and roles on the server

- **Files:** `migrations/0005_users_invites.sql`, `src/auth/invites.ts`, `access.ts`, `events.ts`, `src/db/user-domains.ts`, `invites.ts`, `domains.ts`, `links.ts`, `src/routes/admin-api/index.ts`, `manage.ts`, `auth.ts`, `users.ts`, `auth-invite.ts`, `reports.ts`, `test/worker/invites.test.ts`, `roles.test.ts`, `helpers/db.ts`.
- **Does:**
  - Roles (Q44). `users.role = 'owner'` gives everything on every domain. For every other user, the `user_domains` row decides: `editor` or `viewer` on that domain, and no row means no access. `users.role` of such a user is always `viewer`, and it gives nothing. A new domain has no members. There is one owner, and an invite cannot make an owner.
  - The Phase 1 routes check `users.role`: `requireSession("editor")` in `src/routes/admin-api/manage.ts` for link create, change, and delete. Task 9 replaces each of these with `requireDomainRole("editor")`, which reads the `user_domains` row. A route that still has the old check then refuses every user who is not the owner. So a missed route fails closed.
  - The role is read from D1 on every request. It is not in the session cookie, and the server never takes it from the client.
  - What a role can do:

    | Screen or API | Viewer on the domain | Editor on the domain | Owner |
    |---|---|---|---|
    | Links list, search, link analytics, CSV | Read | Read | Read |
    | New link, edit, delete | No | Yes | Yes |
    | "All domains" view | Links of the user's domains, read only | The same | All domains, read only |
    | Domain switcher | The user's domains | The user's domains | All domains |
    | Domains and API, API tokens, domain settings | No | No | Yes |
    | Users and invites, Import, Cloudflare | No | No | Yes |
    | Account (own passkeys, password, sessions) | Yes | Yes | Yes |

  - Invites (Q45). The owner gives an email address and a role for each chosen domain. An address that already has an account, also the owner's own address, is refused with `409`. The token is 32 random bytes. The link is `https://<PRIMARY_DOMAIN>/admin/invite#<token>`. The part after `#` is not sent to the server on page load, so the token is in no request line. The database has only the SHA-256 of the token. The link is in the response one time. It ends after 7 days, when it is used, or when the owner revokes it. A new invite for the same address revokes the open one. The app sends no email: the owner sends the link.
  - Accept: `options` checks the token and stores a new challenge on the invite row (5 minutes). `verify` checks the passkey, then runs one batch, like the setup batch of Phase 1: the user insert has the guard "this invite is open, not expired, and has this challenge", the passkey insert fails when the user row is missing (so the batch rolls back), then the `user_domains` rows from `invite_domains`, 10 recovery codes, the invite marked as accepted, and the audit event. Two accepts at the same time cannot both win. An unknown, used, revoked, or expired token gets the same `404`. An account with the same address that was made after the invite (the `UNIQUE` error on `users.email`) gets that `404` too.
  - Audit events: `invite_created`, `invite_revoked`, `invite_accepted`, `user_roles_changed`, `user_removed`. `target` is the email address. A token is never stored in an event.
  - Removing a user deletes the user row. The foreign keys delete the passkeys, sessions, trusted browsers, recovery codes, and memberships, and set `created_by` to NULL on links and tokens.
- **Tests:** An invite works one time. It fails after 7 days, after a revoke, and with a changed token. The database has no token in clear text. The invite response is the only place with the token. A viewer and an editor cannot make invites. An invite cannot give the owner role. A wrong origin, RP ID, or challenge fails. Two `verify` calls at the same time make one user. An invite for an address that has an account gets `409`. `PATCH` and `DELETE` on the owner's row get `409`. Roles: a viewer cannot change links. An editor can, on the editor's domain only. A user gets `404` for a domain without a membership, on every domain route (a loop over the route list). A user who is an editor on domain A and a viewer on domain B gets `403` on every route of B that changes data (a loop over every `POST`, `PATCH`, `PUT`, and `DELETE` route under `/domains/:domainId`). After a change from editor to viewer, the next request of a session that was open before the change gets `403`. "All domains" and `/me` show only the user's domains. A removed user's session stops working. Section 17: `/admin/invite` on a domain that is not primary redirects to the primary domain.
- **Docs:** `docs/setup.md`: a new "Invite users" section. `docs/spec.md` sections 6 and 10 after approval of Q44 and Q45.

### Task 10: Admin: users, invites, accept an invite

- **Files:** `admin/src/screens/Users.tsx`, `Invite.tsx`, `Domains.tsx`, `admin/src/app.tsx`, `state.tsx`, `admin/test/users.test.tsx`.
- **Does:** "Users": a table of users with a role for each domain, "Invite a user" (email, and for each domain "No access", "Viewer", or "Editor"), the invite link one time with a copy button and the text "Send this link yourself. CLCK sends no email. It works one time and ends in 7 days.", open invites with "Revoke", and "Remove user" with the typed email address. The owner's own row has no role controls and no remove button. "Accept an invite": reads the token from `location.hash`, removes it from the address bar with `history.replaceState`, shows the email address, makes a passkey with the native WebAuthn JSON methods, and then shows the recovery codes with the Phase 1 component. `Domains.tsx` gets the "Members" column. Edit controls follow the role on the active domain.
- **Tests:** The invite link is shown one time and is not in the list. Revoke asks first. Remove needs the typed email address. The accept screen removes the token from the address bar, and shows "This invite link does not work" for a `404`. A viewer sees no "New link" button.
- **Docs:** `docs/setup.md` "Invite users": the screen text.

### Task 11: Importer core

- **Files:** `shared/importers/*`, `shared/link-rules.ts`, `shared/csv.ts`, `shared/slug.ts`, `src/links/service.ts`, `tsconfig.json`, `test/node/importer-dump.test.ts`, `importer-yourls.test.ts`, `link-rules.test.ts`, `test/fixtures/yourls/*.sql`.
- **Does:** Everything that needs no database. It runs in the browser and in Node.js.
  - `shared/link-rules.ts`: the checks for a link move here from `src/links/service.ts` (`checkDestination()`, the slug rules, the UTM rules, the title and note lengths). The links service, the browser, and the CLI use this one file. The service keeps the database part (taken slugs, `external_key`, history).
  - `mysqldump.ts`: a streaming reader. It takes text chunks and gives rows. It reads `CREATE TABLE` for the column order, and `INSERT INTO … VALUES (…),(…)` with and without a column list. It handles MySQL string escapes, `''`, `NULL`, numbers, hex values, comments, and `/*! … */`. It never holds the whole file in memory.
  - `fingerprint.ts`: the file is cut into chunks of 1 MiB. The fingerprint is a chain: `h = SHA-256(h + chunk)` for each chunk, with `crypto.subtle.digest`, and at the end `SHA-256(h + file size + settings)`. `crypto.subtle` cannot hash a stream, and this way no own SHA-256 code is needed.
  - IP columns: the reader gets a list of columns to skip (`ip` in `yourls_url`, `ip_address` in `yourls_log`). It moves over these values and does not copy them into a string. The values reach no report, no log, and no request.
  - `user_agent` is read to set the bot flag, and device, browser, and OS when the owner asks for them. It is not stored and not sent.
  - `yourls/map.ts`: the table of spec section 15. `keyword` to `slug` (exact; lowercase when the domain is not case-sensitive). `url` to `destination`: `http` and `https` only. `utm_*` parameters move to the UTM fields when the value is valid as it is. Else they stay in the destination, so the link does not change. `title`. `timestamp` to `created_at`. `clicks` to `imported_click_offset` = the counter minus the log rows that are imported, never below 0. `source` is `yourls-import`.
  - Time (Q67). Read in the YOURLS source: YOURLS sets PHP to UTC (`date_default_timezone_set('UTC')` in `includes/Config/Init.php`, the same in 1.7.9, 1.8.2, 1.9.2, 1.10.0, and 1.10.2; 1.7.2 does it in `load-yourls.php`). It writes `click_time` and `timestamp` as the text of PHP `date('Y-m-d H:i:s')`. So there are two zones, and they are two settings:
    - **PHP time zone**, default `UTC`. Another value is right only when a plugin changed it.
    - **MySQL time zone**: the session zone of the YOURLS database connection. The owner reads it with `SELECT @@global.time_zone, @@system_time_zone;`. There is no default. The dry run asks for it when the dump needs it.
    - `yourls_log.click_time` is a `DATETIME`. MySQL stores the text as it is. The importer reads it in the PHP time zone. With the default, it is UTC and does not change.
    - `yourls_url.timestamp` is a `TIMESTAMP`. MySQL read the PHP text as a time in the MySQL time zone. A dump with `SET TIME_ZONE='+00:00'` (the `mysqldump` default) has that time in UTC, so it is off by the MySQL offset when MySQL is not on UTC. The importer turns the value back into the MySQL time zone and reads the result in the PHP time zone. A dump without that line has the text as stored, and the importer reads it in the PHP time zone.
    - The dry run shows 5 sample rows of each table: keyword, the value in the dump, the value as read, and UTC. It also counts the links whose `created_at` is later than their first click. A large count means a wrong zone. It counts the `timestamp` values in the hour that a clock change repeats, because these cannot be turned back with certainty.
  - `yourls/aggregate.ts` (Q40): the click log becomes totals for each link and day, and for each dimension (referrer host and country, plus device, browser, and OS on request). `referrer = 'direct'` means no referrer. Referrer hosts get the same rule as live clicks: host names only, at most 253 characters, the 20 hosts with the most clicks for each link and day, and `(other)` for the rest (Q69).
  - `yourls/keywords.ts`: `YOURLS_URL_CONVERT` 36 or 62, `next_id`, and the YOURLS number-to-keyword rule (Q54).
  - `yourls/plugins.ts`: reads `active_plugins` (PHP serialized). Maps known plugins to CLCK features, for example Random ShortURLs to random slugs, Allow Hyphens in Short URLs to the slug rules. Every other plugin is listed as "not mapped".
  - Slugs that cannot be imported as they are:
    - Case collisions (two keywords that are the same in lowercase, on a domain that is not case-sensitive): the import cannot start. The owner sets the domain to case-sensitive while it is empty, or chooses for each group which keyword keeps the slug. The others are renamed or skipped. Two keywords are never put into one link, so their clicks are never added together.
    - "Rename with a `-1` suffix": the new slug is checked against every keyword of the dump, every other renamed slug, the reserved paths, and (in Task 12) the database. When it is taken, the number goes up. The report lists every old and new name.
  - `yourls/report.ts`: the dry-run report: counts, the span of days, the time samples above, invalid destinations, slugs that are reserved paths (any case), slugs with characters that CLCK does not allow, case collisions, slugs that exist in CLCK with another destination, counter mismatches, log rows for keywords that are not in `yourls_url`, plugins that are not mapped, reserved sequential keywords, and the number of rows that the import will write with the number of days that this needs on the Free plan. The CSV form goes through `shared/csv.ts`, because every text in it comes from the dump.
  - The interface: `detect` (finds the tables and the prefix), `dryRun`, `import` (gives batches to a writer), `sync` (the same as `import` for a newer dump of the same install: links are matched on `domain_id` and `slug`).
- **Tests:** Dump fixtures: extended inserts, one insert for each row, column lists, every escape, a `);` inside a string, a multi-megabyte line, a row split over two chunks at every position. Section 17: reserved paths are refused as slugs by the importer, in any case. No output of the importer has an IP value from the fixture: the test reads the report, the batches, and every string that the reader gave out. Time: with the defaults, a `click_time` of `23:30:00` stays 23:30 UTC on the same day. With the PHP time zone `America/Chicago`, it lands on the next UTC day, on both sides of a clock change. With the MySQL time zone `America/Chicago` and a dump with `SET TIME_ZONE='+00:00'`, a `timestamp` of `18:00:00` in winter becomes 12:00 UTC, and the same dump without that line keeps the value. Case collisions with 36 and 62 block the import until a choice is made. A rename to `foo-1` when the dump has `foo-1` gives `foo-2`. A report CSV with a title of `=1+1` is made safe. `link-rules.test.ts` runs one table of good and bad links through `shared/link-rules.ts`; Tasks 12 and 13 run the same table through the Worker and the CLI.
- **Docs:** None.

### Task 12: Import in the admin

- **Files:** `migrations/0006_import_runs.sql`, `src/importers/write.ts`, `src/db/import-runs.ts`, `src/routes/admin-api/import.ts`, `src/links/service.ts`, `src/http/security-headers.ts`, `admin/src/screens/Import.tsx`, `admin/src/import-worker.ts`, `test/worker/import-api.test.ts`, `test/worker/import-reads.test.ts`, `admin/test/import.test.tsx`, `test/node/db-scope.test.ts`, `scripts/check-build.mjs`.
- **Does:**
  - The browser reads and parses the dump (Q42), in a module Web Worker from the same origin (`new Worker(new URL("./import-worker.ts", import.meta.url), { type: "module" })`), so the tab stays usable with a 48 MB dump. The file never goes to the server. So the IP columns do not leave the owner's computer, and the Cloudflare Worker does no parsing with its 10 ms of CPU.
  - CSP: the Phase 1 admin CSP has `default-src 'self'` and `script-src 'self'` and no `worker-src`. A worker file from the same origin is allowed by that already. Task 12 adds `worker-src 'self'` so the rule is written down, and never `blob:`. `scripts/check-build.mjs` fails when the build has a worker that is made from a `blob:` URL.
  - Screen, as in `Import.dc.html`: choose the file and the domain, the settings (table prefix as found, `YOURLS_URL_CONVERT`, PHP time zone, MySQL time zone), the dry-run report with the time samples and a choice for each group (reserved or invalid slugs: "Skip" or "Rename with a `-1` suffix"; case collisions: must be solved; slugs that exist with another destination: always kept, never replaced), "Download dry-run report (CSV)", and then the import with progress. Nothing is written before the owner selects **Import**.
  - Links: the browser sends batches. The Worker checks each link with `shared/link-rules.ts` and the database rules of the links service, and writes with `INSERT … ON CONFLICT (domain_id, slug) DO NOTHING`. The answer has, for each link, its ID and one of `created`, `matched` (the link exists, has the source `yourls-import`, and has the same destination), or `kept` (the slug exists as another link). For a `matched` link, only `imported_click_offset` is set to the new value. No other column of an existing link changes. The same batch writes the `link_totals` row of each `created` link (`sort_clicks` = the offset), and for a `matched` link changes `sort_clicks` by the change of the offset (Q52).
  - Totals are written only for links with `created` or `matched`. The browser sends them by link ID. The statement joins `links` and takes a row only when the link is on this domain and has the source `yourls-import`. So a CLCK link that has the same slug as a YOURLS keyword never gets the clicks of that keyword.
  - Totals go into the `imported` columns with `ON CONFLICT … DO UPDATE SET imported = excluded.imported, imported_bots = excluded.imported_bots`. The importer writes only these columns, never `clicks`, `uniques`, or `bots`. Each statement gets the rows as one JSON parameter (`json_each`), so one call writes many rows with one statement.
  - One import for each domain. The domain's `import_fingerprint` names the import whose numbers are in the `imported` columns. A run with the same fingerprint goes on where it stopped. A run with another fingerprint (a newer dump, or a changed time zone) must first run `clear`: the owner types the domain name, and the Worker sets `imported` and `imported_bots` to 0 on the three daily tables and on `link_totals` (and subtracts the old `imported` from `sort_clicks`, Q52), in steps by link ID, inside the write budget. Without this step, days that the new run does not have would keep old numbers.
  - `finish` computes the derived numbers again from `daily_link_stats`, in steps by link ID: `INSERT INTO link_totals … SELECT … SUM(imported), SUM(imported_bots) … GROUP BY link_id ON CONFLICT DO UPDATE SET imported = excluded.imported, …`, and the same for `daily_domain_stats` by day. The `link_totals` statement must also set `sort_clicks = links.imported_click_offset + clicks + imported` (Q52), in the same statement. These statements set the values. They do not add to them, so a batch that runs two times gives the same numbers, and the order of the batches does not matter.
  - The counters of the run (`links_done`, `totals_done`, `rows_written`) and `write_usage.import_rows` change in the same `db.batch()` as the rows of the step.
  - Reads: a batch reads its own rows, never every link of the domain. The D1 read limit is for the whole account, and at the limit redirects fail (R10). Each join of the batch JSON with `links` is a `CROSS JOIN` with the JSON first, so each row is one lookup by `(domain_id, slug)` or by ID. The updates of the matched links find them by ID. With a plain `JOIN`, SQLite walked every link of the domain for each row of the batch. At 5,000 links, one statement of a links batch read about 500,000 rows, and a totals batch of 400 rows read about 4 million. A first import of about 4,800 links read about 12 million rows. Measured on the local D1, the same at 100 and at 5,000 links: each statement of a links batch of 100 links reads at most 451 rows, and each statement of a totals batch of 400 rows at most 800 (`test/worker/import-reads.test.ts`).
  - A matched link gets its new offset and its new date in two statements. A change of the offset alone then writes 3 rows, as counted. With both columns in one `SET`, it wrote 4 and was counted as 3.
  - Budget: the rows that an import may write today are computed in SQL, in the same batch as the rows: `D1_WRITE_BUDGET` minus the reserve of 5,000, minus the rows used today, minus the clicks that can still come today (`MAX_CLICKS_PER_DAY - click_rows`), and minus 9 rows for each click of yesterday when the daily job has not run today (10 since Phase 4, Q110 of `docs/plan-phase-4.md`). The run can have a lower number of its own (Q64). When a batch does not fit, nothing of it is written, and the Worker answers `429` with the time of the next 00:00 UTC. The screen says: "Today's limit is reached. Come back tomorrow and select Resume."
  - Resume: the owner chooses the same file again. The browser computes the fingerprint, reads the counters of the run, parses the file again, and goes on after the last finished batch.
  - Reserved YOURLS keywords (Q54): the run stores `yourls_next_id` and `yourls_convert` for the domain. The links service then refuses a new slug that YOURLS could have given out before (its number is below `next_id`) and that is not a link.
  - Audit events: `import_started`, `import_cleared`, and `import_finished`, with the domain name as `target`.
- **Tests:** Import a fixture, then import it again: the same rows, no duplicates. A batch that is sent two times changes no number. An existing slug with another destination is not changed, and gets no totals, also when the client sends totals for its ID. A reserved slug is refused, in any case (section 17). Import with one time zone, then with another: the second run is refused until `clear`, and after `clear` and the second run the sums of `daily_link_stats.imported`, `link_totals.imported`, and `daily_domain_stats.imported` are equal to each other and to the log rows of the fixture. A day with live clicks and imported clicks keeps both after a rollup and after a second import. A batch for domain A cannot write to domain B. A viewer and an editor get `403`. The budget: with clicks and a daily job still to come, the allowed rows are lower by the right numbers; a batch that does not fit writes nothing and gets `429`; it goes on when the day changes. No request body of the screen has an IP value from the fixture. The dry run sends no write request. The table of `link-rules.test.ts` gives the same result through the import route. Every import statement filters by `domain_id` (the scope test now reads `shared/importers/sql.ts`). After an import, a `clear`, and a `finish`, every link has a `link_totals` row with `sort_clicks` = offset + `clicks` + `imported` (the helper `sortClicksErrors()` returns no line, Q52). The admin CSP test expects `worker-src 'self'`.
- **Docs:** `docs/setup.md` "Import from YOURLS": the admin steps, the two time zones, and how to find the MySQL time zone. Remove the Phase 2 note.

### Task 13: Import on the command line

- **Files:** `scripts/import-yourls.mjs`, `scripts/lib/d1-rest.mjs`, `package.json`, `test/node/import-cli.test.ts`.
- **Does:**
  - The same core as Task 11, the same checks (`shared/link-rules.ts`), and the same statements as Task 12 (`shared/importers/sql.ts`), with the same budget check inside the batch. The CLI and the Worker differ only in how a statement reaches D1.
  - It writes with the D1 `query` API and the setup token from `CLOUDFLARE_API_TOKEN` in the owner's shell (Q41). The token is never stored and never printed. The account ID and the database ID come from `wrangler.jsonc`.
  - The checks that the Worker does with the database (taken slugs, the source of an existing link, `clear` before a new fingerprint) are part of the shared statements, so they also hold here.
  - It writes the `import_runs` row (source `cli`) and the audit events `import_started`, `import_cleared`, and `import_finished`, with no user and the domain name as `target`. The `import_started` row is written before the first data row.
  - It reads today's `write_usage` first and prints what can be written today. Its rows are added to `write_usage.import_rows`, so clicks and the daily job see them.
  - `--dry-run` writes nothing and prints the report with the time samples. `--report <file>` saves it as CSV (through `shared/csv.ts`).
  - Before the first write, and before `clear`, the command shows the domain, the numbers, and the rows to write. The owner types the domain name to go on. There is no `--yes`.
  - `--max-rows <n>` sets a lower budget for one UTC day. When the budget is reached, the command stops and prints the command to run tomorrow. A run can be stopped and started again at any time.
  - `--local` writes to the local D1 database of `wrangler dev`, for a test.
- **Commands for the owner:**

  ```sh
  mysqldump --single-transaction --no-tablespaces --default-character-set=utf8mb4 \
    -u USER -p DATABASE yourls_url yourls_log yourls_options > yourls.sql

  mysql -u USER -p -e "SELECT @@global.time_zone, @@system_time_zone;"

  npm run import:yourls -- --file yourls.sql --domain clck.io --prefix yourls_ \
    --convert 36 --mysql-timezone America/Chicago --dry-run

  export CLOUDFLARE_API_TOKEN=<setup token>
  npm run import:yourls -- --file yourls.sql --domain clck.io --prefix yourls_ \
    --convert 36 --mysql-timezone America/Chicago
  ```

  `--php-timezone` is `UTC` when it is not given. `America/Chicago` is an example. Use the zone that the `mysql` command shows.
- **Tests:** With an injected `fetch` (the pattern of `test/node/cf-scripts.test.ts`): the dry run makes no API call. The token is in no output and no error. A wrong typed name stops the run. The budget stops the run. A second run sends the same statements, and the answers show no new rows. A D1 error stops the run with a clear message. The table of `link-rules.test.ts` gives the same result through the CLI. With `--local`, the fixture of Task 12 gives the same rows in every table as the import through the admin API (one test compares both databases).
- **Docs:** `docs/setup.md` "Import from YOURLS": the commands above, with `--php-timezone` and `--mysql-timezone` in place of `--timezone`. The skill: a short "Import from YOURLS" pointer to `docs/setup.md`.

### Task 14: Final check and docs

- **Files:** `docs/setup.md`, `README.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`, `docs/spec.md` (approved changes only), small fixes.
- **Does:**
  - Manual check in `wrangler dev` with two domains (`localhost` and `two.localhost`): clicks, the cron (`curl "http://localhost:8787/__scheduled?cron=17+6+*+*+*"`), reports, CSV, each YOURLS action, an invite from start to end, and an import of a fixture in the admin and with `--local`.
  - Keyboard-only pass, contrast check (4.5:1), and phone-width check of every new screen and of the sidebar.
  - Reads `npm run deploy` step by step for an install that has Phase 1 in production: the four migrations apply before the deploy, and the new vars have defaults.
  - `AGENTS.md`: the changes that the answers to Q38, Q40, Q47, and Q69 approve (the write budget rule, and the referrer rule).
  - Writes the Phase 2 report: what was built, what was not, test results, and the open questions for Phase 3.
- **Docs:** All three, so that they match the built app. `README.md`: the "Built" and "Not built yet" lists, and the sentence about the click-write limit (see "Docs and config that do not match").

### Section 17 tests and where they are added

| Test in spec section 17 | Phase 2 | Task |
|---|---|---|
| No migration makes a column with `ip` in its name | The Phase 1 test reads the four new migrations | 1, 9, 12, and the change of Q52 |
| A click record has no IP value in any column | New | 3. The importer has the same check in 11 and 12. |
| Reserved paths are refused as slugs, in any case | Adds the importers | 11 (core), 12 (admin), 13 (CLI) |
| A token for one domain gets `403` on another domain | Adds the stats routes and the three YOURLS actions | 5, 6 |
| `/login` on a non-primary domain redirects to the primary domain | Adds `/admin/invite` | 9 |
| Root redirect uses the configured status and URL | No change | — |
| The redirect response does not wait for the click write | New. Replaces the Phase 1 guard. | 3 |
| Re-posting the same `external_key` returns the same link | No change | — |
| 301 and 308 responses have `Cache-Control: private, max-age=90` | Runs again with click recording on | 3 |

## 5. Packages

Versions are the latest on npm on 2026-12-01. No package sends data to a third party at run time.

### Added

| Package | Version | License | Where | Reason |
|---|---|---|---|---|
| `isbot` | 5.2.5 | Unlicense | Worker, importer | The bot list that the spec names. No dependencies. 49 KB unpacked. One regular expression. The Unlicense is a public-domain dedication. It is OSI-approved and fits an MIT project. Say so if you want MIT or Apache only: then the plan keeps a short own list. |

### Not added, and why

| Package | Version | License | Reason |
|---|---|---|---|
| `ua-parser-js` | 2.0.10 | AGPL-3.0-or-later | The license does not fit an MIT project. Not used. |
| `bowser` | 2.15.1 | MIT | Not needed. CLCK stores three short names, and `src/auth/ua-summary.ts` already finds the browser and the OS. `src/clicks/ua.ts` adds the device (Q58). |
| `mysql2` | 3.26.0 | MIT | Only for the read-only MySQL connection of spec section 15. It has six dependencies. The plan recommends the dump file only in Phase 2 (Q43). |
| A chart package | — | — | The charts are a sparkline and a bar chart. Inline SVG from Preact is enough. |
| A CSV package | — | — | Writing CSV is a few lines. The formula guard is the part that matters, and it has tests. |
| A SQL parser | — | — | The importer reads three known tables. Its own reader skips the IP columns, which a general parser would read. |

### Checked, no change

`wrangler` 4.170.0, `@cloudflare/vitest-plugin` 1.10.2, and `hono` 4.13.23 are still the latest versions. `@cloudflare/vitest-plugin` 1.10.2 has `createExecutionContext()`, `waitOnExecutionContext()`, and `createScheduledController()` in `cloudflare:test` (read in `node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts`).

## 6. Risks and open questions

### Measurements

All on 2026-12-01, on this computer.

**Size of a raw click.** 100,000 clicks in a local `sqlite3` database (3.54), page size 4,096, 90 days, 1,300 links, 35% without a referrer, other referrers 20 to 205 characters (65 on average), 12% bots. The size is `page_count * page_size`, read before `VACUUM`, because D1 does not run `VACUUM`.

| Layout | Bytes for each click |
|---|---|
| Spec: rowid table, index `(domain_id, link_id, ts)`, hash as 64 hex characters, `source` column | 193 |
| The same with an 8-byte hash | 133 |
| Plan (Q36, Q37): `WITHOUT ROWID`, primary key only, 8-byte hash | 132 |
| The plan layout with a 32-byte hash | 161 |

Raw clicks at 90 days of retention:

| Clicks each day (with bots) | Plan layout | Spec layout | Limit |
|---|---|---|---|
| 3,000 | 36 MB | 52 MB | 500 MB |
| 7,500 | 89 MB | 130 MB | 500 MB |
| 30,000 | 356 MB | 521 MB (too large) | 500 MB |

So `RAW_CLICK_RETENTION_DAYS=90` fits at the default click limit of 7,500 (Q38, Q52), with room for the daily totals. It does not fit for the spec layout at the old number of 30,000 clicks each day. Long referrers change the numbers: with 1,024-character referrers on every click, a row is about 1.2 KB, and 7,500 clicks each day pass 500 MB in 55 days. The storage guard (Q48) is for that case.

**Size of the daily totals.** The same 100,000 clicks, rolled up: 4,369 link-day rows (19 bytes each) and 58,297 dimension rows (33 bytes each). That is 0.63 rollup rows and 20 bytes for each click, kept permanently. These clicks are on few links (23 clicks for each link and day). When every click is on a different link, one click makes 7 rollup rows (about 230 bytes). At 3,000 clicks each day, the daily totals grow by 22 MB each year in the first case and by 250 MB in the second (Q59).

**Rows written.** Read from `meta.rows_written` of the local D1 (Wrangler 4.170.0, `getPlatformProxy()`):

| Statement | Rows written | Rows read |
|---|---|---|
| Insert into a rowid table with one index | 2 | 0 |
| Insert into a `WITHOUT ROWID` table with no index | 1 | 0 |
| The click insert with the limit inside, under the limit | 1 | 1 |
| The same, limit reached | 0 | 1 |
| Delete 1,000 rows (rowid table with one index) | 1,000 | 1,001 |
| Delete 1,003 rows by a primary-key range | 1,003 | 1,004 |
| Rollup of 1,003 clicks into 11 link rows (`INSERT … SELECT … ON CONFLICT DO UPDATE`) | 11 | 1,004 |
| The same rollup a second time | 11 | 1,004 |
| `INSERT OR IGNORE` of a salt that exists | 0 | 1 |
| `COUNT(*)` of 1,003 rows by a primary-key range | 0 | 1,004 |
| `CREATE TABLE` | 2 | 1 |
| Rollup of 200 clicks, each on another link with its own values (the worst case), with the index of Q52 | 1,803: 9 for each click, plus 3 | — |
| The `link_totals` upsert of that rollup: an insert or an update, with the index of Q52 | 2 for each link, also when the day adds 0 to `sort_clicks` | — |
| A new link through the links service, with the `link_totals` row of Q52 | 5 (6 with an external key), plus 3 for each tag | — |
| Migration `0004` at 1,000 links: the backfill, then the index | 1,000, then 1,001 | 1,000, then 2,005 |

The rows of Q52 were measured after Task 8, in the tests of `test/worker/cron.test.ts` and in a test that was not kept.

The database size in `meta.size_after` went down after the deletes (241,664 to 188,416 bytes).

**Write budget for one day.** The Free plan allows 100,000 rows written each day for the whole account. The plan uses 90,000 (`D1_WRITE_BUDGET`) and keeps 5,000 of them for the admin and the APIs, so 85,000 are for clicks and the daily job. For each click in a steady state: 1 (insert) + 0.06 (usage counter) + 1 (the rollup clears the hash, Q70) + 1 (pruning, 90 days later) + r (rollup). r is about 0.71 for the sample above (0.63 for the link and dimension rows, and 2 `link_totals` rows for each link-day: the row and the row of its index, Q52) and 8 when every click is on a different link (1 link row, 5 dimension rows, 1 `link_totals` row, and 1 row of its index).

| Other writes each day | Rows |
|---|---|
| Salt (insert and delete) | 2 |
| Daily job: `rollup_day`, domain totals, usage, cleanup | about 20 for each domain |
| A sign-in (session, event, challenge) | about 5 |
| A new link (row, 2 or 3 index rows, the `link_totals` row and its index row of Q52, and 3 for each tag) | 5 or 6, plus 3 for each tag (measured) |
| Reserve in the budget for these and for the admin | 5,000 |

| Rollup rows for each click (r) | Clicks each day that fit in 85,000 rows: plan layout | Spec layout plus an index on the day |
|---|---|---|
| 0.71 (sample, with Q52) | 22,500 | 14,600 |
| 1.5 | 18,600 | 13,000 |
| 3 | 14,000 | 10,500 |
| 8 (worst case, with Q52) | 7,600 | 6,400 |

The spec layout needs a second index, because its one index `(domain_id, link_id, ts)` cannot find the clicks of one day. Without it, each rollup statement would read every raw click: 675,000 rows at 7,500 clicks each day, for each of 8 statements. That is more than the 5 million rows read of one day.

So the Free plan supports 7,500 recorded clicks each day in every case (8,000 before the index of Q52), and about 18,000 when most clicks go to a small number of links. The default `MAX_CLICKS_PER_DAY` is the safe number. A day in the worst case is 7,500 clicks, 60,000 rollup rows (8 for each click) and 7,500 cleared hashes for the day before, and 7,500 pruned rows: 82,500 rows, under 85,000. A missed job, a lower retention, and the storage guard add work, so the daily job checks the budget before each part (Task 4). The Free plan also allows only 100,000 Worker requests each day.

**Rows read for one day** (Free plan: 5 million). A realistic personal install: 2 domains, 5,000 links, 3,000 clicks each day.

| Use | Rows read |
|---|---|
| 3,000 redirects: lookup (2), limit check (1), and sometimes the salt or the session | 12,000 |
| Daily job: 8 statements read yesterday's clicks, plus pruning | 27,000 |
| 50 loads of the links list: 50 links, tags, 14 days for each link, today's clicks of these links | 60,000 |
| 30 loads of the dashboard totals: 60 daily rows and today's clicks of the domain | 92,000 |
| 30 loads of link analytics | 45,000 |
| 50 searches (Phase 1, R4: each reads every link) | 250,000 |
| 20 calls of YOURLS `db-stats` or `stats` (about 2 rows for each link, plus today's clicks) | 260,000 |
| **Total** | **about 750,000** |

What can use up the limit: more than 300 `stats` or `db-stats` calls each day at 5,000 links, more than 800 searches each day, or a reload of the dashboard page every few seconds at 7,500 clicks each day (each reload reads today's clicks). The list sorted by clicks is no longer on this list: with the index of Q52, a sorted page reads 644 rows at 5,000 links (15,542 without it). See R14. The read limit is also for the whole account, and at the limit redirects fail (R10).

**CPU.** Node.js 26.13 on this computer, for each call: `isbot` pattern 0.9 µs, device, browser, and OS 0.2 µs, SHA-256 8.5 µs, HMAC-SHA-256 9.5 µs, referrer URL 0.1 µs. A click needs less than 0.05 ms here. Cloudflare's servers are slower, so plan with 0.5 ms. The limit is 10 ms.

### Facts that were checked

| Topic | Result | Source |
|---|---|---|
| D1 rows written | "Write operations include `INSERT`, `UPDATE`, and `DELETE`." "Indexes will add an additional written row when writes include the indexed column." A row of 1 KB and a row of 100 KB both count as one row. | D1 pricing page |
| D1 daily limits | Free: 5 million rows read and 100,000 rows written each day, reset at 00:00 UTC. The limits are for the account: "When your account hits the daily read and/or write limits, you will not be able to run queries against D1." Also: "D1 queries on the Workers Free plan will fail when an account exceeds the daily row read or row write limits." So after the write limit, reads fail too, and so does the redirect lookup. | D1 pricing page (FAQ), D1 FAQ, changelog 2026-09-01 |
| D1 storage | Free: 500 MB for one database. Tables and indexes count. At the limit, inserts fail until data is deleted. | D1 limits and pricing pages |
| D1 limits for a query | 50 queries for each Worker invocation on Free. A `db.batch()` call counts as one. 100 bound parameters for each query. 100 KB for a statement. 2 MB for a string or a row. 30 seconds for a query. | D1 limits page |
| D1 `meta` | Every result has `rows_read`, `rows_written` ("including indices"), `changes`, and `size_after` (the database size in bytes after the query). | D1 REST API reference, release notes 2023-08-19 |
| D1 foreign keys | Always on. `PRAGMA defer_foreign_keys = on` moves the check to the end of the transaction. "Deferring checks does not disable `ON DELETE CASCADE`. Dropping a parent table can still delete child rows." | D1 foreign keys page |
| SQLite `DROP TABLE` | With foreign keys on, it "performs an implicit DELETE to remove all rows from the table before dropping it", and that delete "may invoke foreign key actions". `PRAGMA foreign_keys` has no effect inside a transaction. | sqlite.org/foreignkeys.html, sections 2 and 5 |
| D1 migrations | "If applying a migration results in an error, this migration will be rolled back." For foreign keys in a migration, the docs name `PRAGMA defer_foreign_keys`. | Wrangler D1 commands, D1 migrations page |
| D1 `query` API | `POST /accounts/{account_id}/d1/database/{database_id}/query` with `{ sql, params }` or `{ batch: [{ sql, params }] }`. It needs D1 Write. The setup token has D1 Edit. | D1 REST API reference, `docs/setup.md` |
| Workers Free plan | 100,000 requests each day. 10 ms of CPU for a request and for a Cron Trigger. `waitUntil()` can run for up to 30 seconds after the response. Request body up to 100 MB. | Workers limits page |
| Test helpers | `createExecutionContext()`, `waitOnExecutionContext(ctx)`, and `createScheduledController()` are in `cloudflare:test` of the installed version. The Phase 1 redirect test already uses the first one. | Installed package types |
| YOURLS 1.9.2 actions | `url-stats`: `statusCode`, `message`, `link` (`shorturl`, `url`, `title`, `timestamp`, `ip`, `clicks`), or 404 with `Error: short URL not found`. `stats`: `links` with `link_N` keys, `stats` (`total_links`, `total_clicks`), `statusCode`, `message`. No links when `limit` is 0. `db-stats`: `db-stats` (`total_links`, `total_clicks`), `statusCode`, `message`. `simple` is `Need either XML or JSON format for stats`. | `includes/functions-api.php`, `functions.php`, `functions-shorturls.php` |
| YOURLS tables | `yourls_url`: `keyword`, `url`, `title`, `timestamp` (TIMESTAMP), `ip`, `clicks`. `yourls_log`: `click_id`, `click_time` (DATETIME), `shorturl`, `referrer` (200 characters, `direct` when there is none), `user_agent`, `ip_address`, `country_code`. Options `next_id` and `active_plugins`. Keyword characters: 36 or 62. | `includes/functions-install.php`, `functions.php` |
| `mysqldump` | `--tz-utc` adds `SET TIME_ZONE='+00:00'` and applies to TIMESTAMP columns. It is turned off with `--skip-tz-utc`. Extended inserts are part of `--opt`, which is on by default. | MySQL 8.4 reference manual |
| Licenses | `isbot` 5.2.5: Unlicense. `ua-parser-js` 2.0.10: AGPL-3.0-or-later. `bowser` 2.15.1: MIT. `mysql2` 3.26.0: MIT. | `npm view` |
| TypeScript in Node.js | Node.js 26.13.1 runs a `.ts` file that imports another file with the `.ts` extension, with and without `--experimental-strip-types`. | Local test |
| YOURLS time | `includes/Config/Init.php` runs `date_default_timezone_set('UTC')` ("Enforce UTC timezone. Date/time can be adjusted with a plugin."). The line is the same in 1.7.9, 1.8.2, 1.9.2, 1.10.0, and 1.10.2. 1.7.2 has it in `includes/load-yourls.php`. `yourls_log_redirect()` and the link insert write `date('Y-m-d H:i:s')`. | YOURLS source on GitHub |
| Drop and rename with foreign keys | In `sqlite3` 3.54 with `PRAGMA defer_foreign_keys = ON`: after `DROP TABLE` of a parent and a rename of its copy, the rows of an `ON DELETE CASCADE` child are gone, and `COMMIT` fails with `FOREIGN KEY constraint failed` when a child with no action has rows. | Local test |
| Phase 1 code | `json()` and `jsonError()` in `src/http/errors.ts` set `Cache-Control: no-store`. `requireSession(role)` in `src/routes/admin-api/index.ts` compares `users.role`. `manage.ts` uses `requireSession("editor")` for link create, change, and delete. `ADMIN_CSP` in `src/http/security-headers.ts` has `default-src 'self'` and `script-src 'self'`, and no `worker-src`. `checkDestination()` is in `src/links/service.ts`. | The files |
| Sort by all-time clicks | Without an index, `EXPLAIN QUERY PLAN` for `… FROM link_totals WHERE domain_id = ? ORDER BY clicks + imported DESC LIMIT 50`: a search on the primary key and `USE TEMP B-TREE FOR ORDER BY`. With the index of Q52, the sorted page: `SEARCH t USING COVERING INDEX link_totals_sort (domain_id=?)`, then `SEARCH links USING INTEGER PRIMARY KEY (rowid=?)`, and no temporary B-tree. With the cursor, the index search is `(domain_id=? AND (sort_clicks,link_id)<(?,?))`. The same with and without `ANALYZE`, and with the tag filter. | Local `sqlite3`, and the local D1 in `test/worker/budget.test.ts` |

### Risks

| # | Risk | Plan |
|---|---|---|
| R10 | The daily D1 limits are for the account, and at a limit no query runs. After 100,000 written rows, or 5 million read rows, the redirect lookup fails until 00:00 UTC. Other D1 databases in the same account use the same limits. `README.md` says today that redirects continue to work at the click-write limit. That is wrong. | Q38: one write budget for every large writer, 10,000 rows under the limit, and a click limit from the worst case. Remove the README sentence. `docs/setup.md` says that the limit is shared by the account. This was read in the docs. It was not tested on an account. |
| R11 | The rollup can write up to 8 rows for one click (7 for the totals and 1 for the index of Q52), and 1 for the hash clear. A missed job, a lower retention, or the storage guard add more rows on one day. | The click limit of 7,500 is the worst case of a steady day (82,500 rows, with the hash clear of Q70 and the index of Q52). The daily job estimates each part, checks the budget first, and goes on the next day. It never prunes a day that is not rolled up. The admin shows the lag. |
| R12 | The daily totals are kept permanently and grow without a limit (20 to 230 bytes for each click). | Q59. The storage guard warns at 400 MB. |
| R13 | The budget, the click limit, and the storage guard use numbers of the Free plan. On the Paid plan they are too low. An account with other D1 databases needs a lower budget. | All three are vars. `docs/setup.md` gives the values for the Paid plan (`0`, `0`, and `8000` for the guard) and says when to lower `D1_WRITE_BUDGET`. |
| R14 | Reads have no budget in the app. YOURLS `stats` and `db-stats`, the sort by clicks, and a search each read about one or two rows for each link. A client that calls `stats` every minute at 5,000 links uses the read limit of one day, and then redirects fail (R10). | **Changed by the owner: index** (Q52) for the sort by clicks. Measured at 5,000 links: a sorted page reads 644 rows (645 for page 2), of which the sort query reads 102 (103). Without the index it read 15,542. The budget test caps it at 2,500, as a page of the list. The rest: documented in `docs/setup.md`. `limit` is at most 100. The admin keeps a report in memory for 60 seconds. If it becomes a problem, keep the domain totals in one row, or add a read counter like `write_usage`. |
| R15 | The uniques hash can be tested against an IP address by a person who has the salt of that day, the key from `ENCRYPTION_KEY`, and the exact user agent. The salt is in the database on its day, and D1 Time Travel can bring back a deleted salt for 7 days (30 on the Paid plan). Until its day is rolled up, the hash is in the raw click. | Q37: the hash needs `ENCRYPTION_KEY`, which is not in the database, and only 8 bytes are stored. Q70 (B): the rollup clears the hash. |
| R16 | The own-click filter works only on the primary domain. | Q60. Documented in the admin and in `docs/setup.md`. |
| R17 | An attacker can send requests until the click limit is reached. Then real clicks of that day are not recorded. Redirects still work. | By design: lost counts are better than lost redirects. `docs/setup.md` points to a Cloudflare rate-limiting rule for the short-link paths. |
| R18 | A referrer is text from a stranger. It can hold a formula for a spreadsheet, or script text. | The CSV guard of Task 5. The admin shows referrers as text. The length limit of Q47. |
| R19 | An import writes many rows. 386,120 log rows (the mockup's sample) can need several days on the Free plan. | The import writes only what the budget leaves after clicks and the daily job, it can resume, and the dry run shows the number of days. The Paid plan for one month is the fast way. |
| R20 | The importer reads a file that it did not make. A broken or hostile dump must not crash the browser tab or write bad links. | The reader has limits (line length, value length, row count). Every link goes through the same checks as a link from the API. Tests with broken fixtures. |
| R21 | The invite link gives an account to anyone who has it. | 256 random bits, 7 days, one use, one email address, the hash only in the database, the token after `#`, revoke, and the owner's fresh session to make one. |
| R22 | A check of the role for each domain on every admin route is easy to miss. The Phase 1 routes check `users.role`. | `users.role` is `viewer` for every user who is not the owner, so an old check refuses. One middleware for `/domains/:domainId/*`. Two loop tests over every route: no membership gives `404`, and a viewer on the domain gets `403` on every route that changes data. |
| R23 | `isbot` has a large pattern with look-behind. A very long user agent could make it slow. | The user agent is cut to 512 characters first. Task 2 has a speed test. |
| R24 | The CLI must load TypeScript from `shared/`. Node.js 22.12 needs a flag for that, and it prints a warning. | Q57. |
| R25 | The rollup of a domain-day is 9 statements. Eight of them read that day's clicks. Up to 5 domain-days are one batch. It was not run on D1 with 8,000 clicks. | Task 4 measures it locally with 8,000 and 30,000 rows. If it is too slow, one domain-day is one batch. |
| R26 | The referrer host is chosen by the sender, and dimension rows are kept permanently. Without a limit, 8,000 clicks each day with random hosts add 8,000 permanent rows each day for one link. | Q69: 20 hosts for each link and day, then `(other)`. Host names only, at most 253 characters. So a link has at most 21 host rows for a day. Country comes from Cloudflare, and device, browser, and OS come from fixed lists in the code, so these are small. The storage guard can delete old dimension rows (Q48). |
| R27 | Observability is off, and the job logs nothing. A rollup that fails every day would not be seen, and raw clicks would be kept and grow. | `cron_status` with fixed codes, the last good run, and the lag. The owner sees a warning in the admin. |
| R28 | The CLI writes link rows with SQL and not through the Worker. | The checks are in `shared/link-rules.ts`, the statements are in `shared/importers/sql.ts`, and one table of links runs through the service, the admin import, and the CLI. A test compares the two databases. Q41 asks you to accept this. |
| R29 | A second import with other settings can leave old numbers. | One fingerprint for each domain, `clear` before another one, and `finish` computes the derived totals again. |

### Docs and config that do not match

| Where | Problem | Fix |
|---|---|---|
| `docs/setup.md` "Plan limits" | "Each click writes about 3 rows. That is about 30,000 clicks each day." With the plan layout a click writes 1 row at once, 1 when the rollup clears its hash, 1 at pruning, and 0.7 to 8 in the rollup (with the index of Q52). The safe number is 7,500 (8,000 before Q52 changed). | Task 4, and the change of Q52 |
| `docs/setup.md` "Plan limits" | "Raw clicks are kept for 90 days." True at 7,500 clicks each day. Not true for the spec layout at 30,000. | Task 4, with the table of this section |
| `README.md` | "Redirects continue to work when the click-write limit is reached." Wrong: at the D1 limit no query runs (R10). | Task 14: "The app stops recording clicks before the limit, so redirects go on. The limit is shared by every D1 database in the account." |
| `docs/setup.md` "Import from YOURLS" | A note says the section describes Phase 2. No `mysqldump` command. The example has `--timezone America/Chicago`: YOURLS writes its times in UTC, so one source timezone is the wrong model (Q67). The flags `--domain` and `--convert` are missing. | Tasks 12 and 13 |
| `docs/setup.md` "Privacy", "Troubleshooting" | Lines marked "(Phase 2 …)". | Tasks 3, 4, 12 |
| `docs/setup.md` "Use the YOURLS-compatible API" | "The other actions arrive with click reports." | Task 6 |
| `docs/setup.md` step 9 | The click check was removed in Phase 1 (Q27). | Task 8 |
| `docs/spec.md` section 13, step 1 | "Make a new salt for today." The job runs at 06:17 UTC. The day starts at 00:00 UTC. | Q46 |
| `docs/spec.md` section 8 | "Skip the click if the request has a valid admin session cookie." The cookie is host-only on the primary domain. | Q60 |
| `docs/spec.md` section 6 | The `clicks` index, `clicks.source`, `visitor_hash`, `import_runs` without `domain_id`, no `invites` table, no `daily_domain_stats`, no `link_totals`. | Q36, Q37, Q39, Q40, Q45 |
| `docs/spec.md` section 15 | "`yourls_log.*` → `clicks` with `source = import`." Old raw clicks would be pruned by the next daily job. | Q40 |
| `docs/spec.md` section 4 | No `D1_WRITE_BUDGET`, no `MAX_CLICKS_PER_DAY`, and no `STORAGE_GUARD_MB`. | Q38, Q48 |
| `docs/spec.md` section 15 | "Settings from the user: table prefix, `YOURLS_URL_CONVERT`, source timezone." | Q67 |
| `docs/spec.md` section 11 | "The other actions need `links:read` or `stats:read`." The first plan asked for `stats:read` only. | The plan now follows the spec (Task 6) |
| `AGENTS.md` | "Do not remove or change referrer data." The 1,024-character limit (Q47), the 20 hosts for each link and day (Q69), and an import that keeps only referrer hosts (Q40) change referrer data. | With the approval of Q40, Q47, and Q69, the rule gets these three exceptions (Task 14) |
| `AGENTS.md` | No rule for the write budget. | With the approval of Q38: "Every code path that writes many rows checks the write budget first." (Task 14) |
| `docs/setup.md` "Plan limits" | It does not say that the D1 limits are for the account, and that redirects fail at a limit. | Task 4 |
| `package.json` | `npm run dev` has no `--test-scheduled`, so the cron cannot be started by hand. | Task 4 |
| `wrangler.jsonc` | The comment on the cron line names link health and Fathom, which are Phase 4. | Task 4 |

### Mockups and the spec

`docs/design/README.md` says the spec wins.

| Mockup | Difference | Phase 2 |
|---|---|---|
| `LinkDetail.dc.html` | "updated daily at 06:00". The job runs at 06:17 UTC. The text is on the Fathom card. | The screen says "06:17 UTC" in its own note. |
| `LinkDetail.dc.html` | Fathom funnel, Fathom visits, and conversions cards. | Not shown. Phase 4. |
| `LinkDetail.dc.html` | Channel links table and "QR code". | Not shown. Phase 3. |
| `LinkDetail.dc.html` | "Email clients" as a referrer group. The spec has referrer hosts only. | Hosts as they are. No referrer shows as "Direct". |
| `LinkDetail.dc.html` | "Restore" in the destination history. | The list is shown. No "Restore" (Q53). |
| `LinkDetail.dc.html` | Four breakdowns. The spec has five (OS). | Five. |
| `Main.dc.html` | "Fathom conversions" card, "3 broken destinations" filter. | Not shown. Phase 4. |
| `Main.dc.html` | "Sort: Clicks, 30 days". | "Newest" and "Clicks, all time" (Q52). |
| `Main.dc.html` | "Bot clicks and your own clicks are excluded by default." | Own clicks are excluded on the primary domain only (Q60). The text says so. |
| `Main.dc.html` | "Quick shorten", "Jump to anything ⌘K", navigation items of later phases. | Not shown (Q26). "Import" and "Users" are added. |
| `Import.dc.html` | "Referrer, country and user agent are imported." | The user agent is read to find bots. It is not stored. The text changes. |
| `Import.dc.html` | One "Source timezone" (America/Chicago or UTC) that "applies to timestamp and click_time". | Two settings: PHP time zone (default UTC) and MySQL time zone, with sample rows (Q67). |
| `Import.dc.html` | "27 non-HTTP destinations … Import, allow protocol". | Not allowed. Links are `http` and `https` only. They are listed and skipped (Q55). |
| `Import.dc.html` | "2 users in config.php … Send invites". A SQL dump has no `config.php`, and CLCK sends no email. | A note with a link to "Users". |
| `Import.dc.html` | "Import 4,812 links and 386,120 clicks". | The button names links and days of click totals (Q40). |
| `Import.dc.html` | "Imported clicks are tagged so you can remove them." | The numbers are in their own columns. "Remove imported clicks" is the `clear` step (Q56). |
| `Domains.dc.html` | "Members" column. | Shown. |
| `Login.dc.html` | "Accounts are invite-only." | True now. |

### Open questions

"Blocks" names the first task that cannot be finished without an answer. "No" means the build can go on with the recommendation, and the answer can change it later at low cost.

| # | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q36 | **Layout of `clicks`.** The spec has a rowid table and one index `(domain_id, link_id, ts)`. That index cannot find the clicks of one day, which the rollup and the pruning need. A second index makes 3 written rows for each click. | A. `WITHOUT ROWID` with the primary key `(domain_id, day, link_id, id)` and no other index. 1 written row for each click. Adds the column `day`. `id` is a random number. B. The spec layout plus an index on `(domain_id, ts)`. 3 written rows. C. The spec layout as written. The rollup then reads every raw click each day and does not fit the read limit. | A. Then change the index list in spec section 6. | Task 1 |
| Q37 | **The uniques hash.** (1) A 64-character hash is 30% of the row. (2) A copy of the database (a backup, or Time Travel) has the salt, so the hash can be tested against an IP address. (3) The spec says SHA-256 of the salt and the values. | (1) A. Store the first 8 bytes. B. Store all 32 bytes. (2) C. Also use a key made from `ENCRYPTION_KEY`, as the passwords do, so the database alone is not enough. D. The salt only, as the spec says. (3) E. HMAC-SHA-256 with the daily key over IP, `0x00`, user agent, `0x00`, link ID. F. SHA-256 of the key joined to the values. | A, C, and E. HMAC is the standard way to hash with a key. Then change the `visitor_hash` text in spec section 8. | Task 3 |
| Q38 | **A write budget.** The D1 limits are for the account, and at a limit no query runs, so redirects fail (R10). The spec has no limit in the app. | A. Two new vars. `D1_WRITE_BUDGET` (default `90000`): the rows that this install writes in one day. Clicks, the daily job, and imports check it, and 5,000 rows of it are kept for the admin and the APIs. `MAX_CLICKS_PER_DAY` (default `8000`, `7500` since Q52 changed): the worst case that fits (10 rows for each click with the hash clear of Q70, 11 with the index of Q52). After a limit, redirects work and clicks are not recorded until 00:00 UTC. The daily job and an import go on the next day. The admin shows a note. Needs the table `write_usage`. B. A click limit only, and no shared budget. C. No limit, as the spec says. Then a busy day stops every redirect. | A. Lower `D1_WRITE_BUDGET` when the account has other D1 databases. Then add the vars to spec section 4, and a rule to `AGENTS.md`. | Task 1 |
| Q39 | **Tables and columns that the spec does not have.** `daily_domain_stats` (dashboard totals with 30 rows read), `link_totals` (all-time clicks of a link with 1 row read), `write_usage` (Q38), `clicks.day` (Q36), `imported` and `imported_bots` on the daily tables (Q40), `import_runs.domain_id`, `source`, `fingerprint`, `settings`, and its counters, `invites` and `invite_domains` (Q45), `user_domains.created_at`, and the `settings` keys `rollup_day`, `import_fingerprint`, `cron_status`, and `storage_warning`. | Approve, or remove some. Without `daily_domain_stats` and `link_totals`, the dashboard, the links list, and the YOURLS `stats` action read the whole history of a domain. | Approve all. Then update the table in spec section 6. | Task 1 |
| Q40 | **Imported click logs.** The spec says the log becomes rows in `clicks` with `source = import`. The next daily job deletes raw clicks older than 90 days, and it would delete them before they are rolled up. Raw rows also cost the most writes. | A. Import the log as daily totals only (`imported` columns), for referrer host and country, the two breakdowns that YOURLS shows. Device, browser, and OS on request. No raw rows, no `clicks.source` column. The full referrer of an imported click is then not kept, only its host. B. The same with all five breakdowns always. C. Raw rows as the spec says, plus totals for the old days. | A. Then change the `yourls_log` line in spec section 15 and the `clicks` row in section 6. `AGENTS.md` says "Do not remove or change referrer data", so an approval also adds this exception to that rule. | Task 11 |
| Q41 | **How the CLI writes to D1.** With A, the CLI writes link rows with SQL and does not go through the Worker. The checks are the same code (`shared/link-rules.ts`) and the statements are the same (`shared/importers/sql.ts`), and tests compare both ways. But it is a second way to write links. | A. The D1 `query` API with the setup token from the shell. No stored token and no new public endpoint. The same rule as `npm run cf`. B. Through the Worker with an API token and a new scope `import:write`. One way to write, but a stored token that can write many rows, and a public endpoint for it. C. A SQL file for `wrangler d1 execute --remote --file`. | A. Say so if SQL from the command line is not acceptable for link rows. Then the plan uses B, with a token that ends after 7 days. | Task 13 |
| Q42 | **Where the admin parses the dump.** | A. In the browser. The file does not leave the owner's computer, so IP columns reach no server. No CPU limit. B. Upload to the Worker and parse there. 10 ms of CPU does not allow it for a real dump. | A | Task 12 |
| Q43 | **Read-only MySQL connection for the CLI** (spec section 15). It needs `mysql2` and its six dependencies, and a database password in the shell. | A. Not in Phase 2. The dump file is the one input. B. Add it now. | A. Then mark it as a later item in spec section 15. | No |
| Q44 | **Roles.** `users.role` and `user_domains.role` both exist. The Phase 1 routes check `users.role`. | A. The owner has everything. For other users, only the `user_domains` row decides, and no row means no access. `users.role` is `viewer` for every user who is not the owner, so a route that still checks it gives nothing. A new domain has no members. One owner. B. `users.role` is the highest role of the user. A route that still checks it would let an editor of one domain change another domain. C. `users.role` is the default role on every domain, also on new domains. D. More than one owner. | A. It gives the least access, and a missed route fails closed. | Task 9 |
| Q45 | **Invites.** The spec gives the 7 days and the passkey. | (1) Storage: A. An `invites` table that also holds the WebAuthn challenge, so `auth_challenges` is not rebuilt. B. A new `kind` in `auth_challenges` (table rebuild). (2) The link: C. Token after `#`. D. Token in the query string. (3) Delivery: E. The owner copies the link. CLCK sends no email, because no email service is configured. (4) F. An invited user gets 10 recovery codes, like the owner. (5) G. The invite is for one email address, which the invited person cannot change. An address that has an account is refused. (6) Old rows: H. The daily job deletes an invite 30 days after it expired. The audit event stays. I. Keep invite rows permanently. | A, C, E, F, G, H | Task 9 |
| Q46 | **When the salt is made.** Spec section 13 says the daily job makes it. The job runs 6 hours and 17 minutes after the day starts. | A. The first click of a day makes the salt and deletes the older one. The job also deletes older salts. B. Move the cron to 00:00 UTC and use yesterday's salt until it has run. Then two days share a salt for some minutes. | A. Then change step 1 in spec section 13. | Task 3 |
| Q47 | **Referrer length.** The spec says "as received". A `Referer` header can have many kilobytes. Anyone can send one. | A. Keep at most 1,024 characters. B. 512. C. No limit (up to the D1 limit of 2 MB for a row). | A. Real referrers are almost always shorter. Then add the limit to spec section 8. `AGENTS.md` says "Do not remove or change referrer data", so an approval also adds this exception to that rule. | Task 2 |
| Q48 | **Storage guard.** At 500 MB every write fails, also new links. | A. New var `STORAGE_GUARD_MB`, default `400`. Above it, the daily job stores a warning for the admin and deletes the oldest raw clicks that are rolled up (never the last 7 days). When that is not enough, it deletes the oldest dimension rows. Link and domain totals are never deleted. `0` turns it off. B. The same, but never dimension rows. Then an install can still reach 500 MB. C. Only the warning. D. Nothing. | A | Task 4 |
| Q49 | **Default retention.** | A. Keep `90`. It fits at the default click limit. B. `30`. | A | No |
| Q50 | **`HEAD` requests, prefetch, and no user agent.** | (1) A. `HEAD` records no click. B. It records one. (2) C. A request with a prefetch header is stored as a bot click. D. It is a normal click. (3) E. A request with no user agent is a bot click (as `isbot` users often do). F. It is a normal click. | A, C, and E | No |
| Q51 | **YOURLS numbers.** (1) YOURLS counts every hit. CLCK does not count bots by default. (2) YOURLS has no top value for `limit`. | (1) A. `clicks` and `total_clicks` are without bots, like the admin. B. With bots, like YOURLS. (2) C. `limit` at most 100. D. No top value. | A and C. `docs/setup.md` lists both as differences. | No |
| Q52 | **Sort by clicks.** The mockup sorts by "Clicks, 30 days". That needs an index on the day for every link-day row. | A. "Newest" and "Clicks, all time". `link_totals` has no index on the clicks, so each sorted page reads about two rows for each link of the domain and sorts them in D1 (10,000 rows read at 5,000 links). A budget test covers it. B. The same with an index on `link_totals (domain_id, clicks)`: a page reads 50 rows, but the rollup writes up to 2 more rows for each link with clicks each day. C. The 30-day sort with its index. D. No sort by clicks. | A. Reads are cheaper than writes here. **Changed by the owner: index** (after Task 8). Built as B, with `link_totals.sort_clicks` (offset + `clicks` + `imported`) and the index `(domain_id, sort_clicks DESC, link_id DESC)` in `0004`. Every link has a `link_totals` row. Measured on the local D1 at 5,000 links: a sorted page reads 644 rows (page 2: 645), of which the sort query reads 102 (103). With A it read 15,542 (D1 also counts the rows of the temporary B-tree). The rollup writes 1 more row for each link with clicks on the day (the index row; B said up to 2), so a click costs up to 9 rollup rows and 11 in all, and the default `MAX_CLICKS_PER_DAY` goes from 8,000 to 7,500. A new link writes 2 more rows (5 in all, 6 with an external key). | No |
| Q53 | **Link analytics extras.** | (1) "24 h" with hours: A. Yes, from raw clicks. B. No. (2) Destination history: C. Show the list. D. Also "Restore" for editors. E. Not in Phase 2. | A and C | No |
| Q54 | **YOURLS sequential keywords** ("Reserve all sequential keywords already used"). A keyword that YOURLS gave out and that was deleted there must not point to a new place. | A. Store `next_id` and the character set for the domain. The links service refuses a slug whose YOURLS number is below `next_id` and that is not a link. No rows. B. Make a deleted link row for each such keyword (3 written rows each). | A | No |
| Q55 | **Import choices.** | Reserved or invalid slugs: A. "Skip" (default) or "Rename with a `-1` suffix". Destinations that are not `http` or `https`: B. Always skipped and listed. C. A setting to allow them. Slugs that exist with another destination: D. Keep the CLCK link, list the difference. | A, B, D | No |
| Q56 | **Remove imported clicks.** The mockup says they can be removed. | A. The `clear` step of Task 12 is also a button "Remove imported clicks" on the import screen, with the typed domain name. It sets the `imported` numbers to 0. Imported links stay. B. `clear` only as the first step of a new import. | A. The code is the same. | No |
| Q57 | **TypeScript in the CLI.** The importer core is TypeScript in `shared/`. Node.js 22.18 and later run it as it is. 22.12 to 22.17 need `--experimental-strip-types` and print a warning. Imports must have the `.ts` extension (one line changes in `shared/slug.ts`, and `allowImportingTsExtensions` in `tsconfig.json`). | A. `npm run import:yourls` runs `node --experimental-strip-types scripts/import-yourls.mjs`. No new package. B. Require Node.js 22.18 or later. C. Bundle the CLI with `esbuild` as a new dev package. | A | Task 13 |
| Q58 | **User-agent parser.** | A. Own code in `src/clicks/ua.ts`, also used by `ua-summary.ts`. Three short names, no versions. B. `bowser` (MIT, 365 KB unpacked). | A | Task 2 |
| Q59 | **How long daily totals are kept.** The spec says permanently. Dimension rows are most of the size. | A. Permanently, with the storage warning. B. Delete dimension rows after 25 months. Link and domain totals stay. | A now. Look again when an install comes near the warning. | No |
| Q60 | **Own clicks on other domains.** The session cookie is not sent there, so they are counted. | A. Accept and document. B. A cookie for each domain, set by a visit to a special URL. More code and more cookies. | A | No |
| Q61 | **Sidebar at phone width.** | A. A "Menu" button that opens the panel in place (disclosure). B. A modal `<dialog>` that slides in. | A. It needs no focus trap. | No |
| Q62 | **Time zone of reports.** | A. UTC days everywhere, and the screen says so. B. A time zone for each domain. The rollup is by UTC day, so this needs hourly totals. | A | No |
| Q63 | **Remove a user.** | A. The owner can remove a user after typing the email address. The user's links stay. B. Not in Phase 2 (remove the roles only). | A | No |
| Q64 | **Import budget.** | A. An import writes what the write budget leaves today (Q38). The owner can set a lower number for a run. B. A fixed number for each day. | A. Before the domain is live there are no clicks, so about 75,000 rows fit in a day. | No |
| Q65 | **"Domains and API" for users who are not the owner.** Phase 1 shows the item to everyone. | A. Owner only. B. A read-only list for members. | A | No |
| Q66 | **License of `isbot`.** It is the Unlicense. | A. Use it. B. MIT and Apache only: keep a short own list in `src/clicks/bot.ts`. | A | Task 2 |
| Q67 | **Time zones of a YOURLS import.** YOURLS sets PHP to UTC and writes its times as text. `click_time` (DATETIME) is then UTC. `timestamp` (TIMESTAMP) was read by MySQL in its own session zone, so a normal dump has it off by the MySQL offset. The spec and the mockup have one "source timezone" for both. | A. Two settings: PHP time zone (default `UTC`) and MySQL time zone (no default; the owner reads it with `SELECT @@global.time_zone, @@system_time_zone;`). The dry run shows sample rows with the value in the dump, the value as read, and UTC, and counts links that are newer than their first click. B. One source timezone for both columns, as the spec says. For a normal YOURLS install this moves every click by the offset. C. Read every time as UTC. Link dates are then off by the MySQL offset on a server that is not on UTC. | A. Then change "source timezone" in spec section 15. | Task 11 |
| Q68 | **Foreign keys on the large tables.** In SQLite, a rebuild of `links` (for a changed `CHECK` list) fails at `COMMIT` when a child table has rows and a foreign key with no action, and it deletes the rows of a child with `ON DELETE CASCADE`. So every child must be emptied and filled again in the same migration. | A. `clicks`, the three daily tables, and `link_totals` have no foreign keys. The code writes rows only for a link that it just read, links are never hard-deleted, and a test looks for rows without a link. B. Foreign keys with no action on all five. A later rebuild of `links` or `domains` must then write every click row two times, which does not fit the Free plan. | A | Task 1 |
| Q69 | **Referrer hosts for each link and day.** The sender chooses the host, and the rows are permanent (R26). | A. Keep the 20 hosts with the most clicks for each link and day. The rest is one row `(other)`. The raw clicks keep every host for 90 days. B. Another number, for example 10 or 50. C. No limit. | A. `LinkDetail.dc.html` shows 5 hosts. `AGENTS.md` says "Do not remove or change referrer data", so an approval also adds this exception to that rule. | Task 4 |
| Q70 | **How long the uniques hash is kept.** It is needed only until the day is rolled up, but it stays in the raw click for 90 days. A person with the database, `ENCRYPTION_KEY`, the salt of that day, and the exact user agent can test an address against it. The salt can come back through Time Travel for 7 days (30 on the Paid plan). | A. Keep it, and say so in `docs/setup.md`. Time Travel brings back the hashes together with the salt, so clearing them does not stop that way. After the Time Travel period, the salt is gone and the hashes cannot be tested. B. The rollup sets `visitor_hash` to NULL. That is 1 more written row for each click that is not a bot click: 10 rows for a click in the worst case, so the default `MAX_CLICKS_PER_DAY` goes from 9,000 to 8,000 (7,500 after Q52 changed). It helps against one case: a copy of the database from a later day, together with a salt that was saved on the day itself. | **Decided: B** (owner, 2026-12-01). The planner had recommended A. | Task 4 |

### Not verified

- R10 was read in the Cloudflare docs. It was not tested on an account. The plan runs no remote command.
- That production D1 counts rows written and rows read as the local D1 does. The numbers in "Measurements" are local. The docs say an index adds a written row, which the local numbers confirm for inserts and for the `link_totals` update of Q52 (2 rows, also when `sort_clicks` does not change). Locally, a delete counted one row also with an index.
- That `meta.size_after` goes down after deletes in production, as it did locally. The storage guard depends on it. If it does not, the guard uses the row counts of `daily_domain_stats` times 133 bytes.
- CPU time of a click, of the rollup, and of an import batch on Cloudflare's servers. Only local numbers exist.
- `isbot` 5.2.5 was not installed. Its pattern was read from the package and timed in Node.js. That it bundles and runs in the Workers runtime is expected (plain JavaScript, no dependencies), and Task 2 checks it.
- `node --experimental-strip-types` on Node.js 22.12 (Q57). Only Node.js 26.13.1 was tested.
- The limits of the D1 `query` API for the size of a `batch` and for calls each minute. Task 13 sends small batches and stops on an error.
- If YOURLS sends `clicks`, `total_links`, and `total_clicks` as numbers or as strings in JSON. It depends on the PHP and MySQL driver version. CLCK sends numbers, as the Phase 1 `shorturl` answer does.
- The exact defaults of `mysqldump` options other than `--tz-utc`. The page was read in part. The importer does not depend on them: it reads the `SET TIME_ZONE` line and both insert forms.
- That the migration test can drop and make the tables again in the test database of `@cloudflare/vitest-plugin` 1.10.2. If not, the test uses a second D1 binding in `vitest.config.ts`.
- That `wrangler dev --test-scheduled` works together with `--infer-origin-from-routes=false`. The installed Wrangler 4.170.0 has the flag and the `/__scheduled` path. It was not run.
- That the four new migrations apply to an install that has Phase 1 in production. They add tables, indexes, and one column with a default, and `0004` gives every link a `link_totals` row (about 2 rows written for each link), so no problem is expected. Nothing was deployed.
- The `Sec-CH-UA-*` headers and the prefetch headers that current browsers send to a short link. Task 2 reads the current browser docs.
- Passkey creation on the accept screen in Safari. Phase 1 has the same open point (R6).
- The drop-and-rename result of "Rebuild notes" is from SQLite 3.54, not from D1. A later rebuild needs its own test.
- YOURLS versions before 1.7.2, and installs where a plugin changes the PHP time zone, were not checked. The dry run shows sample rows for this reason.
- That the 20-hosts rule (a window function in `INSERT … SELECT`) is fast enough in D1 at 8,000 clicks for a day. Task 4 measures it locally.
- That a module Web Worker built by Vite 8 is a same-origin file under `/admin/assets/` and not a `blob:` URL. Task 12 checks the build.
- That `write_usage` is close to the real rows written of the account. It does not count the admin, the APIs, or other databases. The reserve of 5,000 and the 10,000 rows under the limit are for these.

## Phase 2 report

Written at the end of Task 14, on 2026-12-01. Branch `phase-2`, 14 task commits plus fix commits, on top of `8c1794d` (the approved plan).

What was built:

- Click recording on the redirect path (Tasks 2 and 3). The response still needs only the Phase 1 lookup. The click is written in `ctx.waitUntil()`, with the click limit and the write budget inside the insert. Bot filter (`isbot`, prefetch, no user agent), device, browser, and OS from fixed lists, the referrer cut to 1,024 characters, and the uniques hash (HMAC with a daily key from `ENCRYPTION_KEY`, 8 bytes). Only `src/clicks/input.ts` reads `CF-Connecting-IP`, and only when `UNIQUE_VISITORS` is `on`.
- The daily job (Task 4): status, salts, the rollup into `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, and `link_totals` (top 20 referrer hosts, hash clear in the same transaction), pruning, the storage guard, housekeeping, and `cron_status` with fixed codes. At most 40 D1 calls. Every part checks the write budget first.
- Reports (Tasks 5, 7, 8): one service for the admin, the REST API (`/links/{id}/stats`, `/stats`), the CSV files, and the YOURLS actions. Totals cards, all-time clicks and a 14-day sparkline in the links list, the sort by "Clicks, all time" on an index (migration `0004`), link analytics with 24 hours by hour, ranges, the previous period, bots, five breakdowns, the destination history, and CSV with a formula guard.
- The YOURLS actions `url-stats`, `stats`, and `db-stats` (Task 6).
- Roles for each domain and invites (Tasks 9 and 10): `user_domains`, invite links with the token after `#`, accept with a passkey and 10 recovery codes, the Users screen, and the Members column.
- The YOURLS importer (Tasks 11 to 13): a streaming `mysqldump` reader that skips the IP columns, the dry run with its report and CSV, links and daily click totals in the `imported` columns, resume, `clear`, and "Remove imported clicks". In the admin (parsed in a module Web Worker, the file is never uploaded) and on the command line (`npm run import:yourls`, D1 `query` API with the setup token, `--local` for a test).
- Collapsible sidebar at phone width (Task 7).
- Task 14: `npm run setup` asks for the Workers plan and sets the three limit vars. `npm run deploy` warns about a limit var that is not valid. The singular form for a count of one on the import screen. A fixed clock in the reports and budget tests. A test of the daily job with the Paid plan values. `AGENTS.md`, `docs/spec.md`, `docs/setup.md`, `README.md`, and the deploy skill match the built app.

Not built in Phase 2:

- The read-only MySQL connection of the YOURLS importer (Q43). The dump file is the one input.
- The parts of the mockups that belong to later phases (see "Mockups and the spec"): Fathom, channel links, QR codes, the command palette, "Quick shorten", the broken-destinations filter, and "Restore" in the destination history (Q53).

Test results:

- 726 tests in 43 files (Phase 1 ended with 334). `npm run typecheck` and `npm run lint` pass.
- The whole suite ran 3 times in a row at the end of Task 14: 726 passed each time. No test was flaky in these runs.
- Three flaky tests were found and fixed during the build: a ciphertext test (`48b82ae`, about 1 run in 64), the rollup status test (`2ad112c`, the job read the clock twice), and the reports and budget tests, which computed "today" from the real clock when the file loaded and could fail at 00:00 UTC (`c0bc491`, now a fixed clock).
- The Workers Paid plan values are tested end to end: clicks with `D1_WRITE_BUDGET=0` and `MAX_CLICKS_PER_DAY=0` (`test/worker/clicks.test.ts`), the daily job with 40,000 clicks on two days, today's usage already past the Free budget, and `STORAGE_GUARD_MB=8000` (`test/worker/cron.test.ts`), and the import with no budget in the admin (`test/worker/import-api.test.ts`) and on the command line (`test/node/import-cli.test.ts`).

Manual check in `npm run dev` with `localhost` and `two.localhost` (Task 14). A test owner and a session were made in the local D1 only, with a cookie signed by the local `SESSION_SECRET`. The browser pane signed in with a test recovery code in the local D1. The local database was copied before the check and put back after it, and the dev server was stopped.

| Checked | Result |
|---|---|
| Redirects on both domains, `301` with `Cache-Control: private, max-age=90`, no `Referrer-Policy`, `HEAD` | OK |
| Clicks: 3 people (two referrers, a phone), 1 bot (`curl`), 1 own click on the primary domain, 1 `HEAD` | 3 clicks, 1 bot, 2 estimated uniques. The own click and `HEAD` were not recorded. No IP value in the click rows. |
| Reports: link analytics, 24 hours, include bots, dashboard totals, links list with all-time clicks and 14 days, sort by clicks | OK on both domains |
| CSV: the daily series, five breakdowns, and the domain series | OK: `text/csv; charset=utf-8`, `attachment`, `no-store`, `nosniff`, CRLF |
| The daily job (`/__scheduled`) after the clicks were moved to yesterday | All steps `ok`, lag 0, hashes cleared, the same numbers in every report before and after the rollup. A second run changed nothing. |
| YOURLS `shorturl`, `expand`, and `url-stats`, `stats`, `db-stats` in `json`, `xml`, and `simple` | OK. No `ip` key. `links:write` only gets `403` on `db-stats`, `stats:read` works, a `localhost` token gets `403` on `two.localhost`. |
| Invite from start to end (over HTTP, the passkey from the software authenticator of the tests) | No-domain invite `400`, owner's address `409`, link one time, accept with 10 codes and a session, second use `404`, viewer sees one domain, `404` on the other, `403` on writes, editor after a role change in the same session, remove with the typed email ends the session, owner row `409`. The accept screen in the browser: token removed from the address bar, "This invite link does not work" for a bad token. |
| Import of `test/fixtures/yourls/basic.sql` with `--local` into `two.localhost`, and in the admin (browser, module worker) into `localhost` | The same dry run, and the same rows in `links`, `daily_link_stats`, `daily_dim_stats`, `daily_domain_stats`, and `link_totals` on both domains. A second CLI run created no link. The reserved YOURLS keyword rule (Q54) refused slug `5`. |
| Keyboard only: skip link, sidebar, Menu button (Enter opens, Escape closes and returns focus), link analytics, Users, invite form with its error summary, accept screen, Import | Every control reachable in order, with a visible 3 px focus ring. No positive `tabindex`, no unlabeled field, no unnamed button. |
| Contrast (computed from the rendered colors): Links, link analytics (chart and table), Users, accept screen, Import with the dry-run report, Domains and API, and the owner warnings | No text under 4.5:1 (3:1 for large text). Chart bars and sparklines at least 3:1 (breakdown bars 3.5:1 on the track, 4.0:1 on the card). The admin has a light theme only. |
| 375 px: the same screens and the sidebar | No page gets wider than the screen. Wide tables scroll inside their own box. |

Not checked by hand: making a passkey in a browser (the pane cannot, so the accept step used the software authenticator over HTTP), Safari, a screen reader, the remote D1 (no remote command was run), and the YOURLS `stats` read cost on a large domain (covered by the budget tests).

`npm run deploy` for an install with Phase 1 in production, read step by step: `check-config.mjs` (now also warns about limit vars that are not valid), `sync-routes.mjs` (no change for Phase 2), `npm run build`, `db:migrate:remote` (migrations `0003` to `0006` apply before `wrangler deploy`), `wrangler deploy`. A `wrangler.jsonc` without the three new vars gets the Free plan defaults from `src/config.ts`. `npm install` adds `isbot`. The Phase 1 file already has the cron trigger.

Decisions made during the build (owner):

1. Q70 = B: the rollup clears `visitor_hash`.
2. A day stuck behind the write budget shows only the lag warning, with no stronger alert.
3. Q52 changed after Task 8: the sort by clicks uses an index (migration `0004`), and the default `MAX_CLICKS_PER_DAY` is 7,500.
4. An invite must give a role on at least one domain.
5. CLCK works on the Workers Free plan and the Workers Paid plan. The docs recommend the Paid plan for real traffic. On Paid: `D1_WRITE_BUDGET=0`, `MAX_CLICKS_PER_DAY=0`, `STORAGE_GUARD_MB=8000`, with the exact commands in `README.md`, `docs/setup.md`, and the skill.
6. `npm run setup` asks "Which Workers plan does this account have? Type free or paid" before the deploy, and `--plan free|paid` answers it. An empty answer, or `--yes` alone, keeps the limits as they are, so a new install keeps the Free plan limits. Setup prints the commands for the other plan.

Deviations from the plan:

- The rollup counts the rows that a day really writes when the worst-case estimate does not fit, before it stops at the budget (Task 4). Spec section 13 has it.
- The CSV guard also covers full-width signs and leading spaces (Task 5).
- The YOURLS XML root element is `<root>`, as YOURLS 1.9 writes it, not `<result>` (Task 6).
- The user-agent and referrer rules moved to `shared/`, so live clicks and imports use one copy (Task 11).
- A renamed slug of an earlier import is matched, so a second import makes no `-2` (Task 12).
- The CLI checks that the D1 `query` API binds numbers as numbers and rolls back a failed batch before its first write, and removes the token from every text that comes back (Task 13).
- Task 14 changed `docs/spec.md` in three places that the plan does not name, to match approved answers and owner decision 5: section 1 (the Paid plan), section 8 (at a D1 limit no query runs, Q38), and section 9 (the referrer exceptions, Q40, Q47, Q69).
- The invite accept step of the manual check used the software authenticator over HTTP, not the browser.

Open questions and findings for Phase 3:

1. **Links made during the update deploy.** `npm run deploy` applies the migrations, then deploys. A link that the Phase 1 Worker makes in those seconds (for example by EmDash or the YOURLS API) gets no `link_totals` row, so it is missing from the sort by "Clicks, all time" until its first click is rolled up. Options: a one-time repair in the daily job, a documented SQL command, or accept it.
2. **A second invite link in the same tab.** When the accept screen is open and a second invite link is opened in the same tab, only the part after `#` changes, the page does not load again, and the screen keeps the first invite. Low impact. Fix: read the token again on `hashchange`.
3. **Scrolling tables and the keyboard.** The `.table-wrap` boxes (for example the domains table at phone width) have no `tabindex`. Chrome makes them focusable, Safari does not. The Members column is reached by moving to the Settings button of the row. Consider `tabindex="0"`, `role="region"`, and a label (a Phase 1 pattern).
4. **Still not verified** (from "Not verified" above): R10 on a real account, production row counts and `size_after`, CPU on Cloudflare's servers, passkey creation in Safari, Node.js 22.12 with `--experimental-strip-types`, and the limits of the D1 `query` API.
5. **Phase 3 and the write budget.** Webhooks with click thresholds and bulk create write many rows. `AGENTS.md` now says that every such path checks the write budget first.
6. **Reads have no budget** (R14). If YOURLS `stats` or `db-stats` calls grow, add a read counter like `write_usage`, or keep the domain totals in one row.
7. **Daily totals grow without a limit** (Q59). Look again when an install comes near the storage warning.
