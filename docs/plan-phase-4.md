# CLCK build plan: Phase 4

This file is the output of "Task 1: Plan" in `docs/prompts/build.md`, done for Phase 4. It covers the Fathom pull and the funnel report, the Safe Browsing check, the daily link health check and the "broken destinations" filter, the link rules (expiry, click limit, password, preview page, path passthrough, 307 and 308 in the admin), targeting (country, device, weighted A/B), and link-in-bio pages.

Status: approved on 2026-12-02 under the owner's standing instruction to build every phase with the lead's recommendations. Written on 2026-12-01, revised on 2026-12-02 after an independent review (21 findings). Where the lead made a choice, the question says "Lead's choice". Q117 (Safe Browsing and Google's non-commercial rule) stays an owner decision for the owner's own install.

How to read this file:

- Sections 1 to 5 are the plan. Section 6 has the measurements, the facts that were checked, the risks, and the open questions.
- Questions start at Q99, so they do not clash with Q1 to Q35 (`docs/plan.md`), Q36 to Q70 (`docs/plan-phase-2.md`), and Q71 to Q98 (`docs/plan-phase-3.md`). Risks start at R51.
- Where the spec is silent or contradicts itself, the plan does not decide. It marks the place with a question number, for example (Q100), and uses the recommended option so that the plan is complete. If you pick a different option, the marked parts change.
- The branch is `phase-4`. It starts at the tip of `phase-3`. Its pull request targets `phase-3` until that branch is merged, then `main`. Migrations `0001` to `0010` count as released. Phase 4 does not edit them.
- Phase 3's review fixes added `migrations/0010_webhook_active_since.sql`, so Phase 4's migrations start at `0011` (renumbered by the lead on 2026-12-02).
- Package versions, service docs, and local measurements are from 2026-12-01. Check them again when the build starts.
- The plan was written against the `phase-3` branch at commit `893246a` and read again at `4bae5b7` on 2026-12-02. The two commits in between change admin files only (keyboard focus and the palette). Phase 3 was still in its final check: `AGENTS.md`, `README.md`, `docs/setup.md`, `docs/spec.md`, and the deploy skill had changes that were not committed, and `docs/plan-phase-3.md` had no "Phase 3 report" yet. Task 1 reads the merged code and the report before it starts.
- Words used in this plan:
  - **Main run**: the daily job of Phase 2 and Phase 3 (06:17 UTC).
  - **Checks run**: a second daily run for the requests that Phase 4 makes to other hosts: link health, Safe Browsing, and Fathom (Q99).
  - **Limited link**: a link with `max_clicks`.
  - **Free plan values** and **Paid plan values**: `D1_WRITE_BUDGET` is not `0`, or is `0` (`docs/setup.md`, "Plan limits"). The code cannot see the plan of the account, so it uses this value, as Phase 3 does for the webhook rounds.
  - **Clicks are stopped**: today's clicks reached the click limit of the day or the write budget (`src/budget.ts`).
  - **Rule**: one targeting rule of a link: countries, devices, or both, and a destination.
  - **Split**: the weighted A/B list of a link. Each entry is a **variant**.
  - **Hop**: one redirect that a health check follows.

## 1. Layout changes

New files are marked (new). All other files in the list change.

```
migrations/
  0011_link_rules.sql             (new) links: counted_clicks, targeting, four columns for the password lock. clicks: variant.
  0012_link_checks.sql            (new) links: health and Safe Browsing columns, two partial indexes
  0013_fathom.sql                 (new) fathom_daily, domains.fathom_event
  0014_bio.sql                    (new) bio_pages, bio_items

shared/
  targeting.ts                    (new) Rules for the targeting JSON of a link. `pickTarget()` chooses the destination.
  link-rules.ts                   Expiry, click limit, link password, preview, path passthrough
  build-url.ts                    Path passthrough: joins the rest of the path to the destination
  public-host.ts                  (new) The host rules of shared/webhook-url.ts, moved here: a public DNS name, no IP address, no local name
  webhook-url.ts                  Uses shared/public-host.ts. No change in behavior.
  check-url.ts                    (new) The URL rules for a request to a link destination (health check, Q112)
  health.ts                       (new) The health status names and `classify()`: an HTTP status or an error code to a status
  safe-browsing.ts                (new) Canonical URL, host and path expressions, and the reader for the protobuf answer. No `fetch`.
  bio.ts                          (new) Rules for a link-in-bio page and its items
  schemas.ts                      The new link fields, the bio bodies, the Fathom settings
  domain-tables.ts                Adds `fathom_daily`, `bio_pages`, `bio_items`
  importers/yourls/plugins.ts     The text for the Safe Browsing and password plugins

src/
  index.ts                        `scheduled` starts the main run or the checks run, by the cron expression
  app.ts                          `POST` on a slug (the password form). The `~` suffix. The rest of the path.
  config.ts                       `LINK_HEALTH` (Q128)
  budget.ts                       The weight of a click (Q110). The shares of the checks run (Q99).
  routes/
    redirect.ts                   The lookup reads the new link columns, and today's usage for a limited link. Still one query.
    link-pages.ts                 (new) The password form, the answer to its `POST`, the preview page, and the two Safe Browsing pages
    root.ts                       Root mode `bio`
    not-found.ts                  Suggestions leave out links that no longer redirect
    api-v1/index.ts  openapi.ts  stats.ts     New fields and filters. `fathom` in the stats.
    admin-api/
      manage.ts                   Link fields, "Check on the next run", root mode `bio`, Fathom settings of a domain
      fathom.ts                   (new) Sites and events from the Fathom API (owner)
      bio.ts                      (new) The bio page of a domain
      reports.ts                  The variant breakdown and the Fathom part
      app.ts                      Registers the new route files
    yourls.ts                     `shorturl` runs the Safe Browsing check (no other change)
  links/
    resolve.ts                    (new) What a request for a link gets: not found, password form, preview, or redirect. Pure code, no database.
    service.ts  create-many.ts    The new fields. The Safe Browsing check before a write.
  auth/
    link-password.ts              (new) The cookie with the grants of link passwords, the reservation, and the lock
    events.ts                     New event types
  clicks/
    record.ts                     `variant`, the click-limit counter, the click weight
    split.ts                      (new) The A/B bucket of a visitor. Uses `readVisitor()` of input.ts.
  outbound/                       (new)
    fetch.ts                      One function for every request of Phase 4 to another host: fixed headers, `redirect: "manual"`, a time limit, the body not read unless asked
  health/                         (new)
    check.ts                      Checks one destination: the URL rules, the request, the hops, the result. Only `src/cron/` uses it.
    service.ts                    Stores a result. Queues a link for the next checks run.
  safety/                         (new)
    safe-browsing.ts              The Safe Browsing client (hash prefixes only)
    service.ts                    The check before a create or a change of a destination or of the targeting. Stores a result.
  fathom/                         (new)
    client.ts                     The Fathom API client: `GET` only, three paths
    pull.ts                       The rows of one domain and day
  bio/                            (new)
    page.ts                       The public HTML of a bio page
    service.ts                    Read and save a page and its items
  cron/
    index.ts                      Two runs
    checks.ts                     (new) The checks run: health, safety, Fathom, status
    health.ts  safety.ts  fathom.ts   (new) The three steps
    rollup.ts                     The variant statement. The estimate for a click.
    status.ts                     `checks_status`
  db/
    links.ts                      New columns, the counter statement, the lock statements, health and safety statements, filters
    clicks.ts                     `variant`
    stats.ts                      The variant rows of a domain-day
    reports.ts                    Variant numbers. Fathom numbers.
    fathom.ts  bio.ts             (new)
    domains.ts                    `fathom_event`. Domain removal also deletes the new tables' rows.
    types.ts                      New row types
  reports/service.ts              The variant breakdown, the funnel, the Fathom totals
  webhooks/events.ts              The new link fields in a body. Never the password.
  http/
    security-headers.ts           `FORM_CSP` and the headers of a bio page
    html.ts                       A page with a form, and a page that search engines may index

admin/src/
  app.tsx                         Route `/admin/bio`
  links.ts  reports.ts            New fields
  components/
    targeting-editor.tsx          (new) Rules and the split of a link
    destination-check.tsx         (new) The stored health and Safe Browsing results under the destination field, and "Check on the next run"
    funnel.tsx                    (new) The Fathom funnel card
    sidebar.tsx                   "Link-in-bio page"
  screens/
    LinkForm.tsx                  "Redirect rules": 307 and 308, expiry, click limit, password, preview, path passthrough, targeting. The destination check.
    Links.tsx                     "Broken destinations" and "Flagged" filters, row notes, the Fathom conversions card, the checks warning
    LinkDetail.tsx                Fathom cards and funnel, conversions in the channel table, variants, health and safety, "Check on the next run"
    Domains.tsx                   "Fathom site", "Link-in-bio page" as a root option
    Bio.tsx                       (new) The bio page editor
  styles/components.css

test/
  worker/  link-rules.test.ts  link-password.test.ts  targeting.test.ts  health.test.ts  safety.test.ts
           fathom.test.ts  bio.test.ts  checks-run.test.ts  outbound-privacy.test.ts          (new)
           redirect.test.ts  clicks.test.ts  clicks-privacy.test.ts  cron.test.ts  budget.test.ts  reports.test.ts
           api-v1.test.ts  links-service.test.ts  bulk.test.ts  roles.test.ts  routing.test.ts  migrations.test.ts
           schema.test.ts  webhooks.test.ts  yourls.test.ts  helpers/db.ts  helpers/fake-services.ts (new)
  node/    targeting.test.ts  check-url.test.ts  safe-browsing.test.ts  resolve.test.ts  bio.test.ts   (new)
           webhook-url.test.ts  ip-headers.test.ts  db-scope.test.ts  docs.test.ts  config.test.ts
admin/test/  link-form.test.tsx  links.test.tsx  link-detail.test.tsx  domains-account.test.tsx  sidebar.test.tsx
             bio.test.tsx  targeting-editor.test.tsx                                           (new)

wrangler.jsonc                    A second Cron Trigger (Q99). The var `LINK_HEALTH` (Q128). The comment on the cron lines.
scripts/check-config.mjs  scripts/cf.mjs  scripts/lib/wrangler-config.mjs   `LINK_HEALTH` in the checked and listed vars. Both cron expressions.
package.json                      No new package. The texts of `FATHOM_API_TOKEN` and `SAFE_BROWSING_API_KEY`.
docs/setup.md  README.md  AGENTS.md  .claude/skills/deploy-to-cloudflare/SKILL.md
docs/spec.md                      Only the changes that the answers in section 6 approve
```

Rules for the layout (added to the rules of the earlier phases):

- Only `src/outbound/fetch.ts` calls `fetch()` for Phase 4. The health check, the Safe Browsing client, and the Fathom client call it and nothing else. A test reads the source files and fails when another file in `src/health/`, `src/safety/`, `src/fathom/`, `src/bio/`, or `src/cron/` calls `fetch(`. The Phase 3 test for `src/webhooks/` stays.
- No request to a link destination runs inside a request of a user or an API client. `src/health/check.ts` is imported only by files in `src/cron/`, and a test reads the source files for it. A user can only queue a link for the next checks run.
- `src/outbound/fetch.ts` builds its headers from a fixed list. It never gets the request that started it, so it cannot copy a header of a visitor or a user. It sets `X-Real-IP` to the Workers address, as `src/webhooks/deliver.ts` does, so a receiver in the Worker's own zone never gets the address of a person.
- `src/links/resolve.ts` has no database and no request object. It gets the link row, the time, the path parts, the country, the device, and the A/B bucket, and it returns what to do. So every rule of the redirect is tested in Node.js, and `src/routes/redirect.ts` stays a lookup plus a response.
- Only `src/clicks/input.ts` reads `CF-Connecting-IP` (the Phase 2 test checks it). The A/B bucket gets the address through `readVisitor()` of that file, so with `UNIQUE_VISITORS=off` the address is never read.
- A link password is never in a response, a webhook body, an audit row, or an error. A response has `has_password` only.
- Every write that a visitor can start (the click, the counter of a limited link, a password attempt) has the write budget inside its statement or behind a gate statement in its batch, and its rows are counted in `write_usage`. A crowd must never be able to use up the D1 writes of the account.
- The Fathom client has one function that sends a request, and it sends `GET` only. A test fails when the file has another method name.
- Every service result that is stored is a fixed code or a number: an HTTP status, a count of hops, a status name, a list name. Never a response body, never a `Location` header, never an error message.
- `fathom_daily`, `bio_pages`, and `bio_items` are in `DOMAIN_TABLES`. So the Phase 1 test checks every SQL statement on them for `domain_id`.
- New columns get no `CHECK` list when the list can grow (health status, safety status, the variant of a click). The code checks these values.
- The clock, the random source, and `fetch` of the new code come from one small object that tests replace, as in Phase 3. No test sends a request to the network.

## 2. D1 schema for Phase 4

Four new migration files. They add three tables, two partial indexes, and 15 columns (13 on `links`, 1 on `clicks`, 1 on `domains`). No table is rebuilt.

Checked first:

- `links` has `path_passthrough`, `password_hash`, `preview`, `expires_at`, `max_clicks`, `health_status`, and `health_checked_at` since `0001`. `domains` has `fathom_site_id` and the root mode `bio`. So the link rules need columns only for the counter, the targeting rules, and the lock.
- `ALTER TABLE … ADD COLUMN` with NULL or a constant default writes no row of the table (measured: 1 row written, the schema row, at 5,200 links). It works on `clicks`, which is `STRICT` and `WITHOUT ROWID` (measured on the local D1).
- Each partial index reads every link one time when it is made (measured: 5,201 rows read at 5,200 links).
- All four files applied to a local D1 database on top of `0001` to `0010` with 5,200 links and 1,000 clicks (Wrangler 4.170.0, `getPlatformProxy()` in a scratch folder).

### `migrations/0011_link_rules.sql`

```sql
-- CLCK Phase 4: link rules (click limit, password, targeting) and the variant of a click.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- The clicks that count toward `max_clicks` (Q100, Q101). The click write adds 1, only for
-- a link that has a limit. It starts at 0 when a limit is set on a link that had none.
ALTER TABLE links ADD COLUMN counted_clicks INTEGER NOT NULL DEFAULT 0;

-- Targeting rules and the A/B split of a link, as JSON (Q108). NULL for a link without
-- them. The redirect lookup reads it with the link row, so targeting needs no second query.
ALTER TABLE links ADD COLUMN targeting TEXT;

-- The lock of a link password (Q103). No value of a visitor is stored.
-- password_fails: finished wrong checks in a row. password_locked_until: the end of a lock.
-- password_pending: checks that were started in the 60 seconds after password_pending_at.
-- A started check that never ends (Cloudflare can end a request) stops counting after
-- those 60 seconds, so it is never a wrong password.
ALTER TABLE links ADD COLUMN password_fails INTEGER NOT NULL DEFAULT 0;
ALTER TABLE links ADD COLUMN password_locked_until INTEGER;
ALTER TABLE links ADD COLUMN password_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE links ADD COLUMN password_pending_at INTEGER;

-- The targeting rule or the A/B variant that a click got: "r:<id>" or "s:<id>". NULL for
-- a click on a link without targeting, and for a click that no rule matched on a link
-- without a split. No index: a click is still one written row.
ALTER TABLE clicks ADD COLUMN variant TEXT;

-- Carried over from the Phase 3 review (lead's choice): the channel filters
-- ("Only channel links" in the admin, `GET /api/v1/links?channel=`) read every link of the
-- domain (5,009 rows at 5,000 links). A partial index on channel links only. It costs one
-- more written row for each channel link, and none for other links. Update the API_ROWS
-- numbers in `src/budget.ts` for channel-link writes, use the index in `listLinks()` for
-- `channels=only` and `channel=` (check with EXPLAIN QUERY PLAN), and add both requests to
-- `test/worker/read-budget.test.ts` (under 150 rows for a statement).
CREATE INDEX links_channel ON links (domain_id, channel, created_at DESC, id DESC)
  WHERE channel IS NOT NULL;
```

### `migrations/0012_link_checks.sql`

```sql
-- CLCK Phase 4: link health and Safe Browsing results.

-- links.health_status (since 0001) is NULL (never checked), ok, failing (one failed check),
-- broken (two failed checks in a row), or unknown (the answer does not say, or the
-- destination cannot be checked). links.health_checked_at is the time of the last check.
ALTER TABLE links ADD COLUMN health_code INTEGER;                     -- the last HTTP status, or NULL
ALTER TABLE links ADD COLUMN health_hops INTEGER;                     -- redirects that the check followed
ALTER TABLE links ADD COLUMN health_reason TEXT;                      -- a fixed code when there is no HTTP status
ALTER TABLE links ADD COLUMN health_fails INTEGER NOT NULL DEFAULT 0; -- failed checks in a row

-- NULL (never checked: made without a key, or imported), pending (made or changed while a
-- key was set, not checked yet), ok (no match), or flagged. safety_checked_at is the time of
-- the last check, and for pending the time when the link got that status. safety_threat is
-- the name of the threat type of a flagged link.
ALTER TABLE links ADD COLUMN safety_status TEXT;
ALTER TABLE links ADD COLUMN safety_checked_at INTEGER;
ALTER TABLE links ADD COLUMN safety_threat TEXT;

-- Only broken and flagged links have a row in these indexes. They make the count of the
-- "broken destinations" filter and of the Safe Browsing warning a short read.
CREATE INDEX links_health_broken ON links (domain_id, id) WHERE health_status = 'broken';
CREATE INDEX links_safety_flagged ON links (domain_id, id) WHERE safety_status = 'flagged';
```

### `migrations/0013_fathom.sql`

```sql
-- CLCK Phase 4: Fathom numbers. The checks run reads them from the Fathom API.
-- CLCK never sends click data to Fathom.

-- The name of the Fathom event that counts as a conversion on this domain (Q118).
ALTER TABLE domains ADD COLUMN fathom_event TEXT;

-- Visits and conversions of one UTC day for one utm_campaign and utm_source, from the
-- domain's Fathom site. Only campaigns and sources that a link of the domain uses are stored
-- (Q120). `source` is '' for visits without a utm_source, and '(other)' for every source that
-- no link uses. Rows older than 25 months are deleted (Q129). No foreign key, like the daily
-- tables (Q68).
CREATE TABLE fathom_daily (
  domain_id    INTEGER NOT NULL,
  day          INTEGER NOT NULL,                      -- ts / 86400000
  campaign     TEXT    NOT NULL,                      -- lowercase, at most 100 characters
  source       TEXT    NOT NULL DEFAULT '',           -- lowercase, at most 100 characters
  visits       INTEGER NOT NULL DEFAULT 0,
  conversions  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain_id, day, campaign, source)
) STRICT, WITHOUT ROWID;
```

### `migrations/0014_bio.sql`

```sql
-- CLCK Phase 4: the link-in-bio page of a domain (spec section 7, root mode `bio`).

-- One page for each domain (Q122). Plain text only: the Worker escapes every value.
CREATE TABLE bio_pages (
  domain_id    INTEGER PRIMARY KEY REFERENCES domains (id),
  title        TEXT    NOT NULL,                      -- 1 to 80 characters
  intro        TEXT,                                  -- at most 300 characters
  published    INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  updated_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

-- The items of a page, in the order of `position`. An item is a short link of the same
-- domain (`link_id`) or another URL (`url`), never both.
CREATE TABLE bio_items (
  id         INTEGER PRIMARY KEY,
  domain_id  INTEGER NOT NULL REFERENCES bio_pages (domain_id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  label      TEXT    NOT NULL,                        -- 1 to 80 characters
  link_id    INTEGER REFERENCES links (id),
  url        TEXT,                                    -- http or https
  CHECK ((link_id IS NULL) <> (url IS NULL))
) STRICT;
CREATE INDEX bio_items_domain ON bio_items (domain_id, position);
```

### Notes

- The spec lists `fathom_daily` as `domain_id`, `campaign`, `source`, `day`, `visits`, `conversions`. The plan keeps these columns. The primary key starts with the day, so a report reads only the rows of its range (measured: 120 rows for 30 days of a domain with 4 campaigns).
- The spec names `bio_pages` and `bio_items` without columns. The columns above are the plan's (Q122).
- `links.password_hash` has the format of `users.password_hash`: the algorithm and the parameters are part of the value.
- `links.targeting` is JSON of at most 16 KB. `shared/targeting.ts` is the only writer and reader of its shape:

  ```json
  {
    "rules": [ { "id": "r1", "countries": ["DE", "AT"], "devices": ["mobile"], "destination": "https://example.com/de" } ],
    "split": [ { "id": "a", "weight": 50, "destination": null }, { "id": "b", "weight": 50, "destination": "https://example.com/b" } ]
  }
  ```

  - At most 10 rules and 4 variants. A rule needs at least one country or one device. Inside a rule, a list of countries and a list of devices must both match. A country is two characters as Cloudflare sends them (`A-Z`, `0-9`). At most 50 countries in a rule. A device is `desktop`, `mobile`, or `tablet` (`shared/user-agent.ts`).
  - An ID is 1 to 8 characters of `a-z` and `0-9`, unique in the link. It never changes, because clicks store it.
  - A weight is a whole number from 1 to 100. The weights of a split are used as shares of their sum. A `destination` of `null` is the link's own destination. Every other destination passes `checkDestination()`.
- `settings` gets these keys: `checks_status` (domain `0`, the status of the checks run, as `cron_status`, with the health and safety shares of the run), and `fathom_state` for a domain (`{ "day": <newest day read>, "from": <oldest day read>, "code": <fixed code>, "at": <time> }`).
- `domains.fathom_site_id` (since `0001`) is accepted only when it matches `^[A-Za-z0-9]{1,32}$`.
- `bio_items.link_id` has a foreign key to `links (id)`, which cannot name the domain. So the code checks the domain: an item is inserted with `SELECT … FROM links WHERE domain_id = ? AND id = ?`, and the public page joins on `links.domain_id` too (section 3).
- `daily_dim_stats.dim` gets the value `variant`. The column has no `CHECK` list.
- `auth_events` gets these types, with a hostname or a slug as `target`, never a URL with a query, a password, or a token: `fathom_site_changed`, `bio_published`, `bio_unpublished`, `link_password_set`, `link_password_removed`, `link_lock_cleared`.
- Domain removal (only for a domain with no links) also deletes the domain's rows in `bio_pages` (its items go with it) and `fathom_daily`, before the domain row.
- The test helper `resetDb()` gets the new tables in an order that respects the foreign keys.
- The migration test gets rows for the Phase 3 tables and applies `0011` to `0014` on top. It checks that every row is still there, that the new columns are NULL or 0 on old rows, and that `PRAGMA foreign_key_check` returns no row.
- A new var, `LINK_HEALTH` (`on` or `off`, default `on`, Q128). No new secret.
- Limits that the code checks: 50 items on a bio page, 10 rules and 4 variants for a link, 16 KB of targeting JSON, `max_clicks` from 1 to 1,000,000,000, an expiry at least 1 minute after the save.

## 3. Route changes

Only new and changed routes. The order of spec section 5 does not change.

### Redirect path (step 7)

The response still needs one D1 query, and it is still the lookup of Phase 1. The lookup reads ten more columns of the same link row: `path_passthrough`, `password_hash`, `preview`, `expires_at`, `max_clicks`, `counted_clicks`, `targeting`, `safety_status`, `safety_checked_at`, and `safety_threat`. For a limited link only, the same query also reads today's `write_usage` row, in a sub-select inside `CASE WHEN l.max_clicks IS NOT NULL` (Q127). Measured on the local D1: 2 rows read for a link without a limit, also with 16 KB of targeting JSON, 3 rows for a limited link, and 1 row for a slug that is not a link. No join on another table, no count query, no second query.

`src/app.ts` passes three more things to the lookup: the rest of the path, whether the slug segment ended with `~`, and the method. The steps, in the order of spec section 8:

1. **Lookup.** As today. A first segment that ends with `~` is looked up without the `~` when the rest passes the slug rules (a slug cannot end with `~`, so no link is hidden by this). The `~` belongs to the slug segment: `/slug~` and `/slug~/rest` (Q106).
2. **Not found.** The not-found behavior of the domain, as spec section 8 says (Q125), for:
   - no link, a deleted link, `expires_at <= now` (the time is `Date.now()` in the Worker), or `counted_clicks >= max_clicks`;
   - a limited link on a day when clicks are stopped (Q127, lead's choice: a limited link fails closed). Clicks are stopped when the click limit of the day or the write budget is reached, or when the budget has no room for a click. The Worker decides it from the `write_usage` values of the lookup with `clickLimits()` of `src/budget.ts`, the same numbers that the click insert uses. The link works again at 00:00 UTC. A link without a limit is not affected;
   - a limited link and a `HEAD` request or a bot user agent (`isBotClick()` of `src/clicks/bot.ts`, run before the response for a limited link only). Neither is counted, so neither may read the destination (Q100).
   - The 404 page does not suggest a link that is expired or at its limit (the two conditions are added to the suggestion read, measured: no more rows read).
3. **Password** (`password_hash` is set). The request has a valid grant for this link in its cookie: go on. Else `GET` and `HEAD` get the password form with status `401`. No click is recorded for a form. See "Link password" below.
4. **Destination.** `pickTarget()` of `shared/targeting.ts`:
   - The first rule that matches the country and the device gives the destination. The country is `request.cf.country`, as the click reads it. The device is parsed from the user agent with `parseUserAgent()` of `shared/user-agent.ts`, only when a rule names a device. A request without a country matches no country rule.
   - When no rule matches and the link has a split, the bucket of the visitor picks a variant. See "A/B split" below.
   - Else the link's own destination.
5. **Final URL.** `buildDestination()` gets one more input, the rest of the path (Q107):
   - With `path_passthrough` off, a rest is ignored, as today.
   - With `path_passthrough` on and a rest that is not empty, the rest is checked first. It is decoded one time, for the check only. The answer is the not-found behavior when: the rest has `%2f` or `%5c` in any case, the decoding fails, the decoded text has a `.` or `..` segment, a backslash, an empty segment other than the last one, or still has `%2e`, `%2f`, or `%5c`.
   - A rest that passes is added to the end of the destination's path as it was sent (still encoded): destination `https://github.com/coywolf` and `/gh/clck/issues` give `https://github.com/coywolf/clck/issues`. The destination's query stays. The code sets `url.pathname`, so the rest can never change the host, and the code checks that the origin did not change.
   - A final URL of more than 8,192 characters gets the not-found behavior.
   - Then the query mode and the link's UTM values, as today. They apply to the destination of a rule or a variant too.
6. **A page or the redirect.**
   - `safety_status = 'flagged'`: the warning page (Q116). See "Safe Browsing".
   - `SAFE_BROWSING_API_KEY` is set, and `safety_status = 'pending'` for more than 24 hours: the "not checked yet" page (Q116).
   - `preview` is on, or the slug segment ended with `~`: the preview page. See "Preview page" below.
   - Else the redirect with `status_code`, and `Cache-Control: private, max-age=90` for 301 and 308, as today. No `Referrer-Policy` header on a redirect.
7. **Click.** In `ctx.waitUntil()`, as today, for a `GET` that got the redirect or one of the three pages. The click target gets two more values: `variant` (`r:<id>`, `s:<id>`, or null) and `limited` (the link has `max_clicks`). The response never waits for it.

The click write (`src/clicks/record.ts`), one batch as today:

- The click insert, with `variant`.
- For a limited link, when the click is not a bot click: `UPDATE links SET counted_clicks = counted_clicks + 1 WHERE domain_id = ? AND id = ? AND max_clicks IS NOT NULL AND counted_clicks < max_clicks AND deleted_at IS NULL AND <the stop test of the click insert>`. The stop test is the same `NOT EXISTS (… write_usage …)` condition that the click insert has, with the same numbers. So the counter never writes on a day when clicks are stopped, and on such a day the link does not redirect (step 2). Measured: 1 row written, 0 for a link without a limit, and 0 when clicks are stopped.
- A click with a variant or on a limited link counts as 2 toward `MAX_CLICKS_PER_DAY` (Q110): the sampled statement of the same batch adds `2 × CLICK_USAGE_SAMPLE` to `click_rows`. Such a click can cost 13 rows over its life (11 as today, 1 for the counter, 1 for the variant row of the rollup), and 2 clicks pay for 22. So the counter's rows are in `click_rows`, and the write budget holds for them.
- A request with a valid admin session records no click and counts nothing, as today.

How exact the click limit is (Q100, lead's choice): the link stops at the first lookup that sees `counted_clicks >= max_clicks`. Requests that are answered between a redirect and the commit of its counter write still get the redirect. So requests at the same moment can pass a small limit: a limit of 1 that gets 20 requests in the same 50 ms can redirect all 20. A limit is exact when clicks come one after the other. `AGENTS.md` forbids a write before the redirect, so the plan does not make it exact. The form says "Small limits are approximate: requests at the same moment can pass the limit." `docs/setup.md` says the same and that a click limit does not keep a destination secret. When the counter write fails for another reason, the redirect has already been sent and the click is not counted.

What a `HEAD`, a bot, and a `POST` get:

| Request | Link with a password, no grant | Limited link | Other link |
|---|---|---|---|
| `GET` | The form, `401` | Redirect or page. Click recorded and counted. | Redirect or page. Click recorded. |
| `HEAD` | The headers of the form, `401` | Not found | Redirect or page headers. No click (Q50). |
| `POST` | The password check (below) | `405` | `405`, as today |
| A bot (`GET`) | The form | Not found | Redirect or page. A bot click is stored and not counted. |

#### Link password

- **Hash** (Q102, lead's choice). The rules of the account password: `hashPassword()` and `verifyPassword()` of `src/auth/password.ts`. PBKDF2-SHA256 at 100,000 iterations over an HMAC of the password with a key from `ENCRYPTION_KEY`. No lower number of iterations. At least 12 characters, at most 256. The API takes `password` on create and on change, and `null` removes it. No response has the password or the hash.
  - A request that makes a main link and channel links hashes the password one time and stores the same value on each link.
  - `POST /links/bulk` refuses `password` (`400`, `password_in_bulk`): 100 hashes are about 700 ms of CPU.
- **CPU** (lead's choice). A check is about 7 ms of CPU on a laptop, and more on Cloudflare. The Free plan gives a request 10 ms, and Cloudflare can end a request that passes it (error 1102). Link passwords work on both plans. With the Free plan values, the link form shows a note next to the password field: "On the Workers Free plan, Cloudflare can refuse some password checks because of CPU time. A visitor then sees an error and can try again." `docs/setup.md` recommends the Paid plan for password links. No task waits for a number from a deploy.
- **The form** (`GET`). A server-made page: the heading "This link needs a password", one `<input type="password" name="password">` with a label, and a button. `<form method="post">` has no `action`, so the browser sends it to the URL of the page, and the Worker never writes the request path into the page. The page does not show the link's title, the destination, or whether other links exist. Headers: `FORM_CSP` (`default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`), `Cache-Control: no-store`, `X-Robots-Tag: noindex`, and the common headers of `src/http/security-headers.ts`. No script, nothing from another host.
- **The check** (`POST`), in this order. Each step that fails ends the request:
  1. The body is `application/x-www-form-urlencoded` and at most 2 KB. Else `415` or `413`.
  2. Same origin (Q105): `Origin` must be there and equal to the origin of the request URL, and `Sec-Fetch-Site`, when the browser sends it, must be `same-origin`. Else `403`. A form on another site cannot send a guess from a visitor's browser.
  3. The lookup (the same query). No link, a deleted, expired, or used-up link: the not-found behavior. A link without a password: `405`.
  4. **The reservation** (Q103), one batch of three statements:
     - `apiBudgetGate()` of Phase 3 for 3 rows. At the full `D1_WRITE_BUDGET`, the batch fails, and the answer is `429` with `Retry-After` (the seconds to 00:00 UTC). Nothing was written and no password was checked.
     - The reservation: it adds 1 to `password_pending` and returns `password_fails`. It changes no row when the link is locked, or when `password_fails` plus the reservations of the last 60 seconds is 5 or more. A reservation older than 60 seconds does not count: `password_pending` starts again at 0 when `password_pending_at` is more than 60 seconds old.
     - `addApiRows()` for 3 rows: the reservation, the usage row, and the result.
     - No row from the reservation: `429` with `Retry-After` (the end of the lock, or 60 seconds) and the text "Too many tries. Try again later." The password is not checked.
  5. `verifyPassword()`.
  6. **Wrong:** one statement adds 1 to `password_fails`. The fifth wrong password in a row sets `password_locked_until` to 15 minutes from now. The answer is the form again, with status `401` and "This password is not correct."
  7. **Correct:** when the reservation returned `password_fails = 0`, nothing more is written. Else one statement sets `password_fails` to 0. The answer sets the cookie and is a `200` page with `Cache-Control: no-store`: "Password correct", a link "Continue", and `<meta http-equiv="refresh" content="0; url=…">` to the same place. It is not a redirect: Chrome and Safari check `form-action` on redirects after a form is sent, and the next hop goes to another host. The `GET` that follows has the cookie, gets the redirect, and records the click.
  - The "Continue" URL is built from parts, never copied from the request: `/`, the slug with `encodeURIComponent()`, `~` when the request had it, then `/` and the rest of the path when there is one, then the query string. It always starts with one `/` and a slug character, so a request path such as `//evil.example/x` can never become a link to another host. It is escaped for HTML.
  - What the accounting gives:
    - At most 5 checks for one link can start in 60 seconds, and fewer after wrong passwords. So guessing in parallel is bounded, and so is the CPU time that one link's form can use.
    - Only a finished wrong check counts toward the lock. A check that Cloudflare ends after the reservation (CPU limit, error 1102) leaves one reservation, which stops counting after 60 seconds. It is never a wrong password.
    - Measured: 2 rows written for a reservation with its usage row, 1 for a wrong result, 0 for a refused reservation, 0 for a correct password after no wrong one.
    - No IP address is read.
- **The cookie** (Q104). One cookie for a short domain: `__Host-clck_links`, with `Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400`. Its value is a list of at most 20 grants, `<link id>.<expiry>.<mac>` each. A new grant goes first, expired grants are dropped, and the oldest goes when there are more than 20.
  - The MAC is HMAC-SHA-256 over the domain ID, the link ID, the expiry, and the last 16 characters of the stored hash, with a key derived from `SESSION_SECRET` for this use only (HKDF, as `sessionKey()`). The check compares the MAC with `timingSafeEqual()` of `src/auth/crypto.ts`.
  - No row is stored for a visitor, and the check on a `GET` is one HMAC in memory (0.01 ms measured), no query. Only the grant of the requested link is checked. A cookie of more than 4 KB is ignored.
  - A new password, a removed password, and a new `SESSION_SECRET` end every grant of the link.
  - The expiry is 24 hours after the check, rounded up to a full hour, so every visitor of one hour gets the same grant. A grant is not an ID.
  - A grant of one link does nothing for another link or another domain.
- An editor can clear a lock in the admin ("Unlock now"). The lock state is shown on the link form.
- Nothing of an attempt is stored or logged other than the counters and the two times.

#### Preview page

- A server-made page with status `200`: the heading "This short link goes to", the host of the final URL in bold, the final URL as text (escaped, wrapped, never a second link), and one link "Continue" with the final URL as `href`. The final URL is the one the redirect would send, with the path, the query, and the UTM values (Q106).
- Headers: `PAGE_CSP` (no script, inline styles only), `Cache-Control: no-store`, `X-Robots-Tag: noindex`, and the common headers. The page sets no cookie and loads nothing from another host. The "Continue" link goes straight to the destination, with no second request to CLCK. So nothing counts or follows the visitor after the page.
- The click is recorded when the page is shown, because the app does not see the next step.
- The page has the `Referrer-Policy` of every server-made page (`strict-origin-when-cross-origin`). So the destination gets the short domain as the referrer, not the page that held the short link. The click row has the full referrer of the request, as always.
- The warning page and the "not checked yet" page of "Safe Browsing" are this page with another heading and text.

#### A/B split

- The bucket is a number from 0 to 9,999. The variants take ranges of it by their weights.
- With `UNIQUE_VISITORS=on` (Q109, lead's choice): the bucket is the first 4 bytes of HMAC-SHA-256 over the UTC day number, the IP address, the user agent, and the link ID, with a key derived from `ENCRYPTION_KEY` for this use only. The address comes from `readVisitor()` and is used for this one HMAC in memory (0.01 ms measured). Nothing of it is stored. (Changed in the review fixes, S6: today's salt is in the input too, read by the one lookup, and a random bucket is used while the day has no salt yet.)
  - A visitor keeps a variant for one UTC day, while the address and the browser stay the same.
  - The click row gets the ID of the variant. That ID comes from the address, so it is a small piece of the same kind of value as the uniques hash: one of at most four values. The day number in the input means that the variant of one day says nothing about the variant of another day, so stored variants cannot be used to join clicks of different days. (Review fix S6: this alone was not the rule of spec section 9 for the uniques hash. That rule rests on the daily salt, which is deleted. Without it, `ENCRYPTION_KEY` never changes, so anyone with the key could compute the variant of any address for any day, forever. The salt is now in the input.)
- With `UNIQUE_VISITORS=off`, for a bot, and for a request without an address: no address is read. The bucket is random for each request, for a bot too (changed by the lead in Task 5: a bot no longer always gets the first variant).
- No cookie is set and nothing else about a visitor is stored.

### Root (step 6)

`root_mode = 'bio'`: the bio page of the domain when the domain has a published page. Else the 404 page (never `redirect_root`, which would loop). See "Link-in-bio page" below. The admin can select `bio` only for a domain with a published page.

### REST API (step 4)

| Method | Path | Scope | Notes |
|---|---|---|---|
| POST | `/links`, `/links/bulk` | `links:write` | Changed. New fields: `expires_at` (ISO time or `null`), `max_clicks`, `password` (write only, refused in `/links/bulk` with `400`, `password_in_bulk`), `preview`, `path_passthrough`, `targeting`. `status_code` took 307 and 308 before. With a Safe Browsing key, the destinations are checked first (see "Safe Browsing"). |
| GET | `/links` | `links:read` | Changed. New filters: `health` (`ok`, `failing`, `broken`, `unknown`, `unchecked`), `safety` (`flagged`, `pending`), `state` (`active`, `expired`, `limit_reached`). |
| GET, PATCH | `/links/{id}` | as before | Changed. A link has the new fields, `has_password`, `counted_clicks`, `active` with `inactive_reason`, `health` (`status`, `code`, `hops`, `reason`, `checked_at`), and `safety` (`status`, `threat`, `checked_at`). A `PATCH` of `max_clicks` from `null` to a number starts the count at 0. |
| GET | `/links/{id}/stats` | `stats:read` | Changed. Adds `variants` (clicks for each rule and variant) and `fathom` (see "Fathom"). |
| GET | `/stats` | `stats:read` | Changed. Adds `fathom` (`visits`, `conversions`, `through`). |
| GET | `/openapi.json` | None | Adds all of this |

- A `targeting` value that breaks a rule of `shared/targeting.ts` gets `400` (`invalid_targeting`) with the place of the problem.
- A change of the destination of a group (Phase 3) does not change the destinations of rules and variants. They belong to one link.
- The webhook body of a link gets `expires_at`, `max_clicks`, `has_password`, `preview`, `path_passthrough`, and `targeting`. Never the password, the hash, or the lock.

### YOURLS-compatible API (step 5)

No new action and no new field. `shorturl` runs the Safe Browsing check like every create of one link. `expand`, `url-stats`, and `stats` return a link that is expired, at its limit, or flagged as before: YOURLS has no such state.

### Admin API (step 3c)

All paths start with `/admin/api`. "Member", "Editor", and "Owner" are the roles of Phase 2. A user who is not a member of the domain gets `404`.

| Method | Path | Who | Use |
|---|---|---|---|
| POST, PATCH | `/domains/:domainId/links`, `/domains/:domainId/links/:id` | Editor | Changed: the new fields |
| POST | `/domains/:domainId/links/:id/unlock` | Editor | Clears a password lock |
| POST | `/domains/:domainId/links/:id/check` | Editor | "Check on the next run" (Q113): sets `health_checked_at` and `safety_checked_at` to NULL, so the link is first in the next checks run. It sends no request to another host. `409` (`health_off`) when `LINK_HEALTH` is `off` and no Safe Browsing key is set. |
| GET | `/domains/:domainId/links` | Member | Changed: the filters `health`, `safety`, `state`. The answer has `broken` and `flagged`: the counts for the filter buttons (two index reads). |
| GET | `/me` (or where the admin reads `cron_status`) | Member | Changed: `linkHealth` (on or off), `safeBrowsing` and `fathom` (a key is set or not, never the key), and `freePlanValues`, for the notes of the link form |
| GET | `/domains/:domainId/links/:id/stats` | Member | Changed: `variants` and `fathom` |
| GET | `/domains/:domainId/stats` | Member | Changed: `fathom` |
| PATCH | `/domains/:domainId` | Owner | Changed: `rootMode` can be `bio`. `fathomSiteId` (only `^[A-Za-z0-9]{1,32}$`) and `fathomEvent` (at most 100 characters). A new site ID deletes the domain's `fathom_daily` rows and its `fathom_state` in the same batch, after the `auth_events` row (Q121). |
| GET | `/fathom/sites` | Owner | The sites that the token can read, from the Fathom API. `409` (`no_token`) without `FATHOM_API_TOKEN`. |
| GET | `/fathom/sites/:siteId/events` | Owner | The event names of a site, from the Fathom API |
| GET | `/domains/:domainId/bio` | Member | The bio page and its items |
| PUT | `/domains/:domainId/bio` | Editor (Q124) | Saves the page and all items in one batch. A short-link item must be a link of this domain that is not deleted. Checks the write budget (201 rows are counted in `api_rows`). |
| DELETE | `/domains/:domainId/bio` | Editor | Deletes the page. `409` while the root mode of the domain is `bio`. |
| GET | `/checks/status` | Owner | `checks_status`, for the warning on the Links screen (in the answer of `/me` or next to `cron_status`, where the Phase 2 warning is read) |

- The `Origin` check of Phase 1 covers every route that changes data. Every response has `Cache-Control: no-store`.
- No route of the admin API sends a request to a link destination. The only requests that a user's request can start are to Google (Safe Browsing, before a save) and to Fathom (the site and event lists, owner only), both with the fixed headers of `src/outbound/fetch.ts`.

### Admin screens

| Path | Screen | Who |
|---|---|---|
| `/admin/links/new`, `/admin/links/:id` | Changed (`Create.dc.html`): the "Redirect rules" card, the stored check results | Editor |
| `/admin/links` | Changed (`Main.dc.html`): filters, row notes, the Fathom card | Member |
| `/admin/links/:id/stats` | Changed (`LinkDetail.dc.html`): Fathom cards and funnel, conversions, variants, health | Member |
| `/admin/domains` | Changed (`Domains.dc.html`): "Fathom site", "Link-in-bio page" | Owner |
| `/admin/bio` | New. No mockup. Cards in the style of `Domains.dc.html`. | Member reads, editor changes |

### The checks run

A second Cron Trigger, `47 6 * * *` (Q99), 30 minutes after the main run. `scheduled` compares `controller.cron` with the two expressions exactly: `17 6 * * *` starts the main run, `47 6 * * *` starts the checks run, and any other text starts nothing. The checks run has its own limits from Cloudflare: 10 ms of CPU, 50 requests to other hosts, and 50 D1 calls on the Free plan.

Why a second run: the main run already uses most of its CPU time on the Free plan. Phase 3 measured 1.7 ms on a laptop with 4 webhook sends and lowered the sends of a run from 40 to 4 for that reason (commit `859d455`). Health checks, hashes for Safe Browsing, and Fathom answers add CPU time and requests. In their own invocation, they cannot make the rollup fail, and webhooks keep their share (this closes R38).

Cloudflare can end the run at any moment (the CPU limit). So the run saves its work in small steps, and the cheap steps with a fixed size come first:

1. One D1 call: `checks_status` gets the start time. The same batch reads the last `checks_status`, the links for the health step, the links for the safety step, the domains with a Fathom site and their `fathom_state`, today's `write_usage`, and the hostnames of the install.
2. **Fathom, yesterday** (only with `FATHOM_API_TOKEN`): yesterday's numbers for every domain, one D1 call for each domain.
3. **Safety** (only with `SAFE_BROWSING_API_KEY`): one request, then one D1 call with its results.
4. **Health** (only with `LINK_HEALTH=on`, Q128): the links are checked in chunks of 10, and each chunk is written with one D1 call before the next chunk starts. A run that is ended loses at most one chunk.
5. **Fathom, older days**: with the calls that are left. Then the delete of `fathom_daily` rows older than 25 months (Q129).
6. One D1 call: `checks_status` with the end time, one code for each step, the share that the run used, and the numbers of the run (links checked, links that became broken, links flagged, Fathom days read). Only times, numbers, and fixed codes.

- Each step has its own `try` and its own fixed code, as in the main run. The run uses the `Job` class of the main run, so every call adds its rows to `write_usage.cron_rows`, and each step asks `rowsLeft()` first. A step whose rows do not fit gets the code `budget` and waits for the next day.
- **A run that was ended.** When the last `checks_status` has a start and no end, the run before this one died. This run then uses half of the health share and half of the safety share of that run (at least 4 requests and 30 hashes). After a run that ended, the shares go up by a quarter of the full share, up to the full share. `checks_status` keeps the two numbers. The admin warns the owner about a run with no end.
- The shares of a run, with the Free plan values (`D1_WRITE_BUDGET` is not `0`):

  | | Share | D1 calls |
  |---|---|---|
  | Start and end | — | 2 |
  | Fathom: calls | 20 (10 domains with a conversion event, each day) | 10 for yesterday, up to 5 for older days and the delete |
  | Safety: hashes, requests | 150, 1 | 1 |
  | Health: requests (first requests and hops) | 20 | 2 to 3 |
  | In all | 41 of 50 requests | at most 21 of 50 |

  - The health share starts at 20, not at the 40 of the spec, because the CPU cost of a `fetch()` call in the run was not measured. Task 15 measures the run with the lead's Node.js script and raises the share to 40 when the run stays under 3 ms on a laptop. Each number is one constant in `src/budget.ts`.
- With the Paid plan values (`D1_WRITE_BUDGET=0`, the test that Phase 3 uses for the webhook rounds), the run has no fixed count for health and safety (finding of the review: a fixed cap leaves a large install weeks behind). It is bounded by time:
  - No new chunk of health checks and no new Safe Browsing request starts more than 10 minutes after the start of the run. A scheduled Worker has 15 minutes, and a chunk takes at most 30 seconds.
  - The link lists are read 1,000 links at a time, and read again while time is left.
  - The run makes at most 900 D1 calls. Chunks have 25 links.
  - Fathom keeps a cap of 200 calls in a run, because Fathom allows 600 calls an hour for the whole account.
- A `fetch()` that fails because the invocation has no requests left ends its step with the code `limit`. The later steps still write their status.
- Codes: `ok`, `off` (the secret of the step is not set, or `LINK_HEALTH` is `off`), `budget`, `calls`, `late` (work was left), `limit`, `auth` (the service refused the key or the token), `rate` (the service answered `429`), `error`, `d1_error`.
- The admin shows a warning to the owner, next to the Phase 2 warning, when: `checks_status` was never written and the app has a step that is on (the second Cron Trigger may be missing), the last run has no end, the last run is older than 36 hours, or a step has `auth`, `error`, or `d1_error`.
- Nothing is logged.

### Link health

**The switch** (Q128, lead's choice). A new var `LINK_HEALTH`, `on` by default, because the spec has the daily health check. With `off`, the app sends no request to a link destination at all: the health step does nothing, and "Check on the next run" is not offered. `src/config.ts` reads it. Any value other than `off` is `on`.

**No request to a destination inside a user's request** (lead's choice). The health check runs only in the checks run. No route of the admin or the API starts one:

- "Check on the next run" (the button on the link form and in link analytics) sets `health_checked_at` to NULL, so the link is first in the next checks run. It sends nothing. A new link is first in the next run anyway.
- So no address of a user or an API client can reach a destination, also not an origin server in the Worker's own zone, and a user cannot make the Worker send a request at a time of their choice. A test reads the source files and fails when a file outside `src/cron/` imports `src/health/check.ts`.
- The link form shows the stored result of the last check ("200 OK · no redirect chain"), not a live one.

What is checked (Q112):

- A link that is not deleted and not expired. The order is: never checked or queued first, then links with the status `failing`, then the oldest `health_checked_at`.
- Only the link's own destination, without the link's UTM values, so the check does not count as a campaign visit in the destination's own reports. Destinations of rules and variants are not health-checked (Safe Browsing does check them).
- Links of one run with the same destination are checked one time.

The daily reads. The health list and the safety list are two statements in the first batch of the run, each for the whole install (`domain_id IN (SELECT id FROM domains)`), with no index. Each reads every link and sorts (measured: 10,403 rows read for one list at 5,200 links, so 20,806 for both).

- One statement for both lists was tried, with two `ROW_NUMBER()` windows. It read 36,405 rows, so it is not used.
- An index on `health_checked_at` and one on the safety columns would make the reads short, and would add two written rows to every new link and to every check.
- So the checks run reads about 4 rows for each link of the install each day: 21,000 at 5,200 links, 400,000 at 100,000 links (8% of the 5 million of the Free plan). With the Paid plan values, each further page of 1,000 links is one more read of every link. `docs/setup.md` "Plan limits" has these numbers.

The URL rules (`shared/check-url.ts`), checked for the destination and again for every hop:

- `http:` or `https:`. No user name or password. Only the default port (80 or 443): a Worker can open other ports, and a check must not be a port scan.
- The host rules of `shared/public-host.ts`, the same as for a webhook: a DNS name with a dot, no IP address in any form, no dot at the end, no empty label, no local or internal name.
- Not a hostname of this install. A check of the app's own short link would record a click.
- A destination or a hop that breaks a rule is not requested. The link gets the status `unknown` with a reason (`not_public`, `port`, `own_host`, `scheme`).

The request (Q111):

- `GET`, with `redirect: "manual"`. Headers: `User-Agent: CLCK-LinkCheck/1`, `Accept: text/html,application/xhtml+xml;q=0.9,*/*;q=0.5`, and `X-Real-IP` with the Workers address. No cookie, no `Authorization`, no `Referer`. A `Set-Cookie` of an answer is never sent on.
- The body of the answer is not read: it is cancelled. Only the status and, for a `3xx`, the `Location` header are read. The `Location` is used for the next hop and is never stored.
- Time limit 5 seconds for each request (`AbortSignal.timeout(5000)`). At most 5 hops for a link, and at most 15 seconds for a link in all. Up to 5 links are checked at the same time.
- Each hop is one of the requests of the run. A link is started only while requests are left, and a link that runs out of requests in the middle keeps its old status and is checked first on the next day.
- Cloudflare adds `CF-Worker` with the name of the Worker's zone to every request (Phase 3, "Not verified"). `docs/setup.md` says that a destination can see that name.

The result (`classify()` in `shared/health.ts`):

| Answer | Counts as |
|---|---|
| `2xx` | `ok` |
| `404`, `410`, `5xx` | A failed check |
| No answer: DNS, connection, TLS (`network`), or the time limit (`timeout`) | A failed check, with the reason |
| More than 5 hops, or a `3xx` without a usable `Location` (`redirects`) | A failed check, with the reason |
| `401`, `403`, `405`, `406`, `429`, `451`, and every other status | `unknown`: many sites refuse requests that are not from a browser, and that is not a broken page |
| A hop that breaks the URL rules | `unknown`, with the reason |

- One failed check sets `failing` and `health_fails = 1`. The link is checked again on the next run. A second failed check in a row sets `broken`. `ok` and `unknown` set `health_fails` to 0. So one bad minute of a site does not show a link as broken.
- Stored: `health_status`, `health_code` (the last status), `health_hops`, `health_reason`, `health_fails`, `health_checked_at`. Rows written: 1 for a link, 2 when the link is or becomes `broken` (the partial index, measured).
- **A result never lands on a changed destination.** Each result is one `UPDATE … WHERE domain_id = ? AND id = ? AND destination = ?`, with the destination that was checked. A link whose destination changed during the check keeps its cleared columns (a destination change clears the health columns and sets `health_checked_at` to NULL). Measured: 0 rows written then.
- "Broken destinations" in the admin and `health=broken` in the REST API list the links with `health_status = 'broken'`. The count reads only the broken links (measured: 3 rows for 3 broken links at 5,000 links, 5,001 without the index).
- With the Free plan values and the first share of 20 requests, a run checks 10 to 20 links. So 1,300 links take 2 to 4 months for one round, and half of that with a share of 40. A link is `broken` two runs after it breaks only when it is at the front of the order. `docs/setup.md` says this, and says that the Paid plan values check as many links as fit in 10 minutes (about 1,000 or more).

### Safe Browsing

Only with `SAFE_BROWSING_API_KEY`. Without it, no request is made, every `safety_status` stays as it is, and no link gets a page because of this section.

The API (Q114): Safe Browsing v5, `GET https://safebrowsing.googleapis.com/v5/hashes:search?hashPrefixes=…`, with the key in the header `X-Goog-Api-Key`. The key is never in a URL.

- What is sent: the API key, and for each URL the first 4 bytes of the SHA-256 hashes of its host and path expressions (at most 30 for a URL). The URL itself is not sent, and no IP address of a person is sent. The request has the fixed headers of `src/outbound/fetch.ts`.
- What Google can learn from it: one of the expressions of a URL is the host alone. Google can hash the names of known hosts and compare the first 4 bytes. So Google can infer the host of most destinations. It cannot read the path or the query from a prefix. `docs/setup.md` says this plainly.
- `shared/safe-browsing.ts` makes the canonical form of a URL and its expressions by Google's rules ("URLs and Hashing"), with Google's test vectors as tests. The app has no Public Suffix List, so for a host with many labels it also hashes a public suffix such as `co.uk/`. That sends a few more prefixes and misses nothing.
- The answer is protobuf. `shared/safe-browsing.ts` has a small reader for the three message types of the answer (full hashes, their details, the cache time). No protobuf package.
- A URL is flagged when a full hash of the answer is equal to one of its own full hashes, with a threat type that the code knows, and without the attributes `CANARY` or `FRAME_ONLY`. An unknown threat type or attribute is ignored, as the API reference asks.
- Time limit 2 seconds in a request of a user, 5 seconds in the checks run. The key is never logged, returned, or put in an error.

What is checked: the link's destination and the destination of each rule and each variant in `targeting`. A link is flagged when one of them is flagged.

`safety_status` of a link:

| Value | Meaning |
|---|---|
| NULL | Never checked: made without a key, or imported |
| `pending` | Made or changed while a key was set, and not checked yet. `safety_checked_at` is the time when the link got this status. |
| `ok` | No match at `safety_checked_at` |
| `flagged` | A match. `safety_threat` has the name of the threat type. |

When it runs (Q115):

- **Before a create of one link** (admin, `POST /links` with or without channels, YOURLS `shorturl`) **and before a change of a destination or of the targeting**: one request for all destinations of the link.
  - A match: the write does not happen. The answer is `422` (`unsafe_destination`) with the field and the threat type. The admin shows: "This destination may be unsafe (suspected malware). Advisory provided by Google.", with Google's links. No role can override it.
  - No match: the link is written with `safety_status = 'ok'` and the time.
  - The check fails (time limit, an error of the service, a wrong key): the create is not blocked, so a problem at Google does not stop EmDash from publishing. The link is written with `safety_status = 'pending'`, and the checks run checks it.
- **`POST /links/bulk`**: with the Paid plan values (`D1_WRITE_BUDGET=0`), the destinations are checked in the request, with up to 4 requests of 1,000 prefixes, and one match refuses the whole request, as bulk create is all or nothing. With the Free plan values, the links are written as `pending`: 100 links can need 3,000 hashes, which is too much CPU time for one request there (0.22 ms for one URL in the worst case, measured on a laptop).
- **Imports** are not checked in the request. Their links keep NULL.
- **The checks run** (Q116): links with `pending` first, then NULL, then the oldest `safety_checked_at`. So imported links and old links are checked over time, and a destination that turns bad later is found.
  - The step is sized by hashes, not by links: 150 hashes in a run with the Free plan values (about 1.3 ms of CPU on a laptop). A link with one destination needs 4 to 10 hashes in most cases and 30 at most. Links are taken in order while their hashes fit. One request holds up to 1,000 prefixes.
  - A result is one `UPDATE … WHERE domain_id = ? AND id = ? AND destination = ? AND targeting IS ?`, with the values that were checked. A link that changed during the check is not touched.
  - A match sets `flagged` and `safety_threat`. No match sets `ok`. A flagged link that is checked again with no match goes back to `ok`.
- A bio item with a URL is checked when the page is saved, in the same way as a create.
- "Check on the next run" puts a link at the front of the safety list too (`safety_checked_at = NULL`, and the status stays).

What a visitor gets (Q116, lead's choice: the secure options). The lookup reads the three safety columns with the link row, so this costs no query:

- **A flagged link** does not redirect. It gets the warning page: the preview page with the heading "This link may be unsafe", the text "Google Safe Browsing lists the destination as suspected <threat>.", the line "Advisory provided by Google" with Google's link, Google's link to learn more about the threat, the destination as text, and a link "Continue anyway". Status `200`, `PAGE_CSP`, `no-store`, `noindex`. The click is recorded when the page is shown.
- **A link that is `pending` for more than 24 hours** gets the "not checked yet" page: the preview page with the text "This link was not checked yet." and "Continue". So a link that was made while Google did not answer, and that the checks run did not reach, does not redirect straight to a destination that nobody checked. When the key is removed, this rule is off.
- **A link with NULL** redirects as before. That covers every link from before the key was set, and the links of a YOURLS import, which were live before. They are still checked in the run, and a match gives them the warning page.
- The admin shows a red warning to every member of the domain for a flagged link, a "Flagged" filter, the count of `pending` links older than 24 hours, and both counts in the checks status.
- A false match stops the direct redirect of a working link until Google clears it and the link is checked again. The warning page still lets a visitor go on. `docs/setup.md` says this (R60).

Wording, by Google's rules for this API: the admin never says that a destination is safe. It says "Safe Browsing: no match" (the mockup says "clean"). A warning says "may be unsafe" and has the line "Advisory provided by Google". `docs/setup.md` says that the check can miss a bad page and can flag a good one.

Terms (Q117, lead's choice): Google's page says "The Safe Browsing API is for non-commercial use only", and names Web Risk for commercial use. An install that a business runs likely breaks this rule. `docs/setup.md` says, next to the key: the check is for non-commercial installs only, and a business install should not set the key. Google's Web Risk API has a `hashes.search` method with the same prefix scheme. It is a paid Google Cloud product, and the plan does not build it. For `clck.io`, this is the owner's decision.

### Fathom

Only with `FATHOM_API_TOKEN`, and only for a domain with `fathom_site_id`.

The client (`src/fathom/client.ts`): base `https://api.usefathom.com/v1`, `Authorization: Bearer <token>`, `Accept: application/json`, time limit 10 seconds, `GET` only, and only these paths: `/sites`, `/sites/{id}/events`, and `/aggregations`. No request has click data, a slug, an IP address, or a value of a visitor. It has the site ID, the event name, the dates, and the grouping fields.

- A site ID is accepted only when it matches `^[A-Za-z0-9]{1,32}$`, when it is saved and again before each call. It goes into a path with `encodeURIComponent()` and into a query with `URLSearchParams`. An event name is at most 100 characters and goes into the query the same way.

The pull, in the checks run (Q119):

1. `fathom_state` of a domain is `{ "day": <newest day read>, "from": <oldest day read>, "code", "at" }`. Every day from `from` to `day` is stored.
2. **Yesterday first, for every domain.** For each domain with a site, the one with the oldest `day` first: one call for the days after `day` up to yesterday (UTC). On a normal day that is one day. A new domain reads yesterday only.
   - Visits: `entity=pageview`, `entity_id=<site>`, `aggregates=visits`, `date_grouping=day`, `field_grouping=utm_campaign,utm_source`, `date_from=<first day> 00:00:00`, `date_to=<last day> 23:59:59`, `timezone=UTC`, `sort_by=timestamp:desc`, `limit=1000`.
   - Conversions, when the domain has `fathom_event`: `entity=event`, `site_id=<site>`, `entity_name=<event>`, `aggregates=conversions`, and the same grouping, dates, order, and limit.
   - So a domain needs 1 or 2 calls each day, and 20 calls serve 10 domains with an event, or 20 without one. With more domains, the ones with the oldest `day` go first, and the next run reads two days for the others in one call.
3. **Older days after that**, with the calls that are left: for the domain with the newest `from` first, one call (or two) for the days before `from`, back to 31 days ago, with the same parameters. So the days of one month need a few calls, not one for each day.
4. **A cut answer.** An answer with 1,000 rows may be cut. The newest days come first, so the oldest day of a cut answer is not complete. That day is not stored. The stored range ends at the day after it, and the next run asks for the rest. When a cut answer has one day only, that day is stored with the code `capped`.
5. The Worker joins the visits and the conversions by day, campaign, and source (0.1 ms for 1,000 rows, measured) and sends them to D1 as one JSON parameter. One statement writes the days of a domain. A day that is read again replaces its rows.
6. `fathom_state` gets the two days and a code: `ok`, `capped`, `event_error` (the visits were stored, the event call failed), `auth` (`401` or `403`), `site` (`404`), `rate` (`429`: the step stops for this run), or `error`.

What is stored. A visitor can open the destination with any `utm_campaign` and `utm_source` in the address, so the rows of Fathom are text that anyone can make:

- Only campaigns that a link of the domain has in `utm_campaign` (an `IN` sub-select on `links`).
- Only sources that a link of the domain has in `utm_source`, and the empty source. Every other source of a campaign and day goes into one row with the source `(other)`.
- Campaign and source are made lowercase and cut to 100 characters before the match.
- So a day has at most (campaigns of links) × (sources of links + 2) rows, whatever a visitor sends.
- The write batch starts with a gate statement that counts the rows that the insert will write, with the same sub-selects, and fails the batch when they are more than `rowsLeft()` of the run. So the budget test uses the real number of rows, in the same transaction as the write. The domain then gets the code `budget` and waits for the next day.
- Measured: 1,000 rows from the API for 5 days, 5 campaigns and 1 source that links use, 5,000 links: 15 rows written and 11,402 read, and the same read for the count.
- `fathom_daily` rows older than 25 months (761 days) are deleted by the checks run, within the budget (Q129, lead's choice).

- Fathom counts each API request as one pageview of the account. Two calls a day for a domain are about 60 a month. `docs/setup.md` says so.
- The token (Q121): `docs/setup.md` tells the owner to make a token with "Read some sites" for the sites of the install, never "Full access" or "Manage". The app has no code path for a write.

The reports:

- **Matching** (Q120). A link with `utm_campaign` matches the `fathom_daily` rows of that campaign. When the link also has `utm_source`, only the rows of that source. A link without a source gets every row of the campaign, the `(other)` row too. A link without `utm_campaign` has no Fathom numbers, and the card says how to get them.
- **Funnel** of a link (`LinkDetail.dc.html`): clicks, Fathom visits, conversions, each with its share of the step before. The three numbers use the same days: the days of the range that are in the stored range of the domain. For the main link of a group, the clicks are those of the group (Phase 3 has that number), because the channel links share the campaign.
- **Channel links card**: a "Conversions" column, by campaign and the source of each channel link.
- **Cards** of link analytics: "Fathom visits" with the share of clicks, and "Conversions" with the event name. **Card** of the links list: "Fathom conversions" for the domain and the range, with the share of clicks.
- The numbers are in the admin API, in `GET /links/{id}/stats` and `GET /stats` (`fathom`), and in the CSV files (`fathom`: day, source, visits, conversions).
- The screen says "updated daily at 06:47 UTC" and the last day read. The mockup says 06:00.
- **"Open in Fathom"**: a link to the Fathom dashboard. It opens in the owner's browser. CLCK sends nothing.
- Fathom numbers and clicks do not have to agree: a visitor can block the Fathom script, a bot click is not a visit, and other links or other sites can use the same campaign. The card says "estimated".

### Link-in-bio page

- One page for a domain (Q122): a title, a short text, and up to 50 items. An item is a label and a short link of the same domain, or a label and a URL. Text only: no image, no theme, no HTML, no Markdown.
- **The public page** (`src/bio/page.ts`), at `/` when the root mode is `bio` and the page is published:
  - One read: the page, its items, and the slugs of the items' links (measured: 31 rows for 20 items, 1 row when there is no page). The join on `links` has `l.domain_id = p.domain_id`, so an item can never show a link of another domain. An item whose link is deleted, expired, at its limit, or flagged is left out.
  - HTML made by the Worker, every value escaped: `<h1>`, one paragraph, and a list of links. A short-link item goes to `/<slug>`, so its click is counted like every click, with the bio page as the referrer. A URL item goes straight to its URL, with `rel="noopener"`.
  - `<title>`, a description, a canonical URL, and `og:title`, `og:description`, `og:url`, `og:type`. No `noindex`: a bio page is a public page (Q123).
  - Headers: `PAGE_CSP` (no script, inline styles only, nothing from another host), the common headers, and `Cache-Control: public, max-age=60`. No cookie. No counter of views: the page writes nothing.
  - `GET` and `HEAD`. Other methods get `405`, as the root does today.
- **The editor** (`/admin/bio`): title, text, the list of items with "Add a short link" (the slug search of the command palette), "Add a URL", "Move up", "Move down", and "Remove", a "Published" switch, and a preview with the same markup. Saving replaces all items in one batch, counted in `api_rows` with the gate of Phase 3 as 201 rows: 2 for each of 50 deleted items, 2 for each of 50 new items, and the page row (measured on the local D1: 151, because it counts a delete as one row).
  - A short-link item is inserted with `INSERT … SELECT … FROM links l WHERE l.domain_id = ? AND l.id = ? AND l.deleted_at IS NULL`, so the domain of the link is checked inside the statement (measured: no row for a link of another domain). A gate statement fails the batch when an item made no row, and the answer is `400` (`unknown_link`).
- The owner selects "Link-in-bio page" as the root in "Domains and API". The option is off, with a note, until the domain has a published page. Unpublishing or deleting a page that is the root is refused with `409` and the text "Change the root of the domain first."

## 4. Phase 4 tasks

Each task ends in one commit. `npm run typecheck`, `npm run lint`, and `npm test` pass before each commit. Tasks run in this order. The owner's web rules apply to every task that makes HTML or CSS (tasks 4, 6, 10, 12, 13, and 14): the task starts with the `modern-web-guidance` skill.

### Task 1: Schema and shared rules

- **Files:** `migrations/0011_link_rules.sql` to `0014_bio.sql`, `shared/domain-tables.ts`, `shared/targeting.ts`, `shared/link-rules.ts`, `shared/build-url.ts`, `shared/public-host.ts`, `shared/webhook-url.ts`, `shared/check-url.ts`, `shared/health.ts`, `shared/bio.ts`, `src/db/types.ts`, `src/db/domains.ts`, `test/worker/helpers/db.ts`, `test/worker/migrations.test.ts`, `test/worker/schema.test.ts`, `test/node/targeting.test.ts`, `test/node/check-url.test.ts`, `test/node/webhook-url.test.ts`, `test/node/bio.test.ts`.
- **Does:**
  - Phase 3 carry-over: the partial index `links_channel` in `0011` (see section 2), its use in `listLinks()` for `channels=only` and `channel=`, the `API_ROWS` numbers for channel-link writes, and read-budget tests for both filters.
  - Reads the merged Phase 3 code and the Phase 3 report, and lists what changed since `4bae5b7`.
  - Adds the schema of section 2.
  - `shared/targeting.ts`: `checkTargeting()` (the limits of section 2) and `pickTarget(targeting, { country, device, bucket })`, which returns the destination and the variant text.
  - `shared/link-rules.ts`: the checks for `expires_at`, `max_clicks`, and a link password (`passwordProblem()` moves to `shared/` so the admin form uses it too).
  - `shared/build-url.ts`: the path join of section 3.
  - `shared/public-host.ts` gets the host rules out of `shared/webhook-url.ts`. The webhook tests stay as they are and must pass.
  - `shared/check-url.ts`, `shared/health.ts`, `shared/bio.ts`: the rules of section 3.
  - Domain removal deletes the rows of the new tables.
- **Tests:** The migration test with rows of every earlier table. Section 17: no column with `ip` in its name. Every new domain table has `domain_id`. `bio_items` refuses an item with a link and a URL, and one with neither. The two partial indexes are used by the count queries (`EXPLAIN QUERY PLAN`). `pickTarget`: first rule wins, country and device must both match, no country matches no country rule, the split by bucket at the edges (0, 4,999, 5,000, 9,999), weights that do not sum to 100. `checkTargeting`: each limit, a repeated ID, a destination that is not a URL. Path join: the cases of section 3. `check-url`: every case of the webhook URL tests, plus `http`, ports, and the install's hosts. The rest of a path: each case of the table in Task 3. `classify`: every row of the table in "Link health".
- **Docs:** None.

### Task 2: Link rules on the server

- **Files:** `shared/schemas.ts`, `src/links/service.ts`, `src/links/create-many.ts`, `src/db/links.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `src/routes/admin-api/manage.ts`, `src/webhooks/events.ts`, `src/auth/events.ts`, `test/worker/link-rules.test.ts`, `test/worker/api-v1.test.ts`, `test/worker/links-service.test.ts`, `test/worker/bulk.test.ts`, `test/worker/webhooks.test.ts`, `test/worker/roles.test.ts`.
- **Does:** The new fields on create, change, and bulk, in the admin API and the REST API: `expires_at`, `max_clicks`, `password`, `preview`, `path_passthrough`, `targeting`. The link in a response (`has_password`, `counted_clicks`, `active`, `inactive_reason`). The filter `state`. `counted_clicks` goes to 0 inside the `UPDATE` when `max_clicks` was NULL. A password is hashed with `hashPassword()`, one time for a request with channel links, and the same value is stored on each link. `POST /links/bulk` refuses `password`. A new password also clears the lock. The audit rows `link_password_set` and `link_password_removed`. The webhook fields. The row count of bulk create does not change (no new index row for a new link, measured).
- **Tests:** Each field: valid, not valid, `null` removes it. A password under 12 characters is refused. A request with 4 channels calls `hashPassword()` one time (a spy), and the five links accept the password. A bulk item with `password` gets `400` (`password_in_bulk`) and nothing is written. No response, webhook body, or audit row has the password or the hash (a test reads every row and body for a known password and for the text `pbkdf2`). A viewer gets `403`. A token of another domain gets `403` (section 17). An expiry in the past is refused. `max_clicks` set again after `null` starts at 0, and a change from 100 to 200 keeps the count. A bulk request with rules on 100 links fits the counted rows.
- **Docs:** `docs/setup.md`: a new section "Link rules" (expiry, click limit, password, preview, path passthrough), with what each one does and its limits.

### Task 3: Redirect: expiry, click limit, and path passthrough

- **Files:** `src/app.ts`, `src/routes/redirect.ts`, `src/links/resolve.ts`, `src/routes/not-found.ts`, `src/db/domains.ts`, `src/clicks/record.ts`, `src/db/clicks.ts`, `src/db/links.ts`, `src/db/write-usage.ts`, `src/budget.ts`, `test/node/resolve.test.ts`, `test/worker/redirect.test.ts`, `test/worker/clicks.test.ts`, `test/worker/budget.test.ts`, `test/worker/routing.test.ts`.
- **Does:** Steps 1, 2, 5, and 7 of the redirect path in section 3, without the password, the pages, and targeting. The lookup with the new columns and with today's usage for a limited link. `resolve()`. The counter statement with the stop test of the click insert, in the click batch. The click weight. A limited link fails closed, and gives the not-found behavior to `HEAD` and to a bot. The 404 suggestions without links that no longer redirect.
- **Tests:**
  - Section 17: "the redirect response does not wait for the click write" and "the response needs one query" run again with a link that has an expiry, a limit, path passthrough, and 16 KB of targeting. 301 and 308 have `Cache-Control: private, max-age=90`.
  - An expired link, and a link at its limit, get the 404 page, or the `302` to the root on a domain with `redirect_root`. A link that expires in one minute still redirects (fixed clock).
  - A limit of 3: three clicks one after the other redirect, the fourth does not. A click with an admin session redirects and does not count. With a failed counter write (a wrapped database), the redirect works.
  - A limited link: a `HEAD` and a `GET` with a bot user agent get the not-found behavior and count nothing. The same requests on a link without a limit get the redirect.
  - Fail closed (Q127): with `click_rows` at the click limit of the day, with the used rows at the budget minus the reserve, and with a budget that has no room for a click, a limited link gets the not-found behavior and its counter statement writes no row. A link without a limit redirects in each case. With `D1_WRITE_BUDGET=0` and `MAX_CLICKS_PER_DAY=0`, a limited link redirects. On the next UTC day (fixed clock), the limited link redirects again.
  - A crowd: 200 requests to a limited link with a limit of 1,000,000 on a day with 10 rows of budget left write at most those rows, and `write_usage` has them (the sum of `meta.rows_written` is not more than the counted rows plus one sample).
  - The lookup is one query: 2 rows read for a link without a limit and 3 for a limited link.
  - Path passthrough, each case with its result. The destination is `https://github.com/coywolf` and the link is `/gh`:

    | Request path | Result |
    |---|---|
    | `/gh` and `/gh/` | `https://github.com/coywolf` |
    | `/gh/clck/issues` | `https://github.com/coywolf/clck/issues` |
    | `/gh/clck/` | `https://github.com/coywolf/clck/` |
    | `/gh/a%20b` | `https://github.com/coywolf/a%20b` |
    | `/gh/clck?x=1`, query mode `pass` | `https://github.com/coywolf/clck?x=1` |
    | `/gh//evil.example/x` | Not found (an empty segment) |
    | `/gh/a//b` | Not found |
    | `/gh/a%2fb`, `/gh/a%2Fb` | Not found |
    | `/gh/a%5cb` | Not found |
    | `/gh/%252e%252e/x` | Not found (`%2e` after one decoding) |
    | `/gh/a%252fb` | Not found (`%2f` after one decoding) |
    | `/gh/%zz` | Not found (the decoding fails) |
    | `/gh/./x`, `/gh/../x`, `/gh/%2e%2e/x` | The URL parser of the runtime removes dot segments before the Worker sees the path, so these are requests for `/gh/x` or `/x`. `resolve()` is also tested directly with a rest of `../x`, `./x`, and `a/../b`: not found. |
    | `/gh/a\b` | The URL parser turns `\` into `/`: `https://github.com/coywolf/a/b`. `resolve()` with a rest that has a backslash: not found. |
    | The same paths with path passthrough off | `https://github.com/coywolf` |
    | A rest that makes a final URL of 8,193 characters | Not found |

  - The weight: a click on a limited link adds `2 × 16` to `click_rows` when it is sampled (fixed source).
- **Docs:** `docs/setup.md` "Link rules": a burst can pass a small limit, a limited link stops for the rest of the day when clicks are stopped, and bots and `HEAD` requests do not get its destination. "Plan limits": a click on a link with a limit or with targeting counts as two, and the lookup of a limited link reads 3 rows.

### Task 4: Redirect: password form and preview page

- **Files:** `src/app.ts`, `src/routes/link-pages.ts`, `src/auth/link-password.ts`, `src/links/resolve.ts`, `src/db/links.ts`, `src/http/security-headers.ts`, `src/http/html.ts`, `src/routes/admin-api/manage.ts`, `test/worker/link-password.test.ts`, `test/worker/redirect.test.ts`, `test/worker/clicks.test.ts`, `test/worker/routing.test.ts`.
- **Does:** Step 3 and the preview part of step 6 of the redirect path. The form, the `POST` check with the reservation, the budget gate, and the lock, the cookie with its grants, the "Password correct" page, the preview page, the `~` suffix, and `unlock` in the admin API.
- **Tests:**
  - The form: `401`, the CSP of section 3, `no-store`, no cookie, no destination and no title in the HTML. The `<form>` has no `action`, and the HTML has no part of the request path or query (requests for `/slug/"><script>`, `/slug?x="><b>`). `HEAD` gets the same headers. No click row.
  - The `POST`: a wrong type `415`, a large body `413`, no `Origin` and another `Origin` `403`, `Sec-Fetch-Site: cross-site` `403`.
  - The accounting, with a fixed clock:
    - A wrong password: `401`, and `password_fails` is 1. The fifth wrong password in a row locks. While locked, a correct password gets `429` and `verifyPassword()` is not called (a spy). After 15 minutes it works.
    - A correct password after no wrong one writes only the reservation and its usage row (the sum of `meta.rows_written` is 2). A correct password after two wrong ones sets `password_fails` to 0.
    - **A check that is killed after the reservation**: the test makes `verifyPassword()` throw an error that the route does not catch (the way a request ends at the CPU limit), 4 times. `password_fails` is still 0, the link is not locked, and `password_pending` is 4. A fifth request gets a check. A sixth in the same minute gets `429` with `Retry-After: 60`. After 61 seconds, a request gets a check again, and a correct password works.
    - Requests in parallel: 20 `POST` requests at the same moment get at most 5 checks (a wrapped database that holds each request after its reservation).
    - At the full `D1_WRITE_BUDGET`, a `POST` gets `429`, writes nothing, and `verifyPassword()` is not called. Each attempt adds 3 to `api_rows`, and the rows that it wrote are not more than 3.
  - The cookie: the name `__Host-clck_links` and its attributes. A `GET` with a grant redirects and records one click. A grant of another link, of another domain, an expired one, and one with a changed byte get the form. A new password ends the old grant. A second link adds a grant and keeps the first. With 21 links, the cookie has 20 grants and the oldest is gone. A cookie of 5 KB is ignored. The MAC is compared with `timingSafeEqual()` (a test reads the source for `===` on the MAC).
  - The answer to a correct password is `200` with `no-store`, the link, and the refresh, not a redirect. The "Continue" URL for the request paths `/slug`, `/slug~`, `/slug/a/b?x=1`, `//evil.example/x` (the slug is `evil.example`), and `/slug//evil.example`: each starts with exactly one `/` followed by the slug, and none is a URL of another host when a browser resolves it (the test resolves it with `new URL(continueUrl, "https://clck.test")` and checks the host).
  - The preview page: `200`, `PAGE_CSP`, the final URL with UTM values in the text and in the one link, escaped (a destination with `"`, `<`, and `&`). `/slug~` shows it for a link without `preview`. `/slug~` of a slug that does not exist gets the 404 behavior. A click is recorded for the page.
  - Password and preview together: the form first, then the preview.
  - No IP address is read in the password path (`test/node/ip-headers.test.ts` stays as it is and passes).
- **Docs:** `docs/setup.md` "Link rules": the password (the lock, at most 5 checks a minute for a link, the 24 hours, what a new `SESSION_SECRET` and a new `ENCRYPTION_KEY` do, and that the Paid plan is recommended for password links because of CPU time). "Limit sign-in requests": the optional Cloudflare rate-limiting rule can also cover `POST` requests to the short domains.

### Task 5: Targeting and the A/B split

- **Files:** `src/routes/redirect.ts`, `src/links/resolve.ts`, `src/clicks/split.ts`, `src/clicks/record.ts`, `src/db/stats.ts`, `src/cron/rollup.ts`, `src/budget.ts`, `shared/importers/sql.ts`, `src/db/reports.ts`, `src/reports/service.ts`, `src/routes/admin-api/reports.ts`, `src/routes/api-v1/stats.ts`, `openapi.ts`, `test/worker/targeting.test.ts`, `test/worker/clicks-privacy.test.ts`, `test/worker/cron.test.ts`, `test/worker/reports.test.ts`, `test/worker/budget.test.ts`, `test/node/ip-headers.test.ts`.
- **Does:** Step 4 of the redirect path. The bucket. `variant` in the click. The rollup writes the `variant` rows of a domain-day (one more statement, only for clicks with a variant, measured: 10 rows written and 1,201 read for 1,000 clicks of which 200 have a variant). The estimate of the rollup uses 10 rows for a click, and the exact count includes the variant rows. `variants` in the link report: past days from `daily_dim_stats`, today from `clicks`, with the name of each rule and variant from the link as it is now, and the ID alone for one that was removed. The CSV file `variants`.
- **Tests:** A rule by country, by device, by both. The split: with a fixed key and 10,000 made-up visitors, the shares are within 2 points of the weights, and one visitor gets the same variant on every request of one UTC day. Over 1,000 visitors, the variant of one day and the variant of the next day agree for about half of them with two equal variants (so the days cannot be joined). With `UNIQUE_VISITORS=off`, `readVisitor()` is not called (a spy) and the source of random numbers picks the variant. A bot gets a random variant, and no address is read for it (changed by the lead in Task 5). The click row has the variant and no other new value. Section 17: a click record has no IP value in any column, with a split link and known IP headers. The rollup rows and the report numbers before and after the rollup are the same. The budget test of the rollup with a day of variant clicks.
- **Docs:** `docs/setup.md`: a new section "Targeting and A/B tests". "Privacy": the A/B bucket.

### Task 6: Admin: link rules

- **Files:** `admin/src/screens/LinkForm.tsx`, `Links.tsx`, `LinkDetail.tsx`, `admin/src/components/targeting-editor.tsx`, `admin/src/links.ts`, `admin/src/reports.ts`, `admin/src/styles/components.css`, `admin/test/link-form.test.tsx`, `links.test.tsx`, `link-detail.test.tsx`, `targeting-editor.test.tsx`.
- **Does:**
  - The "Redirect rules" card of `Create.dc.html`: status code (301, 302, 307, 308, each with a short text), query string, "Expires" (Never, On a date, After N clicks), and the check boxes "Password", "Preview page (~)", and "Path passthrough". A link from the API with a date and a click limit shows both fields.
  - The password: a field with a "Show" button for a new password. For a link that has one: "A password is set", "Change", "Remove", the lock state, and "Unlock now". With the Free plan values, the note on CPU time of section 3.
  - Under "After N clicks": "Small limits are approximate: requests at the same moment can pass the limit. Bots and link previews do not get the destination of a link with a click limit. When the click limit of the day or the write budget is reached, this link stops until 00:00 UTC."
  - "Add targeting rule (country, device, A/B split)": rules with a country field (codes, with names from `Intl.DisplayNames`), device check boxes, and a destination. The split with weights that show their share. "Move up", "Move down", "Remove". Errors from `checkTargeting()` at the field.
  - The links list: the notes of the mockup rows ("expires Jan 31", "Password protected", "Path passthrough", "Expired", "Click limit reached", "A/B test"). `counted_clicks` of a limited link ("37 of 100 clicks").
  - Link analytics: a "Rules and variants" card with the clicks of each.
- **Tests:** Each control saves its field. The date is sent as UTC. The error summary names a bad rule. Keyboard use of the rule list. A viewer sees the values and no controls.
- **Docs:** `README.md`: the feature list.

### Task 7: Requests to other hosts, and the checks run

- **Files:** `src/outbound/fetch.ts`, `src/index.ts`, `src/config.ts`, `src/cron/index.ts`, `src/cron/checks.ts`, `src/cron/status.ts`, `src/budget.ts`, `src/db/stats.ts`, `scripts/check-config.mjs`, `scripts/cf.mjs`, `scripts/lib/wrangler-config.mjs`, `src/routes/admin-api/manage.ts` or `auth.ts` (where `cron_status` is read), `wrangler.jsonc`, `test/worker/checks-run.test.ts`, `test/worker/outbound-privacy.test.ts`, `test/worker/helpers/fake-services.ts`, `test/worker/cron.test.ts`, `test/node/config.test.ts`.
- **Does:** The one `fetch` function of the layout rules. The var `LINK_HEALTH`. The second Cron Trigger and the exact match of the two expressions. The checks run with its status, its budget checks, the halved share after a run with no end, the time limit of the Paid plan values, and steps that do nothing yet (`off`). The shares in `src/budget.ts`. The warnings of the admin. The comment in `src/budget.ts` on R38 is replaced. `npm run deploy` stops when `wrangler.jsonc` has only one of the two cron expressions, as it does for the compatibility flag since `893246a`.
- **Tests:** The source test for `fetch(`. A request of `src/outbound/fetch.ts` has only the fixed headers, with a starting request that has `CF-Connecting-IP`, `X-Forwarded-For`, a cookie, and `Authorization` (none of them is sent). `redirect` is `manual`. The time limit ends a request. `scheduled` with each cron expression starts the right run, and an unknown expression, an empty one, and one with other spaces start nothing and write nothing. The checks run writes its start and its end, counts its rows in `cron_rows`, and stops a step at the write budget. A `checks_status` with a start and no end halves the shares of the next run, and a run that ends raises them again. With the Paid plan values and a clock that jumps 10 minutes, no new chunk starts. The admin answer has the warning when `checks_status` is missing, has no end, or is 36 hours old. `LINK_HEALTH`: `off`, `OFF`, and ` off ` are off, and every other value is on. The main run still passes its Phase 3 tests, including the number of D1 calls.
- **Docs:** `wrangler.jsonc` comment. `docs/setup.md`: the var `LINK_HEALTH` in the table of step 4, with the command `npm run cf -- vars set LINK_HEALTH off`. "The daily job" gets the checks run, and the local command `curl "http://localhost:8787/__scheduled?cron=47+6+*+*+*"`. `AGENTS.md`: the rules for requests to other hosts.

### Task 8: Link health

- **Files:** `src/health/check.ts`, `src/health/service.ts`, `src/cron/health.ts`, `src/cron/checks.ts`, `src/db/links.ts`, `src/links/service.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `src/routes/admin-api/manage.ts`, `test/worker/health.test.ts`, `test/worker/checks-run.test.ts`, `test/worker/api-v1.test.ts`, `test/worker/roles.test.ts`.
- **Does:** "Link health" of section 3: the check of one destination, the health step with its chunks, "Check on the next run", the `health` filter in both APIs, and the `broken` count.
- **Tests:** With a replaced `fetch`: `200`. A chain of 2 hops and its count. 6 hops. A `Location` to an IP address, to `localhost`, to a port, to the install's own host, and to `ftp:` (none is requested). A relative `Location`. `404` two times in a row gives `failing`, then `broken`. `404` then `200` gives `ok`. `403` gives `unknown`. A timeout. The request has no cookie and no UTM value, and a `Set-Cookie` of a hop is not sent on. The body is not read. The step stops at its requests (20) and leaves the link in the middle unchanged. Each chunk of 10 links is written before the next starts: a `fetch` that throws in the third chunk leaves the results of the first two in the database. Two links with one destination make one request. The order: never checked, then failing, then oldest. A destination change clears the health columns. A destination that changes while its check runs (a wrapped `fetch` that changes the row) gets no result: the `UPDATE` writes 0 rows. A deleted and an expired link are not checked. With `LINK_HEALTH=off`, the step makes no request and has the code `off`, and the route answers `409`. "Check on the next run" writes one row and makes no request (the replaced `fetch` fails the test when it is called). The source test: no file outside `src/cron/` imports `src/health/check.ts`. Nothing of an answer but the status, the hops, and the code is stored (a test reads the row for a known `Location` and body). The route needs the editor role. The count of the run's rows is at least the rows written.
- **Docs:** `docs/setup.md`: a new section "Link health" (what is sent, that no request leaves from a user's request, how to turn it off, the statuses, how long a round takes, the name in `CF-Worker`). `docs/setup.md` "Plan limits": the rows and requests of the checks run, and its daily reads (about 4 rows for each link of the install).

### Task 9: Safe Browsing

- **Files:** `shared/safe-browsing.ts`, `src/safety/safe-browsing.ts`, `src/safety/service.ts`, `src/cron/safety.ts`, `src/cron/checks.ts`, `src/routes/redirect.ts`, `src/links/resolve.ts`, `src/routes/link-pages.ts`, `src/links/service.ts`, `src/links/create-many.ts`, `src/routes/yourls.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `src/routes/admin-api/manage.ts`, `src/db/links.ts`, `shared/importers/yourls/plugins.ts`, `test/node/safe-browsing.test.ts`, `test/worker/safety.test.ts`, `test/worker/checks-run.test.ts`, `test/worker/yourls.test.ts`, `test/worker/bulk.test.ts`.
- **Does:** "Safe Browsing" of section 3, with the warning page and the "not checked yet" page of the redirect. First it reads the `.proto` file of the v5 API and writes the field numbers into the reader, with the source in a comment.
- **Tests:** Google's canonical-form and expression vectors. The hashes of a known URL. The reader with made-up answers: no match, a match, an unknown threat type, the attribute `CANARY`, a cut-off answer (no match and the code `error`, never a crash). With a replaced `fetch`: the key is in `X-Goog-Api-Key` and not in the URL, the URL has only hash prefixes, and a test reads the request URL and headers for the destination host, the path, and known IP headers (none is there). A match refuses a create, a destination change, and a targeting change with `422`, also when only the destination of a rule or a variant matches. A failed check and a time limit make the link with `pending`. Without the key, no request is made and a new link has NULL. Bulk create checks in the request with the Paid plan values and writes `pending` with the Free plan values. The import makes no request and writes NULL. The safety step: `pending` first, then NULL, then the oldest. It stops at its hashes (a link whose hashes do not fit waits). It flags a link, also by the destination of a variant, and clears a flag. A link whose destination or targeting changed during the check gets no result. The redirect: a flagged link gets the warning page with Google's line and no `Location` header. A `pending` link of 23 hours redirects, and one of 25 hours gets the "not checked yet" page. The same link redirects when the key is not set. An imported link with NULL redirects. Both pages record a click. The key is in no response and no stored row.
- **Docs:** `docs/setup.md`: a new section "Safe Browsing" (how to get a key, what is sent, that Google can infer the host of most destinations from the prefixes, that the check is for non-commercial installs only and a business install should not set the key, what a visitor sees for a flagged link and for a link that is not checked after 24 hours, the wording). `package.json`: the text of `SAFE_BROWSING_API_KEY`.

### Task 10: Admin: health and Safe Browsing

- **Files:** `admin/src/components/destination-check.tsx`, `admin/src/screens/LinkForm.tsx`, `Links.tsx`, `LinkDetail.tsx`, `admin/src/links.ts`, `admin/src/styles/components.css`, `admin/test/link-form.test.tsx`, `links.test.tsx`, `link-detail.test.tsx`.
- **Does:** The badges under the destination field of `Create.dc.html` ("200 OK · no redirect chain", "Safe Browsing: no match") with the stored results of the link and their time, and the button "Check on the next run" for a link that exists. A new link shows "Checked in the next checks run (06:47 UTC)". Nothing is asked for when the field loses focus. The filter buttons "3 broken destinations" and "1 flagged" of `Main.dc.html`. The row note "Destination returns 404". The red warning for flagged links with Google's line and links. The health and safety lines and "Check on the next run" in link analytics. The count of links that are not checked after 24 hours. The warning for a checks run that is late or failed (owner).
- **Tests:** The badges for each status, with text and not color alone. The button sends one request and shows "Queued for the next run". With `LINK_HEALTH` off, the health badge and the button are not shown. The `422` of a create shows the warning at the destination field. The filter buttons set the filter and show the count. `aria-live` for the result of a check.
- **Docs:** None.

### Task 11: Fathom: the pull

- **Files:** `src/fathom/client.ts`, `src/fathom/pull.ts`, `src/cron/fathom.ts`, `src/cron/checks.ts`, `src/db/fathom.ts`, `src/db/domains.ts`, `src/routes/admin-api/fathom.ts`, `src/routes/admin-api/manage.ts`, `src/routes/admin-api/app.ts`, `src/auth/events.ts`, `shared/schemas.ts`, `test/worker/fathom.test.ts`, `test/worker/checks-run.test.ts`, `test/worker/roles.test.ts`.
- **Does:** "Fathom" of section 3 up to the reports: the client, the Fathom step, the site and event lists for the owner, and the domain settings `fathomSiteId` and `fathomEvent`.
- **Tests:** With a replaced `fetch`: the two requests of a domain, with their exact parameters. A site ID with `/`, `?`, `#`, `..`, a space, or 33 characters is refused at the save, and a stored one that is not valid is never sent. Only `GET`, only the three paths (a test calls every function of the client and reads the requests). No request has a slug, a click value, or an IP header. Rows of a campaign that no link uses are not stored. A source that no link uses goes into the `(other)` row of its campaign and day. An answer with 1,000 made-up sources for one campaign writes at most 3 rows for a day. A value of 300 characters is cut to 100 and matches no link. Uppercase values are stored in lowercase and grouped. A day that is read again replaces its rows. The gate: with 10 rows of budget left and an answer that makes 15 rows, nothing is written and the code is `budget`. `401` sets `auth` and stores nothing. `429` stops the step. A cut answer over 5 days stores the 4 newest and moves `from`, and a cut answer of one day sets `capped`. A failed event call keeps the visits. The order: yesterday for every domain before any older day (12 domains, 20 calls), the oldest `day` first, 31 days back at most, never today. A domain that missed a day gets both days in one call. Rows older than 761 days are deleted. Without the token: no request, the code `off`. A new site ID deletes the old rows, after the audit row. A viewer and an editor get `403` on the Fathom routes. The token is in no response.
- **Docs:** `docs/setup.md`: a new section "Fathom" (the token and its permission, the site of a domain, the conversion event, what is asked for, that each call counts as a pageview). `package.json`: the text of `FATHOM_API_TOKEN`.

### Task 12: Fathom: the reports

- **Files:** `src/db/reports.ts`, `src/reports/service.ts`, `src/routes/admin-api/reports.ts`, `src/routes/api-v1/stats.ts`, `openapi.ts`, `admin/src/components/funnel.tsx`, `admin/src/screens/LinkDetail.tsx`, `Links.tsx`, `Domains.tsx`, `admin/src/reports.ts`, `test/worker/reports.test.ts`, `test/worker/api-v1.test.ts`, `admin/test/link-detail.test.tsx`, `links.test.tsx`, `domains-account.test.tsx`.
- **Does:** The `fathom` part of the link report and of the domain totals, and the CSV file. The funnel card, the two cards, the "Conversions" column, the "Fathom conversions" card, "Open in Fathom", and the "Fathom site" setting of `Domains.dc.html` with the site list and the event list.
- **Tests:** Matching by campaign, and by campaign and source. The main link of a group uses the clicks of the group. The three numbers use the same days. A link without a campaign has no numbers. A domain without a site has no card. Rows of domain A are not in a report of domain B. The CSV file with the formula guard of Phase 2. The funnel has its numbers as text, not only as bars. Without the token, the setting shows the command `npm run cf -- secrets set FATHOM_API_TOKEN`.
- **Docs:** `docs/setup.md` "Fathom": the reports and why the numbers differ from clicks. "Connect EmDash": `fathom` in the stats.

### Task 13: Link-in-bio page on the server

- **Files:** `src/bio/page.ts`, `src/bio/service.ts`, `src/db/bio.ts`, `src/routes/root.ts`, `src/routes/admin-api/bio.ts`, `src/routes/admin-api/manage.ts`, `src/routes/admin-api/app.ts`, `src/http/security-headers.ts`, `src/http/html.ts`, `src/auth/events.ts`, `shared/schemas.ts`, `test/worker/bio.test.ts`, `test/worker/routing.test.ts`, `test/worker/roles.test.ts`.
- **Does:** "Link-in-bio page" of section 3: the public page, the root mode, and the bio routes of the admin API.
- **Tests:** Section 17: the root follows the root setting, for `redirect`, `bio`, and `not_found`. A domain with `bio` and no published page gets the 404 page, also with `redirect_root`. The HTML escapes a title, a text, a label, and a URL with `<`, `"`, and `&`. The CSP, `max-age=60`, no cookie, no `noindex`. An item of a deleted, an expired, and a used-up link is not shown. The page of domain A is not at domain B. A `PUT` with the ID of a link of domain B is refused with `400` and writes nothing. A `bio_items` row that names a link of domain B (written by the test) is not on the public page. A `PUT` with 51 items is refused. A save of 50 items adds 201 to `api_rows` and writes fewer rows. A URL item that is not `http` or `https` is refused. With a Safe Browsing key, a flagged URL item is refused. A save at the full write budget gets `429`. A viewer gets `403`. `bio` as the root is refused without a published page. Unpublish and delete are refused while the page is the root. The page makes no write (a wrapped database).
- **Docs:** `docs/setup.md`: "Set the root of each domain" gets the bio page, and the sentence "arrives in a later version" goes.

### Task 14: Admin: link-in-bio page

- **Files:** `admin/src/screens/Bio.tsx`, `Domains.tsx`, `admin/src/app.tsx`, `admin/src/components/sidebar.tsx`, `admin/src/styles/components.css`, `admin/test/bio.test.tsx`, `domains-account.test.tsx`, `sidebar.test.tsx`.
- **Does:** The editor of section 3, the "Link-in-bio page" item in the sidebar, and the root option of `Domains.dc.html`.
- **Tests:** Add, move, and remove an item with the keyboard, with the focus on the moved item after a move. The preview has the markup of the public page. The error summary. A viewer sees the page and no controls. The root option is off with its note until a page is published.
- **Docs:** `README.md`: the feature list.

### Task 15: Final check and docs

- **Files:** `docs/setup.md`, `README.md`, `AGENTS.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`, `docs/spec.md` (approved changes only), small fixes.
- **Does:**
  - Manual check in `npm run dev` with two domains (`localhost` and `two.localhost`): every link rule, the password form and the preview page in a browser, a rule by device, a split, the bio page as the root, the link form with its badges, and both runs by hand (`/__scheduled` with each cron expression). The health, Safe Browsing, and Fathom requests use the replaced `fetch` of the tests, because the dev server must not call other hosts with made-up keys.
  - The password form in Chrome, Safari, and Firefox: the answer to a correct password goes on to the destination in each (Q105).
  - Keyboard-only pass, contrast check (4.5:1), and phone-width check of every new screen and of the three public pages.
  - The lead measures the JavaScript of the checks run and of the redirect of a link with every rule, with the Node.js script of Phase 3. Targets on a laptop: under 3 ms for a checks run with the Free plan values, and under 0.2 ms for the redirect code of a link with 16 KB of targeting. When the checks run is under the target with 40 health requests, the health share goes from 20 to 40. No number from a deploy is needed for any task.
  - Reads `npm run deploy` step by step for an install that has Phase 3 in production: the four migrations apply before the deploy, the deploy sets both Cron Triggers, and a link that the Phase 3 Worker makes in those seconds has NULL or 0 in every new column.
  - Writes the owner checks of "Not verified" into `docs/setup.md`, with exact commands, and lists them in the report as not done. The report has an item for the owner: Google's non-commercial rule and the key of `clck.io` (Q117).
  - Writes the Phase 4 report: what was built, what was not, test results, and the open questions for Phase 5.
- **Docs:** All four files, so that they match the built app.

### Section 17 tests and where they are added

| Test in spec section 17 | Phase 4 | Task |
|---|---|---|
| No migration makes a column with `ip` in its name | The Phase 1 test reads the four new migrations | 1 |
| A click record has no IP value in any column | Runs again with a split link. New: no request to a destination, to Google, or to Fathom has an IP value. | 5, 7, 8, 9, 11 |
| Reserved paths are refused as slugs, in any case | No change. New: `/login~` and `/admin~` are not looked up as links. | 4 |
| A token for one domain gets `403` on another domain | Adds the new fields and filters | 2, 8 |
| `/login` on a non-primary domain redirects to the primary domain | Adds `/admin/bio` | 14 |
| Root redirect uses the configured status and URL | Adds the root mode `bio` | 13 |
| The redirect response does not wait for the click write | Runs again with every link rule, with the counter write, and for the three pages | 3, 4, 5, 9 |
| Re-posting the same `external_key` returns the same link | Runs again with rule fields in the second request (nothing changes) | 2 |
| 301 and 308 responses have `Cache-Control: private, max-age=90` | Runs again for a link with a password (with the cookie), with targeting, and with path passthrough | 3, 4, 5 |

## 5. Packages

Versions are the latest on npm on 2026-12-01. No package sends data to a third party at run time.

### Added

None.

### Not added, and why

| Package | Version | License | Reason |
|---|---|---|---|
| `@bufbuild/protobuf` | 2.17.0 | Apache-2.0 AND BSD-3-Clause | The Safe Browsing answer has three small message types. A reader of about 60 lines does it, with tests. |
| `protobufjs` | 8.8.1 | BSD-3-Clause | The same. It also builds code at run time, which the CSP rules of the project avoid. |
| `tldts`, `psl` | 7.6.4, 1.15.0 | MIT | A Public Suffix List is about 100 KB in the Worker. Without it, the Safe Browsing check sends a few more hash prefixes and misses nothing. |
| A Fathom client | — | — | Three `GET` calls. |
| A drag-and-drop package | — | — | The bio items and the targeting rules move with "Move up" and "Move down" buttons, which work with a keyboard. |
| A date picker | — | — | `<input type="datetime-local">`. |
| A country list package | — | — | `Intl.DisplayNames` in the browser gives the names. |

### Checked, no change

`wrangler` 4.170.0, `@cloudflare/vitest-plugin` 1.10.2, `hono` 4.13.23, `valibot` 1.5.0, `vitest` 5.1.2, `preact` 11.2.0, `preact-iso` 2.12.2, `typescript` 7.0.2, `@biomejs/biome` 2.6.9, `isbot` 5.2.5 (Unlicense), `otpauth` 9.6.0, `@simplewebauthn/server` 14.1.0, and `uqr` 0.1.3 are the latest versions and the installed ones. `vite` has 8.4.1 on npm, and 8.4.0 is installed: Task 1 updates the lock file.

## 6. Risks and open questions

### Measurements

All on 2026-12-01 and 2026-12-02, on this computer, on a local D1 database (Wrangler 4.170.0, `getPlatformProxy()`), with migrations `0001` to `0014` applied in a scratch folder, 5,000 links on one domain, 200 on a second one, and 1,000 clicks. The numbers are `meta.rows_written` and `meta.rows_read`.

| Statement or batch | Rows written | Rows read |
|---|---|---|
| Each `ALTER TABLE … ADD COLUMN` of `0011` to `0013` (15 statements) | 1 (the schema row) | 70 |
| `CREATE INDEX links_health_broken`, `links_safety_flagged` at 5,200 links | 1 each | 5,201 each |
| The redirect lookup with the new columns, a link without a limit | 0 | 2 (as in Phase 3) |
| The same, a link with 16,114 bytes of targeting JSON | 0 | 2 |
| The same, no link | 0 | 1 |
| The same, a limited link (the sub-select on `write_usage`) | 0 | 3 |
| The lookup with `LEFT JOIN write_usage` for every link (not used) | 0 | 3 for every link |
| The counter of a limited link, with the stop test | 1 | 2 |
| The same when clicks are stopped | 0 | 2 |
| The counter statement for a link without a limit | 0 | 1 |
| A click insert with a variant | 1 | 0 |
| A password reservation and its usage row (one batch), reservations 1 to 5 in one minute | 2 each | 2 |
| The sixth reservation in the same minute | 0 (and the batch is refused) | 2 |
| A reservation 61 seconds later | 1, and 1 for the usage row | 2 |
| A wrong result (the fifth sets the lock) | 1 | 1 |
| A reservation while the link is locked | 0 | 2 |
| A correct password after no wrong one | 0 more | — |
| The reset after a correct password that follows a wrong one | 1 | 1 |
| The 404 suggestions with the two new conditions, 50 slugs | 0 | 50 |
| The links of a health step: 20 of 5,200, no index | 0 | 10,403 |
| The health list and the safety list as two statements | 0 | 20,806 |
| Both lists as one statement with two `ROW_NUMBER()` windows (not used) | 0 | 36,405 |
| A health result: `ok`, `failing`, with `AND destination = ?` | 1 | 1 |
| A health result for a link whose destination changed | 0 | 1 |
| "Check on the next run" | 1 | 1 |
| A health result: `broken` (the partial index) | 2 | 1 |
| 40 health results as one statement over `json_each` (not used) | 40 | 205,081 |
| The count of broken links, 3 broken of 5,000 | 0 | 3 |
| The same count without an index | 0 | 5,001 |
| A flagged link | 2 | 1 |
| A Fathom write: 1,000 rows from the API for 5 days, 5 campaigns and 1 source that links use, 5,000 links | 15 | 11,402 |
| The count of that write, for the gate | 0 | 11,402 |
| The delete of Fathom rows older than 25 months, none | 0 | 5 |
| The funnel of one campaign, 30 days (4 rows a day) | 0 | 120 |
| The Fathom total of a domain, 30 days | 0 | 120 |
| The variant rows of a domain-day: 1,000 clicks, 200 with a variant on 10 links | 10 | 1,201 |
| 20 bio items | 40 | — |
| A bio save: 50 items in place of 50 (counted as 201) | 151 | — |
| A bio item for a link of another domain | 0 | 1 |
| The bio page: the page, 20 items, 10 short links | 0 | 31 |
| The bio page of a domain without one | 0 | 1 |

So for one day on the Free plan:

- The redirect path reads what it did in Phase 3, and one more row for a limited link. A click on a limited link writes 2 rows, not 1, and one more row in the rollup when it has a variant. Such a click counts as two toward the click limit of the day (Q110), and its counter stops with the clicks (Q127).
- The checks run writes at most about 150 rows with the Free plan values: 2 for each health result (40), 2 for each safety result (about 40), the Fathom rows (a few for each campaign, source, and day), and a few status rows. It reads every link four times (the health list and the safety list), and two more times for each domain with a Fathom site (the gate and the write): about 21,000 rows at 5,200 links, plus 11,000 for each Fathom domain of that size.
- A password attempt writes at most 3 rows, counted in `api_rows` behind the budget gate. One link gets at most 5 checks a minute, so at most 21,600 rows a day in theory, and the gate stops them at the full budget.
- A view of the bio page reads about one row for each item and writes nothing. 100,000 views a day of a page with 20 items read about 3 million rows (R65).

**CPU.** Node.js 26.13.1 on this computer, CPU time from `process.cpuUsage()`:

| Step | CPU time |
|---|---|
| `JSON.parse` of 16 KB of targeting and the rule match | 0.007 ms |
| `JSON.parse` of a split with two variants | 0.0003 ms |
| One HMAC-SHA-256: the A/B bucket, or the check of a password cookie | 0.010 ms |
| PBKDF2-SHA256 at 100,000 iterations (one password check) | 7.0 ms |
| The URL rules for one hop of a health check | 0.0004 ms |
| One SHA-256 of a URL expression | 0.010 ms |
| 30 SHA-256 hashes (one URL in the worst case) | 0.22 ms |
| `JSON.parse` of 1,000 Fathom rows and the join | 0.10 ms |
| The HTML of a bio page with 50 items | 0.003 ms |

So the redirect of a link with every rule adds about 0.02 ms, and the bot test of a limited link is one regular expression. A password check is the one slow step (R54). The checks run with the Free plan values is about 1.3 ms for 150 hashes, up to 2 ms for 20 Fathom answers of 1,000 rows each (far less on a normal day), and the cost of 20 `fetch()` calls, which was not measured. Cloudflare's servers can be 2 to 3 times slower (the Phase 3 number). So the health share starts at 20, and the lead measures the whole run in Task 15.

### Facts that were checked

| Topic | Result | Source |
|---|---|---|
| Fathom API | Base `https://api.usefathom.com/v1`. v2 is "Coming soon". `Authorization: Bearer`. Token access: "Full access", "Read all sites", "Read some sites", "Manage some sites". | usefathom.com/api, usefathom.com/api/llms.txt |
| Fathom limits | For the account, over all endpoints: 600 requests an hour and 5 at the same time on the included tier. `429` with `Retry-After`. "Each request counts towards your monthly pageviews." | The same |
| Fathom aggregation | `GET /v1/aggregations`. `entity` is `pageview` or `event`. `entity_id` is the site ID for pageviews. For events: `site_id` and `entity_name`. Aggregates: `visits`, `uniques`, `pageviews`, `avg_duration`, `bounce_rate`, and for events `conversions`, `unique_conversions`, `value`. `field_grouping` has `utm_campaign` and `utm_source`. `date_from` and `date_to` as `2022-04-01 15:31:00` in the reporting time zone. `timezone` is deprecated. `limit` 1 to 1,000, default 500 with a grouping, no pages. The answer is a list of objects with numbers as strings. | The same |
| Fathom events | `GET /v1/sites/{site_id}/events` lists `name`, `currency`, `created_at`. Events are named, the ID is gone. | The same |
| Safe Browsing versions | v5 has `hashes.search` (`GET https://safebrowsing.googleapis.com/v5/hashes:search?key=…&hashPrefixes=…`): prefixes of exactly 4 bytes, base64, at most 1,000. `urls.search`, which sends URLs, is `v5alpha1` only. v4 `threatMatches:find` sends up to 500 URLs as JSON, and its page has no end date. | developers.google.com/safe-browsing/reference, …/reference/rest/v5/hashes/search, …/v4/lookup-api |
| Safe Browsing answer | Protobuf: "All of the response bodies are protocol-buffer formatted payload". `fullHashes[]` with `fullHash` (32 bytes) and `fullHashDetails[]` (`threatType`, `attributes[]`: `CANARY`, `FRAME_ONLY`), and `cacheDuration`. No match is `200` with an empty list. A client must ignore a value that it does not know. | The same |
| Safe Browsing hashing | Canonical form (no fragment, unescape until stable, host in lowercase, path without `./` and `../` and double slashes), then up to 5 host suffixes times up to 6 path prefixes, SHA-256, 4 bytes for a search. Test vectors are on the page. The host list uses the registered domain from the Public Suffix List. | …/reference/URLs.and.Hashing |
| Safe Browsing terms | "The Safe Browsing API is for non-commercial use only." Commercial use: Web Risk. A warning must not say that a page is unsafe without doubt, must use words such as "suspected" or "may be", and must have the line "Advisory provided by Google" with a link. A service that says it protects users must say that the protection is not perfect. | …/v4/usage-limits, …/reference |
| `form-action` and redirects | MDN: whether `form-action` blocks a redirect after a form is sent "is debated", and browsers differ. Reports: Chrome and Safari block it, Firefox does not. | MDN `form-action`, caniuse `form-action_blocks_redirects`, content-security-policy.com |
| CPU of the main run | Phase 3 lowered the webhook sends of a run on the Free plan values from 40 to 4: 9.9 ms on a laptop with 40 sends, 1.7 ms with 4. | `docs/setup.md` "Plan limits", commit `859d455` |
| Workers limits | Free: 10 ms of CPU, 50 requests to other hosts, and 50 D1 calls for each invocation. 5 Cron Triggers for an account. Six connections can wait for headers at the same time. A scheduled Worker has 15 minutes. | `docs/plan-phase-3.md`, "Facts that were checked" (Workers and D1 limits pages, 2026-12-01) |
| `fetch()` options | `redirect: "manual"` returns a `3xx` as it is. `AbortSignal.timeout()` works. The port of a URL is used (`allow_custom_ports`). `global_fetch_strictly_public` is set. | The same, and `wrangler.jsonc` |
| The lookup | One query in `src/routes/redirect.ts`. It names its columns, so new columns must be added to it. A non-`GET` on a slug gets `405` in `src/app.ts`. A slug cannot have `~` (`shared/slug.ts`), so `/slug~` gets the not-found behavior today. A rest after the slug is ignored today. `splitPath()` removes every leading `/` of the path, so `//evil.example/x` has the first segment `evil.example`. | The files at `4bae5b7` |
| A sub-select in `CASE` | `CASE WHEN l.max_clicks IS NOT NULL THEN (SELECT … FROM write_usage …) END` reads the usage row only for a limited link: 2 rows read for other links, 3 for a limited one. | Local D1 |
| The budget gate | `apiBudgetGate()` and `addApiRows()` in `src/db/write-usage.ts` are the gate and the count of Phase 3 for a counted API write. The click insert has its stop test in a `NOT EXISTS` on `write_usage` (`src/db/clicks.ts`). `isBotClick()` is in `src/clicks/bot.ts`. `timingSafeEqual()` is in `src/auth/crypto.ts`. | The files |
| Phase 3 since the first read | `de91ed4` and `4bae5b7` change admin files only. Not committed: `AGENTS.md` (webhook sends in the budget rule), `docs/spec.md` (Phase 3 text, and section 13 no longer has the steps for link health and Fathom in the working copy), `docs/setup.md`, `README.md`, the skill. No Phase 3 report. | `git log`, `git diff` on 2026-12-02 |
| Click write | `src/clicks/record.ts` builds one batch: the click insert and, 1 time in 16, the usage statement. `readVisitor()` in `src/clicks/input.ts` is the only reader of `CF-Connecting-IP`, and it returns null with `UNIQUE_VISITORS=off` and for a bot. | The files |
| Passwords | `hashPassword()`, `verifyPassword()`, and `passwordProblem()` in `src/auth/password.ts`. `reserveAttempt()` in `src/db/users.ts` reserves an attempt in one statement. Keys come from `sessionKey()`, `pepperKey()`, and `visitorKey()` (HKDF with an info text). | The files |
| The daily job | `Job` counts D1 calls and rows, and `rowsLeft()` keeps the room for today's clicks. `ROLLUP_ROWS_PER_CLICK` is 9 and `ROWS_PER_CLICK` is 11. The rollup writes one statement for each breakdown. | `src/cron/job.ts`, `src/budget.ts`, `src/db/stats.ts` |
| Columns that exist | `links`: `path_passthrough`, `password_hash`, `preview`, `expires_at`, `max_clicks`, `health_status`, `health_checked_at`. `domains`: `fathom_site_id`, and `root_mode` with `bio`. `src/routes/root.ts` shows the 404 page for `bio`. The admin API refuses `bio` and offers 301 and 302. | `migrations/0001_init.sql`, the files |
| Packages | The versions and licenses of section 5. | `npm view` |

### Risks

| # | Risk | Plan |
|---|---|---|
| R51 | The redirect does more: ten more columns, the targeting JSON, a cookie check, an HMAC for a split, and for a limited link today's usage row and the bot test. | Still one query, with 2 rows read, and 3 for a limited link (measured). The added code is about 0.02 ms on a laptop. The rules are in one pure function with tests in Node.js. The Phase 2 test "one query" runs with every rule. Task 15 measures it. |
| R52 | A click limit is not a hard limit: requests at the same moment can pass a small one. | Q100, lead's choice. `AGENTS.md` says the redirect never waits for a write. A `HEAD` and a bot never get the destination of a limited link, so a preview service cannot read it for free. The form and `docs/setup.md` say that small limits are approximate and that a limit does not keep a destination secret. |
| R53 | Anyone can lock the password form of a link for 15 minutes with 5 wrong passwords, again and again, and anyone can use up the 5 checks of a minute. The app has no IP address to tell people apart. | Q103. A visitor with a valid grant is not affected. An editor sees the lock and can clear it. `docs/setup.md` gives the optional Cloudflare rate-limiting rule for `POST` on the short domains. |
| R54 | A password check costs about 7 ms of CPU on a laptop and more on Cloudflare, above the 10 ms of the Free plan. Cloudflare can end such a request. | Lead's choice: no lower number of iterations. A check that is ended is never a wrong password and frees its place after 60 seconds (a test simulates it). At most 5 checks a minute for a link. A grant lasts 24 hours. The form shows a note with the Free plan values, and `docs/setup.md` recommends the Paid plan for password links. Not measured on Cloudflare, and no task depends on that. |
| R55 | A new `ENCRYPTION_KEY` makes every link password wrong (the key is part of the hash), and changes the A/B bucket of every visitor. A new `SESSION_SECRET` ends every password cookie. | `docs/setup.md` "Change secrets" names all three, next to the TOTP and webhook notes (R45). |
| R56 | A redirect after the password form is blocked by `form-action` in Chrome and Safari. | Q105. The answer to a correct password is a page with a link and a refresh, never a redirect. Task 15 checks three browsers. |
| R57 | A health check sends a request to a URL that a user typed or that a destination answered with. A public name can point to a private address, or change after the check (R33 of Phase 3). | No request to a destination runs in a user's request: a user can only queue a link. The URL rules run for the destination and for each hop. Only the default ports. `global_fetch_strictly_public` is set. Only a status, a hop count, and a fixed code are stored. `LINK_HEALTH=off` stops every such request (Q128). R33 stays not verified, with the owner's check of Phase 3. |
| R58 | A site that blocks requests without a browser looks broken, and a round of all links takes months on the Free plan (2 to 4 months for 1,300 links at 20 requests a day). | `401`, `403`, `429`, and the other unclear answers are `unknown`, not broken. Two failed checks in a row make a link broken. "Check on the next run" puts a link first. `docs/setup.md` gives the numbers. With the Paid plan values, a run checks for 10 minutes. Task 15 raises the Free share to 40 when the measured run allows it. |
| R59 | A health check is a real request to the destination. The destination sees the Worker's zone in `CF-Worker`, and another shortener counts a click. | The check has no UTM values and a clear user agent. `docs/setup.md` says both. |
| R60 | The Safe Browsing check can miss a bad page (a mistake in the canonical form, a list that is behind) and can flag a good one. A flag stops a create, and a flag of a live link replaces its redirect with a warning page until Google clears it. No role can override it. | Google's test vectors are tests. The admin never says "safe". The warning page has "Continue anyway". Q115 names the option of an owner override. |
| R61 | Google's terms allow non-commercial use only, and Google can infer the host of most destinations from the hash prefixes. | Q117, lead's choice. `docs/setup.md` says both next to the key, and that a business install should not set it. The check is off without the key. An owner item for `clck.io`. |
| R62 | The Fathom API changes (v2 is announced, `timezone` is deprecated). Grouping an event by `utm_campaign`, and the day field of an answer with `date_grouping=day`, are not confirmed. An answer has at most 1,000 rows. | One client file. Every failure is a fixed code in `fathom_state`, and the admin shows it. Without `timezone`, days follow the time zone of the Fathom site, and `docs/setup.md` says so. A cut answer loses no day: its last day is read again. See "Not verified". |
| R63 | Fathom numbers do not match clicks, and two links with one campaign and source share their Fathom numbers. | Q120. The card says "estimated" and names the match. `docs/setup.md` tells the owner to give each link its own campaign or source. |
| R64 | The second Cron Trigger is one of 5 that a Free account has. An install whose account has 5 other triggers cannot deploy. | Q99. `docs/setup.md` "What you need" says that CLCK uses two. `npm run deploy` fails with Cloudflare's message, which names the limit. |
| R65 | The bio page is public and reads about one row for each item on every view. Reads have no budget (R14 of Phase 2). | Q123. One read for each view, at most 51 rows, `max-age=60` for browsers. `docs/setup.md` "Plan limits" has the number. A read counter stays an open item from Phase 2. |
| R66 | A destination of a rule or a variant is not part of a group, is not changed by an EmDash permalink change, and is not health-checked. | The link form says so at the rule. Safe Browsing does check these destinations. |
| R67 | The A/B bucket uses the IP address in memory. Code that reads the address in a new place breaks the privacy rule. | It goes through `readVisitor()`, the one reader. `test/node/ip-headers.test.ts` fails for any other reader. With `UNIQUE_VISITORS=off`, no address is read. Only the variant ID is stored, and the day number in the HMAC keeps the variants of different days apart. |
| R68 | `MAX_CLICKS_PER_DAY` no longer means one for each click: a click on a link with a limit or with targeting counts as two. | Q110. `docs/setup.md` "Plan limits" says it. The default stays 7,500. |
| R69 | The checks run and the main run write `write_usage` and `links` rows on the same day. A checks run that starts while a long main run is still going shares the D1 write lock. | Each run writes in a few short batches. D1 runs one write at a time. The checks run starts 30 minutes later, and a main run takes seconds without webhook rounds. |
| R70 | Fifteen `ALTER TABLE` statements and two index builds run on the production database at the deploy. | No row of `links` or `clicks` is rewritten (measured). Each index reads every link one time. A link that the Phase 3 Worker makes during the deploy has valid defaults. |
| R71 | A browser keeps a `301` for 90 seconds. For that time, a visitor passes a password, an expiry, or a limit that was set a moment ago, without a request. | The same 90 seconds that clicks have since Phase 1. `docs/setup.md` "Link rules" says that a new rule can take 90 seconds, and recommends 302 for a link whose rules change. |
| R72 | The preview page and the bio page show text that a user typed, and the password form reflects the path and query of the request in its `action`. | Every value goes through `escapeHtml()`. The pages have a CSP with no script. Tests use values with `<`, `"`, `'`, and `&`. |
| R73 | A `Location` header or a Fathom answer can hold a token or personal data of another system, and a visitor can make Fathom rows with any text. | Neither is stored or logged. Only fixed codes and numbers are kept. Fathom rows are kept only for campaigns and sources that links use, cut to 100 characters, with one `(other)` row, behind a gate that counts the real rows. |
| R74 | A second request path (`POST` on a slug) reaches the Worker for every domain. A flood of `POST` requests to password links writes rows and uses CPU time. | A link without a password gets `405` after the lookup, as today. Each attempt counts 3 rows in `api_rows` behind the budget gate, and gets `429` at the full budget. One link gets at most 5 checks a minute. A refused reservation writes nothing. |
| R75 | A limited link fails closed: on a day when clicks are stopped, every limited link stops until 00:00 UTC. A crowd that uses up the clicks of the day stops them on purpose. With a `D1_WRITE_BUDGET` that has no room for a click, a limited link never works. | Q127, lead's choice: a limit that cannot count must not let clicks through. Links without a limit are not affected. The form and `docs/setup.md` say it. The admin shows "Clicks are stopped for today" next to the Phase 2 note, with the number of limited links. With the Paid plan values, clicks never stop. |
| R76 | A link that is not checked by Safe Browsing after 24 hours shows a page before its destination. That happens when Google does not answer for a day, when the checks run does not run, or when more links wait than the hashes of a run cover (about 4 to 10 links a day with the 40 hashes of the Free plan values, so a bulk request of 100 links needs 10 to 25 days, and all but the first few of its links show the page after the first day). | The admin shows the count of such links and the checks warning. `pending` links are first in the run. With the Paid plan values, bulk create checks in the request and the run has no fixed share. Imported links are exempt. `docs/setup.md` says that an install on the Free plan that makes many links a day by bulk create should not set the key or should use the Paid plan: on the Free plan, bulk create with a key is only for a handful of links a day. |
| R77 | Cloudflare can end the checks run at the CPU limit. | The run writes each chunk of 10 links before the next, and the fixed steps come first. A run with no end halves the shares of the next run, and the admin warns the owner. The first health share is 20, not 40. |
| R78 | The checks run reads every link of the install about four times a day, with no index, and more with the Paid plan values or with Fathom sites. | Measured: 20,806 rows at 5,200 links. 8% of the daily reads of the Free plan at 100,000 links. `docs/setup.md` "Plan limits" has the numbers. Two indexes would cost two written rows for every new link and every check. Look again when an install has more than 250,000 links. |
| R79 | The cookie `__Host-clck_links` lists the IDs of the links that a visitor unlocked, in the visitor's browser, and the browser sends it with every request to the short domain. | It is `HttpOnly`, host-only, and never stored or logged by the app. At most 20 grants, each for 24 hours. One cookie in place of one for each link keeps requests small. |

### Docs and config that do not match

| Where | Problem | Fix |
|---|---|---|
| `docs/spec.md` section 3 | "One Cron Trigger, daily". Section 13 puts link health and Fathom in the same job as the rollup and the webhooks. On the Free plan, that job has 10 ms of CPU and 50 requests in all. | Q99 |
| `docs/spec.md` section 13 | "Check link health for up to 40 links". A redirect of a destination is one more request, so 40 links can need far more than 40 requests. Nothing says how a status is decided. The working copy of Phase 3's final check no longer has the health and Fathom steps in this section: Task 1 reads the committed text. | Q99, Q111 |
| `docs/spec.md` section 8 | Step 2: "`max_clicks` reached" does not say what is counted, from when, how exact it must be, or what happens when clicks are no longer recorded ("If the click write fails … the redirect still works"). The redirect cannot count without a second query or a write. Nothing says what a flagged destination does to a redirect. | Q100, Q101, Q116, Q127 |
| `docs/spec.md` section 8 | Step 3: "show the password form. Verify. Then continue." Nothing on the method, the lock, the cookie, or requests from another site. Section 9 has a lock for accounts only. | Q102 to Q105 |
| `docs/spec.md` section 8 | Step 4: "the request path ends with `~`". With path passthrough, the rest of the path can end with `~` too. Nothing says what the page shows or when the click counts. | Q106 |
| `docs/spec.md` section 8 | Step 5: "Add `path_passthrough` path parts if on." No rule for where they go. `Main.dc.html` shows `{path}` in a destination. | Q107 |
| `docs/spec.md` sections 6, 8, 16 | Targeting is in the phase list only. No column, no step of the redirect, no field of the API, and nothing in the click record for a variant. | Q108, Q109, Q110 |
| `docs/spec.md` section 9 | "`UNIQUE_VISITORS=off` removes all IP use, also in memory." An A/B split that is stable for a visitor needs something of the visitor. | Q109 |
| `docs/spec.md` section 6 | `links` has no `counted_clicks`, `targeting`, lock columns, health columns other than two, or safety columns. `clicks` has no `variant`. `domains` has no `fathom_event`. `fathom_daily` has no key. `bio_pages` and `bio_items` have no columns. `daily_dim_stats.dim` has no `variant`. | Section 2, Q118, Q122 |
| `docs/spec.md` section 4 | `SAFE_BROWSING_API_KEY`: "Destination checks". No API version, nothing on what is sent, nothing on Google's non-commercial rule. `FATHOM_API_TOKEN`: no permission. No var to turn link health off. | Q114, Q117, Q121, Q128 |
| `docs/spec.md` section 11 | `GET /links` has the filter `health` with no values. The link fields of the rules are "the redirect options". No `targeting`. | Section 3 |
| `docs/spec.md` section 14 | "Fathom funnel: clicks → Fathom visits → conversions, matched by `utm_campaign`." It does not say which clicks, which event is a conversion, or which time zone a day has. | Q118, Q119, Q120 |
| `docs/spec.md` section 12 | The screen table has no bio editor. The rules list does not name the form fields of Phase 4. | Q126 |
| `docs/spec.md` section 7 | `bio`: "show the domain's link-in-bio page". Nothing for a domain without a page. | Section 3: the 404 page |
| `docs/setup.md` | "A link-in-bio page for the root arrives in a later version." No sections for link rules, targeting, link health, Safe Browsing, Fathom, and the bio page. The secrets table has one line each for Fathom and Safe Browsing. "Plan limits" has no checks run and says a click costs up to 11 rows. | Tasks 2 to 5, 7 to 9, 11, 13 |
| `AGENTS.md` | It has no rule for requests to link destinations (only in the checks run, never in a user's request), for the one `fetch` file, for a link password, for the A/B bucket, or for the budget of writes that a visitor can start. "calls to Fathom or other services" covers the IP rule only. | Tasks 3, 4, 5, 7 |
| `wrangler.jsonc` | One Cron Trigger. No `LINK_HEALTH`. The comment lists the Phase 3 steps. | Task 7 |
| `package.json` | `FATHOM_API_TOKEN`: "with read access". `SAFE_BROWSING_API_KEY`: no word on the terms. | Tasks 9, 11 |
| `README.md` | Phase 4 parts are in "Not built yet". | Tasks 6, 14, 15 |
| `.claude/skills/deploy-to-cloudflare/SKILL.md` | Step 8 names the optional keys without the token permission and the non-commercial rule. | Task 15 |
| `src/budget.ts` | The comment at `JOB_WEBHOOK_SENDS` says that Phase 4 must lower the webhook share (R38). | Task 7 |
| `shared/importers/yourls/plugins.ts` | "The Safe Browsing check is part of a later phase." | Task 9 |
| `docs/plan-phase-2.md`, `shared/importers/sql.ts` | "9 rows for each click of yesterday" in the import gate. With variants it is 10. | Task 5 |

### Mockups and the spec

`docs/design/README.md` says the spec wins.

| Mockup | Difference | Phase 4 |
|---|---|---|
| `Create.dc.html` | "Safe Browsing: clean". | "Safe Browsing: no match". Google's rules do not allow a claim that a page is safe. |
| `Create.dc.html` | "Title: [Fetched page title]". | Not built. The app does not read the body of a destination. No phase of the spec lists it. |
| `Create.dc.html` | "200 OK · no redirect chain", shown while a URL is typed. | The stored result of the last checks run, and "Check on the next run". No request to a destination leaves from the form (Q113). With hops: "200 OK · 2 redirects". |
| `Create.dc.html` | "Expires": one choice of "Never", "On a date", "After N clicks". The spec has two columns that can both be set. | The form has the one choice. A link from the API with both shows both fields. |
| `Create.dc.html` | "Add targeting rule (country, device, A/B split)", with no detail. | Rules by country and device, and one split (Q108). |
| `Create.dc.html` | Slug styles "From title" and "Words", and a "Domain" list. | Not built, as in Phase 1 and Phase 3. |
| `Main.dc.html` | "gh" with the destination `github.com/[org]/{path}`. | The rest of the path goes to the end of the destination. No `{path}` (Q107). |
| `Main.dc.html` | Navigation items "Link health", "Link-in-bio pages", "Campaigns", "QR codes", "Reports", "Integrations", "Settings". | "Link-in-bio page" is added. Link health is a filter of the links list. The others have no screen in the spec (Q126). |
| `Main.dc.html` | "3 broken destinations", "Destination returns 404". | Built. A link is broken after two failed checks. |
| `Main.dc.html` | "Fathom conversions 418 · 2.3% of clicks". | Built, for the campaigns that links of the domain use. |
| `Main.dc.html` | Sort "Clicks, 30 days". | "Clicks, all time", as in Phase 2 (Q52). |
| `LinkDetail.dc.html` | "updated daily at 06:00". | "06:47 UTC", the time of the checks run, and the last day read. |
| `LinkDetail.dc.html` | "Conversions 64 · Event: Newsletter signup". | Built, with one event for a domain (Q118). |
| `LinkDetail.dc.html` | The clicks of the main link are the sum of its channel links. | The funnel of a main link uses the clicks of the group (Q120). The other cards keep the Phase 3 rule (Q93). |
| `LinkDetail.dc.html` | "Restore" in the destination history. | Not built (Q53). |
| `Domains.dc.html` | "Default status code": 301 and 302 only. | The domain default keeps 301 and 302. The link form has all four (Q126). |
| `Domains.dc.html` | "Fathom site: coywolf.com ([site-id]) / Not connected". | Built: a list from the Fathom API, and the conversion event below it. |
| `Domains.dc.html` | "Link-in-bio page" as a root option. | Built. Off until the domain has a published page. |
| `EmDashPanel.dc.html` | "64 conversions". | `fathom` in `GET /links/{id}/stats`. The panel is built in the Coywolf Pack repository. |

### Open questions

Every question has a recommendation. "Blocks" names the first task that cannot start without an answer.

| # | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q99 | **Where the requests to other hosts run.** The spec has one daily job with link health, Fathom, and webhooks. On the Free plan, an invocation has 10 ms of CPU and 50 requests to other hosts, and Phase 3 already cut the webhook sends of a run to 4 for CPU time. | A. One Cron Trigger. All of it in the CPU time of the rollup, with small shares. B. A second Cron Trigger at 06:47 UTC for a "checks run": Fathom (20 calls), Safe Browsing (150 hashes, 1 request), health (20 requests at first, 40 after it is measured). Its own CPU time, requests, and D1 calls. Results are saved in chunks, and a run that Cloudflare ended halves the shares of the next one. With the Paid plan values, health and safety are bounded by 10 minutes of time, not by a count. The main run does not change. A Free account has 5 triggers. | B. A slow or large checks step can then never stop the rollup. Then change spec sections 3 and 13 and `wrangler.jsonc`. | Task 7 |
| Q100 | **How the redirect knows that `max_clicks` is reached.** The lookup must stay one query, and `AGENTS.md` says the redirect never waits for a write. | A. A counter column on the link (`counted_clicks`). The click write in `waitUntil()` adds 1 for a limited link, with the stop test of the click insert in the statement. The lookup compares two columns of the row it reads anyway. Exact when clicks come one after the other. Requests at the same moment can pass a small limit. A `HEAD` and a bot get the not-found behavior on a limited link, so they cannot read the destination without a count. B. The same counter, but written before the redirect with `UPDATE … RETURNING`, for limited links only. Exact. The redirect of such a link waits for one write, which `AGENTS.md` forbids. C. `link_totals` from the rollup plus nothing for today. One more row read for every redirect, and wrong by a whole day of clicks. | **Lead's choice: A.** The form and `docs/setup.md` say that small limits are approximate. | Task 3 |
| Q101 | **What counts toward `max_clicks`, and from when.** | (1) A. Clicks without bots, as in the reports. A click with an admin session does not count. A `HEAD` and a bot do not count and do not get the destination (Q100). On a day when clicks are stopped, nothing counts and the link stops (Q127). B. Every `GET`, bots too. A link preview in a chat app then uses up a click. (2) C. From the time the limit is set on the link. A new limit on an old link starts at 0. D. All clicks of the link since it was made. A limit of 100 on a link with 2,914 clicks stops it at once. | A and C. For a new link, C and D are the same. | Task 2 |
| Q102 | **The rules for a link password.** | A. The account rules: at least 12 characters, PBKDF2-SHA256 at 100,000 iterations with the key from `ENCRYPTION_KEY`. One code path. About 7 ms of CPU for a check, which can pass the 10 ms of the Free plan on Cloudflare. B. At least 8 characters. C. Fewer iterations for link passwords, so a check is cheaper on the Free plan. | **Lead's choice: A,** on both plans. With the Free plan values, the form shows a note that Cloudflare can refuse some checks for CPU time, and `docs/setup.md` recommends the Paid plan for password links. Bulk create refuses `password`, and a request with channel links hashes one time. | Task 2 |
| Q103 | **Protection of the password form without IP addresses.** A check can be ended by Cloudflare after it was reserved, and that must not count as a wrong password. | A. For each link: a check is reserved first, and a reservation counts for 60 seconds. At most 5 checks can start in a minute, fewer after wrong passwords. Only a finished wrong check counts toward the lock: 5 in a row lock the form for 15 minutes for everyone. A visitor with a valid grant still passes. An editor can clear the lock. Each attempt counts 3 rows in `api_rows` behind the budget gate. B. The Phase 1 statement: the reservation is the wrong attempt until a correct password takes it back. A check that Cloudflare ends then counts as wrong, and 5 of them lock the link. C. No lock. Only the optional Cloudflare rate-limiting rule. | A. The costs: anyone can lock a link's form or use up its 5 checks of a minute (R53), and a link with many visitors at the same minute makes some of them wait. | Task 4 |
| Q104 | **Remembering a correct password.** | A. One cookie for a short domain, `__Host-clck_links`, with at most 20 grants. A grant has the link ID, an expiry, and an HMAC made with a key from `SESSION_SECRET`, compared in constant time. No row in the database. 24 hours. A new password ends it. B. One cookie for each link. A visitor of many links then sends many cookies with every request. C. A table of grants with a random ID in the cookie. A write for each correct password, and a row for each visitor. D. No cookie: the password on every visit. | A. Nothing about a visitor is stored, and the check is one HMAC. 24 hours and not 30 days, because the grant is the only key to the link. | Task 4 |
| Q105 | **The answer to a correct password, and requests from other sites.** Chrome and Safari block a redirect after a form when the page has `form-action 'self'` and the redirect leaves the origin. | A. The `POST` needs `Origin` equal to its own origin. The form has no `action` and the page has `form-action 'self'`. A correct password gets a `200` page with `no-store`, a "Continue" link, and a refresh to the same short link, and the next `GET` redirects. The "Continue" URL is built from the slug and the rest, never copied from the request. B. A `303` to the short link, and no `form-action` in the CSP. C. A hidden token in the form (it needs a cookie or a stored row before the first `POST`). | A. It keeps the strict CSP and works in every browser. | Task 4 |
| Q106 | **The preview page.** | (1) A. It shows the final URL with the UTM values, and "Continue" links straight to it. The click is recorded when the page is shown. B. "Continue" goes to `/slug?go=1`, which redirects and records the click. One more request to CLCK, and a query name that a destination cannot use. (2) C. The `~` belongs to the slug segment (`/slug~`, `/slug~/rest`). D. The `~` at the end of the whole path, as the spec's words say. With path passthrough, a rest that ends with `~` then cannot be passed on. | A and C. Then say in spec section 8 that the `~` follows the slug. | Task 4 |
| Q107 | **Path passthrough.** | A. The rest of the path is added to the end of the destination's path. The rest is decoded one time for a check, and a rest with a `.` or `..` segment, `%2f`, `%5c`, a backslash, or an empty segment gets the not-found behavior. With the option off, a rest is ignored, as today. B. A `{path}` mark in the destination, as `Main.dc.html` shows. C. With the option off, a rest gets the not-found behavior. | A. It is what the spec says ("add path parts"). C would break links that work today. | Task 3 |
| Q108 | **How targeting is stored and read.** | A. One JSON column on the link, read by the lookup. Up to 10 rules (countries, devices, a destination), the first match wins, then one split of up to 4 variants, then the link's destination. B. A table of rules, joined in the lookup or read by a second query. C. A split inside a rule too. | A. No more rows read (measured). C can come later without a schema change. | Task 1 |
| Q109 | **An A/B variant that is stable for a visitor.** Nothing about a visitor may be stored, and stored values must not join days (spec section 9). | A. With `UNIQUE_VISITORS=on`: an HMAC over the UTC day number, the IP address, the user agent, and the link ID, in memory, with a key from `ENCRYPTION_KEY`. No salt read. Only the variant ID is stored with the click. A visitor keeps a variant for one UTC day. With `UNIQUE_VISITORS=off`: a random variant for each request. B. The same without the day: stable for longer, and the stored variants of one visitor are the same on every day. C. A cookie with the variant ID. It works without the address, and it puts a cookie on every visitor of the link. D. Always random. | **Lead's choice: A.** No cookie on a public redirect, and nothing that is stored joins two days. | Task 5 |
| Q110 | **The cost of a click with a variant or a counter.** Such a click can cost 13 rows, and the click limit of the day is built on 11. | A. The variant is one more breakdown in `daily_dim_stats`. A click on a link with a limit or with targeting counts as 2 toward `MAX_CLICKS_PER_DAY`. The default stays 7,500. B. Every click is planned with 13 rows. The default `MAX_CLICKS_PER_DAY` goes to 6,500 for every install. C. No variant rows in the rollup. The variant report reads raw clicks, for 90 days only, and reads one row for each click. | A. Installs that do not use these features lose nothing. | Task 3 |
| Q111 | **The health check request and its result.** | (1) A. `GET`, the body not read. B. `HEAD`, which many servers answer wrongly. C. `HEAD`, then `GET` on an error: two requests. (2) D. `2xx` is `ok`. `404`, `410`, `5xx`, no answer, and too many hops are failed checks. Every other status is `unknown`. Two failed checks in a row make a link `broken`. E. Every status that is not `2xx` is broken at once. | A and D. E shows every site that blocks bots as broken. | Task 8 |
| Q112 | **Which destinations a health check may request.** | A. `http` and `https` on the default ports, a public DNS name, never an IP address, a local name, or a hostname of this install. The same rules for every hop. Other links are `unknown`. B. Any port. C. `https` only. | A. Destinations are `http` or `https` today, so C would leave old links unchecked. | Task 1 |
| Q113 | **The destination check in the link form, and "Check now".** `Create.dc.html` shows a status and a Safe Browsing result under the destination. A check inside a user's request would send a request to a destination at a time and to a place that the user picks, from an invocation that has the user's address. | A. A button "Check on the next run" on the form and in link analytics. It only queues the link (`health_checked_at = NULL`). The form shows the stored result. No request to a destination ever runs in a user's request. The page title is not read. B. A live check when the button is used. C. A live check when the field loses focus. | **Lead's choice: A.** The Safe Browsing check before a save stays in the request: it goes to Google, with fixed headers. | Task 8 |
| Q114 | **Which Safe Browsing API.** | A. v5 `hashes.search`: only 4-byte hash prefixes leave the Worker, and the key goes in the `X-Goog-Api-Key` header. Google can still infer the host of most destinations from the prefix of the host hash. The app makes the canonical form and reads a protobuf answer. B. v4 `threatMatches:find`: the full URL goes to Google as JSON. Less code. C. Web Risk, Google's paid API for commercial use. Its `hashes.search` has the same prefix scheme. | A. A destination can hold a token or a private path, and A never sends the path or the query. | Task 9 |
| Q115 | **A match or a failed check when a link is made or its destination or targeting changes.** | (1) A. A match refuses the write with `422`, for every role. Destinations of rules and variants are checked too. B. A match is a warning, and the link is made. C. As A, and the owner can override. (2) D. A failed check does not block: the link is made as `pending`, the checks run checks it first, and after 24 hours without a check it gets the "not checked yet" page (Q116). E. A failed check blocks the create. (3) F. Imports are not checked in the request and are exempt from the 24-hour rule. Bulk create checks in the request with the Paid plan values, and writes `pending` links with the Free plan values. | **Lead's choice: A, D, and F.** E would stop every create, also from EmDash, while Google has a problem. | Task 9 |
| Q116 | **What a flagged or unchecked link does, and old links.** The spec asks for a check on create only. | (1) A. The checks run also checks old and imported links, oldest first, sized by hashes (150 a run with the Free plan values). B. Never again after the create. (2) C. A flagged link gets a warning page with "Continue anyway", not a direct redirect. With a key set, a link that is `pending` for more than 24 hours gets a "not checked yet" page. Links that were never checked (made without a key, or imported) redirect as before. D. A flagged link keeps redirecting, and only the admin warns. E. A flagged link gets the not-found behavior. | **Lead's choice: A and C,** the secure options. The lookup reads the safety columns with the link row, so the redirect needs no second query. The cost is R60 and R76. | Task 9 |
| Q117 | **Google's non-commercial rule.** "The Safe Browsing API is for non-commercial use only." An install that a business runs likely breaks it. | A. Build the check as the spec says. `docs/setup.md` says that it is for non-commercial installs only and that a business install should not set the key. B. Build for Web Risk, Google's paid product (the same prefix scheme, a Google Cloud account with billing). | **Lead's choice: A.** For `clck.io`, the owner decides if the key is set. The Phase 4 report lists it as an owner item. | No |
| Q118 | **What a conversion is.** Fathom counts conversions for each event by name, and an aggregation takes one event. | A. One event name for a domain (`domains.fathom_event`), chosen from the site's events. One more call a day. B. Every event of the site: one call for each event and day. C. Visits only. | A. It is what `LinkDetail.dc.html` shows ("Event: Newsletter signup"). | Task 11 |
| Q119 | **Fathom days and old days.** CLCK days are UTC. One call for each domain and day cannot keep up with four or more domains on the Free plan. | A. Ask with `timezone=UTC` (deprecated, still in the docs) and `date_grouping=day`: one call (two with a conversion event) for all missing days of a domain. Yesterday for every domain first, then older days back to 31 days, with what is left of 20 calls. A cut answer drops its last day and reads it again. B. One call for each domain and day. C. The days of the Fathom site's own time zone. D. Yesterday only, no older days. | A. If Fathom removes `timezone`, the days follow the site, and the docs say so. | Task 11 |
| Q120 | **How clicks and Fathom rows are matched, and which rows are stored.** A visitor can put any `utm_campaign` and `utm_source` in an address. | A. By `utm_campaign`, and also by `utm_source` when the link has one. Only campaigns and sources that links of the domain use are stored, cut to 100 characters, and every other source of a campaign is one `(other)` row. The funnel of a group's main link uses the clicks of the group. B. By campaign only, as the spec's words say. Channel links then all show the same numbers. C. Every row that Fathom sends. A visitor can then fill the table. | A. It gives the "Conversions" column of the channel table, and the number of rows does not depend on visitors. | Task 11 |
| Q121 | **The Fathom token and the site setting.** | A. The owner sets the site and the event of a domain, from lists that the admin reads from Fathom. A site ID must match `^[A-Za-z0-9]{1,32}$` and is encoded in every URL. The docs ask for a token with "Read some sites". A new site deletes the stored numbers of the domain. B. The owner types a site ID. | A, and the field also takes a typed ID, with the same rule, when the list cannot be read. | Task 11 |
| Q122 | **What a link-in-bio page is.** The spec names two tables and nothing else. | A. One page for a domain: a title, a short text, up to 50 items (a short link of the domain or a URL). Text only. B. Also an image, colors, and icons. Images need a place to store files, and the spec forbids R2. C. More than one page for a domain, at paths. Paths are slugs. | A. | Task 1 |
| Q123 | **Caching, search engines, and counting for the bio page.** | A. `Cache-Control: public, max-age=60`. Search engines may index it. No view counter. B. `no-store` and `noindex`. C. The Workers Cache API, to save D1 reads. | A. A bio page is meant to be found. A view counter would be a write for every visitor. | Task 13 |
| Q124 | **Who may do what.** | A. Editors: link rules, link passwords, targeting, "Check on the next run", the bio page. Owner: the root mode, the Fathom site and event. Members read health, safety, and Fathom numbers. B. The bio page and link passwords for the owner only. | A. It follows Phase 2 and Phase 3: editors work with links, the owner with domain settings. | Task 2 |
| Q125 | **What an expired or used-up link answers.** | A. The not-found behavior of the domain, as spec section 8 says, and the 404 page does not suggest such a link. B. `410 Gone` with its own page. | A. | No |
| Q126 | **Navigation and small admin choices.** | A. A "Link-in-bio page" item. Link health is a filter of the links list, not a screen. The domain's default status code stays 301 or 302, and the link form has all four. B. Also a "Link health" screen. C. 307 and 308 as a domain default too. | A. The mockup of the domain settings has 301 and 302 only. | No |
| Q127 | **A limited link on a day when clicks are stopped.** The counter is a click write, and click writes stop at the click limit of the day and at the write budget, so that a crowd cannot use up the D1 writes of the account. A link whose counter cannot count has no limit. | A. It fails closed: the lookup reads today's `write_usage` row for a limited link in the same query (one more row read, still one query), and the link gets the not-found behavior until 00:00 UTC. Links without a limit are not affected. B. It fails open: the link redirects without a count while clicks are stopped. C. The counter writes outside the budget. A crowd can then pass the 100,000 writes of the account and stop every redirect. | **Lead's choice: A.** | Task 3 |
| Q128 | **A switch for link health.** A health check is a request from the install to each destination, once in a while. An owner may not want that. | A. A var `LINK_HEALTH`, `on` by default, because the spec has the daily health check. `off` stops every request to a destination. B. No switch. C. `off` by default. | **Lead's choice: A.** Then add the var to spec section 4. | Task 7 |
| Q129 | **How long Fathom numbers are kept.** | A. 25 months, then the checks run deletes them. This is option B of Q59 for dimension rows. B. Permanently, like the daily totals. | **Lead's choice: A.** The rows are text from another system, and reports compare with last year at most. | Task 11 |

### Not verified

Nothing was deployed, and nothing will be: no task waits for a result from a deploy. The plan was written without a Fathom token and without a Safe Browsing key. The owner checks marked **owner** go into `docs/setup.md` with exact commands (Task 15).

- **Fathom, all of it without a token.** The docs were read, no call was made. Task 11 read them again on 2026-12-02 (usefathom.com/api, usefathom.com/api/llms.txt, and usefathom.com/api/openapi.json, API v1; v2 is still "Coming soon"). Open points:
  - That `entity=event` accepts `field_grouping=utm_campaign,utm_source`. The docs list the fields without saying which entity takes them, and say that a `422` can come from "incompatible fields or groupings". If it is refused, the visits are still stored, and the code `event_error` of the domain (and the step code `error`, an owner warning) shows it.
  - The name and the form of the day in an answer with `date_grouping=day`, and that `date_grouping` and `field_grouping` work together with `sort_by=timestamp:desc`. The docs name `timestamp` for the order and show no answer with a date. Task 11 reads the day from `date` or `timestamp`, from the first 10 characters (`YYYY-MM-DD`). An answer with a row without such a day is not used: the domain gets the code `error`, and nothing is stored.
  - That `timezone=UTC` still works, and what `date_to` at `23:59:59` includes. The docs (2026-12-02) still say "deprecated … will be removed". Without it, the days follow the time zone of the Fathom site.
  - The exact text of the numbers in an answer (strings), and of an empty `utm_campaign` (`""` or `null`: both are read as no campaign, and the row is left out).
  - The form of a real site ID. The rule `^[A-Za-z0-9]{1,32}$` fits the IDs in Fathom's docs (`CDBUGS`).
  - The "Read some sites" token access: its name in the Fathom app and its scope `read:{site_id}` are in the docs (2026-12-02). But `GET /v1/sites` needs "Read all sites" (`all-sites-readonly`) or full access, by the docs. So with the recommended token the owner types the site ID, and the event list of that ID (which a `read:{site_id}` token may read) shows that the token can read the site. What Fathom answers to `GET /v1/sites` for a "Read some sites" token (`403`, or a list) is not verified: the admin shows `403` as "cannot list" and asks for the ID.
  - Events have no ID since 24 September 2026 (the docs). The pull asks for conversions with `site_id` and `entity_name`, never with a goal code.
  - The URL of a Fathom dashboard for a site with a campaign filter. The docs (2026-12-02) give none. Until it is known, "Open in Fathom" goes to `https://app.usefathom.com/`.
  - The size of Fathom's `utm_campaign` and `utm_source` values. An answer is read up to 512 KB (1,000 rows of about 500 bytes), and a run with the Free plan values reads at most 1 MB of answers, for CPU time.
  - **Owner:** after the first deploy with a token, look at the Fathom line of the checks status, at the `fathom_state` of a domain (`docs/setup.md`, "Fathom"), and at one funnel.
- **Safe Browsing, all of it without a key.**
  - That the API takes the key in the `X-Goog-Api-Key` header. Google's reference shows `?key=` only. Google's APIs take the header in general. The plan never puts the key in a URL: if the header is refused, the step has the code `auth` and no link is checked.
  - The field numbers of the v5 protobuf messages. Task 9 reads the `.proto` file first.
  - That a client without a local list may call `hashes.search` for each URL. The v5 pages that were read describe the method and its limits, and name no such rule.
  - The names of the v5 threat types.
  - The quota of a new key.
  - **Owner:** with a key, check Google's test URL on a test link and expect a flag after the next checks run.
- **`form-action` in today's browsers.** The sources are from several years. The plan's answer works in both cases. Task 15 checks Chrome, Safari, and Firefox.
- **A refresh by `<meta http-equiv="refresh">` under `default-src 'none'`.** No CSP directive names it, so it is expected to work. The page also has a visible link.
- **The second Cron Trigger.** That an install on the Free plan gets both triggers with `wrangler deploy`, and that `controller.cron` has exactly the text of the expression in production. The local runtime of the tests has it. Because an unknown expression now starts nothing, a different text in production would stop both runs: the admin warning for a missing `cron_status` and `checks_status` shows it. **Owner:** on the day after the deploy, both statuses have a time.
- **How Cloudflare counts a `redirect: "manual"` answer** toward the 50 requests: the plan counts each hop as one.
- **R33 again:** what `fetch()` does with a name that points to a private address. The owner check of Phase 3 covers health checks too.
- **CPU time on Cloudflare's servers** for a password check, a checks run, and a redirect with every rule. Only local numbers exist, and no deploy will give others. The plan is built so that it does not need them: a password check that is ended is not a wrong password, the checks run saves in chunks and halves its share after a run with no end, and the health share starts at 20. The cost of a `fetch()` call in the checks run was not measured at all: Task 15 measures it in Node.js.
- **That Cloudflare ends a request at the CPU limit in the way that the test simulates** (the code after `verifyPassword()` never runs). The test throws an error at that place.
- **That production D1 reads the `write_usage` row only for a limited link** (the sub-select inside `CASE`). The local D1 does (2 and 3 rows read). If production counts 3 for every link, the redirect reads one more row and nothing else changes.
- **`request.cf.country` in local development.** It can be missing, and then no country rule matches. The tests set it.
- **That production D1 counts rows as the local D1 does**, that it accepts `ALTER TABLE … ADD COLUMN` on a `STRICT`, `WITHOUT ROWID` table, and a partial index with `WHERE health_status = 'broken'`. All ran on the local D1 (the same SQLite engine).
- **Password managers and the link password form.** Which `autocomplete` value is right for a shared link password is decided in Task 4 with the owner's web rules.
- **`Intl.DisplayNames` for region names** in the browsers that the admin supports. Task 6 checks it. The field also takes a typed code.
- **The Phase 3 code.** It was read at `893246a` and again at `4bae5b7`, during its final check, with changes to five docs files that were not committed and without its report. Task 1 reads the merged code again.
- **What the Coywolf Pack plugin does with `fathom` in the stats.** The plan follows the mockup.

## Phase 4 report

Written at the end of Task 15, on 2026-12-02. Branch `phase-4`, 14 task commits, three fix commits, and the commit of Task 15, on top of `12f70c3` (the approved plan).

What was built:

- Schema (Task 1, and Task 15): migrations `0011` to `0014` as in section 2 of this plan, and `0015_safety_valid_until.sql` (Task 15, below). No released migration changed. The Phase 3 carry-over: the partial index `links_channel` for the channel filters.
- Link rules (Tasks 2, 3, 4, 6): `expires_at`, `max_clicks` with `counted_clicks` (Q100, Q101), the link password with the reservation, the lock, and the `__Host-clck_links` grants (Q102 to Q105), the preview page and the `~` after the slug (Q106), path passthrough (Q107), and 307 and 308 in the admin. A limited link fails closed on a day when clicks are stopped, and gives the not-found behavior to `HEAD` and to bots (Q127). The "Redirect rules" card of the link form, with the lock state and "Unlock now".
- Targeting (Tasks 5, 6): up to 10 rules by country and device and one A/B split of 2 to 4 variants (Q108). The bucket is an HMAC in memory over the UTC day, the address (from `readVisitor()` only), the user agent, and the link ID; random without `UNIQUE_VISITORS` (Q109). `variant` in the click, the rollup, the reports, and the CSV. A click with a variant or on a limited link weighs 2 (Q110). The redirect is still one query: 2 rows read, 3 for a limited link.
- The checks run (Task 7): a second Cron Trigger (`47 6 * * *`, Q99), one sender for every request to another host (`src/outbound/fetch.ts`), `LINK_HEALTH` (Q128), `checks_status`, the halved shares after a run with no end, and the owner's warnings.
- Link health (Tasks 8, 10): the health step (Q111, Q112), "Check on the next run" (Q113), the `health` filter, "N broken destinations", and the badges of the stored result.
- Safe Browsing (Tasks 9, 10): v5 `hashes.search` with hash prefixes only and the key in a header (Q114), the check before a create or a change (Q115), the safety step of the checks run, the warning page and the "not checked yet" page (Q116), the "Flagged" filter, and the red warnings with "Advisory provided by Google".
- Fathom (Tasks 11, 12): the pull (Q118 to Q121, Q129), the site and event lists for the owner, the funnel, the Fathom cards, "Conversions" in the channel links card, `fathom` in both APIs and the CSV.
- Link-in-bio page (Tasks 13, 14): one page for each domain (Q122, Q123), the root mode `bio`, the admin routes (Q124), and the editor at `/admin/bio`.
- Task 15: the three fixes below, the manual check, the docs, and this report.

Fix commits of Task 15 (the lead's follow-ups):

| Commit | What it does |
|---|---|
| `8ef1e83` | Lowers the Free-value shares of the checks run for a cold isolate: 6 Fathom calls and 96 KB of answers (was 20 and 384 KB), 40 Safe Browsing hashes (was 150). Health stays at 20 requests. The Paid values do not change. |
| `6e20e7f` | Google's usage rule: a Safe Browsing warning is shown only while the answer's `cache_duration` is valid. The reader reads `cache_duration` (protobuf and JSON, cut to one day; none, negative, or broken counts as 0). Migration `0015` adds `links.safety_valid_until`, set by the checks run for a match and copied to new channel links. After it, a flagged link gets the neutral "This link was not checked recently." page with no word of Google, until it is checked again. Flagged links are first in the safety step. The link answer and the OpenAPI have `safety.valid_until`. |
| `6bc36d2` | A bio save checks only the URLs that are new or changed compared with the stored items. |

Not built in Phase 4:

- An owner override of a Safe Browsing match (Q115, option C), and Google's Web Risk API for commercial installs (Q117, option B).
- The page title from the destination and the slug styles of `Create.dc.html`, a "Link health" screen (Q126, option B), "Restore" in the destination history (Q53), a split inside a targeting rule (Q108, option C), and images, colors, or more than one page for the link-in-bio page (Q122).
- A health check of the destinations of rules and variants (Safe Browsing checks them).

Test results:

- 1,894 tests in 79 files (Phase 4 started with 1,219 in 60, counted at `12f70c3`). `npm run typecheck` and `npm run lint` pass.
- The whole suite ran 3 times in a row at the end of Task 15: 1,894 passed each time (8.5 to 9.5 seconds). No test was flaky in these runs, or in the runs of the three fix commits.

CPU time (Task 15, the lead's follow-ups). Measured as in Tasks 8, 9, and 12: Node.js 26.13.1 on this computer, a `node:sqlite` D1 shim with the CPU time inside SQLite subtracted, a stand-in `fetch`, Node.js's own Web Crypto loaded before the measure (the Workers runtime has it in C++), 5,200 links, 10 domains with a Fathom site and an event. "Cold" is the first run of a new process (the usual case for a run once a day), the median of 4 to 7 processes. The harness was the Vitest file of Task 12 in a temporary copy; the same code as one esbuild bundle (as Wrangler builds it) gave about 0.2 to 0.4 ms less. The old and the new shares were measured back to back:

| Checks run, Free values | Old shares (20 calls, 384 KB, 150 hashes, 20 requests) | New shares (6 calls, 96 KB, 40 hashes, 20 requests) |
|---|---|---|
| Normal day (each answer 20 rows), cold | 6.0 ms | 4.3 ms (bundle 4.1) |
| Worst case (every answer 1,000 rows of short text), cold | 8.4 ms | 5.6 ms (bundle 5.2) |
| Every answer 1,000 rows of 100-character text, cold | 7.2 ms | 3.8 to 4.0 ms (such an answer is longer than 96 KB, so it is not read: code `large`) |
| Without Fathom, cold | 3.8 ms (Task 12) | 2.7 to 2.9 ms |
| Normal day, warm | 1.8 to 2.0 ms | 0.9 to 1.1 ms |

- Most of a cold run is the first run of the code of each step, which no share changes: with every share at its smallest (4 health requests, 30 hashes, 2 Fathom calls) the run still took 3.5 ms. Per unit, in the cold run: about 0.014 ms for a health request, 0.012 ms for a hash, 0.05 ms for a Fathom call of a normal day, and 0.008 ms for each KB of a Fathom answer. About 0.35 ms of each cold number is Node.js's first `Date` call (its time zone data), and about 3 ms more (taken out, as in the earlier tasks) is Node.js's first Web Crypto call.
- The lead's targets were "at most about 4 ms (normal) and 5 ms (worst)". The new shares give 4.3 and 5.6 ms in the Vitest harness and 4.1 and 5.2 ms as a bundle. Going lower costs function: 30 hashes and 4 Fathom calls save about 0.2 ms on a normal day; a byte share of 64 KB saves about 0.6 ms in the worst case but refuses every answer of 1,000 rows (about 85 KB with short texts) as `large` on the Free values. Open question 1.
- The Free health share stays at 20 (the plan allowed 40 "if it fits"): 40 adds 0.1 to 0.3 ms to the cold run, and that time serves Safe Browsing better.
- A bio save with 50 URL items and a key (Free values, cold): 5.0 to 5.3 ms with URLs of one host and a short path, 9.6 to 10.2 ms with long hosts and paths (30 hashes each), before `6bc36d2`. After it: a save that keeps its URLs checks none (0.2 ms), one with 1 new URL takes about 1 ms, and one with 5 new long URLs about 2.1 ms. A first save of 50 new URLs costs the same as before (open question 3).
- The redirect rules (`resolve()`) of a link with 15 KB of targeting (10 rules of 50 countries, a split of 3), path passthrough, a limit, and an expiry, when no rule matches and the split decides: 0.017 ms warm (0.09 to 0.11 ms at the 99th percentile), 0.28 ms cold. The A/B HMAC adds about 0.01 ms (plan, section 6).

Manual check in `npm run dev` with `localhost` and `two.localhost` (Task 15). A new local D1 in the scratch folder (`--persist-to`), migrations `0001` to `0015`, a local-only test owner and a session signed by the local `SESSION_SECRET`, 13 test links whose destinations use the reserved `.example` names (so no health check could send a request), and a Safe Browsing key that the sender refuses to send (a character that is not visible ASCII). No request went to Google, Fathom, or a destination. After the check, the dev server was stopped, the session and grant cookies were expired in the browser pane, and the local database was deleted.

| Checked | Result |
|---|---|
| Expiry | An expired link `404`, a link that expires tomorrow `301`. |
| Click limit | A limit of 2: two `301`, then `404`. A `HEAD` and a bot user agent on a limited link: `404`, nothing counted. Fail closed: with today's `click_rows` past the limit, a limited link `404` and a link without a limit `301`; after the restore, `301` again. `counted_clicks` counted only the redirected `GET`s. |
| Password form | `401` with `FORM_CSP`, `no-store`, `noindex`, `<form method="post">` without `action`, no part of the request (a query with `"><b>`) and no destination in the page. `POST` with a wrong type `415`; without `Origin`, with another `Origin`, and with `Sec-Fetch-Site: cross-site` `403`. Wrong passwords: `401`, and the reservation rule refuses checks within a minute (`429`, `Retry-After: 60`). The fifth wrong password in a row locks: a correct one then gets `429` with `Retry-After: 900`, and the admin shows `locked_until` and `fails: 5`. A grant still passes while the form is locked. "Unlock now" (`POST …/unlock`) clears the lock, and the correct password then gets `200` with `no-store`, the grant cookie (`__Host-clck_links; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`), "Continue" and the refresh to `/pw/a/b?q=1`. A `GET` with the grant `301`, without it `401`. In the browser pane (Chromium), typed with the keyboard: the answer went on through the refresh to the destination (`POST 200`, then `GET 301`). |
| Preview and `~` | A link with `preview`: `200`, `PAGE_CSP`, the final URL with its UTM values escaped as text and as the one link. `/plain~` gives the preview page, `/plain~/x` too, `/nope~` `404`, and `/login~` and `/admin~` are not looked up as links (`404`). |
| Path passthrough | `/gh`, `/gh/`, `/gh/clck/issues`, `/gh/clck/`, `/gh/a%20b`, and `/gh/clck?x=1` gave the rows of the table of Task 3. `/gh//evil.example/x`, `/gh/a//b`, `/gh/a%2fb`, `/gh/a%2Fb`, `/gh/a%5cb`, `/gh/%252e%252e/x`, `/gh/a%252fb`, and `/gh/%zz` gave `404`. A rest on a link without path passthrough is ignored. |
| Targeting and the A/B split | A mobile user agent got the destination of its rule (`r:mob`). 40 desktop visitors: 24 and 16 over a 50/50 split; one visitor got the same variant 5 times. The clicks have `variant`, and `clicks` has no column for an address. `GET …/stats` has `variants` with the clicks of each. |
| "Check on the next run" and both runs | The route answered `{"queued":true,"health":true,"safety":true}`. `/__scheduled?cron=47+6+*+*+*` wrote `checks_status` with a start and an end, the shares 20 and 40, the steps `fathom: off`, `safety: auth` (the key was not sent), `health: ok`, and every link `unknown` with the reason `not_public` (no request). `48 6 * * *` started nothing. `17 6 * * *` wrote `cron_status` with every step `ok`. The links screen showed the owner's warning for the failed Safe Browsing step. |
| Safe Browsing pages | A flagged link with a valid answer: the warning page with Google's line. A flagged link whose answer ended: the neutral "This link was not checked recently." page, with no word of Google. A link `pending` for 25 hours: "This link was not checked yet." A link made with the refused key is `pending`. |
| Fathom without a token | `GET /admin/api/fathom/sites` `409` with the command `npm run cf -- secrets set FATHOM_API_TOKEN`, which Domains and API shows too. The reports have `fathom: null`. |
| Bio page and its root | `two.localhost/` shows the published page: `public, max-age=60`, `PAGE_CSP`, no cookie, no `noindex`, the title, the text, and the labels escaped (`Two &amp; &lt;friends&gt;`), the URL item with `rel="noopener"`, and the item of a deleted link left out. `POST /` `405`. The root of `localhost` (no page) `404`. `/two-link` of the page `301`. `/login` on `two.localhost` `302` to the primary domain. |
| Keyboard only | The targeting editor: "Add targeting rule" moves the focus to the new rule's country field; "Move up" keeps the focus on the moved button (3 px ring, `:focus-visible`) and says "Moved rule … to position 1 of 2." in the status region. The bio editor: "Move down" keeps the focus on the moved item, with "Moved … to position 2 of 3."; the first "Move up" and the last "Move down" are off. The password form: the field has the focus on load, Tab reaches "Continue", Enter sends. |
| Contrast (computed from the rendered colors) | No text under 4.5:1 on Links (with the flagged warning and the filters), the link form of a link with targeting and of a flagged link, new link, link analytics, Domains and API, the bio editor, the password form, the preview page, the warning page, the two "not checked" pages, and the bio page (lowest on the bio page 6.4:1). |
| 375 px | No page wider than the screen on any of the screens and pages above. Wide tables scroll inside their own box. |

Not checked by hand: the password form in Safari and Firefox (only Chromium is in the browser pane; an owner check in `docs/setup.md`), a screen reader, the native select menus with the keyboard, the dark theme of the public pages, a health check of a real destination, a real Google or Fathom answer, and anything on Cloudflare's servers.

`npm run deploy` for an install with Phase 3 in production, read step by step:

1. `check-config.mjs`: stops when `triggers.crons` does not have both `17 6 * * *` and `47 6 * * *` (Task 7), and when the compatibility flag is missing (Phase 3). `LINK_HEALTH` is checked when it is set, and a missing value is `on`.
2. `sync-routes.mjs`: no change.
3. `npm run build`.
4. `db:migrate:remote`: `0011` to `0015` apply before the deploy. They add 15 columns to `links`, 1 to `clicks`, 1 to `domains`, the tables `fathom_daily`, `bio_pages`, and `bio_items`, and three partial indexes (each reads every link one time). No row of `links` or `clicks` is rewritten. A failed migration stops the deploy (`&&`).
5. `wrangler deploy`: the new code and both Cron Triggers. An account with 5 Cron Triggers in its other Workers cannot deploy (R64); Cloudflare's message names the limit.

Between steps 4 and 5 the Phase 3 Worker runs on the new schema. Its `INSERT` statements name their columns, so a link that it makes gets `counted_clicks`, `password_fails`, `password_pending`, and `health_fails` `0`, and NULL in every other new column: no limit, no targeting, no lock, never checked, no Safe Browsing result (it redirects as before). Its clicks have `variant` NULL. `npm install` adds no package. `docs/setup.md` ("Update") and the deploy skill say what to check after the first update.

Decisions made during the build (lead, under the owner's standing instruction):

1. Task 4: link password attempts stop at the budget minus the 5,000-row admin reserve, where clicks stop (more secure than the plan's full budget). Task 6: the Free-plan CPU note at the password field, and `freePlanValues` in `/me`.
2. Task 5: a bot gets a random variant (the plan gave it the first one).
3. Task 7: the one sender also writes the Workers address into `X-Real-IP`, as the webhook sender does, because the same sender serves the Safe Browsing check and the Fathom lists inside a user's request, and a destination can be in the Worker's own zone. `test/node/ip-headers.test.ts` allows exactly the two constant writes.
4. Task 9: at most 250 hash prefixes in one request (the API takes 1,000 in a `GET`), so a URL stays near 5 KB. Channel links copy the result of their main link, so "Add channel" sends nothing.
5. Task 11: no fourth Fathom path (`/v1/token`): a "Read some sites" token uses the typed site ID. The Free values got a byte share of the Fathom answers.
6. Task 13: a failed Safe Browsing check refuses a bio save (`503 safety_unavailable`), because a bio item has no pending state.
7. Task 15: the shares of the checks run, Google's usage rule for warnings (migration `0015`, the neutral page, flagged links first), and the bio save that checks only new and changed URLs (the fix commits above). The Free health share stays at 20. Without a key there is still no Safe Browsing page (the plan's rule).

Deviations from the plan:

- Task 1: the condition of `links_channel` is `channel > ''`, not `IS NOT NULL`: with `IS NOT NULL`, SQLite also chose it for the group statements and read every channel link of the domain.
- Task 3: until Task 4, a link with a password failed closed.
- Task 9: 250 prefixes in a request (decision 4). A JSON reader guards the protobuf reader, in case the service answers JSON.
- Task 13: a bio save of 50 items counts 204 rows (the plan said 201): the audit row has an index row, and the usage row counts too.
- Task 15: the plan's Free shares of the checks run (20 Fathom calls, 150 hashes) are now 6 calls with a 96 KB byte share and 40 hashes. The plan's flag rule (Q116: a flagged link gets the warning page) now has a time limit, Google's: after it, the neutral page. The safety step takes flagged links before pending ones. A bio save no longer checks the URLs that it keeps.
- Task 15 changed `docs/spec.md` to match the approved answers and the built app: section 3 (two Cron Triggers, Q99), section 4 (`LINK_HEALTH`, Q128; the plan values; who checks the write budget; the weight of a click; the Fathom token and Google's terms), section 5 (`~` and `POST` on a slug), section 6 (every new column, `fathom_daily`, `bio_pages`, `bio_items`, the settings keys, the partial indexes), section 7 (the `bio` root and the 404 suggestions), section 8 (the redirect rules: the `~` after the slug, Q106; the not-found cases with the fail-closed limit, Q127; the password form, Q102 to Q105; targeting and the split, Q108; path passthrough, Q107; the three Safe Browsing pages, Q116; the counter, Q100), section 9 (the A/B bucket, Q109; the outbound rules; Safe Browsing and its time limit; the password lock), section 11 (the new fields, filters, and checks), section 12 (the new admin screens and cards, Q126), section 13 (the main run and the checks run), section 14 (the variants and the Fathom funnel, Q118 to Q120), and section 16 (Phase 4 built). `AGENTS.md`: rules for Safe Browsing, Fathom, and the server-made pages.

What needs the owner after a deploy (`docs/setup.md`, "Update", "Checks after the first update with link checks", with exact commands; none of them was done in this phase):

1. **The cron text.** On the day after the deploy, both `cron_status` and `checks_status` have a start and an end after the deploy. The Worker starts a run only for the exact texts `17 6 * * *` and `47 6 * * *`; if production sends another text, both runs stop and the admin warns.
2. **R33 for health checks.** Two links to names that point to `10.0.0.1` and `127.0.0.1` must end `failing` with `network` or `timeout`, never with an HTTP status.
3. **The Safe Browsing header and format** (only with a key). A new link to Google's test page must be refused. That shows that Google takes the key in `X-Goog-Api-Key` and that the reader reads the answer (the field numbers of the `.proto` file). If the link is saved, `steps.safety` says `auth` (the header) or `error` (the format).
4. **The Fathom details** (only with a token and a site). `fathom_state` of each domain with `"code":"ok"` and yesterday's day, and the visits of one day equal to Fathom's (in UTC). `event_error` means that Fathom does not group an event by campaign and source. Also not verified: the day field of an answer, `timezone=UTC`, the text of the numbers, and what `GET /v1/sites` answers to a "Read some sites" token.
5. **The password form in Safari and Firefox** goes on to the destination after "Password correct".
6. **Q117, an owner decision for `clck.io`.** Google says that the Safe Browsing API is for non-commercial use only. Decide whether `clck.io` is a non-commercial install before you set `SAFE_BROWSING_API_KEY`. Without the key, no Safe Browsing request is made and no link gets a Safe Browsing page.

Open questions for Phase 5:

1. **The CPU targets of the checks run.** The new Free shares give 4.3 ms (normal) and 5.6 ms (worst) cold in the Vitest harness, a little over the lead's "about 4 and 5". Lower shares (30 hashes, 4 Fathom calls, 64 KB) reach about 4.1 and 5.0 ms, at the costs above. CPU time on Cloudflare's servers is still not measured.
2. **Google's rule in the admin.** The public pages follow the time limit of Google's answer. The admin still shows a flagged link with "may be unsafe", the threat, and "Advisory provided by Google" after the answer ended (it says what visitors see). Google's rule speaks of every warning. Options: keep it (it is the owner's record of the last check, with its time), or show a neutral "matched at the last check" there too.
3. **How long Google's answers are valid.** Not verified without a key. If v5 answers with a match are valid for minutes only, the warning page is shown for minutes after each daily check, and the neutral page the rest of the day. Flagged links are checked again in every run, so with 40 hashes a few flagged links can use the whole share and leave `pending` links waiting (R76 grows).
4. **A first bio save of many new URLs** still costs 5 to 10 ms on the Free plan. Options: a limit of new URLs in one save with the Free values, or URL items with a pending state that the checks run checks. URLs that a page kept from before the key was set are never checked.
5. **The password check on the Free plan** (R54): not measured on Cloudflare. A check that Cloudflare ends is never a wrong password, and the form says so on the Free values.
6. **The `requests` count** of `checks_status` counts a Safe Browsing request that the sender refused to send (a key that is not visible ASCII). Small, but it reads as a sent request.
7. **The read counter** of the bio page and other public reads (R65, from Phase 2).
8. **Still not verified** (section 6, "Not verified"): production D1 row counts, the sub-select of the lookup on production D1, `request.cf.country` in production, how Cloudflare counts a `redirect: "manual"` answer toward the 50 requests, and what the Coywolf Pack plugin does with `fathom`.

## Review fixes, round 1

Written on 2026-12-02. Independent reviewers (redirect path and link rules; privacy and security) found the problems below. Round 1 fixes the redirect path, the password form, and link saves: findings D1 to D4 and S1 to S4 and S6. A second round fixes the checks run, the docs, the admin, and the rollback (findings K, F, and S5). Each fix has a test that failed before it.

| Commit | Findings | What it does |
|---|---|---|
| `b8acac4` | D1, S4, D3 | Path passthrough refuses more rests. A `POST` of the password form no longer builds the final URL. A save whose final URL would be too long is refused. |
| `191e6d6` | S2, D2, S1 | One password lock for a group. A correct password gives its place back. Password checks have their own share of the day and a cap of 100 a day. Migration `0016_password_caps.sql`. |
| `cc00583` | D4, S6 | `Cache-Control: no-store` for redirects of links with rules. The salt of the day in the A/B bucket. |
| `6841263` | S3 | A failed Safe Browsing check never ends a flag. |

What each fix does:

- **D1, path passthrough.** `restProblem()` (`shared/build-url.ts`) cuts each decoded segment at its first `;` before its test (`..;` is `..` for Tomcat), refuses control characters (`\p{Cc}`: C0, DEL, and C1, so `..%00` is refused), and refuses a segment that is only dots and spaces (Windows drops trailing dots and spaces). It tests the NFKC form of the decoded rest too: `．．` (U+FF0E), `‥` (U+2025), `․` (U+2024), and the fullwidth `／` and `＼`. The lead's list asked for `.` and `..` after NFKC; the fix also refuses `...` and `.. ` and the NFKC forms of `/` and `\` (the most secure option). New cases are in `test/fixtures/path-rest.ts` and the router table of `test/worker/redirect.test.ts`.
- **S4, the `POST` before the check.** `resolvePost()` checks only `restProblem()` (with path passthrough on). The length of the final URL and its query names no longer change the status of a `POST`. The `GET` after "Continue" still gives the not-found behavior to a final URL of more than 8,192 characters.
- **D3, a link that could never redirect.** A create, a change, bulk create, a request with channel links, and "Add channel" compute `finalUrl()` of each destination of the link (its own, each rule, each variant) with its UTM values, and for each channel link with the channel's `utm_source` and `utm_medium`. A destination change of a group checks every link of the group with its own UTM values (one read of the group, `groupLinks()`). Too long: `400` (`final_url_too_long`), field `utm`, the place in `targeting`, `destination` (a group link), or `channels`. A template's `{slug}` is filled with the asked slug, or a random one (every random slug has the same length).
- **S2, one lock for a group.** The counters of a password live on its lock row (`lockRowSql()` in `src/db/links.ts`): the oldest link that is not deleted among the link and the links of its group with the same hash. That is the main link of a group, and the link itself for a link without a group or with its own password. The reservation, the wrong check, the correct check, the lock state, and "Unlock now" name the lock row. 4 channel links now give 5 guesses per lock cycle in all, not 25. The admin shows the lock of the group on each link (`passwordLockFor()`, one small read for a link with a password). The lead allowed "every live link with that hash" or "the main link"; the lock row keeps one row written per check (so a check stays 3 counted rows) and keeps working when the main link changes its password or is deleted (then the next link of the group holds a new count, after an editor's change only).
- **D2, a correct password.** One statement on the lock row: `password_fails = 0`, 1 less in `password_pending` while the window is the one of the reservation, and 1 less in the checks of the day. Never below 0. A check is still at most 3 rows written (the reservation, its usage row, and the result), and a correct password after no wrong one now writes 3 rows (was 2).
- **S1, the budget of password checks.**
  - **Own share** (fixed differently in its number): `attemptRowsPerDay()` in `src/budget.ts` is 1/40 of `D1_WRITE_BUDGET` after the reserve: 2,125 rows with the Free values (2.4% of the budget, 708 checks). The lead's "about 3%" was 2,500 rows (1/34), which with the 7,500 clicks of the Free values (82,500 rows over their life) filled the 85,000 rows exactly, and left no room for the 3 rows of each domain-day of the rollup: the test of the steady worst case (a full day of clicks, rolled up and pruned in one day) failed by 3 rows. With 1/40 it has 375 rows to spare. The checks count their rows in `api_rows` and in the new `write_usage.attempt_rows`, and the gate (`attemptBudgetGate()`) refuses at the share and, as before, at `D1_WRITE_BUDGET` minus the reserve. `maxClicksInBudget()` leaves the share free (the Free click limit stays 7,500; with `MAX_CLICKS_PER_DAY=0` it is 7,534, was 7,727), and so do `jobRowsLeft()` and the import allowance (`ATTEMPT_SHARE_DIVISOR` in `shared/importers/sql.ts`, `scripts/lib/limits.mjs`): they keep the part of the share that today's checks have not used. So password checks never take the rows of clicks or of the daily job. With `D1_WRITE_BUDGET=0` there is no share.
  - **100 a day for a password** (`PASSWORD_DAY_MAX`, `links.password_day` and `password_day_tries`): past it, `429` with `Retry-After` at the next 00:00 UTC. Lead's choices kept: the cap counts on the lock row, so a group has 100 in all. Two implementation choices: a correct password gives its place back (as D2 does for the minute), so a link that many visitors open with the right password is never closed for the day by them; only wrong checks and checks that Cloudflare ends count. And the cap also applies with the Paid values (it bounds guessing, not only rows; "Paid has no limit" is read as the share). "Unlock now" clears it.
- **D4, cached redirects.** `uncacheable()` in `src/links/resolve.ts`: a link with an expiry, a click limit, a password, targeting, or a Safe Browsing state other than `ok` or none gets `Cache-Control: no-store` on every redirect (also 302 and 307). Other links keep `private, max-age=90` on 301 and 308. Spec section 8 and section 17 say so.
- **S6, the salt in the A/B bucket.** The HMAC input of the bucket has today's salt (hex) after the day number. The one lookup reads it in a second sub-select inside `CASE WHEN l.targeting IS NOT NULL AND ?5 = 1`, with `?5` from `UNIQUE_VISITORS`. Before the first click of a day makes the salt, the bucket is random and no address is read. Section 3, "A/B split", above, no longer says that the day number alone is the rule of spec section 9.
- **S3, a failed check of a flagged link.** `changeLink()` refuses with `503` (`safety_unavailable`, `Retry-After: 60`) when the check failed and the link is flagged. A destination change of a group is refused when any live link of the group is flagged. The write batch starts with `flaggedGateStatement()`, so a flag that the checks run sets while the request waits for Google refuses the batch too, and nothing is written.

Rows read by the redirect lookup, measured on the local D1 after the fixes (one query in every case):

| Link | Free values | `UNIQUE_VISITORS=off` | Paid values |
|---|---|---|---|
| No rule, path passthrough, an expiry, or a password | 2 | 2 | 2 |
| A click limit | 3 | 3 | 2 |
| Targeting (the salt of the day, also before it exists) | 3 | 2 | 3 |
| A click limit and targeting | 4 | 3 | 3 |
| A slug that is not a link | 1 | 1 | 1 |

A password check reads about 19 rows for a link without a group and 39 for a link of a group of 5 (the lock row is found from the index `links_group_channel`), and writes 3 rows at most in both cases.

Test results: 1,964 tests in 80 files (1,896 before round 1). `npm run typecheck` and `npm run lint` pass.

## Review fixes, round 2

Written on 2026-12-02. Round 2 fixes the checks run, the rollback, the source tests, the admin, and the docs: findings K1 to K7, F1 to F7, and S5, and the follow-ups 1 to 3. Each fix has a test that failed before it, except where the table below says otherwise.

| Commit | Findings | What it does |
|---|---|---|
| `bb38f52` | K1 to K7, follow-ups 2 and 3 | The Safe Browsing step never stops behind one link. A destination has no user name. The older Fathom days have their own bytes and read what fits. Fathom writes hold when the site changes. Bio URLs from before the key are checked. Migration `0017_bio_url_checks.sql`. |
| `4deb714` | F1 | `npm run deploy` marks each version with its schema level. A rollback to a version from before the link rules needs the typed text `turn off link rules`. |
| `1b2f14b` | F2, S5, F3 | The source tests find every reference to the global `fetch` and walk the import graph from every route. `/admin/bio` is in the routing tests. |
| `2271a7b` | F4, follow-up 1, the round 1 admin text | A flag that Google's answer no longer covers shows no advisory in the admin. The Fathom card keeps the focus. The password lock text. |
| this commit | F5, F6, F7, K7, and the docs of all of the above | `docs/setup.md`, `docs/spec.md`, `AGENTS.md`, the skill, `wrangler.jsonc`, `.dev.vars.example`, and this report. |

What each fix does:

- **K1, a link that does not fit the hashes of a run.** `safetyStep()` (`src/cron/safety.ts`, `next()`):
  - Flagged links use at most half of the share. `safetyListStatement()` reads them in a list of their own (the oldest check first, at most half of the page), so many flagged links can never fill the read.
  - The other links are taken in order while their hashes fit. The first one that does not fit ends the step, and is the first link of the next run.
  - The first flagged link and the first other link of a run are checked also when their hashes do not fit: one such link in a run, the one with the older check, at most 450 hashes (`CHECKS_SAFETY_HASHES_PER_LINK`, the most that the rules for destinations allow: 15 destinations of 30 expressions). A flagged one counts as its half, so the other links keep theirs. A link with more hashes is never checked, with the new step code `too_large`.
  - **Added to the lead's choice:** only a run with the full share checks a link past the share. 450 hashes took about 5 ms more in the harness, so such a link can end a run on the Free plan. The next run has half of the share, and without this rule the same link would be its first link again and would end every run, and link health and the older Fathom days, which come after this step, would never run. Now the link is left out with the new step code `share`, the links behind it are checked, and it is tried again when the share is full (after two runs that end). At most one run in three can be ended by it. The admin shows `share` and `too_large` as a failed step.
  - The lead's "never `ok` with an empty batch while links wait": the rules always take a link, so the case cannot happen; the step still returns `share` for it.
  - The hashes of a request are now made in one step, not link by link, which pays for the new rules in the cold run (see the numbers below).
- **K2, a user name in a destination.** Both parts of the lead's choice:
  - `checkDestination()` (`shared/link-rules.ts`) refuses a user name or a password. It is the one check of links, targeting destinations, A/B variants, bio URLs, and the importers, so a YOURLS link with a user name is now in the dry-run report as an invalid destination.
  - `canonicalize()` (`shared/safe-browsing.ts`) drops the user name, the password, and the port before the unescape step: from the parsed URL when the parser reads the text, else by the text (the authority ends at the first `/`, `?`, `#`, or `\`). A URL whose authority has no `@` and no `:` skips the parser (most stored destinations; the checks run has little CPU time). `https://a%2F@malware.example/landing` and `https://a%3F@malware.example/landing` are test vectors.
  - **Existing links can have a user name** (the old check allowed it). They keep working: the redirect does not check a stored destination again, the checks run hashes the right host now, and a save that sends the stored destination again is not refused (`changeLink()` checks only a destination that differs). The health check gives them `unknown` (`user_info`), as before.
- **K3, the older Fathom days.**
  - Own bytes: `CHECKS_FATHOM_OLD_BYTES_FREE` is 32 KB, and the whole run never reads more than twice `CHECKS_FATHOM_BYTES_FREE` (192 KB), which the yesterday step alone could read before. So the worst case of the bytes that a run parses is the same.
  - An answer that is too long is asked again for half of the days, the newest ones, down to one day. `fathom_state.span` keeps the number of days for the next calls, so a run does not start at 30 days again. With the Free values a run stops the older days after 2 answers that were too long (`CHECKS_FATHOM_SHORTER_FREE`; 10 with the Paid values) and goes on in the next run: an answer that is cut is not parsed, but it is a Fathom call of the 6.
  - One day that does not fit a full answer stores the state code `large` with `span` 1 (the step code `error`, a warning in the admin). Older days that got no byte, because the answers for yesterday were as long as a run may read in all, have the step code `share`.
  - Not changed: the yesterday step. An answer for yesterday that is longer than 96 KB still gets `large`, as before.
- **K4, a write after the owner changed the site.** The delete, the insert, and the state statement of `fathomWriteStatements()` and `fathomStateStatement()` have `EXISTS (… fathom_site_id IS ? AND fathom_event IS ?)`. A write for a site or an event that the domain no longer has changes nothing, and the run sees that from the 0 changes of the state statement.
- **K5 and follow-up 2, bio URLs.** Migration `0017` adds `bio_items.safety_checked_at`. A save checks the new and changed URLs and the stored URLs without a check time. With the Free values a save checks at most 20 URLs (`BIO_URL_CHECKS_FREE`): more new or changed URLs get `400` (`too_many_urls`), and stored URLs without a check take what is left of the 20, so a page of 50 URLs from before the key is checked by three saves. **Two choices of the build:** a stored URL that Google lists refuses the save (`422`), like a new one. And a save with no new or changed URL is saved also when Google does not answer (its URLs stay without a check time): they are on the page already, and a failure of Google must not stop a title change or an unpublish.
- **K6.** After a failed write, the count runs alone, and `budget` is stored only when the rows did not fit. A D1 error leaves the state as it was.
- **K7.** The comment of `CHECKS_WINDOW_MS` has both chunk times (30 and 75 seconds). R76 above and "Safe Browsing" in `docs/setup.md` say 4 to 10 links a day, and that a bulk request of 100 links takes 10 to 25 days.
- **Follow-up 3.** `checks_status.counts.refused` counts a Safe Browsing request that the sender did not send. It is not in `requests`.
- **F1, the rollback.** Read in Wrangler 4.170 and Cloudflare's docs: `wrangler deploy --tag` and `--message` set the version annotations `workers/tag` and `workers/message`; `wrangler versions view <id> --json` returns them. The **tag** is the mark, `clck-schema-NNNN` with the number of the last migration: it belongs to the version only, while a message is also copied to the deployment and a rollback writes its own. `scripts/deploy-worker.mjs` is the last step of `npm run deploy`. `npm run cf -- rollback` reads the tag of its target (without an ID: the version that Wrangler would choose, from `wrangler deployments list --json`, and it passes that ID on). Below `clck-schema-0011`, or without a tag, it shows what the version ignores and needs the exact text `turn off link rules` after `rollback`. `--yes`, an empty text, and any other text never confirm. **Limits:** a version that `wrangler secret put` made (each secret change makes one), the dashboard, or a plain `wrangler deploy` has no tag, so it needs the second text too; the docs say to pass the ID of a version that `npm run deploy` made. The tag was not sent to Cloudflare in this phase (no deploy): its format is 16 characters of letters, digits, and hyphens.
- **F2 and S5, the source tests.** See the commit. The walk found a real path: `src/routes/admin-api/reports.ts` imported `checksOn()` from `src/cron/checks.ts`, which loads the health check. No request could start a check through it, but the rule is now true for the whole graph: `checksOn()` is in `src/cron/checks-on.ts`.
- **F3.** `/admin/bio` is in both lists of `test/worker/routing.test.ts`. The routes worked: the tests passed when they were added.
- **F4.** See the commit. The helper `mockApi()` of the admin tests takes a handler that waits, for the test of a save that is running.
- **Follow-up 1.** `flagStale()` in `admin/src/links.ts`: a flag without a `valid_until` after now. The link screens, the badge, the row note, and the list warning then have no word of Google's advisory. `GET /admin/api/domains/{id}/links` has `flagged_valid` (the same index read as `flagged`).
- **The round 1 admin text** (checked with the `modern-web-guidance` skill, which round 1 did not load): the note of the daily lock said "100 tries today", but the count and the end of the lock are in UTC, so it now says "since 00:00 UTC". The number comes from `LINK_PASSWORD_DAY_MAX` in `shared/link-rules.ts`, which the Worker uses too. Nothing else had to change: the note says its state in words (not by color alone), "Unlock now" uses `aria-disabled` with a guard, the error is `role="alert"`, and the focus moves to the result after an unlock.
- **F5, F6, F7.** `docs/setup.md`: 6 Fathom calls (200 with the Paid values) in "Plan limits"; the two root paragraphs are in "10. Set the root", and the Deploy-button sentence is at the end of "Update"; `vars set` names `LINK_HEALTH`; the deploy list names every reason for a stop; the Safe Browsing check after an update has the texts of the form. `wrangler.jsonc` and `.dev.vars.example` have the current descriptions.

CPU time of the checks run with the Free values, cold, measured again on 2026-12-02 with the harness of Task 15 (a copy with the new code; the median of 21 new processes for each number; the old code measured in the same session, on a busier machine than in Task 15):

| Case | Before round 2 | After round 2 |
|---|---|---|
| A normal day | 4.8 ms | 4.9 ms |
| Every Fathom answer as long as the run reads | 5.7 ms | 5.8 ms |
| The same, with older days to read (two answers cut, new) | not measured | 6.0 ms |
| A normal day whose first link has 450 hashes (new: before, such a link was never checked) | not measured | about 5 ms more than a normal day |

The first two rows differ by 0.1 ms, which is inside the spread of the runs (more than 1 ms between the fastest and the slowest process of a case in this session), so round 2 did not make them measurably slower. A first version of the new step, which made the hashes link by link, was 0.2 to 0.6 ms slower and was not kept. The numbers of Task 15 (4.3 ms and 5.6 ms) were measured on a quieter machine; the old code gave 4.2 to 4.4 ms and 5.1 to 5.4 ms earlier in this session. The last row is why a link past the share is checked only in a run with the full share.

Rows read: the Safe Browsing list still reads about 2 rows for each link of the install (`test/worker/read-budget.test.ts`). The flagged count of the links list reads the flagged links only, as before.

Test results: 1,997 tests in 80 files (1,964 before round 2). `npm run typecheck`, `npm run lint`, and `npm run build` pass.

Open questions for the owner:

1. **Links with a user name from YOURLS.** The importer now reports them as invalid destinations and does not import them. If `clck.io` has such links, they need a new destination before the move.
2. **A link of 450 hashes on the Free plan** can still end one run in three, and is then never checked (`share`). Options: keep it (it needs 15 long destinations in one link), or refuse a link with more than a number of hashes at save time with the Free values.
3. **Versions without a mark.** A secret change makes a version without a tag. A rollback to it asks for `turn off link rules` although its code may be current. Option for Phase 5: `npm run cf -- secrets set` through `wrangler versions secret put --tag` and `versions deploy`, so every version has the mark.
4. **A long answer for yesterday** (more than 96 KB with the Free values) still gets `large` and is asked again each day. The halving of K3 is in the older-days step only.

