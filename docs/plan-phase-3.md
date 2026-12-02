# CLCK build plan: Phase 3

This file is the output of "Task 1: Plan" in `docs/prompts/build.md`, done for Phase 3. It covers UTM templates, channel links, destination groups, QR codes, the EmDash contract, bulk create, webhooks, and the command palette.

Status: approved on 2026-12-01 under the owner's standing instruction to build every phase with the lead's recommendations. Revised the same day after an independent review (21 findings). Where the lead made a choice, the question says "Lead's choice".

How to read this file:

- Sections 1 to 5 are the plan. Section 6 has the measurements, the facts that were checked, the risks, and the open questions.
- Questions start at Q71, so they do not clash with Q1 to Q35 in `docs/plan.md` and Q36 to Q70 in `docs/plan-phase-2.md`. Risks start at R30.
- Where the spec is silent or contradicts itself, the plan does not decide. It marks the place with a question number, for example (Q71), and uses the recommended option so that the plan is complete. If you pick a different option, the marked parts change.
- The branch is `phase-3`. It starts at the tip of `phase-2` (pull request 2, not merged yet). Its pull request targets `phase-2` until pull request 2 is merged, then `main`. Migrations `0001` to `0006` count as released. Phase 3 does not edit them.
- Package versions, Cloudflare limits, and local measurements are from 2026-12-01. Check them again when the build starts.
- The plan was written against the `phase-2` branch at commit `6feb06e`. Phase 2 was getting its last review fixes at that time. Task 1 reads the merged code again before it starts.
- Words used in this plan:
  - **Channel**: a place where a link is shared, for example Bluesky. It sets `utm_source` and `utm_medium`, and it has a short slug ending.
  - **Main link**: the link that a request asks for.
  - **Channel link**: one more link for one channel, made together with the main link.
  - **Group**: the main link and its channel links. They share one destination (`destination_groups`).

## 1. Layout changes

New files are marked (new). All other files in the list change.

```
migrations/
  0007_templates_channels_groups.sql   (new) utm_templates, channels, destination_groups, links.channel
  0008_api_rows.sql                    (new) write_usage.api_rows (Q79)
  0009_webhooks.sql                    (new) webhooks, webhook_deliveries

shared/
  channels.ts                     (new) Rules for a channel: key, name, source, medium, suffix. The suggested channels.
  templates.ts                    (new) Rules for a template. Applies a template and a channel to UTM values. The `{slug}` value (Q75).
  schemas.ts                      `template`, `channels`, the bulk body, template and channel bodies
  link-rules.ts                   The slug of a channel link
  webhook-url.ts                  (new) The URL rules for a webhook (Q85). Used by the Worker and by the admin form.
  webhook-events.ts               (new) The event names and the click thresholds
  qr.ts                           (new) QR matrix to an SVG path and to a PNG file. No DOM. Runs in the browser and in Node.js tests.
  domain-tables.ts                Adds the Phase 3 domain tables

src/
  budget.ts                       `api_rows` in the used rows. The rows that a bulk request may write.
  links/
    service.ts                    `template`, `channels`, groups, get-or-create by external key
    create-many.ts                (new) One code path for a request that makes more than one link (channels, bulk)
    groups.ts                     (new) Group rules: shared destination, add a channel link
    templates.ts                  (new) Templates and channels: create, change, delete, list
  webhooks/                       (new)
    url.ts                        Checks a URL again before each send (shared/webhook-url.ts plus the install's own hostnames)
    sign.ts                       HMAC-SHA-256 signature and headers (Q82)
    events.ts                     Builds the outbox statement for an event. Renders the body of an event.
    deliver.ts                    Claims due deliveries, sends them, writes the results, counts the rows. Never throws, never logs.
    service.ts                    Create, change, new secret, delete, test
  cron/
    index.ts                      Adds the step `webhooks`
    rollup.ts                     Adds the click-threshold statement to a domain-day
    webhooks.ts                   (new) Sends due deliveries, inside the call limit, the send limit, and the write budget
    housekeeping.ts               Deletes old deliveries
    status.ts                     The step code `webhooks`
  db/
    templates.ts  channels.ts  groups.ts  webhooks.ts  webhook-deliveries.ts   (new)
    links.ts                      `channel`, `group_id`, list filters, the slug-prefix read, many-link insert
    domains.ts                    Domain removal also deletes templates, channels, groups, and webhooks
    write-usage.ts  clicks.ts     `api_rows` in the stop test
    types.ts                      New row types
  auth/events.ts                  New event types
  reports/service.ts              The group part of a link report. Channel-link counts for a list page.
  routes/
    api-v1/
      index.ts                    `POST /links` with `template` and `channels`. `POST /links/bulk`. `GET /utm-templates`. Filters.
      openapi.ts                  The new routes and fields
    admin-api/
      app.ts                      Registers the new route files
      manage.ts                   Link routes: `template`, `channels`, add channels, `jump`, list options
      templates.ts                (new) Templates and channels
      webhooks.ts                 (new) Webhooks (owner)
      reports.ts                  The group part
    yourls.ts                     `shorturl` starts webhook deliveries (no other change)
    redirect.ts                   No change (Q72)

shared/importers/sql.ts           `api_rows` in the used rows
scripts/import-yourls.mjs         `api_rows` in the used rows

admin/src/
  app.tsx                         Route `/admin/templates`. The command palette. The `Ctrl+K` and `⌘K` key.
  state.tsx                       A destination that the palette hands to the new-link form
  links.ts                        `group_id`, `channel`, channel-link counts
  qr-download.ts                  (new) Starts a file download from a Blob
  components/
    qr.tsx                        (new) The QR code as inline SVG. Two modes: with downloads and options (links), and display only (the TOTP code).
    palette.tsx                   (new) The command palette
    channel-picker.tsx            (new) Checkboxes for channels, used by the form and by "Add channel"
    sidebar.tsx                   "UTM templates". The "Jump to" button.
  screens/
    Templates.tsx                 (new) UTM templates and channels
    LinkForm.tsx                  Three UTM modes, channels, "Links to create", "Save as template", QR code
    LinkDetail.tsx                "Channel links" card, "Add channel", "QR code"
    Links.tsx                     "Quick shorten" (Q90). Channel links folded under their main link (Q92).
    Domains.tsx                   Uses the webhooks card
    domains/Webhooks.tsx          (new) Webhooks for the domain (owner)
  styles/components.css  layout.css

test/
  worker/  templates.test.ts  channel-links.test.ts  emdash.test.ts  bulk.test.ts
           webhooks.test.ts  webhook-delivery.test.ts  webhook-privacy.test.ts          (new)
           api-v1.test.ts  links-service.test.ts  redirect.test.ts  cron.test.ts  budget.test.ts
           reports.test.ts  roles.test.ts  migrations.test.ts  schema.test.ts  clicks.test.ts
           import-api.test.ts  yourls.test.ts  helpers/db.ts
  node/    webhook-url.test.ts  templates.test.ts  qr.test.ts                            (new)
           db-scope.test.ts  docs.test.ts  import-cli.test.ts
admin/test/  templates.test.tsx  link-form.test.tsx  qr.test.tsx  webhooks.test.tsx  palette.test.tsx   (new)
             links.test.tsx  link-detail.test.tsx  sidebar.test.tsx

wrangler.jsonc                    The comment on the cron line. `global_fetch_strictly_public` (Q85).
package.json                      No new package
docs/setup.md  README.md  AGENTS.md  .claude/skills/deploy-to-cloudflare/SKILL.md
docs/spec.md                      Only the changes that the answers in section 6 approve
```

Rules for the layout (added to the Phase 1 and Phase 2 rules):

- Only `src/webhooks/deliver.ts` calls `fetch()` for a webhook. A test reads the source files and fails when another file in `src/webhooks/` or `src/cron/` calls `fetch(`.
- Only `src/webhooks/events.ts` builds the body of a webhook. It takes link fields from a fixed list. It never gets the request, so it cannot read a header.
- `utm_templates`, `channels`, `destination_groups`, `webhooks`, and `webhook_deliveries` are in `DOMAIN_TABLES`. So the Phase 1 test checks every SQL statement on them for `domain_id`.
- A request that makes more than one link goes through `src/links/create-many.ts`. The single-link path of Phase 1 stays as it is.
- No statement of a group write uses a value that an earlier query of the request read. The group of a link, its destination, and "this link has no group yet" are read inside the statement, by sub-select from the link row. A statement that must not run on changed data is guarded by a gate statement that fails the batch, in the way of `gateStatement` in `shared/importers/sql.ts`.
- The group ID, the webhook ID, and the delivery ID are random 53-bit numbers that the Worker makes, like the click ID of Phase 2. So every statement of a batch can bind the ID, and no statement reads `last_insert_rowid()`.
- New tables get no `CHECK` list on a column whose list can grow (webhook events, delivery status and codes). The code checks these values.
- The random source and the clock of the webhook code come from one small object that tests replace. The tests replace `fetch` too. No test sends a request to the network.

## 2. D1 schema for Phase 3

Three new migration files. They add five tables, one index on an old table, and two columns (`links.channel` and `write_usage.api_rows`). No table is rebuilt.

Checked first:

- `links.group_id` exists since `0001`, without a foreign key. A foreign key cannot be added without a rebuild of `links`. So `group_id` gets none. The code writes a `group_id` only together with its group row, in one batch, and a test helper looks for links without a group row.
- `links.source` has `emdash`. Channel links use the source of their request. No new source.
- `ALTER TABLE … ADD COLUMN` with a constant default writes no row. A `CHECK` on the new column that names another column (`group_id`) is accepted by the local D1, and it refuses a row with a channel and no group (measured). The partial index on `links` reads every link one time (measured: 5,214 rows read at 5,214 links).
- All three files applied to a local D1 database on top of `0001` to `0006` (Wrangler 4.170.0, `wrangler d1 migrations apply DB --local` in a scratch folder).

### `migrations/0007_templates_channels_groups.sql`

```sql
-- CLCK Phase 3: UTM templates, channels, and destination groups.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- A channel of a domain (Q71), for example Bluesky. A channel link gets the channel's
-- utm_source and utm_medium, and its slug is "<main slug>-<suffix>".
-- `key` never changes: it is part of the EmDash external keys.
CREATE TABLE channels (
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  key         TEXT    NOT NULL,                      -- a-z, 0-9, and "-". 1 to 30 characters.
  name        TEXT    NOT NULL,                      -- shown in the admin, for example "Bluesky"
  source      TEXT    NOT NULL,                      -- utm_source, lowercase
  medium      TEXT,                                  -- utm_medium, lowercase
  suffix      TEXT    NOT NULL,                      -- a-z and 0-9. 1 to 10 characters.
  position    INTEGER NOT NULL DEFAULT 0,            -- the order in lists
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (domain_id, key)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX channels_domain_suffix ON channels (domain_id, suffix);

-- A UTM template of a domain. The value columns have the names of spec section 6.
-- A value can be the text "{slug}": the slug of the main link (Q75).
CREATE TABLE utm_templates (
  id          INTEGER PRIMARY KEY,
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  name        TEXT    NOT NULL,
  source      TEXT,
  medium      TEXT,
  campaign    TEXT,
  term        TEXT,
  content     TEXT,
  extra       TEXT,                                  -- JSON object of custom parameters
  channels    TEXT    NOT NULL DEFAULT '[]',         -- JSON array of channel keys: the channels that the admin form selects
  created_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX utm_templates_domain_name ON utm_templates (domain_id, name COLLATE NOCASE);

-- A main link and its channel links. `destination` is the destination of every link of
-- the group. Every writer keeps links.destination equal to it, in the same batch (Q72).
-- `id` is a random 53-bit number that the Worker makes.
CREATE TABLE destination_groups (
  id           INTEGER PRIMARY KEY,
  domain_id    INTEGER NOT NULL REFERENCES domains (id),
  name         TEXT    NOT NULL,                     -- the slug of the main link when the group was made
  destination  TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

-- The channel key of a channel link. NULL for a main link and for a link without a group.
-- A channel link is always in a group.
ALTER TABLE links ADD COLUMN channel TEXT CHECK (channel IS NULL OR group_id IS NOT NULL);

-- A group has one main link and one link for each channel. Deleted links count, as slugs
-- do. The index also finds the links of a group. Only links in a group have a row in it.
CREATE UNIQUE INDEX links_group_channel ON links (domain_id, group_id, ifnull(channel, ''))
  WHERE group_id IS NOT NULL;
```

### `migrations/0008_api_rows.sql`

```sql
-- CLCK Phase 3: the rows that bulk create wrote on one day (Q79). The stop test of the
-- clicks, the daily job, and the imports add this column to the used rows.
ALTER TABLE write_usage ADD COLUMN api_rows INTEGER NOT NULL DEFAULT 0;
```

### `migrations/0009_webhooks.sql`

```sql
-- CLCK Phase 3: webhooks. Only the owner manages them.

-- `id` is a random 53-bit number that the Worker makes. The secret and the URL are
-- encrypted with a key from ENCRYPTION_KEY (AES-GCM), each bound to this ID and to its
-- column. Neither is stored in clear text. A URL can hold a token in its path or query.
CREATE TABLE webhooks (
  id                INTEGER PRIMARY KEY,
  domain_id         INTEGER NOT NULL REFERENCES domains (id),
  name              TEXT    NOT NULL,
  url_encrypted     TEXT    NOT NULL,                -- the full URL. https only (Q85).
  host              TEXT    NOT NULL,                -- the host of the URL, lowercase, for lists and audit rows
  events            TEXT    NOT NULL,                -- space-separated event names
  secret_encrypted  TEXT    NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  disabled_reason   TEXT,                            -- NULL, owner, failures, or gone
  failures          INTEGER NOT NULL DEFAULT 0,      -- failed sends in a row
  failing_since     INTEGER,                         -- the first failed send after the last good one
  last_code         TEXT,                            -- an HTTP status or a fixed code. Never a response body.
  last_attempt_at   INTEGER,
  last_success_at   INTEGER,
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;
CREATE INDEX webhooks_domain ON webhooks (domain_id);

-- One row for each event and webhook (the outbox, Q84). The row is written in the same
-- batch as the change that it reports. `subject` names what changed: slugs or a link ID,
-- field names, and for a click threshold the numbers. No IP address, no user agent, no
-- referrer. The body of the request is made from the link rows when it is sent.
-- `id` is the same for every webhook of one event. It is the `webhook-id` of the request.
CREATE TABLE webhook_deliveries (
  domain_id        INTEGER NOT NULL REFERENCES domains (id),
  webhook_id       INTEGER NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  id               INTEGER NOT NULL,
  event_type       TEXT    NOT NULL,
  subject          TEXT    NOT NULL,                 -- JSON
  status           TEXT    NOT NULL DEFAULT 'pending', -- pending, delivered, failed
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  last_code        TEXT,
  created_at       INTEGER NOT NULL,
  first_attempt_at INTEGER,                          -- the 3 days of an event start here, not at created_at
  finished_at      INTEGER,
  PRIMARY KEY (domain_id, webhook_id, id)
) STRICT, WITHOUT ROWID;
-- Only deliveries that are not finished have a row in this index.
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (domain_id, next_attempt_at)
  WHERE finished_at IS NULL;
-- For the list of the last 20 deliveries of a webhook, and for the send order.
CREATE INDEX webhook_deliveries_recent ON webhook_deliveries (domain_id, webhook_id, created_at);
```

### Notes

- The five new tables are small. They keep their foreign keys to `domains`, like the small tables of Phase 2. `links` has no foreign key to them, so a later rebuild of `links` is not affected ("Rebuild notes" in `docs/plan-phase-2.md`).
- Domain removal (only for a domain with no links) also deletes the domain's rows in `webhooks` (its deliveries go with it), `utm_templates`, `channels`, and `destination_groups`, with the same guard as the Phase 1 statements, before the domain row.
- `settings` gets no new key.
- `auth_events` gets these types, with the host of the webhook URL as `target`, never a full URL and never a secret: `webhook_created`, `webhook_changed`, `webhook_secret_made`, `webhook_removed`, and `webhook_disabled`.
- The test helper `resetDb()` gets the new tables in an order that respects the foreign keys.
- The migration test of Phase 2 gets rows for the Phase 2 tables and applies `0007` to `0009` on top. It checks that every row is still there, that `links.channel` is NULL and `write_usage.api_rows` is 0 on old rows, and that `PRAGMA foreign_key_check` returns no row.
- Limits that the code checks: 20 channels and 50 templates for each domain, 10 channels in one request, 5 webhooks for each domain.
- The index `webhook_deliveries_recent` costs 1 more written row when a delivery is made and 1 when it is deleted (measured: 3 rows for a new delivery, not 2). The list of the last 20 then reads 20 rows, not every delivery of the webhook.

## 3. Route changes

Only new and changed routes. The order of spec section 5 does not change.

### Redirect path (step 7)

No change. The response still needs the one lookup query of Phase 1, and that query does not change (Q72).

- A link in a group has the group's destination in its own `destination` column. Every writer keeps both equal in one batch. So the redirect reads the destination of the group without a second query and without a join.
- Measured on the local D1: the lookup of a link in a group reads 2 rows, the same as today. With a join on `destination_groups` it reads 3.
- The Phase 2 test "the response needs one query, and every other statement runs inside `waitUntil`" stays as it is and must pass with links that are in a group.

### Groups: one destination for the links of a group

Every group statement finds its group inside SQL. The Phase 1 code reads the link first and writes after (`changeLink()` in `src/links/service.ts` reads `before`, then calls `updateLink()`). A value from that read can be old when the batch runs, for example when another request puts the link into a group in between. So no group statement binds a `group_id` or a destination that the request read before.

- **A change of the destination of a link.** The same statements run for every link, in a group or not. One batch (one transaction):
  1. `INSERT INTO destination_history … SELECT domain_id, id, destination, … FROM links WHERE domain_id = ?1 AND deleted_at IS NULL AND destination <> ?3 AND (id = ?2 OR group_id = (SELECT group_id FROM links WHERE domain_id = ?1 AND id = ?2))`: one history row for the link and for each other link of its group, with the destination before the change, `changed_by`, `source`, and `changed_at`. This is the Phase 1 rule for one link, applied to each link of the group.
  2. `UPDATE links SET destination = ?3, updated_at = ? WHERE domain_id = ?1 AND (id = ?2 OR group_id = (SELECT group_id FROM links WHERE domain_id = ?1 AND id = ?2))`. Deleted links of the group change too, so every link of a group always has the group's destination.
  3. `UPDATE destination_groups SET destination = ?3, updated_at = ? WHERE domain_id = ?1 AND id = (SELECT group_id FROM links WHERE domain_id = ?1 AND id = ?2)`. For a link without a group it changes no row.
  4. The other fields of the patch, on the one link.
  - A request that puts the link into a group just before this batch is seen by it, because the sub-select runs inside the batch. D1 runs one write transaction at a time.
- So the EmDash rule "`PATCH /links/{id}` with the new destination for each link" works as written: the first `PATCH` moves the group, and the next ones find the same destination and change nothing (no new history row).
- **A new group for a main link that exists** ("Add channel", or a publish again with channels for a link that has none). One batch:
  1. `INSERT INTO destination_groups (id, domain_id, name, destination, …) SELECT ?G, domain_id, slug, destination, … FROM links WHERE domain_id = ? AND id = ?main AND group_id IS NULL AND channel IS NULL AND deleted_at IS NULL`. The destination comes from the link row, not from the request.
  2. `UPDATE links SET group_id = ?G WHERE domain_id = ? AND id = ?main AND group_id IS NULL`.
  3. A gate statement that fails the batch when the main link's `group_id` is not `?G` now. So when another request made the group first, nothing of this batch is written, and the request starts its next round, in which the link has a group.
  4. The channel links (next point).
- **A new channel link** takes its group and its destination from the main link row inside the insert: `INSERT INTO links (…, group_id, destination, channel, …) SELECT …, m.group_id, m.destination, ?channel, … FROM links m WHERE m.domain_id = ? AND m.id = ?main AND m.group_id IS NOT NULL AND m.channel IS NULL AND m.deleted_at IS NULL`. It never binds a group ID or a destination. A gate statement fails the batch when an insert made no row.
- **A new main link with channels**: the group row, the main link (with the new group ID), and the channel links (by sub-select from the main link, found by its slug) are one batch. No other request can see the main link before the batch ends.
- Measured on the local D1: two group batches for the same main link, with two group IDs. The second fails as a whole. One group row exists, and the main link and its channel link have that group.
- A test helper `groupErrors()` returns a line for each link whose destination is not the group's destination, each `group_id` without a group row on the same domain, each `channel` without a `group_id`, and each group without exactly one main link. The tests that write groups call it at their end.
- A link cannot leave a group or move to another one in Phase 3.
- **Deleting a main link** deletes its channel links too, in one batch (Q98): `UPDATE links SET deleted_at = ?, updated_at = ? WHERE domain_id = ?1 AND deleted_at IS NULL AND (id = ?2 OR (group_id = (SELECT group_id FROM links WHERE domain_id = ?1 AND id = ?2 AND channel IS NULL)))`. One `links.deleted` event names every deleted link. Deleting a channel link deletes only that link. The admin confirm dialog says "This also deletes 4 channel links."

### REST API (step 4)

| Method | Path | Scope | Notes |
|---|---|---|---|
| POST | `/links` | `links:write` | Changed. New fields: `template` (template ID) and `channels` (list of channel keys). The response lists every link, the main link first. See below. |
| POST | `/links/bulk` | `links:write` | New. `{ "links": [ … ] }`, each item as for `POST /links`. At most 100 links for one request, channel links counted. All or nothing (Q78). Checks the write budget. |
| GET | `/links` | `links:read` | Changed. New filters `group` (group ID) and `channel` (channel key). |
| GET, PATCH | `/links/{id}` | as before | Changed. A link has `group_id` and `channel`. A `PATCH` of `destination` on a link in a group changes the group (see above). |
| DELETE | `/links/{id}` | `links:write` | Changed. Deleting a main link also deletes its channel links (Q98). |
| GET | `/links/{id}/stats` | `stats:read` | Changed. For a link in a group, adds `group`: the links of the group with their clicks in the range, and the total. |
| GET | `/utm-templates` | `links:read` (Q80, lead's choice) | New. `{ "templates": [ … ], "channels": [ … ] }` for this domain. |
| GET | `/openapi.json` | None | Adds all of this |

`POST /links` with `template` and `channels`:

1. The steps of a request: (a) read the links of the main key and of each derived channel key, (b) decide what must be made, (c) check the template and the channels, only when a link must be made, (d) write one batch, (e) on a `UNIQUE` error or a failed gate, read again and classify (point 9). At most 3 rounds.
2. `template`: the UTM values of the template are copied into a new link. Values in `utm` win over the template, field by field (Q75). `{slug}` in a template value becomes the slug of the main link. An unknown ID gets `400` (`unknown_template`), but only when the request must make a link. A request whose links all exist returns them, also when the template or a channel was deleted since (spec section 11: "Re-publish: the same keys return the existing links").
3. `channels`: for each key, one more link (Q73). Its slug is `<main slug>-<suffix>` (Q74). Its `utm_source` and `utm_medium` come from the channel and win over the template and over `utm`. Its other fields (destination, title, tags, status code, query mode, the other UTM values) are those of the main link. A key that is given two times counts one time. An unknown key gets `400` (`unknown_channel`) only for a channel link that must be made. A channel link that exists is returned, also when its channel row is gone.
4. With no `channels`, no channel link and no group is made, also when the template lists channels. The channel list of a template only selects the checkboxes of the admin form. An API client names its channels in each request.
5. External keys: with `external_key = K`, the channel link of channel `c` gets the key `K:c`. This is the EmDash contract (`emdash:<siteId>:<postId>` and `emdash:<siteId>:<postId>:<channel>`). `K` plus the longest channel key must fit in 200 characters.
6. Derived keys and client keys are in one namespace, so the code checks the kind of each link that it finds:
   - The link of the main key `K` has `channel IS NOT NULL` (the client sent a key that is the derived key of a channel link, for example `emdash:1:2:bluesky`): `409` (`external_key_is_channel_link`). A channel link is never used as a main link.
   - The link of a derived key `K:c` is not in the group of the main link, or its `channel` is not `c` (another request used that text as its own key): `409` (`external_key_taken`), with the key in the message. Nothing is made.
   - "Add channel" in the admin on a link with `channel IS NOT NULL` gets `400` (`not_a_main_link`).
7. Get or create (Q76). For the main key and for each channel key:
   - The link exists: it is returned as it is and nothing of it changes.
   - The link does not exist: it is made. When the main link exists, a new channel link joins the group of the main link and takes the group's destination, inside the insert. The `destination` of the request is not used then.
   - The main key belongs to a deleted link: `409` (`external_key_deleted`), as in Phase 1.
   - A channel key belongs to a deleted link: that channel is not made again. The response names it in `skipped`. The other links are made.
8. One batch for all new rows, with the statements of "Groups" above: a gate for the write budget (point 12), the group row, the link rows, the `link_totals` rows, the tags, the outbox rows for webhooks, and the row count for `write_usage.api_rows`. A failed statement rolls the whole batch back (measured: the group row is gone after a `UNIQUE` error on a link).
9. After a failed round, the request reads the slugs and the keys again and classifies the failure. It never guesses from the error text:
   - Every key now has a link of the right kind: return them (`200`). Another request made them.
   - Some keys have links now: make only the rest in the next round.
   - A slug that the client fixed, or a channel slug derived from it, belongs to another link: `409` (`slug_taken`), with the slug in the message.
   - A derived key belongs to another link: `409` (`external_key_taken`).
   - Only a random slug or a random group ID was taken: make new random values and try again.
   - The main link got a group in between (the gate failed): the next round adds to that group.
   - After 3 rounds with no result: `503` (`try_again`). Never `slug_taken` for a slug that the client did not choose.
10. The response is `{ "links": [ … ], "skipped": [ … ] }`. Each link has `created` (true or false). The status is `201` when at least one link was made, else `200`. A request that repeats and finds every link gets `200` and writes nothing.
11. A slug that is taken, reserved, or not valid, for the main link or for a channel link, fails the whole request. Nothing is made. Without `external_key`, a channel link has no key, and a second request makes new links or gets `409` for a taken slug, as any request without a key.
12. The write budget (Q79, lead's choice). A request that goes through `create-many.ts` (channels, "Add channel") counts its rows before the write, as bulk create does, and adds them to `write_usage.api_rows` in the same batch. It may use the reserve of 5,000 rows. The gate statement, first in the batch, fails the batch when `click_rows + import_rows + cron_rows + api_rows + rows` would pass the full `D1_WRITE_BUDGET`. The answer is then `429` with `Retry-After` and the code `budget_reached`. A request for one link without channels stays on the Phase 1 path: at most 66 rows, not counted, never refused.

`POST /links/bulk`:

- The body can have at most 512 KB (`413`). At most 100 links after the channel links are counted (`400`, `too_many_links`).
- All or nothing: every item is checked with the link rules first. Then one read finds existing keys, taken slugs, and today's used rows. Then one batch writes every new link. An item that fails any check fails the request, and nothing is written. The error lists every failed item: `{ "error": { "code": …, "items": [ { "index": 3, "field": "slug", "code": "slug_taken", "message": … } ] } }`.
- An item whose key exists returns the existing link (`created: false`), as in `POST /links`. So a bulk request can run again after a failure. Points 2, 3, 6, 7, and 9 of `POST /links` hold for each item.
- Duplicates are checked on the expanded lists: every slug (main and channel slugs) and every key (main and derived keys) of the request must be there one time. Item A's derived key or channel slug that is equal to item B's own key or slug gets `400` (`duplicate_in_request`) with both indexes.
- The rows are counted before the write, as an upper bound: for each new link 7 rows (row, three index rows, the group index row, the `link_totals` row and its index row) and 3 for each tag, plus 1 for each new group and 3 for each outbox row. The same batch adds this number to `write_usage.api_rows`.
- The budget test is one gate statement, first in the batch, as in Phase 2 (`gateStatement` in `shared/importers/sql.ts`): it fails when the counted rows do not fit, so the whole batch rolls back. No insert has its own condition, because an insert that silently writes nothing would break "all or nothing". The budget is that of an import (`docs/plan-phase-2.md`, "Write budget"): `D1_WRITE_BUDGET` minus the reserve, minus the rows used today, minus the clicks that can still come today, and minus the daily job when it has not run today. A request that does not fit gets `429` with `Retry-After` (the seconds to 00:00 UTC) and the code `budget_reached`. With `D1_WRITE_BUDGET=0` there is no test.
- `POST /links` with channels is counted too, against the full budget (point 12 above). A request for one link without channels is a small write, as in Phase 1.
- D1 calls: 1 read, 1 write, and 2 more for each extra round. Measured for 100 links with keys and 2 tags each: 1,200 rows written and 1,400 read in the write batch, 401 rows read in the check, 19 ms on the local D1.

What the EmDash panel (`EmDashPanel.dc.html`) needs, and where it gets it:

| Panel part | From |
|---|---|
| Main link with a copy button | `POST /links` (stored by the plugin), or `GET /links/{id}` |
| "2,914 clicks … last 30 days" | `GET /links/{id}/stats`. Conversions are Phase 4 (Fathom). |
| Channel links with clicks | `group.links` of `GET /links/{id}/stats`: one call for the whole group |
| "template: Article launch" | `GET /utm-templates` |
| "Add channel" | `POST /links` again with the same key and one more channel |
| "Create links when the post is published" | `POST /links` with `destination`, `template`, `channels`, `external_key` |
| "Update destination when the permalink changes" | `PATCH /links/{id}` for each link. The first call moves the group. |
| "Show QR code in the post footer" | Not from the API. CLCK makes QR codes in the browser only (spec section 3). The plugin makes its own from `short_url`. |
| "Re-publishing does not make duplicate links." | Get or create by external key |
| Old posts | `POST /links/bulk` |

### YOURLS-compatible API (step 5)

No new action. `shorturl` makes one link as before, and it now writes the outbox rows for `links.created`.

### Admin API (step 3c)

All paths start with `/admin/api`. "Member", "Editor", and "Owner" are the roles of Phase 2 (`src/auth/access.ts`). A user who is not a member of the domain gets `404`.

| Method | Path | Who | Use |
|---|---|---|---|
| GET | `/domains/:domainId/channels` | Member | The channels of the domain |
| POST | `/domains/:domainId/channels` | Editor (Q88) | Make a channel |
| POST | `/domains/:domainId/channels/suggested` | Editor | Add the six suggested channels that are missing (Q71) |
| PATCH | `/domains/:domainId/channels/:key` | Editor | Change name, source, medium, suffix, position. The key never changes. Links that exist do not change. |
| DELETE | `/domains/:domainId/channels/:key` | Editor | Delete a channel. Links that exist stay as they are. |
| GET | `/domains/:domainId/utm-templates` | Member | The templates of the domain |
| POST | `/domains/:domainId/utm-templates` | Editor | Make a template (also "Save as template") |
| PATCH, DELETE | `/domains/:domainId/utm-templates/:id` | Editor | Change or delete a template. Links that exist do not change. |
| POST | `/domains/:domainId/links` | Editor | Changed: `template` and `channels`. The response has `link` (the main link) and `links` (all). |
| POST | `/domains/:domainId/links/:id/channels` | Editor | "Add channel": `{ "channels": [ … ] }`. Makes the group when the link has none. `400` for a channel link. Counted in `api_rows`. |
| DELETE | `/domains/:domainId/links/:id` | Editor | Changed: deleting a main link also deletes its channel links (Q98) |
| GET | `/domains/:domainId/links/:id` | Member | Changed: adds `group` (ID and the links of the group) |
| GET | `/domains/:domainId/links` | Member | Changed: `channels=fold` (default in the admin: no channel links, and each main link has `channel_links`, the number), `only`, or `all`. A search (`q`) always reads all. |
| GET | `/domains/:domainId/links/jump?q=` | Member | For the command palette: up to 8 links whose slug starts with `q` (Q89) |
| GET | `/domains/:domainId/links/:id/stats` | Member | Changed: adds `group` |
| GET | `/domains/:domainId/webhooks` | Owner | The webhooks of the domain: name, host, events, state, last result. No secret and no full URL. |
| POST | `/domains/:domainId/webhooks` | Owner, fresh session | Make a webhook. The secret is in the response one time. |
| PATCH | `/domains/:domainId/webhooks/:id` | Owner. A new URL, new events, or turning it on need a fresh session. | Change name, URL, events, or on and off |
| POST | `/domains/:domainId/webhooks/:id/secret` | Owner, fresh session | Make a new secret. It is in the response one time. The old one stops at once. |
| POST | `/domains/:domainId/webhooks/:id/test` | Owner | Send the event `webhook.test` now, through the outbox. The response has the HTTP status or the fixed code. `409` for a webhook that is off. |
| GET | `/domains/:domainId/webhooks/:id/deliveries` | Owner | The last 20 deliveries: event, time, attempts, status, code. No body. |
| GET | `/domains/:domainId/webhooks/:id` | Owner, fresh session | One webhook with its full URL (decrypted). Never the secret. |
| DELETE | `/domains/:domainId/webhooks/:id` | Owner | Delete a webhook and its deliveries. The owner types the host of the webhook, and the server checks it. An empty text never passes. The `auth_events` row is written first (Q95). |

- Turning a webhook off and deleting it need no fresh session, because they only take access away. This is the rule of the invite revoke in Phase 2. Deleting needs the typed host.
- Deleting a template or a channel uses a confirm dialog, like a link delete in Phase 1. Nothing that redirects is lost.
- The `Origin` check of Phase 1 covers every route that changes data.
- Every response has `Cache-Control: no-store`, like every admin API response.

### Admin screens

| Path | Screen | Who |
|---|---|---|
| `/admin/templates` | UTM templates and channels. No mockup. Cards in the style of `Domains.dc.html`. | Member reads, editor changes |
| `/admin/links/new`, `/admin/links/:id` | Changed (`Create.dc.html`) | Editor |
| `/admin/links/:id/stats` | Changed (`LinkDetail.dc.html`): channel links, QR code | Member |
| `/admin/domains` | Changed: a "Webhooks" card in the settings of a domain | Owner |

### Webhooks

Events (Q81):

| Event | When | `data` |
|---|---|---|
| `links.created` | A request made links (admin, REST, bulk, YOURLS `shorturl`). Not an import. | `links`: at most 25 links and at most 64 KB of link text (counted when the event is made). A larger request makes more events. |
| `links.updated` | A link changed. A change of a group's destination is one event with every link of the group. | `links`, `changed` (field names), and `previous_destination` when the destination changed |
| `links.deleted` | A link was deleted. A deleted main link and its channel links are one event. | `links` |
| `link.click_threshold` | The daily job rolled up a day in which the all-time clicks of a link passed 100, 1,000, 10,000, 100,000, or 1,000,000. The number is the one of the links list: without bots, with the YOURLS offset and the imported clicks. | `link` (`id`, `slug`, `short_url`), `threshold`, `clicks`, `day` |
| `webhook.test` | The owner selects "Send test event". Only for that webhook. | Empty |

The request:

```
POST <url>
Content-Type: application/json
User-Agent: CLCK-Webhooks/1
webhook-id: msg_<delivery id>
webhook-timestamp: <Unix seconds of this attempt>
webhook-signature: v1,<base64 of HMAC-SHA-256(secret, "<webhook-id>.<webhook-timestamp>.<body>")>

{ "type": "links.created", "timestamp": "2026-12-01T08:02:11.000Z", "domain": "clck.io", "data": { … } }
```

- This is the Standard Webhooks form (Q82), so the receiver can use an existing library. `webhook-id` is the same for every attempt of one event, so the receiver can drop a repeat. The secret is `whsec_` plus 32 random bytes in base64.
- The body is built again for each attempt, from the link rows as they are then. So two attempts of one event have the same `webhook-id` and can have different bodies. `timestamp` in the body is the time of the event and does not change. `docs/setup.md` says: drop a repeat by `webhook-id`, and do not compare bodies.
- A body over 256 KB is not sent. The delivery ends with the code `too_large`. The 64 KB rule of `links.created` keeps a normal event far under it.
- Cloudflare adds its own headers to a request of a Worker, for example `CF-Worker` with the name of the zone, and `CF-Connecting-IP` with an address of Cloudflare. The app cannot remove them. `docs/setup.md` lists them. None of them is a value of a visitor.
- A link in a body has only these fields: `id`, `slug`, `short_url`, `destination`, `title`, `status_code`, `query_mode`, `utm`, `tags`, `source`, `external_key`, `group_id`, `channel`, `created_at`, `updated_at`, and `deleted_at` for a deleted link. Never `note` (it is private), never `created_by`, never an email address.
- No body has an IP address, a user agent, a referrer, a country, or any other value of one click. `link.click_threshold` has numbers only. A test sends clicks with known IP headers, runs the daily job, and reads every outbox row and every request body for these values.
- The request has no cookie and no `Authorization` header, and no header of the request that started it.

The URL rules (Q85), checked when the webhook is saved and again before every send:

- `https:` only. No user name or password in the URL. No port other than 443. No fragment. At most 2,048 characters.
- The rules read `new URL(url).hostname`. The URL parser keeps a dot at the end (`https://localhost./` gives `localhost.`, checked in Node.js), so the rules refuse a hostname that ends in `.` and a hostname with an empty label (`a..b`). Without this, `localhost.`, `foo.internal.`, and `clck.io.` would pass the next two rules.
- The host is a DNS name with at least one dot. Not an IP address in any form (the URL parser turns forms such as `0x7f.1` and `2130706433` into `127.0.0.1` first, checked in Node.js, and then the address is refused). Not `localhost`, and not a name that ends in `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`, `.test`, `.invalid`, `.example`, `.onion`, or `.arpa`.
- Not a hostname of this install (a row of `domains`), so a webhook cannot call the app itself.
- `redirect: "manual"`. A `3xx` answer is a failed send with the code `redirect`. The `Location` is not read.
- Time limit 5 seconds (`AbortSignal.timeout(5000)`). The body of the answer is not read: it is cancelled. Only the status is kept.
- `wrangler.jsonc` gets the compatibility flag `global_fetch_strictly_public`, so a request to a host of the same Cloudflare zone goes through Cloudflare's front door (WAF, Access) and not directly to the zone's origin server.
- A Worker cannot look up DNS before `fetch()`, so the app cannot check the address that a name points to (R33).
- The URL is stored encrypted (`encrypt(env, url, "webhook-url:<id>")`), because a URL can hold a token. The clear column `host` is for the list, the audit rows, and the typed confirm. The full URL goes only to an owner with a fresh session (`GET /webhooks/:id`). Before a send, the URL is decrypted and the rules run on it again. A URL that cannot be decrypted ends the send with `secret_error`.

Delivery (Q83, Q84):

1. The change and its outbox rows are one batch. The outbox statement is `INSERT INTO webhook_deliveries … SELECT … FROM webhooks WHERE domain_id = ? AND active = 1 AND <the event is in events>`. With no webhook it writes 0 rows and reads 0 rows (measured). So an event exists exactly when its change was saved.
2. When the statement wrote rows, the route calls `ctx.waitUntil(deliverDue(domain))` after the response is made. The response never waits for a send. The redirect path is not involved.
3. `deliverDue` claims due rows with one statement:

   ```sql
   UPDATE webhook_deliveries
   SET attempts = attempts + 1, first_attempt_at = COALESCE(first_attempt_at, ?now),
       next_attempt_at = <the time of the next retry>
   WHERE (domain_id, webhook_id, id) IN (
     SELECT q.domain_id, q.webhook_id, q.id FROM webhook_deliveries q
     JOIN webhooks w ON w.domain_id = q.domain_id AND w.id = q.webhook_id AND w.active = 1
     WHERE q.domain_id = ?domain AND q.finished_at IS NULL AND q.next_attempt_at <= ?now
       AND q.attempts < 6
       AND <the write budget has room for the rows of this claim and its results>
     ORDER BY q.next_attempt_at LIMIT ?n)
   RETURNING …
   ```

   - The `LIMIT` is in the sub-select, not on the `UPDATE`. `UPDATE … LIMIT` ran on the local D1, but it needs a compile option of SQLite that production D1 may not have, so the plan does not use it. The form above ran on the local D1: 10 of 60 due rows claimed, 20 rows written.
   - Two invocations at the same time cannot both claim a row. A Worker that dies after the claim leaves the row for the next retry.
   - The claim also takes due retries of the same domain. At most 20 sends for one invocation (the Free plan allows 50 requests to other hosts).
   - The budget (Q79, lead's choice): the claim and its results are counted in `write_usage.api_rows` (5 rows for each delivery: 2 for the claim, 1 for the result, 1 for the webhook row, 1 spare), in the batch that writes the results. They may use the reserve. When the count would pass the full `D1_WRITE_BUDGET`, the claim takes no row, nothing is sent, and the rows wait for the daily job of the next day.
4. It reads the webhooks and the links of the subjects (one batch), decrypts each URL, runs the URL rules again, builds each body, and signs it. The deliveries of one webhook are sent one after the other, oldest `created_at` first, so a receiver gets the events of one request in order. Up to 5 webhooks are sent to at the same time (Workers allow 6 open connections). A failed send does not hold back the later events of the webhook, so the order across retries is not kept. `docs/setup.md` says so, and names `timestamp` and `updated_at` for a receiver that needs an order.
5. One batch writes the results: `2xx` sets `delivered`. Every other answer, a redirect, a timeout, a network error, a URL that the rules now refuse (`blocked_url`), a body that is too large (`too_large`), and a secret or URL that cannot be read (`secret_error`) leave the row for a retry or set `failed`. `blocked_url`, `too_large`, and the sixth failed attempt set `failed` at once. The webhook row gets `last_code`, the times, and the failure counter.
6. Retries: after attempt 1 to 5, the next attempt is due after 1 minute, 10 minutes, 1 hour, 6 hours, and 24 hours. At most 6 attempts. A retry is sent by the next change on the domain that has an event, or by the daily job, whichever comes first. So a retry can be up to 24 hours late (R34).
7. Expiry: a delivery is set to `failed` with the code `expired` when its first attempt is 3 days old. The time counts from `first_attempt_at`, never from `created_at`. A row with `attempts = 0` never expires, so an event is never dropped before it was sent one time. On a domain with no other changes, the daily job alone gives an event its first send and then at least 3 more on the next days.
8. A webhook is turned off by the app (`disabled_reason`) when the receiver answers `410`, or when it has failed for 3 days and at least 5 sends in a row. Its open deliveries are set to `failed`. The owner sees a warning in the admin and turns it on again. The `webhook_disabled` audit row has no user.
9. The daily job (spec section 13, step 6) runs the same code with one claim for the whole install: the same statement with `q.domain_id IN (SELECT id FROM domains)` and one `LIMIT`, oldest first. So a domain with many rows cannot use the calls of the run, and no loop over domains is needed.
   - A round is 3 D1 calls (claim, read, results) and at most 40 sends. On the Free plan the run makes one round: 40 of the 50 requests to other hosts, and Phase 3 has no other request in the job. With `D1_WRITE_BUDGET=0` (the Workers Paid plan values of `docs/setup.md`), the run makes more rounds while the job has D1 calls left, at most 5 rounds (200 sends).
   - The step runs after the storage guard and before the housekeeping. The steps before it keep 3 calls free.
   - It checks the write budget first (5 rows for each send, in `cron_rows`) and sets the step code `budget` when the rows do not fit.
   - When due rows are left after the last round, the step code is `late`, and `cron_status` gets the number of rows that are still due. When rows expired or failed for the last time in the run, `cron_status` gets their number (`webhooks_failed`). The admin warning of Phase 2 shows both. Only numbers are stored.
10. Click thresholds: the batch of a domain-day gets one more statement after the `link_totals` update, only when the domain has an active webhook with this event (read in the work list).
    - The clicks of the day for each link come from the `daily_link_stats` rows that the same batch wrote just before, so the event uses the same number that went into `link_totals.sort_clicks`. `daily_link_stats` has no index on the day (its primary key is `(domain_id, link_id, day)`), so the statement takes the links of the day from the raw clicks of that day (`SELECT DISTINCT link_id … WHERE domain_id = ? AND day = ?`, one range of the primary key) and reads one `daily_link_stats` row and one `link_totals` row for each. Measured for 1,000 clicks on 50 links: 1,100 rows read.
    - It writes one outbox row for each link, threshold, and webhook where `sort_clicks - clicks of the day < threshold <= sort_clicks`. `sort_clicks` has the YOURLS offset and the imported clicks, as the links list does.
    - At most 100 rows for one domain-day. When the statement wrote 100 rows, `cron_status` counts the domain-day in `thresholds_capped`, so a cut is visible.
    - The delivery ID comes from the link ID and the threshold (a negative number, so it cannot be equal to a random ID). A second run of the same day makes no second row. An import does not go through the rollup, so an import makes no event.
11. "Send test event" writes one outbox row for that webhook (event `webhook.test`) and sends it in the request, through the same claim, URL rules, signature, and result code as every delivery. It is counted in `api_rows`. It gets `409` for a webhook that is off. It is tried one time: its row is finished after the send, with any result.
12. Housekeeping deletes deliveries 7 days after they finished.
13. Nothing is logged. A failed send stores a status or one of the fixed codes `timeout`, `network`, `redirect`, `blocked_url`, `too_large`, `secret_error`, `expired`. Never an error message and never a response body.

## 4. Phase 3 tasks

Each task ends in one commit. `npm run typecheck`, `npm run lint`, and `npm test` pass before each commit. Tasks run in this order. The owner's web rules apply to every admin task (tasks 6, 7, 8, 11, and 12): the task starts with the `modern-web-guidance` skill.

### Task 1: Schema for templates, channels, and groups

- **Files:** `migrations/0007_templates_channels_groups.sql`, `shared/domain-tables.ts`, `shared/channels.ts`, `shared/templates.ts`, `src/db/types.ts`, `src/db/domains.ts`, `test/worker/helpers/db.ts`, `test/worker/migrations.test.ts`, `test/worker/schema.test.ts`, `test/node/templates.test.ts`.
- **Does:**
  - Reads the merged Phase 2 code again and lists what changed since `6feb06e`.
  - Adds the schema of section 2 (file `0007`).
  - `shared/channels.ts`: the checks for a channel. Key `a-z 0-9 -`, 1 to 30 characters, no `-` at the start or end. Suffix `a-z 0-9`, 1 to 10. Source and medium by the UTM rules (lowercase, at most 200). The six suggested channels of `Create.dc.html`: Bluesky (`bluesky`, `social`, `bs`), Mastodon (`ma`), Newsletter (`newsletter`, `email`, `nl`), LinkedIn (`li`), Threads (`th`), Print / QR (`print`, `qr`, `qr`).
  - `shared/templates.ts`: the checks for a template (name 1 to 80 characters, values by the UTM rules, and `{slug}` as the only other value). `applyTemplate(template, utm, slug)` and `applyChannel(utm, channel)` return the UTM values of a link. The browser uses the same functions for the "Links to create" list.
  - Domain removal deletes the new tables' rows (the webhook tables come in Task 9).
  - With the recommendations of Q71, Q72, and Q75: updates spec sections 6 and 8.
- **Tests:** The migration test with rows of every Phase 1 and Phase 2 table. Section 17: no column with `ip` in its name. Every new domain table has `domain_id`. The index `links_group_channel` refuses a second main link and a second link of one channel in a group (measured: both refused). The `CHECK` on `links.channel` refuses a channel without a group (measured). `applyTemplate`: `utm` wins, `{slug}` becomes the slug in lowercase, a channel sets source and medium. A domain with templates and channels and no links can be removed.
- **Docs:** None.

### Task 2: Templates and channels on the server

- **Files:** `src/db/templates.ts`, `src/db/channels.ts`, `src/links/templates.ts`, `src/routes/admin-api/templates.ts`, `src/routes/admin-api/app.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `shared/schemas.ts`, `test/worker/templates.test.ts`, `test/worker/roles.test.ts`, `test/worker/api-v1.test.ts`.
- **Does:** The channel and template routes of section 3, and `GET /utm-templates`. A template's channel list keeps only keys that exist. A deleted channel is dropped from the lists when a template is read. Names are unique for a domain without case (`409`).
- **Tests:** Create, change, delete, and list for both. The limits (20 and 50). A viewer gets `403` on every route that changes data, and a user without a membership gets `404` (the loop tests of Phase 2 now cover the new routes). A template of domain A is not visible on domain B. Section 17: a token of another domain gets `403` on `GET /utm-templates`. A token with only `stats:read` or only `links:write` gets `403`. A token with `links:read` works (Q80). A change of a channel does not change a link that exists.
- **Docs:** `docs/setup.md`: a new section "UTM templates and channels". "Connect EmDash": the token gets the scopes `links:read`, `links:write`, and `stats:read`.

### Task 3: Channel links, groups, and the EmDash contract

- **Files:** `src/links/service.ts`, `src/links/create-many.ts`, `src/links/groups.ts`, `src/db/links.ts`, `src/db/groups.ts`, `shared/link-rules.ts`, `shared/schemas.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `src/routes/admin-api/manage.ts`, `test/worker/channel-links.test.ts`, `test/worker/emdash.test.ts`, `test/worker/links-service.test.ts`, `test/worker/redirect.test.ts`, `test/worker/import-api.test.ts`.
- **Does:**
  - `POST /links` with `template` and `channels`, as in section 3, for the REST API and the admin API. "Add channel" for the admin.
  - The many-link insert writes the links with one statement (`json_each`), the `link_totals` rows with one, and the tags with one. The join order is fixed with `CROSS JOIN`, with `json_each` as the outer table. (Measured: without it, the tag statement of 100 links read 516,407 rows. With it, 800.)
  - The group rules of section 3: every statement finds its group inside SQL, the gate statements, the shared destination, the history rows, the delete of a main link with its channel links, and `groupErrors()`. `changeLink()` and `updateLink()` change so that the destination statements never use the `group_id` of the row that was read before.
  - Existing keys are read first. The template and the channels are checked only for links that must be made. The kinds of the found links are checked (points 6 and 9 of section 3).
  - A link view gets `group_id` and `channel`. `GET /links` gets the filters `group` and `channel`, and the admin list gets `channels=fold|only|all` with the channel-link counts (one query on `links_group_channel` for the groups of the page).
  - The YOURLS reserved keywords (Q54) and the slug rules apply to channel slugs too. A channel slug longer than 100 characters gets `400`.
  - The importers do not set `group_id` or `channel`. An import that matches a link in a group changes only its click offset, as before.
- **Tests:**
  - Section 17, "Re-posting the same `external_key` returns the same link": now also with channels. The second request returns the same IDs with `200`, and the number of rows in `links`, `destination_groups`, `link_totals`, and `link_tags` does not change.
  - Publish again after the template was deleted, after one channel was deleted, and after both: `200` with the same links, and nothing is written. A new channel in the list together with a deleted template gets `400` (`unknown_template`), because a link must be made.
  - Key kinds: a main key that is the derived key of a channel link gets `409` (`external_key_is_channel_link`). A derived key that another link holds as its own key gets `409` (`external_key_taken`) and makes nothing. "Add channel" on a channel link gets `400`.
  - EmDash: publish (main key and channel keys as in spec section 11), publish again, publish again with one more channel (one new link, in the same group, with the group's destination), a permalink change by `PATCH` on each link (every link of the group has the new destination after the first call, and each link has exactly one new history row after all calls), and a deleted channel link (named in `skipped`, the others returned). A deleted main link gets `409`.
  - Races, with the database wrapped so that two requests read before either writes, each ending with `groupErrors()` returning no line:
    - The same keys make one set of links.
    - Different channel lists on a new post make each channel one time.
    - A main link with no group gets two requests at the same time ("Add channel" twice, and a publish again with other channels): one group row exists after both, every channel link is in it, and the request that lost returns its links after its second round.
    - A destination `PATCH` reads the main link while it has no group, then a publish again makes the group and a channel link, then the `PATCH` batch runs: the main link, the channel link, and the group row all have the new destination, and each link has one history row.
    - The other order (the `PATCH` batch first, then the group batch): the new channel link has the new destination.
    - A random slug or a random group ID that is taken leads to a new value and a good result, not to `slug_taken`. Three failed rounds give `503`.
  - Deleting a main link deletes its channel links in the same batch and writes one `links.deleted` outbox row for each webhook, with every slug. Deleting a channel link leaves the others. A publish again after that gets `409` for the main key.
  - A taken channel slug fails the whole request and leaves no group row. An unknown template or channel gets `400`.
  - `utm` wins over the template. The channel wins over both for source and medium.
  - The redirect of a channel link goes to the group's destination with the channel's UTM values. After a destination change through another link of the group, the redirect of every link of the group goes to the new destination. The redirect test still counts one query.
  - A link of domain A cannot join a group of domain B (the statements bind `domain_id`).
  - An editor can add channels. A viewer gets `403`.
- **Docs:** `docs/setup.md` "Connect EmDash": the contract with one `curl` example for publish, publish again, and a permalink change, the error codes, and the rule that deleting a main link deletes its channel links. `docs/spec.md` section 11 with the recommendations of Q73 to Q77 and Q98.

### Task 4: Bulk create

- **Files:** `migrations/0008_api_rows.sql`, `src/budget.ts`, `src/db/write-usage.ts`, `src/db/clicks.ts`, `shared/importers/sql.ts`, `scripts/import-yourls.mjs`, `src/links/create-many.ts`, `src/routes/api-v1/index.ts`, `openapi.ts`, `src/db/types.ts`, `test/worker/bulk.test.ts`, `test/worker/budget.test.ts`, `test/worker/clicks.test.ts`, `test/worker/cron.test.ts`, `test/node/import-cli.test.ts`.
- **Does:** `POST /links/bulk` as in section 3, with one gate statement first in the batch. `api_rows` is added to the used rows in every place that sums them: `usedRows()`, the click insert, the two click usage statements, the import budget, the CLI, and the daily job. The count and the full-budget gate of `POST /links` with channels and of "Add channel" (point 12 of section 3).
- **Tests:** 100 links are made in one call with at most 4 D1 calls (the test counts them). Item 37 has a reserved slug: `400`, the error names index 37, and no row is written. Two items with the same slug get `400`. An item whose channel slug or derived key is equal to another item's own slug or key gets `400` (`duplicate_in_request`). A second run of the same body returns every link with `created: false` and writes nothing. 101 links get `400`. 60 items with 1 channel each (120 links) get `400`. A body over 512 KB gets `413`. The budget: with clicks and a daily job still to come, a request that does not fit gets `429` with `Retry-After` and writes nothing. `api_rows` grows by the counted rows, and the test checks that the count is not lower than `meta.rows_written` of the batch (the count is an upper bound, so the two are not always equal). The batch has no insert with a budget condition of its own: with the gate removed in a test double, every row is written. `POST /links` with 10 channels and 20 tags each adds its count to `api_rows`, works while only the reserve is left, and gets `429` and writes nothing when the full budget would be passed. One link without channels is not counted. With `D1_WRITE_BUDGET=0` there is no test. After a bulk request used the budget, clicks stop as they do for an import. Section 17: a token of another domain gets `403`, and a reserved slug is refused in any case. A token without `links:write` gets `403`. `groupErrors()` and `sortClicksErrors()` return no line.
- **Docs:** `docs/setup.md` "Connect EmDash" and "Plan limits": bulk create and its budget. `AGENTS.md` needs no change: the write budget rule covers it.

### Task 5: Group numbers in the reports

- **Files:** `src/reports/service.ts`, `src/routes/admin-api/reports.ts`, `src/routes/api-v1/stats.ts`, `openapi.ts`, `test/worker/reports.test.ts`, `test/worker/budget.test.ts`.
- **Does:** For a link in a group, the link report gets `group`: `id`, `links` (each with `id`, `slug`, `short_url`, `channel`, the channel name, `utm_source`, `utm_medium`, and the clicks in the range without bots), and `total_clicks`. The numbers come from `daily_link_stats` for past days and from `clicks` for the days that are not rolled up, as every report does. Each link keeps its own numbers. The report of a main link does not add the clicks of its channel links (Q93).
- **Tests:** The numbers match seeded clicks before and after a rollup. A link without a group has no `group`. A group of domain A is not visible on domain B. A budget test: the report of a link in a group of 11 links, 30 days, reads under 3,500 rows.
- **Docs:** `docs/setup.md` "Connect EmDash": the `group` part.

### Task 6: Admin: UTM templates and channels

- **Files:** `admin/src/screens/Templates.tsx`, `admin/src/app.tsx`, `components/sidebar.tsx`, `styles/components.css`, `admin/test/templates.test.tsx`, `admin/test/sidebar.test.tsx`.
- **Does:** One screen with two cards. "Channels": a table (name, key, `utm_source / utm_medium`, slug ending), "Add a channel", "Add suggested channels" when the list is empty, edit, and delete with a confirm dialog. "Templates": a table, a form with the five UTM fields, custom parameters, and a checkbox for each channel, and a hint: "Type {slug} to use the slug of the link." A viewer sees both tables and no change controls. The sidebar gets "UTM templates" for every member. "All domains" shows a note to choose a domain.
- **Tests:** The forms call the API with lowercase values. An error from the server shows at its field and in the error summary. Delete asks first. A viewer has no buttons. The key field of an existing channel cannot be changed.
- **Docs:** `docs/setup.md` "UTM templates and channels": the screen text.

### Task 7: Admin: new-link form, channel links, quick shorten

- **Files:** `admin/src/screens/LinkForm.tsx`, `LinkDetail.tsx`, `Links.tsx`, `components/channel-picker.tsx`, `admin/src/links.ts`, `state.tsx`, `styles/components.css`, `admin/test/link-form.test.tsx`, `link-detail.test.tsx`, `links.test.tsx`.
- **Does:**
  - New link, as in `Create.dc.html` within Phase 3. Three UTM modes as radio buttons: "None", "From template", "Manual" (spec section 12). "From template": a list of templates, the values that the link will get, and the channels of the template selected. "Manual": the Phase 1 fields, and "Save as template". Both modes show "Also make one link for each channel" with a checkbox for each channel.
  - "Links to create": the short URL and the final URL of the main link and of each channel link, made with `shared/templates.ts` and `shared/build-url.ts`, so the list shows what the server will make. The button says "Create 5 links" for a main link and four channels.
  - Edit: the modes "None" and "Manual", as in Phase 1 (a template is applied when a link is made). For a link in a group, the destination field has the note "This link shares its destination with 4 other links. A change here changes all of them."
  - Link analytics: the card "Channel links" (short link, `utm_source / utm_medium`, clicks, share of the group's clicks, a "Total" row), and "Add channel" for editors with the channels that the group does not have. Conversions are Phase 4.
  - Links list: channel links are folded (Q92). A main link shows "4 channel links" with a link to its analytics. A filter "Channel links" shows only channel links.
  - "Quick shorten" on the links list (Q90), as in `Main.dc.html`: URL, optional slug, a template list ("None" and the templates), and "Shorten and copy". It makes one link and copies its short URL. The slug is random when the field is empty. The app does not fetch the page title.
- **Tests:** Each mode sends the right body (`utm`, `template`, `channels`). The preview list matches the server's links for a table of cases that the Worker test of Task 3 also uses. "Save as template" calls the template route. The button text counts the links. The group note shows the number. "Add channel" lists only missing channels. A viewer sees the channel card and no buttons. Quick shorten copies the short URL and announces "Copied" in the status region.
- **Docs:** `docs/setup.md`: step 9 names the template and channel choice. `README.md`: "Built" list.

### Task 8: QR codes

- **Files:** `shared/qr.ts`, `admin/src/components/qr.tsx`, `admin/src/qr-download.ts`, `screens/LinkForm.tsx`, `LinkDetail.tsx`, `Account.tsx`, `test/node/qr.test.ts`, `admin/test/qr.test.tsx`.
- **Does:**
  - The QR code holds the short URL of the link (`https://<hostname>/<slug>`). It is made in the browser with `uqr`, which the admin already uses. No request leaves the browser for it.
  - `shared/qr.ts`: `qrMatrix(text, level)` (from `uqr` `encode`), `qrSvg(matrix, border)` (a full SVG file with one path, dark on white), and `qrPng(matrix, scale, border)` (a 1-bit grayscale PNG: the chunks with their CRC-32 in a few lines of code, and the image data through `CompressionStream("deflate")`). No canvas (Q91).
  - `qr.tsx`, link mode: the code as inline SVG elements from the matrix (no `innerHTML`), with `role="img"` and the label "QR code for clck.io/emdash-review", "Download SVG", "Download PNG", and "Customize" as a disclosure: error correction (L, M, Q, H; default M), PNG size (256, 512, 1024, 2048 pixels, as a target), and the quiet zone (default 4 modules, at least 4). No colors and no logo, so a code always scans.
  - The PNG is never resampled. Each module is a whole number of pixels: `floor(target / (modules + 2 × quiet zone))`, at least 1. The label next to the button shows the real size, for example "PNG, 1,014 × 1,014 pixels".
  - `qr.tsx`, display-only mode, for the TOTP code on the Account screen: the same drawing, with no download buttons, no "Customize", no Blob, and the neutral label "QR code for your authenticator app". The text of the code (it holds the authenticator secret) is in no attribute, no label, and no file name. The mode is a required prop with no default, so a caller must choose.
  - New link: the code of the main link in the side column, from the slug in the form, as a preview. It shows only while the slug check says "Available". The download buttons are off (`aria-disabled`, with the hint "Save the link to download its QR code") until the link is saved, so nobody prints a code for a link that does not exist. After the save, the screen that follows has the working buttons. Link analytics: "QR code" opens a `<dialog>` with the code of the link, and each row of the channel card has a "QR code" button.
  - Downloads use a Blob URL and an `<a download>` with the name `<hostname>-<slug>.svg` or `.png`. The admin CSP already has `img-src 'self' data: blob:`. No CSP change.
  - `Account.tsx` (the TOTP code) uses the display-only mode, so the admin has one way to draw a QR code and the secret gets no download.
- **Tests:** In Node.js: the SVG path has one square for each dark module of the matrix. The PNG has the right signature, size, bit depth, and CRCs, and its image data, read back with `DecompressionStream`, is equal to the matrix at scale 1 and at scale 8. The matrix of a known URL is the same as that of `uqr` `renderSVG`. The PNG of a 31-module code with a target of 1,024 pixels is 1,014 pixels wide (26 for each module, 39 modules with the quiet zone), and every module is a square of the same size. In the admin: the label names the short URL, the download link has the file name and a Blob URL, the code changes with the slug, and no `fetch` call is made. The new-link form has no working download before the save. The Account screen with a TOTP setup open has no download control, no "Customize", no Blob URL, and no element whose attributes hold the `otpauth:` text.
- **Docs:** `docs/setup.md`: a short "QR codes" section. `README.md`.

### Task 9: Webhooks on the server

- **Files:** `migrations/0009_webhooks.sql`, `shared/webhook-url.ts`, `shared/webhook-events.ts`, `src/webhooks/*`, `src/db/webhooks.ts`, `src/db/webhook-deliveries.ts`, `src/db/domains.ts`, `src/auth/events.ts`, `src/auth/crypto.ts`, `src/links/service.ts`, `src/links/create-many.ts`, `src/routes/admin-api/webhooks.ts`, `manage.ts`, `src/routes/api-v1/index.ts`, `src/routes/yourls.ts`, `wrangler.jsonc`, `shared/domain-tables.ts`, `test/worker/webhooks.test.ts`, `webhook-delivery.test.ts`, `webhook-privacy.test.ts`, `test/node/webhook-url.test.ts`, `test/worker/roles.test.ts`.
- **Does:** The webhook routes, the URL rules, the signature, the outbox statement in every link change, and `deliverDue` in `ctx.waitUntil()`, as in section 3. The secret is encrypted with `encrypt(env, secret, "webhook-secret:<id>")` and the URL with `encrypt(env, url, "webhook-url:<id>")`, so a value cannot be moved to another row or column. `host` is stored in clear text. The links service returns the number of outbox rows that it wrote, and the route starts the delivery. The audit row is written before the webhook row. A delete checks the typed host on the server, writes the `webhook_removed` row, and then deletes (Q95).
- **Tests:**
  - URL rules, one table for the browser and the Worker: `http:`, a port, user info, a fragment, IPv4 in dotted, decimal, hex, and octal form, IPv6, `localhost`, each refused ending, a name without a dot, a hostname of the install, a dot at the end (`https://localhost./`, `https://foo.internal./`, `https://example.com./`, and a hostname of the install with a dot at the end), an empty label (`https://a..b/`), and good URLs with a path and a query.
  - A webhook whose URL passed the rules and was then changed in the database to a refused one is not called (`blocked_url`).
  - The signature: a body signed with a known secret and time gives the value of the Standard Webhooks test vector. A new secret changes the signature. The response of the list route has no secret and no full URL, and the database has no secret and no URL path or query in clear text (the test reads every column of both tables). The full URL comes only from `GET /webhooks/:id` with a fresh session. Two attempts of one event have the same `webhook-id`, and after a change of the link in between, the second body has the new values.
  - The outbox: a link create, change, delete, a group destination change (one event with every link), a bulk request of 60 links (three events), and `shorturl` each write the right rows in the same batch. A failed batch writes none. A webhook that is off, or that does not have the event, gets no row. An import writes no row.
  - Delivery with a replaced `fetch`: the response of the route arrives while the send still waits (the gate pattern of the Phase 2 click test). `2xx` sets `delivered`. `500`, a redirect, a timeout, and a network error set the retry time. The sixth failure sets `failed`. `410` turns the webhook off. Two `deliverDue` calls at the same time send each delivery one time. `redirect: "manual"` and the time limit are in the request. The answer's body is never read. At most 20 sends for one call. Three events of one webhook arrive in `created_at` order. A body over 256 KB is not sent (`too_large`). A webhook that is off is not claimed, and a row with 6 attempts is not claimed. The rows of a delivery round are added to `api_rows`, and with the full budget used, the claim takes no row and no request is sent. A delete with a wrong host, or an empty one, gets `400` and deletes nothing, and the audit row of a good delete is older than the delete. "Send test event" writes an outbox row, is counted, and gets `409` for a webhook that is off and `blocked_url` for a URL that the rules refuse.
  - Privacy: the request that makes a link has `CF-Connecting-IP`, `X-Forwarded-For`, a `User-Agent`, a `Referer`, and a cookie with known values. No outbox row and no webhook request (URL, headers, body) has any of these values. No body has `note`.
  - Only the owner: an editor and a viewer get `403` on every webhook route. Create, a new URL, new events, turning on, and a new secret need a fresh session. A webhook of domain A is not visible on domain B. The sixth webhook of a domain gets `409`.
  - The source test: only `src/webhooks/deliver.ts` calls `fetch(`.
- **Docs:** `docs/setup.md`: a new section "Webhooks" with the events, the body, the headers, how to check the signature (a short example with Web Crypto), the retry times, the URL rules, the note that a body is built again for each attempt, the order rule, and the headers that Cloudflare adds (for example `CF-Worker`). A check for the owner to run after a deploy (R33). `docs/spec.md` section 6: `webhooks.url` becomes `url_encrypted` and `host`. `AGENTS.md` after approval: "A webhook body has link data and numbers only. Never an IP address, a user agent, or a referrer. A webhook request goes only to a URL that passes `shared/webhook-url.ts`, with no redirect followed." `docs/spec.md` sections 4 and 9.

### Task 10: Webhooks in the daily job

- **Files:** `src/cron/index.ts`, `rollup.ts`, `webhooks.ts`, `housekeeping.ts`, `status.ts`, `job.ts`, `src/budget.ts`, `wrangler.jsonc`, `test/worker/cron.test.ts`, `test/worker/webhook-delivery.test.ts`.
- **Does:** The click-threshold statement, the step `webhooks` with its one claim for the whole install, the expiry from the first attempt, and the housekeeping of section 3. The rollup estimate of a domain-day with a threshold webhook grows by 300 rows (100 outbox rows with their two index rows). The steps before `webhooks` keep 3 more D1 calls free. `cron_status` gets the step `webhooks` with the codes `ok`, `budget`, `calls`, `late`, and `d1_error`, and the numbers `webhooks_due`, `webhooks_failed`, and `thresholds_capped`. The admin warning of Phase 2 shows them.
- **Tests:** A link that goes from 95 to 105 clicks on a day gets one `link.click_threshold` row for 100 for each webhook with the event. A second run of the day makes no second row. A link that goes from 90 to 1,200 gets rows for 100 and 1,000. Bot clicks do not count. Imported clicks make no event. A domain without such a webhook runs the old batch (the test counts the statements). The event's `clicks` is `sort_clicks`, with the YOURLS offset and the imported clicks. The threshold statement reads the day's number from `daily_link_stats` (a test changes a raw click after the stats row is written in a test double and still gets the stats number). The step sends at most 40 deliveries in one round on the Free plan values, oldest first over all domains (60 due rows on 3 domains: the 40 oldest are sent, the code is `late`, and `webhooks_due` is 20). With `D1_WRITE_BUDGET=0` it sends 60 in two rounds. With no budget left, the step code is `budget` and nothing is sent. The job stays under 40 D1 calls with 60 domains. A row that was never sent is not expired, also when it is 10 days old. A row whose first attempt is 3 days old is set to `failed` with `expired`, and `webhooks_failed` counts it. A domain with no other changes gets attempts on four days in a row from the daily job alone. A domain-day with 150 threshold rows writes 100 and sets `thresholds_capped` to 1. Finished deliveries are deleted after 7 days. No request of the job has a click value (the privacy test of Task 9 runs here too).
- **Docs:** `docs/setup.md` "Troubleshooting": the step code `webhooks`. `wrangler.jsonc`: the comment on the cron line.

### Task 11: Admin: webhooks

- **Files:** `admin/src/screens/domains/Webhooks.tsx`, `screens/Domains.tsx`, `styles/components.css`, `admin/test/webhooks.test.tsx`.
- **Does:** A "Webhooks" card in the settings of a domain: a table (name, host of the URL, events, last result, on or off), "Add a webhook" (name, URL with the rules as a hint, a checkbox for each event), the secret one time with a copy button and the text "Copy this secret now. You cannot see it again.", "Send test event", "New secret", on and off, delete with the typed host (the `TypedConfirmDialog` of Phase 1), and the last 20 deliveries. The table shows the host only. "Show URL" reads the full URL with a fresh session. A webhook that the app turned off shows a warning with the reason. The URL field checks the rules of `shared/webhook-url.ts` when the field loses focus. The server checks them again.
- **Tests:** The secret is shown one time and is not in the list. A refused URL shows the reason at the field. A `403` with `reauth_required` shows the sign-in note of Phase 1. The test button shows the status, and it is off for a webhook that is off. A turned-off webhook shows its reason. The delete button stays off until the typed text is the host. The list has no full URL.
- **Docs:** `docs/setup.md` "Webhooks": the screen text.

### Task 12: Command palette

- **Files:** `admin/src/components/palette.tsx`, `admin/src/app.tsx`, `components/sidebar.tsx`, `state.tsx`, `src/routes/admin-api/manage.ts`, `src/db/links.ts`, `styles/components.css`, `admin/test/palette.test.tsx`, `test/worker/budget.test.ts`, `test/worker/admin-api.test.ts`.
- **Does:**
  - `⌘K` opens the palette on Apple platforms (`metaKey`, without `ctrlKey`), and `Ctrl+K` on all others (`ctrlKey`, without `metaKey`). So `Ctrl+K` on a Mac keeps its meaning in a text field (delete to the end of the line). The platform comes from `navigator.userAgentData?.platform`, else `navigator.platform`. The handler does nothing when `event.repeat` is set, when `Alt` or `Shift` is down, and while another modal dialog is open. A "Jump to" button in the sidebar opens the palette too, so it works without a keyboard and at phone width. The button shows the key of the platform.
  - A modal `<dialog>` opened with `showModal()`, with a name (`aria-labelledby`) and a visible "Close" button. No focus trap code and no `role="dialog"`: the element does both. `Escape` closes it, and the browser puts the focus back.
  - Inside: one text input with `role="combobox"`, `aria-expanded`, `aria-controls`, `aria-autocomplete="list"`, and `aria-activedescendant`, and a list with `role="listbox"` whose groups have `role="group"` and a label. Up and Down move the active option and wrap. Home and End go to the first and last. Enter runs it. The focus stays in the input. A status line ("5 results") is a polite live region inside the dialog. The Enter handler returns first when `event.isComposing` is true or `keyCode` is 229.
  - The three jobs of spec section 12:
    - **Jump to a link**: links of the active domain whose slug starts with the typed text, from `GET /links/jump` (Q89). Enter opens the link analytics. The last option is "Search links for “text”", which opens the links list with the search.
    - **Make a link**: "New link". When the typed text is an `http` or `https` URL, the option is "Shorten https://…": it opens the new-link form with the destination filled in. The URL is passed in memory, not in the address bar.
    - **Switch domain**: one option for each domain of the user, and "All domains".
    - Also the screens that the user can open (Links, UTM templates, Account, and for the owner Domains and API, Users, Import, Cloudflare).
  - Read cost: the jump read is a range on the index `links (domain_id, slug)`. It waits 200 ms after the last key, needs 2 characters, stops the request before it with an `AbortController`, and keeps the answers of the open palette in memory. Measured at 5,100 links: 8 rows read for 8 results, 1 row for no result. The search of the links list reads every link of the domain (5,107 rows), so the palette does not run it for each key.
  - On a domain that is not case-sensitive, the text is made lowercase first. In "All domains", the palette shows no link results and says "Choose a domain to jump to a link."
- **Tests:** `⌘K` opens the palette on a Mac platform and `Ctrl+K` does not. `Ctrl+K` opens it on other platforms and `⌘K` does not. A key event with `repeat` does nothing. The key does nothing when a dialog is open. The roles and `aria-activedescendant` follow the arrow keys. Enter on a link goes to its analytics. A typed URL gives the "Shorten" option and fills the form. A viewer has no "New link" option. A user sees only their own domains and screens. Typing sends one request after the pause and stops the one before it. Enter during text composition does nothing. A budget test: the jump read at 5,000 links reads under 20 rows. `EXPLAIN QUERY PLAN` shows a search on `links_domain_slug`. A link of another domain is never in the answer. A deleted link is not in the answer.
- **Docs:** `docs/setup.md`: one paragraph on the palette. `README.md`.

### Task 13: Final check and docs

- **Files:** `docs/setup.md`, `README.md`, `AGENTS.md`, `.claude/skills/deploy-to-cloudflare/SKILL.md`, `docs/spec.md` (approved changes only), small fixes.
- **Does:**
  - Manual check in `npm run dev` with two domains (`localhost` and `two.localhost`): templates and channels, a link with four channels, publish and publish again with `curl`, a permalink change, a bulk request, the redirects of a group, QR downloads (the PNG is read with a phone), the palette, and a webhook to a local test receiver that is opened for the check only. A local receiver is on `localhost`, which the URL rules refuse, so the delivery check uses the replaced `fetch` of the tests, and the URL rules are checked by hand in the form.
  - Keyboard-only pass, contrast check (4.5:1), and phone-width check of every new screen, the palette, and the QR dialog.
  - Reads `npm run deploy` step by step for an install that has Phase 2 in production: the three migrations apply before the deploy, and a link that the Phase 2 Worker makes in those seconds has `channel` NULL and no group.
  - Carried over from the Phase 2 report, when the Phase 2 review did not fix them (the missing `link_totals` rows are fixed in Phase 2, which adds them for links of the last 3 days): the accept screen reads the invite token again on `hashchange`, and the scrolling table boxes get `tabindex="0"`, `role="region"`, and a label.
  - Writes the check of R33 into `docs/setup.md` for the owner to run after a deploy, and lists it in the report as not done.
  - Writes the Phase 3 report: what was built, what was not, test results, and the open questions for Phase 4.
- **Docs:** All four files, so that they match the built app.

### Section 17 tests and where they are added

| Test in spec section 17 | Phase 3 | Task |
|---|---|---|
| No migration makes a column with `ip` in its name | The Phase 1 test reads the three new migrations | 1, 4, 9 |
| A click record has no IP value in any column | No change. New: no webhook row and no webhook request has an IP value. | 9, 10 |
| Reserved paths are refused as slugs, in any case | Adds channel slugs and bulk items | 3, 4 |
| A token for one domain gets `403` on another domain | Adds `GET /utm-templates` and `POST /links/bulk` | 2, 4 |
| `/login` on a non-primary domain redirects to the primary domain | Adds `/admin/templates` | 6 |
| Root redirect uses the configured status and URL | No change | — |
| The redirect response does not wait for the click write | Runs again with links in a group | 3 |
| Re-posting the same `external_key` returns the same link | Adds channel keys, a changed channel list, a deleted template or channel, and bulk | 3, 4 |
| 301 and 308 responses have `Cache-Control: private, max-age=90` | Runs again for a channel link | 3 |

## 5. Packages

Versions are the latest on npm on 2026-12-01. No package sends data to a third party at run time.

### Added

None.

### Used in a new place

| Package | Version | License | Where | Reason |
|---|---|---|---|---|
| `uqr` | 0.1.3 | MIT | Admin (browser) | Already a dev dependency for the TOTP code. `encode()` gives the QR matrix. No dependencies. It stays a dev dependency, because Vite bundles it into the admin files. |

### Not added, and why

| Package | Version | License | Reason |
|---|---|---|---|
| `standardwebhooks` | 1.3.0 | MIT | The signature is one HMAC-SHA-256 call in Web Crypto. The package is for receivers. `docs/setup.md` names it for them. |
| `qrcode-generator` | 2.0.4 | MIT | `uqr` is in the project and does the same. |
| `fflate` | 0.8.3 | MIT | The PNG needs one zlib stream. `CompressionStream("deflate")` is in every current browser and in Node.js. |
| A combobox or command-palette package | — | — | The palette is one dialog, one input, and one list. The ARIA pattern is small, and it has tests. |
| A queue package, or Cloudflare Queues | — | — | The spec forbids Queues. The outbox table and the claim statement do the job. |

### Checked, no change

`wrangler` 4.170.0, `@cloudflare/vitest-plugin` 1.10.2, `hono` 4.13.23, `valibot` 1.5.0, `vitest` 5.1.2, `vite` 8.4.0, `preact` 11.2.0, `preact-iso` 2.12.2, `typescript` 7.0.2, `@biomejs/biome` 2.6.9, and `isbot` 5.2.5 are the latest versions and the installed ones.

## 6. Risks and open questions

### Measurements

All on 2026-12-01, on this computer, on a local D1 database (Wrangler 4.170.0, `getPlatformProxy()`), with migrations `0001` to `0009` applied in a scratch folder and 5,000 links on one domain. The numbers are `meta.rows_written` and `meta.rows_read`.

| Statement or batch | Rows written | Rows read |
|---|---|---|
| A new link with an external key, no group (Phase 2 number) | 6 | 4 |
| A new link in a group: one more index row | 7 with a key, 6 without | — |
| A group, a main link, and 4 channel links, with keys and 2 tags each (16 statements) | 66 | 57 |
| The same with 20 tags each | 336 (computed: 5 × 67 + 1) | — |
| 20 tags on one link, one statement | 60 | 80 |
| The outbox statement on a domain with no webhook | 0 | 0 |
| The outbox statement with 2 webhooks, with both delivery indexes | 6 | 6 |
| Claim of 2 due deliveries | 4 | 6 |
| Results of 2 deliveries (2) and their 2 webhook rows (2) | 4 | 7 |
| Delete of 2 finished deliveries, with both indexes | 2 (the local D1 counts a delete as one row, also with an index, as in Phase 2) | 64 |
| The claim for the whole install: 10 of 60 due rows, `IN (SELECT … LIMIT 10)` | 20 | 221 |
| The last 20 deliveries of a webhook with 30: without the index `webhook_deliveries_recent`, with it | 0 | 61, 20 |
| A second group batch for a main link that got a group (gate statement) | 0, the batch fails | — |
| `ALTER TABLE links ADD COLUMN … CHECK (… OR group_id IS NOT NULL)`, then a row with a channel and no group | refused | — |
| The due read of the daily job, nothing due | 0 | 1 |
| A destination change of a group of 5 links: history, links, group | 16 (10, 5, 1) | 21 |
| Bulk check for 100 links: slugs, keys, usage | 0 | 401 |
| Bulk write of 100 links with keys and 2 tags each (3 statements, 19 ms) | 1,200 (400, 200, 600) | 1,400 |
| The tag statement of that batch without a fixed join order | 600 | 516,407 |
| Bulk write of 100 links in groups with 20 tags each | 6,700 (computed: 100 × 67) | — |
| Palette: links whose slug starts with the text, 8 results | 0 | 8 |
| The same, no result | 0 | 1 |
| The search of the links list (`LIKE`), no result | 0 | 5,107 |
| The links of one group (5), by `links_group_channel` | 0 | 5 |
| Channel-link counts for the groups of a list page (1 group) | 0 | 7 |
| The redirect lookup of a link in a group (the Phase 2 query) | 0 | 2 |
| The same with a join on `destination_groups` (Q72, option A) | 0 | 3 |
| The threshold statement: 1,000 clicks on 50 links, 50 links pass 100, 2 webhooks (first form, from raw clicks, one delivery index) | 200 | 1,558 |
| The read of the final form: the links of the day from `clicks`, the number from `daily_link_stats` | — | 1,100 |
| `CREATE UNIQUE INDEX links_group_channel` at 5,214 links, 5 in a group | 6 | 5,214 |
| 5 channels, 1 template | 10, 2 | 5, 1 |

So for one day on the Free plan:

- An EmDash post with four channels writes 66 rows, plus 3 for each webhook, and about 5 more for each webhook when it is sent. These rows are counted in `api_rows` (Q79). They can use the reserve of 5,000 rows, and they are refused only at the full budget.
- A destination change of a group of 5 links writes 16 rows.
- A webhook event costs about 8 rows for each webhook: 3 for the outbox row, 2 for the claim, 2 for the result and the webhook row, and 1 or 2 at the delete. A link event with 20 sends is about 100 rows after the outbox rows.
- The palette reads at most 9 rows for each pause in typing. 500 lookups on one day read under 5,000 rows.
- The redirect path reads and writes what it did in Phase 2.

**CPU.** Node.js 26.13.1 on this computer: the link rules for 100 links 0.05 ms, `JSON.stringify` of 100 links 0.01 ms, HMAC-SHA-256 of a body with 25 links (4 KB) 0.013 ms, one QR matrix 0.3 ms (in the browser, not in the Worker). A bulk request and a webhook send are far below the 10 ms of the Free plan here. Cloudflare's servers are slower, so plan with ten times these numbers.

### Facts that were checked

| Topic | Result | Source |
|---|---|---|
| Requests to other hosts | "A subrequest is any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1." Free: 50 for one invocation, and 1,000 to Cloudflare services. Paid: 10,000. Six connections can wait for response headers at the same time. | Workers limits page |
| Time | Free: 10 ms of CPU for a request and for a Cron Trigger. `waitUntil()` can run for up to 30 seconds after the response. "Scheduled Workers have a maximum wall time of 15 minutes per invocation." Waiting for a `fetch()` is not CPU time. | Workers limits page |
| Cron Triggers | Free: 5 for one account. | Workers limits page |
| D1 | Free: 50 queries for one invocation, and a `db.batch()` counts as one. 100 KB for a statement, 100 bound parameters, 2 MB for a string or a row. The page gives no top number of statements for a batch. | D1 limits page |
| `fetch()` options | `redirect` can be `follow` or `manual`. With `manual`, "the `3xx` redirect response will be returned to the caller as-is". `redirect: "error"` throws. `signal` takes an `AbortSignal`. `AbortSignal.timeout()` needs a request context. | Workers `Request` page, changelog 2026-08-19 |
| `global_fetch_strictly_public` | With the flag, `fetch()` routes requests "as if they were made on the public Internet". Without it, a request to the Worker's own zone goes to the zone's origin server, "ignoring any Workers mapped to the URL", and passes by the zone's security settings. The flag has no default date, so it must be set. | Compatibility flags page |
| Ports | `allow_custom_ports` is the default since 2024-09-02: the port of the URL is used. So the URL rules must refuse ports. | Compatibility flags page |
| Standard Webhooks | Headers `webhook-id`, `webhook-timestamp` (Unix seconds), `webhook-signature`. Signed text `id.timestamp.body`. `v1,` plus base64 of HMAC-SHA-256 with the bytes of the secret after `whsec_`. Secret 24 to 64 random bytes. Body fields `type`, `timestamp`, `data`. "Treat 3xx responses as failures". `410` means turn the endpoint off. Bodies "generally under 20 KB". Time limit 15 to 30 seconds. | The Standard Webhooks specification on GitHub |
| `uqr` 0.1.3 | Exports `encode`, `renderSVG`, and three text forms. `encode()` returns the matrix and its size. MIT. | `node_modules/uqr/dist/index.d.mts`, `npm view` |
| Batch rollback | A batch whose second statement fails with `UNIQUE` leaves no row of its first statement. A statement that fails on purpose (the gate) does the same. | Local D1 |
| `UPDATE … LIMIT` | `UPDATE … ORDER BY … LIMIT` ran on the local D1. SQLite has it only with the compile option `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`, and the D1 docs do not name it. `UPDATE … WHERE (a, b, c) IN (SELECT … ORDER BY … LIMIT n) RETURNING …` is plain SQLite and ran too. | Local D1, sqlite.org |
| URL parser and dots | `new URL("https://localhost./").hostname` is `localhost.`, `https://clck.io./` gives `clck.io.`, `https://a..b/` gives `a..b`, and `https://0x7f.1/` and `https://2130706433/` give `127.0.0.1`. | Node.js 26.13.1 |
| The Phase 2 gate | `gateStatement()` in `shared/importers/sql.ts` is the first statement of a write batch. It breaks a `CHECK` of `write_usage` when the batch may not run, so the whole batch rolls back. | The file |
| `changeLink()` | It reads the link (`findLinkById`) and then calls `updateLink()` with that row. The history insert and the update are keyed by the link ID only. | `src/links/service.ts`, `src/db/links.ts` |
| `daily_link_stats` | Its primary key is `(domain_id, link_id, day)`. It has no index that starts with the day. | `migrations/0003_clicks_reports.sql` |
| The group index | `links_group_channel` with `ifnull(channel, '')` and `WHERE group_id IS NOT NULL` applies on D1, is used for "the links of a group", and refuses a second main link and a second link of one channel. | Local D1, `EXPLAIN QUERY PLAN` |
| The palette read | `SEARCH links USING INDEX links_domain_slug (domain_id=? AND slug>? AND slug<?)`. | Local D1 |
| Phase 2 code | The redirect lookup is one query in `src/routes/redirect.ts` and reads `links.destination`. `createLink()` reads by external key, inserts, and reads again on a `UNIQUE` error. `updateLink()` writes the history row before the update. `encrypt()` binds a context text. `ADMIN_CSP` has `img-src 'self' data: blob:`. Six places sum `click_rows + import_rows + cron_rows`. `requireDomainRole`, `requireOwner`, and `requireFresh` exist. `CALL_LIMIT` of the daily job is 40. | The files at `6feb06e` |
| Packages | The versions and licenses of section 5. | `npm view` |
| Web rules | Modal dialogs use `<dialog>` and `showModal()` with a name and a visible close button, no focus trap code. A custom Enter handler of a palette input checks `isComposing`. Arrow-key lists need the matching roles. | The owner's `modern-web-guidance` skill |

### Risks

| # | Risk | Plan |
|---|---|---|
| R30 | A link in a group has its destination in two places (the link and the group). A writer that changes only one of them, or that uses a group it read before another request changed it, makes a link go to an old place or splits a group. | Q72. Every group statement finds its group by sub-select from the link row, inside the batch. A new group has a gate statement that fails the batch when another request was first. A new channel link reads group and destination from the main link inside its insert. Race tests for two group makers, and for a `PATCH` against a publish again, in both orders. `groupErrors()` runs at the end of every test that writes groups. The importers never set `group_id`. |
| R31 | A request with 10 channel links and 20 tags each writes about 740 rows, and a link event with 20 sends about 100. | Both are counted in `write_usage.api_rows` (Q79, lead's choice). They can use the reserve, and they stop at the full `D1_WRITE_BUDGET`: the request gets `429`, and a delivery waits for the daily job. Counted rows are in the used rows, so on a day with many such requests clicks stop earlier. `docs/setup.md` says so, and says that many posts on one day go through `POST /links/bulk`. One link without channels stays uncounted, as in Phase 1. |
| R32 | A webhook sends link data to a URL, and the URL itself can hold a token. A person who can make a webhook can copy every new link to a place of their choice. | Only the owner, with a fresh session, makes a webhook or changes its URL. The URL is stored encrypted, the lists show the host only, and the full URL needs a fresh session. An audit row for each change, and a typed host for a delete. At most 5 for a domain. The body has no private note and no click value. |
| R33 | The app cannot see the address that a webhook host name points to. A public name can point to a private address, or change after the check. | Not verified, because nothing is deployed. The request starts in Cloudflare's network, which is not the owner's network. The URL rules (now also for a dot at the end), `https` on port 443 only, no redirect, a body that is never read, and a fixed set of codes limit what a request can do or show. `global_fetch_strictly_public` closes the way to the origin of the same zone. A lookup through a public DNS service would be a call to a service that the owner did not configure, so the plan does not do it. `docs/setup.md` gets a check for the owner to run after a deploy: make two public DNS names (not proxied) with an A record to `10.0.0.1` and to `127.0.0.1`, add a webhook for each, select "Send test event", and expect the code `network` or `timeout` and never a status. If one answers with a status, turn webhooks off and report it. |
| R34 | The app has one Cron Trigger, each day. A failed webhook send is sent again by the next change on the domain or by the daily job, so a retry can be 24 hours late, and a quiet domain gets about one attempt each day. | Q83. The first attempt is at once. The 3 days of an event start at its first attempt, and an event that was never sent does not expire, so the daily job alone gives 4 attempts. The receiver can see late events from `timestamp`. A second Cron Trigger is option B. |
| R35 | An event is sent at least one time, and it can be sent two times (a Worker that dies after the send and before the result). | `webhook-id` is the same for every attempt. `docs/setup.md` tells the receiver to drop a repeat. |
| R36 | The body of an event is made when it is sent, from the link as it is then. Two attempts of one `webhook-id` can have different bodies. | `timestamp` is the time of the event, and each link has `updated_at`. `previous_destination` is stored in the subject when the event is made. `docs/setup.md` says that a receiver drops a repeat by `webhook-id` and does not compare bodies. The other way (a stored body) keeps link data in a second place for 7 days. Q84. |
| R37 | A receiver that answers slowly holds a `waitUntil()` for up to 5 seconds for each send, and 20 sends at 5 at a time take up to 20 seconds. | Inside the 30 seconds of `waitUntil()`. A webhook that fails for 3 days is turned off. Waiting is not CPU time. |
| R38 | Phase 4 adds link health checks (40 requests) and Fathom calls to the daily job. The Free plan allows 50 requests to other hosts, and the webhook step of Phase 3 uses up to 40 of them. | Phase 4 must lower the webhook share on the Free plan (for example to 8) or split the work over the steps. The number is one constant. The step code `late` and `webhooks_due` show when the share is too small. |
| R39 | `POST /links/bulk` gives a token with `links:write` a way to write up to 6,700 rows with one call. | The call is counted in `api_rows` and checked by one gate statement against the budget of an import, so clicks and the daily job keep their rows. A request that does not fit gets `429`, and nothing of it is written. |
| R40 | A changed or deleted channel does not change links that exist. A user can expect that it does. | The screen says so at the edit and delete controls. A link keeps its own UTM values and its `channel` key. |
| R41 | Channel slugs are easy to guess from the main slug (`-bs`, `-nl`). | Short links are public by design. A person who opens another channel's link changes only the UTM values of their own visit. `docs/setup.md` says so. |
| R42 | The palette takes `Ctrl+K`, which Firefox uses for its search bar and some screen readers use in browse mode. | The key works only in the admin. The "Jump to" button does the same without a key. The palette is a real `<dialog>`, so `Escape` always leaves it. |
| R43 | A QR code with low error correction, a small quiet zone, or colors with low contrast does not scan. | No colors and no logo. The quiet zone cannot go under 4 modules. The default level is M. |
| R44 | Two requests for the same EmDash post at the same time, with different channel lists, or one of them a destination change. A derived key (`K:c`) can be equal to a key that a client chose. | Q76. Unique keys and the unique group index, statements keyed inside SQL, gate statements, one batch for each round, and at most 3 rounds. After a failed round the request reads again and names the real cause. A link found by a main key must be a main link, and a link found by a derived key must be that channel of that group, else `409`. A race test for each case. |
| R45 | A webhook secret cannot be read after `ENCRYPTION_KEY` changes. | The send fails with the code `secret_error`, the admin shows it, and "New secret" fixes it. `docs/setup.md` "Change secrets" names it next to the TOTP note. |
| R46 | The threshold statement reads the links of the day from the raw clicks one more time, and a day on which many links pass a threshold writes many outbox rows. | It runs only for a domain with such a webhook. At most 100 rows for a domain-day, the rollup estimate has them (300 rows), and `thresholds_capped` in `cron_status` shows a cut. `docs/setup.md` says so. |
| R47 | The daily job gets a new step and three more D1 calls. | The steps before it keep the calls free with `canCall()`, as today. The claim is one statement for the whole install, so the calls do not grow with the domains. The Phase 2 test with 60 domains must stay under 40 calls. |
| R48 | Deleting a main link now deletes its channel links. A person who deletes one link loses up to 11 short links, and deleted slugs and keys cannot be used again. | Q98. The confirm dialog names the number. The API docs say it. A channel link can be deleted alone. One event names every deleted link. |
| R49 | The webhook URL cannot be read after `ENCRYPTION_KEY` changes, like the secret (R45). | The send fails with `secret_error`, the admin shows it, and the owner types the URL again. `docs/setup.md` "Change secrets" names it. |
| R50 | Counted rows of `POST /links` with channels are an upper bound, so `api_rows` can be higher than the rows that were written. | The budget errs to the safe side. The test checks `counted >= written`. |

### Docs and config that do not match

| Where | Problem | Fix |
|---|---|---|
| `docs/spec.md` section 6 | `utm_templates.channels (JSON)` does not say what a channel is. No `channels` table. `webhooks` has no name, no on and off, no result columns, and there is no table for deliveries. `links` has no `channel`. `write_usage` has no `api_rows`. | Q71, Q79, Q84 |
| `docs/spec.md` sections 8 and 11 | Section 8: "If `group_id` is set, use the group's destination." Section 11: "Permalink change: `PATCH /links/{id}` with the new destination for each link." With a group destination, a `PATCH` of one link would change nothing, or the links of a group would differ. | Q72, Q77 |
| `docs/spec.md` section 11 | `template` and `channels` have one line each. It does not say if the main link is made, how a channel link gets its slug and key, what `utm` and `template` do together, or what a second request with more channels does. | Q73 to Q76 |
| `docs/spec.md` section 11 | `POST /links/bulk`: "Make up to 100 links." Nothing on errors, on existing keys, or on the write budget. | Q78, Q79 |
| `docs/spec.md` section 11 | `GET /utm-templates` has no scope. The EmDash token of `docs/setup.md` has `links:write` and `stats:read`, and no `links:read`. | Q80: `links:read`, and `docs/setup.md` gives the EmDash token `links:read`, `links:write`, and `stats:read` (Task 2) |
| `docs/spec.md` section 6 | `webhooks.url` is a clear column. | Finding of the review: `url_encrypted` and `host` (Task 9) |
| `docs/spec.md` section 11 | `DELETE /links/{id}` says "Soft delete". Nothing on the channel links of a main link. | Q98 |
| `docs/spec.md` section 13 | Step 6: "Send webhook events that are due (for example click thresholds)." No event list, no body, no retry rule. One daily trigger cannot send a link event soon. | Q81, Q83 |
| `docs/spec.md` section 12 | The screen table has no screen for UTM templates. `Main.dc.html` has "Quick shorten", and no phase lists it. | Q90, Q96 |
| `docs/spec.md` section 4 | The compatibility flag for webhook requests is not there. | Q85 |
| `docs/setup.md` "Connect EmDash" | It has the token steps only. Nothing on `template`, `channels`, `external_key`, the group rule, or bulk create. | Tasks 3, 4, 5 |
| `docs/setup.md` | No sections for templates and channels, webhooks, QR codes, and the palette. "Plan limits" has no bulk create and no webhook rows. | Tasks 2, 4, 8, 9, 12 |
| `AGENTS.md` | "Never store, log, or send IP addresses" covers webhooks. It has no rule for the webhook URL and for the other click values. "A destructive change needs a typed name" does not say which changes outside the Cloudflare screen are destructive. | Task 9: the webhook rules, and "deleting a webhook" in the typed-name rule (Q95) |
| `wrangler.jsonc` | The comment on the cron line lists the Phase 2 steps. | Task 10 |
| `README.md` | Phase 3 parts are in "Not built yet". | Tasks 7, 8, 12, 13 |
| `docs/plan-phase-2.md` | It says "A new link … 5 (6 with an external key)" rows. A link in a group writes one more. | The table above. `docs/setup.md` "Plan limits" in Task 4. |

### Mockups and the spec

`docs/design/README.md` says the spec wins.

| Mockup | Difference | Phase 3 |
|---|---|---|
| `Create.dc.html` | "Create 4 links" with four channels, and the list shows four channel links. `LinkDetail.dc.html` and `EmDashPanel.dc.html` show a main link and four channel links. | A main link and one link for each channel: "Create 5 links" (Q73). |
| `Create.dc.html` | Slug styles "From title" and "Words". | Not built. "Random" and "Custom" as in Phase 1. |
| `Create.dc.html` | "200 OK · no redirect chain", "Safe Browsing: clean", "Title: [Fetched page title]". | Not shown. Phase 4. The app does not fetch the page. |
| `Create.dc.html` | Expiry, password, preview page, path passthrough, 307 and 308, targeting rules. | Not shown. Phase 4. |
| `Create.dc.html` | A "Domain" list in the form. | The form uses the active domain, as in Phase 1. |
| `Create.dc.html` | "QR code … Customize". The spec does not say what can change. | Error correction, PNG size, and quiet zone (Q91). |
| `Create.dc.html` | The channels show under "Manual" only. | Under "From template" and "Manual". |
| `LinkDetail.dc.html` | The clicks of the main link (2,914) are the sum of its four channel links. | Each link has its own clicks. The channel card has a "Total" row (Q93). |
| `LinkDetail.dc.html` | "Conversions" in the channel table, the Fathom funnel. | Not shown. Phase 4. |
| `LinkDetail.dc.html` | "Permalink changed by EmDash" in the destination history. | The history has the source of the change (`api` or `admin`), as in Phase 1. A token has no name in the history. |
| `LinkDetail.dc.html` | "Restore" in the destination history. | Not built (Q53). |
| `Main.dc.html` | Navigation items "Campaigns", "QR codes", "Integrations", "Reports", "Link health", "Link-in-bio pages", "Settings". | "UTM templates" is added. The others have no screen in the spec (Q96). Webhooks are in "Domains and API". |
| `Main.dc.html` | "Quick shorten" with "Slug (suggested from page title)". | Built without the title: the slug is random or typed (Q90). |
| `Main.dc.html` | "Jump to anything ⌘K". | "Jump to", with `Ctrl+K` shown on Windows and Linux. |
| `Main.dc.html` | A row "EmDash · 4 channel links". | Built (Q92). |
| `EmDashPanel.dc.html` | "Show QR code in the post footer". | Not from CLCK. QR codes are made in the browser. |
| `EmDashPanel.dc.html` | "64 conversions". | Phase 4. |

### Open questions

"Blocks" names the first task that cannot be finished without an answer. "No" means the build can go on with the recommendation, and the answer can change it later at low cost. The owner told the lead to build with the recommendations, so each recommendation is used as written. "Lead's choice" marks an answer that the lead gave after the review. Q94 was removed: Phase 2 now adds the missing `link_totals` rows for links of the last 3 days.

| # | Question | Options | Recommendation | Blocks |
|---|---|---|---|---|
| Q71 | **Where channels live.** The spec has `utm_templates.channels (JSON)` and nothing else. `Create.dc.html` shows the same channel list under "Manual", with no template. EmDash keys end in a channel name, so that name must be fixed. | A. A `channels` table for each domain (key, name, source, medium, slug ending). A template lists channel keys. The list starts empty, and the screen has "Add suggested channels" (the six of the mockup). B. Channels as objects inside each template's JSON, as the spec says. Manual mode then has no channels, and each template repeats them. C. As A, and the migration adds the six channels to every domain. | A. A migration should not add link settings that the owner did not choose. Then add the table to spec section 6. | Task 1 |
| Q72 | **How the redirect gets a group's destination.** Spec section 8 says "use the group's destination". The redirect must stay one query. | A. A join on `destination_groups` in the lookup. One more row read for a link in a group. The link's own `destination` column is then not the truth, so the links list, the search, the CSV, the REST API, and the YOURLS actions each need the join too, and a missed place shows a destination that the redirect does not use. B. The link's `destination` is always the group's destination. The group statements change the group and all its links in one batch, with a history row for each link. Every statement finds the group inside SQL, and a gate statement stops a second group for one main link, so two requests at the same time cannot split a group (review finding 1). The redirect query does not change. A test helper checks that both are equal. | B. What the admin shows is then always where the link goes, and the hot path does not change. Then change the sentence in spec section 8. | Task 1 |
| Q73 | **Main link and channel links.** | A. A request with `channels` makes the main link and one link for each channel, in one group. B. Only the channel links, as the button of `Create.dc.html` counts. The EmDash contract has a main key, so B does not fit it. | A | Task 3 |
| Q74 | **Slug of a channel link.** | A. `<main slug>-<suffix>`, for example `emdash-review-bs`. A taken or reserved slug fails the whole request with `409` or `400`. B. As A, but a taken slug gets a random one. C. Always random. | A. The slug is known before the request, and the form can show it. | Task 3 |
| Q75 | **What a template gives a link.** | (1) A. The values are copied when the link is made. A later change of the template changes no link. B. Links follow their template. (2) C. `utm` values of the request win over the template, field by field. D. `template` and `utm` together are refused. (3) E. A template value can be `{slug}`, the slug of the main link (the mockups have `utm_campaign=emdash-review` for the slug `emdash-review`). F. No such value: the client sends the campaign. (4) G. With no `channels` in the request, no channel link is made. The channel list of a template only selects checkboxes in the admin. H. The template's channels are used when `channels` is missing. | A, C, E, and G. With G, a request never makes links that it did not name. | Task 1 |
| Q76 | **A second request with the same external key** (publish again). Phase 1: the same key returns the link and changes nothing. | (1) A. Get or create for each key: links that exist are returned as they are, and a channel that is new in the list is made in the group, with the group's destination. B. The whole request returns only what exists, and a new channel needs another route. (2) A channel key of a deleted link: C. That channel is listed in `skipped`, and the rest is made or returned. D. The whole request gets `409`, so each later publish fails until the plugin drops the channel. (3) The main key of a deleted link: `409`, as in Phase 1. (4) E. Existing keys are read first, and the template and the channels are checked only for links that must be made, so a publish again works after a template or a channel was deleted. F. Always check them (`400` then, against spec section 11). (5) G. A main key that finds a channel link, and a derived key that finds a link of another kind, get `409` with their own codes. H. Use what is found. | A, C, E, and G | Task 3 |
| Q77 | **`PATCH` of the destination of a link in a group.** | A. It changes the group: every link of the group, one history row each. The EmDash calls for the other links then change nothing. B. It is refused, and a new route changes a group. The EmDash contract of the spec then fails. C. It changes only that link, and the link leaves the group. | A | Task 3 |
| Q78 | **`POST /links/bulk`.** | (1) A. All or nothing: one failed item fails the request, and the error lists each failed item. An existing key is not an error. The budget test is one gate statement that fails the batch. B. Each item has its own result, and the good ones are made. (2) C. 100 links for one request, channel links counted. Duplicates are checked on every slug and key after the channel links are added. D. 100 items, each with up to 10 channels (1,100 links). | A and C. A request that failed can be sent again as it is, and no half-made set of links is left. | Task 4 |
| Q79 | **The write budget for the new writers.** `AGENTS.md`: every path that writes many rows checks the budget. | (1) A. A new column `write_usage.api_rows`, added to the used rows in the six places that sum them. B. Count the rows in `import_rows`. (2) C. Bulk create gets the budget of an import: what is left after the reserve, the clicks to come, and the daily job. A request that does not fit gets `429`. D. Only the reserve test. (3) `POST /links` with channels, "Add channel", and the webhook sends that follow a change: E. Not counted, never refused (the first plan). F. Counted in `api_rows`. They can use the reserve. At the full `D1_WRITE_BUDGET`, the request gets `429`, and a delivery waits for the daily job. One link without channels stays uncounted. | **Lead's choice: A, C, and F.** The first plan had E. A publish can then fail with `429` on a day when the whole budget is used, and counted rows make clicks stop earlier. | Task 4 |
| Q80 | **Scope of `GET /utm-templates`.** The EmDash token has `links:write` and `stats:read`. | A. `links:read` or `links:write`. B. `links:read` only. The plugin's token then needs a third scope. C. No scope, any token of the domain. | **Lead's choice: B** (least privilege). The first plan had A. `docs/setup.md` gives the EmDash token `links:read`, `links:write`, and `stats:read`. | Task 2 |
| Q81 | **Webhook events.** The spec names click thresholds as an example. | A. `links.created`, `links.updated`, `links.deleted`, `link.click_threshold` (100, 1,000, 10,000, 100,000, 1,000,000 all-time clicks: without bots, with the YOURLS offset and imported clicks), and `webhook.test` (through the outbox, counted, not for a webhook that is off). No event for one click. No event for an import. B. As A, with thresholds that the owner sets for each webhook. C. Only `link.click_threshold`. | A. An event for each click does not fit the Free plan and would send click data. | Task 9 |
| Q82 | **Signature.** | A. The Standard Webhooks form: `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA-256>`, secret `whsec_…`. Receivers can use an existing library, and the time in the signed text stops replays. B. An own header, `X-CLCK-Signature: sha256=<hex>` over the body only. | A | Task 9 |
| Q83 | **When webhooks are sent.** The spec has one daily Cron Trigger. | A. The first attempt in `ctx.waitUntil()` right after the change. Retries by the next change on the domain and by the daily job. Click thresholds by the daily job. A retry can be 24 hours late. The daily job claims over the whole install with one statement, 40 sends on the Free plan values and up to 200 with `D1_WRITE_BUDGET=0`, and stores the number of rows that are still due. B. As A, plus a second Cron Trigger each 15 minutes for retries (96 more Worker requests each day, and one D1 read each). The spec says "One Cron Trigger, daily". C. Everything in the daily job. A link event is then up to 24 hours late. | A. Say so if a late retry is not acceptable. Then B, and spec section 3 changes. | Task 9 |
| Q84 | **The outbox.** | A. One row for each event and webhook, written in the same batch as the change, with a small subject (slugs or IDs, field names). The body is made from the link rows each time it is sent, so two attempts can differ. No link data is stored a second time. B. The same, with the full body in the row, made after the change in a second D1 call. An event can be lost between the two calls, and the row holds link data for 7 days. C. No table. Send in `waitUntil()` and forget. No retries. | A. Then add `webhook_deliveries` to spec section 6. | Task 9 |
| Q85 | **Webhook URL rules.** | (1) A. `https` on port 443 only, a DNS name with a dot, no dot at the end and no empty label, no IP address, no local names, not a hostname of this install, no user info, no redirect followed, 5 seconds, the answer's body never read. B. As A with any port. C. Also `http`. (2) D. Set the compatibility flag `global_fetch_strictly_public` in `wrangler.jsonc`, so a request to the same zone goes through Cloudflare's front door. It applies to every `fetch()` of the Worker. The Worker's other requests go to `api.cloudflare.com` only, which is public. E. Not set. | A and D. Then add the flag to spec section 4. | Task 9 |
| Q86 | **The webhook secret and URL.** | (1) A. The server makes the secret (32 random bytes). It is shown one time, stored encrypted with `ENCRYPTION_KEY`, and "New secret" replaces it at once. B. The owner types a secret. C. As A, and the old secret also signs for 24 hours after a change (two signatures in the header). (2) D. The URL is stored encrypted too, with the host in a clear column. The full URL is shown only to a fresh owner session. E. The URL in clear text, as the spec's column says. | **A, and lead's choice D.** A typed secret can be weak. A URL can hold a token. C can come later without a schema change. Then change `webhooks` in spec section 6. | Task 9 |
| Q87 | **A webhook that keeps failing.** | A. The app turns it off after 3 days and at least 5 failed sends in a row, and at once after `410`. The admin shows a warning. An event is tried at most 6 times, and for at most 3 days from its first attempt. An event that was never sent does not expire. The daily job stores how many events failed for the last time. B. Never turned off. C. Turned off after 5 failed sends, whatever the time. | A | Task 9 |
| Q88 | **Who manages what.** | A. Templates and channels: editors of the domain change them, viewers read them. Webhooks: the owner only, with a fresh session to make one, to change its URL, or to see its URL. B. Templates and channels: the owner only. "Save as template" in the form is then for the owner only. | A. An editor can already make and delete every link of the domain. A webhook sends data out, so it is for the owner. | Task 2 |
| Q89 | **Link search in the palette.** The search of the links list reads every link of the domain (R4). | A. The palette lists links whose slug starts with the text (an index range, at most 9 rows read), and has the option "Search links for …", which opens the links list with the search. B. The full search after each pause in typing (5,000 rows read at 5,000 links). C. An FTS5 table for links. Each link write then writes more rows. | A | Task 12 |
| Q90 | **"Quick shorten"** (`Main.dc.html`). No phase of the spec lists it. Phase 1 left it out (Q26). It needs templates, which arrive now. | A. Build it in Phase 3: URL, optional slug, template, "Shorten and copy". No page title is fetched. B. Not built. The palette option "Shorten https://…" opens the full form. | A. It is one small card, and the spec's goal is "Common tasks take one screen". Then name it in spec section 12. | No |
| Q91 | **QR code options and the PNG.** | (1) A. "Customize": error correction, PNG size, quiet zone. No colors, no logo. B. Also colors, with a contrast check. (2) C. The PNG is made by a small encoder in `shared/qr.ts` (1-bit, `CompressionStream`), with a whole number of pixels for each module and the real size on the label. It runs in tests and gives the same file each time. D. A `<canvas>` and `toBlob()`. Less code, but it does not run in the test DOM. (3) E. The TOTP code uses a display-only mode with no download. F. One mode for all. (4) G. On the new-link form, the downloads work only after the link is saved. | A, C, E, and G | Task 8 |
| Q92 | **Channel links in the links list.** A post with four channels is five rows. | A. The admin list folds them: the main link shows "4 channel links", a filter shows only channel links, and a search finds them. The REST API lists every link as before, with new filters. B. Every link is a row. | A | No |
| Q93 | **Numbers of a main link.** In the mockups, the clicks of the main link are the sum of its channel links. | A. Each link has its own numbers. The channel card and the `group` part of the stats have the total of the group. B. The report of a main link adds its channel links. The same click is then in two reports. | A | Task 5 |
| Q95 | **Delete of a webhook, a template, or a channel.** `AGENTS.md` asks for a typed name, checked on the server, and the `auth_events` row before the write, for a destructive change. | A. A confirm dialog for all three. B. A webhook: the owner types the host of the webhook, the server checks it, an empty text never passes, and the `webhook_removed` row is written first. A template or a channel: a confirm dialog, like a link delete in Phase 1. | **Lead's choice: B.** The first plan had A. | Task 9 |
| Q96 | **Navigation.** `Main.dc.html` has "Campaigns", "QR codes", and "Integrations". The spec has no such screens. | A. Add "UTM templates" only. QR codes are in the form and in link analytics. Webhooks are in "Domains and API". B. Also a "Campaigns" screen that lists groups. | A | No |
| Q98 | **Deleting a main link.** The spec says "Soft delete" for one link. | A. Its channel links are deleted with it, in one batch, and one `links.deleted` event names each deleted link. The confirm dialog names the number. A channel link can be deleted alone. B. Only the main link is deleted. Its channel links stay in a group without a main link, and "Add channel" has no link to start from. | **Lead's choice: A.** The lead asked for one event for each link. The plan sends one event that lists every deleted link, because every link event of the plan has a `links` list and each event costs a request for each webhook. Say so if a receiver needs one request for each link. Then change `DELETE /links/{id}` in spec section 11. | Task 3 |
| Q97 | **Time limit of a webhook request.** Standard Webhooks suggests 15 to 30 seconds. `waitUntil()` ends 30 seconds after the response. | A. 5 seconds. Up to 20 sends fit in one invocation. B. 15 seconds, and at most 5 sends for one invocation. | A. A receiver should answer at once and do its work later. | No |

### Not verified

- **R33.** What `fetch()` in a Worker does with a host name that points to a private or a Cloudflare-internal address. The docs say it for TCP sockets ("Cloudflare IPs, `localhost`, and private network IPs" are refused), not for `fetch()`. Nobody deploys in this phase, so it stays open. **The owner checks it after the first deploy with webhooks** (`docs/setup.md`, "Webhooks", "Check after a deploy", with the exact commands):
  1. With the setup token in `CLOUDFLARE_API_TOKEN`, read the zone ID of one of the install's zones.
  2. Make two DNS records that are not proxied, TTL 60: `clck-check-private.<zone>` A `10.0.0.1`, and `clck-check-loopback.<zone>` A `127.0.0.1` (`POST /zones/<zone id>/dns_records`).
  3. Add a webhook for `https://clck-check-private.<zone>/` and one for `https://clck-check-loopback.<zone>/`.
  4. "Send test event" to each. Expected: the code `network` or `timeout`, never an HTTP status.
  5. Delete both webhooks and both DNS records. If a test event got an HTTP status, turn every webhook off and report it.
- `global_fetch_strictly_public` is set in `wrangler.jsonc` (Task 9). The local runtime of the tests accepts it, and the whole test suite passes with it, also the Cloudflare API client tests (their `fetch` is replaced) and the admin assets (a binding, not `fetch()`). That it works together with the custom domains of the Worker in production is expected, not run. Task 13 reads the deploy steps.
- The headers that Cloudflare adds to a request of a Worker: read on 2026-12-01 in the Cloudflare docs (fundamentals/reference/http-headers). `CF-Worker` (the zone of the Worker) is added to every `fetch()`. `CF-Connecting-IP` is Cloudflare's Workers address `2a06:98c0:3600::103` for a receiver in another Cloudflare zone. For a receiver in the Worker's own zone, Cloudflare takes it from `X-Real-IP`, which is the address of the client of the request that runs the Worker unless the Worker sets it. So the plan's sentence "None of them is a value of a visitor" did not hold for a receiver in the same zone: the first attempt runs in `waitUntil()` of the request that made the change, so the address of the person who made it (the owner, an editor, or an API client) would reach the receiver. Task 9 sets `X-Real-IP: 2a06:98c0:3600::103` on every webhook request. Not verified on a deploy: that Cloudflare then sends this address as `CF-Connecting-IP` to a receiver in the same zone. The owner can check it with a receiver in the same zone that shows its request headers.
- The Standard Webhooks test vector: read on 2026-12-01 in `libraries/javascript/src/webhook.test.ts` of the GitHub repository ("sign function works"). The specification itself has a test vector only for asymmetric signatures (`v2a`). Task 9 has the `v1` vector in a test.
- That production D1 counts rows as the local D1 does. The numbers in "Measurements" are local, as in Phase 2. The local D1 counts a delete as one row, also with an index.
- That production D1 accepts a `CHECK` that names another column in `ALTER TABLE … ADD COLUMN`, an index on an expression (`ifnull(channel, '')`), and a row value in `IN (SELECT …)`. All three ran on the local D1 (the same SQLite engine), not on an account. If the `CHECK` is refused, the migration adds the column without it, and `groupErrors()` and the insert statements keep the rule.
- `UPDATE … LIMIT` is not used, because production D1 may not have it. This was not checked on an account.
- That a batch with about 25 statements and JSON parameters of up to 250 KB runs inside the D1 limits in production. A statement can have 100 KB of SQL text, and a bound string 2 MB. Nothing was deployed.
- The race cases of section 3 were reasoned from "D1 runs one write transaction at a time", and the second group batch was run after the first, not at the same moment. Task 3 has the race tests, with a wrapped database that holds one request between its read and its write.
- CPU time of a bulk request, of a webhook send, and of the threshold statement on Cloudflare's servers. Only local numbers exist.
- `CompressionStream("deflate")` in the browsers that the admin supports. It is in current Chrome, Edge, Firefox, and Safari by the owner's web rules. Task 8 checks it in the test run and by hand, and a phone must read the PNG.
- That `uqr` `encode()` gives the same matrix as `renderSVG()` for the same options. Task 8 has the test.
- `navigator.userAgentData.platform` and `navigator.platform` on iPadOS with a keyboard, for the choice between `⌘K` and `Ctrl+K`. Task 12 checks it. The "Jump to" button works in every case.
- What the Coywolf Pack plugin sends today, and which scopes its token has. The plan follows spec section 11 and the mockup. With Q80, an install that has an EmDash token without `links:read` needs a new token to read templates.
- The Phase 2 repair of missing `link_totals` rows (the reason Q94 was removed). The lead reported it. It was not in the `src/cron/` and `src/db/` files of the worktree when this plan was revised (the Phase 2 review fixes were still open). Task 1 reads the merged code first and puts the item back if it is missing.
- `Ctrl+K` in each browser and with a screen reader. Task 12 and the keyboard pass of Task 13 check it. A screen reader was not used in Phase 1 or Phase 2 either.
- That the three new migrations apply to an install that has Phase 2 in production. They add tables, two columns with a NULL or constant default, and one partial index, so no problem is expected. They applied on a local database with 5,000 links.

## Phase 3 report

Written at the end of Task 13, on 2026-12-02. Branch `phase-3`, 12 task commits plus fix commits, on top of `19dfb4d` (the approved plan). The `phase-2` branch was merged in two times during the build (`f513027`, `c57bd82`).

What was built:

- Schema (Tasks 1, 3, 9): migrations `0007` (channels, UTM templates, destination groups, `links.channel`, the unique group index), `0008` (`write_usage.api_rows`), and `0009` (webhooks and the outbox). They match section 2 of this plan exactly. No released migration changed.
- UTM templates and channels (Tasks 2 and 6): admin routes (members read, editors change, Q88), `GET /api/v1/utm-templates` with `links:read` (Q80), and the **UTM templates** screen with "Add suggested channels".
- Channel links and groups (Task 3): `POST /links` with `template` and `channels` in the REST API and the admin, get or create for each key, the kind checks, `skipped`, up to 3 rounds, "Add channel", a destination change that moves the whole group with one history row for each link (Q77), and the delete of a main link with its channel links (Q98). Every group statement finds its group inside SQL. The redirect is still one query (Q72).
- Bulk create (Task 4): `POST /links/bulk`, up to 100 links with channel links counted, all or nothing, one gate statement with the budget of an import (Q78, Q79).
- Reports (Task 5): `group` in the link report of the admin and the REST API. Each link keeps its own clicks (Q93).
- The admin (Tasks 7, 8, 11, 12): the new-link form with three UTM modes, channels, "Links to create", and "Save as template"; channel links folded in the links list (Q92); the "Channel links" card; "Quick shorten" (Q90); QR codes with SVG and PNG downloads and "Customize" (Q91), and the display-only code for TOTP; the "Webhooks" card in Domains and API; the command palette with "Jump to", ⌘K and Ctrl+K (Q89).
- Webhooks (Tasks 9 and 10): the URL rules (Q85), Standard Webhooks signatures (Q82), the secret and the URL stored encrypted (Q86), the outbox in the batch of each change (Q84), the first attempt in `ctx.waitUntil()`, retries by later changes and by the daily job (Q83), turning off after `410` or 3 days of failures (Q87), the typed host for a delete (Q95), click thresholds in the rollup, the step `webhooks` of the daily job, and its numbers in `cron_status`.
- Task 13: the CPU limit of webhook sends in the daily job on the Free plan values, a deploy check for `global_fetch_strictly_public`, the focus after a delete, the palette's first keys, and docs (below).

Not built in Phase 3:

- Conversions in the "Channel links" card and in the EmDash panel, and the Fathom funnel (Phase 4).
- The slug styles "From title" and "Words" of `Create.dc.html`, the "Domain" list in the form, and the page title (the app never fetches the destination).
- "Restore" in the destination history (Q53), a "Campaigns" screen (Q96, option B), colors or a logo in a QR code (Q91), thresholds for each webhook (Q81, option B), two signatures during a secret change (Q86, option C), and a second Cron Trigger for retries (Q83, option B).

Test results:

- 1,173 tests in 58 files (Phase 2 ended with 726 in 43). `npm run typecheck` and `npm run lint` pass.
- The whole suite ran 3 times in a row at the end of Task 13: 1,173 passed each time. No test was flaky in these runs.
- One flaky test was found and fixed during the build: a forged-cookie test changed the last two characters of a real cookie to `xx`, which was the cookie itself when it already ended in `xx` (`c76012c`, also on `phase-2`).
- A Phase 2 bug was found while building Task 4 and fixed on both branches: a REST page of 100 links bound 101 parameters in the tag read and failed with `500` (`3c4e3d3`).

CPU time of the daily job's webhook sends (Task 13, as the lead asked). Measured in Node.js 26.13.1 on this computer with a `node:sqlite` D1 shim, the CPU time inside SQLite measured around every SQLite call and subtracted, `fetch` replaced by a stub that returns `200` at once, and a garbage collection before each run. The script ran in a copy of the repository in the scratch folder, not in the test globs. Worst case: 60 domains with 100 clicks each to roll up, one webhook on each domain (so each send decrypts the URL and the secret of another webhook), and 25-link `links.created` bodies of about 64 KB (67,482 bytes). "Warm" is the median of 8 to 14 runs after the first. The job's own JavaScript:

| Sends in the run | Bodies | First run | Warm median | Warm maximum |
|---|---|---|---|---|
| 0 (no webhook) | — | 2.2 ms | 0.4 ms | 0.5 ms |
| 3 | 64 KB | 3.6 ms | 1.4 ms | 2.2 ms |
| 4 | 64 KB | 3.8 ms | 1.7 to 1.9 ms | 2.5 to 3.1 ms |
| 4 | 15 KB | 1.3 ms | 1.2 ms | 1.5 ms |
| 8 | 64 KB | 5.0 ms | 3.1 ms | 5.5 ms |
| 10 | 64 KB | 6.3 ms | 3.1 ms | 3.7 ms |
| 40 | 64 KB | 25.8 ms | 9.9 ms | 21.9 ms |
| 40 | 15 KB | 5.6 ms | 5.7 ms | 7.0 ms |
| 200 (Paid values, 5 rounds) | 64 KB | 66 ms | 59 ms | 63 ms |

- One send costs about 0.2 ms here: two AES-GCM decrypts (0.065 ms), the HMAC key import and signature (0.045 to 0.1 ms, by body size), and `JSON.stringify` of 25 links (0.06 ms). Node.js adds JavaScript around each Web Crypto call, so the Workers runtime may be faster for that part. Cloudflare's servers can be 2 to 3 times slower overall.
- The lead's choice: with a write budget (the Free plan values), the job now sends at most 4 events in a run (`JOB_WEBHOOK_SENDS_FREE` in `src/budget.ts`, commit `859d455`). The warm median of the worst case is under 2 ms. Without a budget (the Paid plan values), it keeps 40 for each round and up to 5 rounds.
- The first run of a fresh process is 2 to 4 ms higher in every row (compiling, and the HKDF of the encryption key). A Cron Trigger can run in a fresh isolate.
- A request round has the same cost (open question 1 below): `deliverDue()` with 20 sends to 5 webhooks of one domain, each with another 64 KB body, took 4.4 ms (warm median, 6.1 ms maximum) and 9.1 to 9.6 ms in the first run. It runs in `ctx.waitUntil()` of the request that made the change, and the Free plan's 10 ms of CPU time counts it.

Manual check in `npm run dev` with `localhost` and `two.localhost` (Task 13). A new local D1 was made for the check (`npm run db:migrate:local`), with a test owner and a session signed by the local `SESSION_SECRET`, and an API token made in the admin API. After the check, the dev server was stopped, the cookie was expired in the browser pane, and the local database (`.wrangler/`, which did not exist before the check) was deleted.

| Checked | Result |
|---|---|
| Channels and templates in the admin API | "Add suggested channels" made 6. A template "Article launch" with `campaign={slug}` and 4 channels. A template name in another case gets `409` at the field, with the error summary and "Error:" in the title. |
| A link with four channels (admin API, then the form) | 5 links in one group, slugs `-bs`, `-ma`, `-nl`, `-li`, channel source and medium over the template, `{slug}` in the campaign. The form said "Create 5 links", "Links to create" listed every short and final URL, and the toast said "Made … and 4 channel links." "Add channel" in the link analytics made `-th`. |
| EmDash with `curl` and a token (`links:read`, `links:write`, `stats:read`), as in `docs/setup.md` | Publish `201` (3 links), publish again `200` (same IDs, `created: false`), again with one more channel `201` (one new link, the group's destination, not the request's). A `PATCH` of each of the 4 links: all `200`, the group and every link have the new destination, each link has exactly 1 history row. A deleted channel link is in `skipped`. A deleted main link deletes its channel links (their redirects get `404`), and a publish again gets `409` (`external_key_deleted`). |
| Bulk create | 10 items with 3 channel links: `201`, 13 links. The same body again: `200`, 0 made. An item with the slug `Admin` at index 3: `400` with `index: 3`, nothing written. `write_usage.api_rows` had 178 rows after the requests with channels and the bulk request. |
| Redirects of a group | Every link `301` to the group's destination with its own UTM values, `Cache-Control: private, max-age=90`, no `Referrer-Policy`. The same before and after the permalink change. |
| Two domains | A `localhost` token gets `403` (`wrong_domain`) on `two.localhost`. Domain 2 has its own (empty) channels and templates; template 1 of domain 1 gets `400` (`unknown_template`) there. A group on `two.localhost` redirects there, and `/winter-sale` of `localhost` is `404` there. `/admin/templates` on `two.localhost` is `302` to the primary domain. |
| Reports | `GET /links/7/stats`: `group` with each link and its own clicks, `total_clicks` 4, bots not counted. The "Channel links" card has a Total row and the share of each link. |
| YOURLS `shorturl`, `openapi.json` | OK. The OpenAPI document has `/links/bulk` and `/utm-templates`. |
| QR codes | The dialog of link analytics, keyboard only: "Download SVG" and "Download PNG" (the Blob of each file was read in the page instead of saved), "Customize" with arrow keys. File names `localhost-winter-sale.svg` and `.png`. PNG 999 × 999 at the default and 2,009 × 2,009 with High and 2,048 px. `BarcodeDetector` in the browser pane (Chrome on macOS) read `http://localhost:8787/winter-sale` from both PNG files, from the SVG file, and from the code on the screen. The new-link form shows the code only for an "Available" slug, with both downloads `aria-disabled` and the hint "Save the link to download its QR code." |
| Command palette | ⌘K in the pane (macOS) opens a modal dialog with a name, the focus in the combobox, groups with labels, a status line ("9 results"), `aria-activedescendant` that follows Down, End, and Home, and Enter on a link opens its analytics. A pasted URL gives "Shorten …", which opens the form with the destination, not in the address bar. Found and fixed: keys typed right after ⌘K were lost (`4bae5b7`). |
| Quick shorten | Keyboard only: made `/quick-check`. The pane refuses clipboard writes, so the status said "Copying did not work: copy it from the list." The tests cover a good copy. |
| Webhooks, admin API | The URL rules refused `https://localhost/`, `http://`, `127.0.0.1`, `0x7f.1`, port 8443, `two.localhost`, `localhost.`, `a..b`, `.internal`, user info, a fragment, and a name without a dot, each with its own code. A webhook to `https://hooks.clck-devcheck.zz/…` (a top-level domain that does not exist, so no request can reach a server): the secret one time, the list with the host only, the full URL with a fresh session, "Send test event" `network`, a link change made an event and an attempt in `waitUntil()` (`network`), the daily job (`/__scheduled`) sent the retry (attempt 2), turned off: test `409`, delete with a wrong or empty host `400`, audit rows with the host only. No full URL and no secret in clear text in D1. |
| Webhooks, admin screen | Keyboard only: the URL field shows the rule at the field when it loses focus, "Add webhook", the secret with "Copy secret", "Send test event" ("Test event not delivered: Network error (network)."), "Show the URL", the last 20 events, and the delete with the typed host (the button stays off until the host is typed). |
| A send that is delivered (`2xx`) | Not in the dev server: the URL rules refuse every local receiver, and no public endpoint was opened. Covered by the Worker tests with the fake receiver (`test/worker/webhook-delivery.test.ts`, `webhook-privacy.test.ts`, `cron.test.ts`). |
| Keyboard only: Links (Quick shorten), new link (modes, template, channels, custom slug), link analytics (QR dialog, "Add channel"), UTM templates (add, edit, delete confirm, a server error), Domains and API (webhooks), and the palette | Every control in order, with a visible 3 px focus ring (the slug field draws it on its group), `Escape` closes each dialog and the focus goes back. Found and fixed: after a delete (channel, template, webhook, link), the focus fell to the page (`de91ed4`). |
| Contrast (computed from the rendered colors) | No text under 4.5:1 on Links, new link, link analytics, UTM templates, Domains and API with the webhooks card, the QR dialog, and the palette (lowest 5.6:1). QR modules 21:1. The palette's active option has a 2 px outline at about 7:1 against the dialog. The admin has a light theme only. |
| 375 px | UTM templates, new link with "Links to create", link analytics, the QR dialog (it scrolls inside), the palette, the webhooks card, and Links with Quick shorten: no page gets wider than the screen. Wide tables scroll inside their own box. |

Not checked by hand: a phone that reads a printed or shown PNG (the browser's own QR reader read every file), a successful copy to the clipboard, Safari, a screen reader, a webhook delivered to a real receiver, R33 and the `X-Real-IP` address in production (both need a deploy), the native select menus with the keyboard (the pane does not drive them; the selects are native elements), and the remote D1.

`npm run deploy` for an install with Phase 2 in production, read step by step:

1. `check-config.mjs`: now also stops when `compatibility_flags` has no `global_fetch_strictly_public` (`893246a`). A `git pull` merge can drop the line from an owner's `wrangler.jsonc`, and without it a webhook to a host of the Worker's own zone skips the zone's security settings.
2. `sync-routes.mjs`: no change in Phase 3. It edits `wrangler.jsonc` as text, so the flag and the comments stay.
3. `npm run build`.
4. `db:migrate:remote`: `0007` to `0009` apply before the deploy. They add tables, two columns with a NULL or constant default, and one partial index. The local migration test applies them on top of rows in every Phase 1 and Phase 2 table.
5. `wrangler deploy`: the new code and the compatibility flag.

Between steps 4 and 5 the Phase 2 Worker runs on the new schema. A link that it makes has `channel` NULL (the column default) and no `group_id` (Phase 2 never sets one), so it is a plain link and not in `links_group_channel`. It has its `link_totals` row (Phase 2 writes it with the link). Phase 2 sums `click_rows + import_rows + cron_rows` without `api_rows`, which is 0 until the Phase 3 Worker runs. No webhook exists before the Phase 3 Worker, so no outbox row is missing. `npm install` adds no package. After the first deploy with webhooks, the owner runs "Check after a deploy" in `docs/setup.md` (R33). `docs/setup.md` ("Update") and the deploy skill say so.

Phase 2 items carried over (Task 13 checked that the Phase 2 review fixed them on this branch, so Task 13 did no work on them): the `link_totals` rows of links of the last 3 days (`src/cron/housekeeping.ts`), the invite token read again on `hashchange` (`admin/src/screens/Invite.tsx`), and the scrolling tables with `tabindex="0"`, `role="region"` (a named `section`), and a label (`admin/src/components/table.tsx`, used by every table, also the Phase 3 tables).

Decisions made during the build (lead, under the owner's standing instruction):

1. Q79 = A, C, and F: `write_usage.api_rows`; bulk create has the budget of an import; requests with channels, "Add channel", and webhook sends in a request are counted and may use the reserve. The migration and the count moved from Task 4 to Task 3.
2. Q80 = B: `GET /utm-templates` needs `links:read`. The EmDash token has `links:read`, `links:write`, and `stats:read`.
3. Q86 = A and D: the server makes the secret; the URL is stored encrypted, with the host in clear text.
4. Q95 = B: deleting a webhook needs the typed host. Templates and channels have a confirm dialog.
5. Q98 = A: deleting a main link deletes its channel links, with one `links.deleted` event for all.
6. Task 9: every webhook request sets `X-Real-IP` to Cloudflare's Workers address `2a06:98c0:3600::103`, so a receiver in the Worker's own zone never gets the address of the person whose request started the send. The IP-header guard test allows only this constant in `src/webhooks/deliver.ts`. Not verified on a deploy.
7. Task 13: with the Free plan values, the daily job sends at most 4 webhook events in a run (CPU time, see above). The Paid values keep 40 a round.

Deviations from the plan:

- Task 3 built the `api_rows` part of Q79 (migration `0008`, every used-rows sum, the gate of a request with channels), as the lead asked, so Task 4 built bulk create on it.
- Task 4: one code path for every request that makes more than one link (`src/links/create-many.ts`): a request is a list of items, and `POST /links` with channels is one item. 100 links take 3 D1 calls (the plan allowed 4). Two read fixes found while measuring: a tag read by link ID used the index on `(domain_id, tag)` (now `+domain_id`), and the tag read of a REST page bound one parameter for each link (now one JSON list).
- Task 8: every row of the links list also has a "QR code" button, which opens the dialog.
- Task 9: the URL rules also refuse names that end in `.intranet`, `.private`, `.corp`, `.home`, `.localdomain`, and `.alt`. Two more fixed codes: `webhook_off` and `not_sent` (a test event that could not be sent). `X-Real-IP` (decision 6).
- Task 10: a round of the job starts only in the first 8 minutes of a run. All claims of a run use its start time, so an event that only the job sends gets 4 attempts on 4 days. The first claim batch also expires rows, at most 1,000 in a run.
- Task 11: the DNS label rule of `shared/webhook-url.ts` has no regex lookbehind, which Safari before 16.4 cannot parse in the admin bundle. The typed confirm keeps its button `aria-disabled` until the text matches.
- Task 12: the jump read reads 11 rows for a request with 8 results (the plan said 8 or 9): the session and the domain are read too.
- Task 13 code fixes: the Free plan send limit (`859d455`), the deploy check of the compatibility flag (`893246a`), the focus after a delete, also in the Phase 1 links list (`de91ed4`), and the palette opened in the same task as the key (`4bae5b7`).
- Task 13 changed `docs/spec.md` to match the approved answers and the built app: section 4 (who checks the write budget), section 6 (`api_rows`, the indexes of `webhook_deliveries`), section 11 (`GET /links/{id}/stats` with `group`, the scope and the answer of `GET /utm-templates`, the token of the EmDash contract, bulk create for old posts, and a new "Webhooks" part with Q81 to Q87, Q95, and Q97), section 12 (the UTM templates screen, the webhooks card, "Quick shorten" (Q90), the palette, channels in the form, channel links in the list and the analytics, and QR codes), section 13 (the click-threshold events in the rollup, the webhook step with its send limits, now step 6 before the housekeeping, the step code `late` and the three numbers, 140 domain-days, and the link health and Fathom steps marked Phase 4), section 14 (each link has its own clicks, Q93), and section 16 (Phase 3 built). Section 4 never had "150 domain-days"; only section 13 had it. `AGENTS.md`: webhook sends are in the write budget rule.

Open questions and findings for Phase 4:

1. **CPU time of the first webhook attempt in a request.** A change that makes many events (a bulk request with 5 webhooks, or a change on a domain with due retries) sends up to 20 events in `ctx.waitUntil()`. The worst case measured 4.4 ms (warm) and 9.6 ms (first run) of JavaScript on this computer, and the Free plan gives the whole request 10 ms. When the limit stops it, the events were sent or not, but no result is written: the rows wait for their retry (1 minute later) and can be sent again (receivers drop a repeat by `webhook-id`). Options: lower `REQUEST_SEND_LIMIT` and `PER_WEBHOOK_LIMIT` with the Free plan values, as the job does, or measure on a deploy first.
2. **R38, the outbound share of the daily job.** With the Free plan values, the webhook step now uses 4 of the 50 requests to other hosts, but CPU time is the tighter limit. Link health checks (40 requests and their redirect chains) and Fathom calls also cost CPU time. Phase 4 must measure the whole job again the same way (a Vitest file in the `node` environment that runs `runDailyJob()` on a `node:sqlite` shim, outside the repository's test globs).
3. **Click-threshold events on the Free plan.** The daily job is the only sender for a domain with no other changes, and it now sends 4 events a run. A domain with many threshold events can wait days, and `webhooks_due` and the step code `late` show it every day. Options: a second Cron Trigger (Q83, option B), a cheaper send (one decrypt for each webhook in a run is already the case; the worst case is one event to each of many webhooks), or accept it on Free.
4. **R33 and `X-Real-IP`, after the first deploy.** The owner's check is in `docs/setup.md` ("Webhooks", "Check after a deploy"). That `CF-Connecting-IP` of a receiver in the Worker's own zone is the Workers address needs a receiver in that zone that shows its headers. Part B of the check has the steps (added in the review fixes, W1).
5. **The secret note is a live region.** After "Add webhook" or "New secret", the note with the secret has `role="status"`, so a screen reader reads the secret aloud (the API token panel of Phase 1 does the same). The focus stays on the button below it. Consider moving the focus to the note without a live region.
6. **Unknown fields are ignored.** The admin API saved a template from `{"name", "source", "medium", "campaign"}` (the values belong in `utm`) with no UTM values and `201`. A strict object schema would refuse unknown fields with `400`. The REST API was not checked for this.
7. **Still not verified** (from "Not verified" above): CPU time on Cloudflare's servers, production D1 row counts, the `CHECK` and expression index of `0007` on production D1, iPadOS keyboard detection for ⌘K, and what the Coywolf Pack plugin sends today.

### Review fixes

After Task 13, the phase was reviewed by independent reviewers (links and groups, webhooks, privacy and security, conformance). Each finding was checked with code, a scratch test, or the Cloudflare documentation. Two rounds of fixes followed. Each fix has a test that failed before it.

Round 1 (links, groups, conformance, security P1):

| Commit | What it fixes |
|---|---|
| `6a93413` | A link change, a delete, and a group list read a few rows, not every link of the domain. |
| `e86d4b6` | A bulk item that needs the slug of a main link of the same request gets `409 slug_taken`, not `503`. |
| `52b81d1` | The insert of main links has a gate. Three test gaps that mutation found are closed. |
| `3e10f5d` | "Add channel" does not offer a deleted channel. The command-line importer stops with a clear message on an older database. |
| `07cb988` | Making an API token needs a fresh session and writes audit rows. One-time secrets are not in a live region. The admin API refuses unknown fields. |

Round 2 (webhooks: W1 to W9, C2, P2 to P4, and the CPU time of a request round):

| Commit | What it fixes |
|---|---|
| `8da4e1d` | The server side of every finding below, with migration `0010_webhook_active_since.sql`. |
| `40ccb51` | The admin: the warning for a host in the install's zone (W5), the delete in steps (W8), and the text of `link_deleted`. |

- **W1.** `8da4e1d` made every webhook request also set `CF-Connecting-IP` to the constant Workers address. The lead read the Cloudflare docs again and took that write out (see "After round 2" below). What stays from W1: `docs/setup.md` has a part B in "Check after a deploy" with a receiver that is not behind Cloudflare, and a step for a receiver behind Cloudflare. Nothing about these headers is verified on a deploy.
- **P3, P4.** `test/node/ip-headers.test.ts` reads `src/webhooks/deliver.ts` without its comments and allowed exactly the two constant writes (now the one `X-Real-IP` write, see "After round 2"), one definition of the constant, no other address, and no way to read a header (no `.headers`, no `Headers`, no `Request`, no `.header()`, and the local `headers` only made and passed on). It does not refuse every `.get(`, because the file uses `Map.get()`. The test runs its own check on changed copies of the file (12 then, 15 now), each of which must fail. `AGENTS.md` records the exception.
- **W2.** `next_attempt_at` counts from the clock of the run at the claim. The fixed start time of a job run is used only for the due and expiry comparison and for `first_attempt_at`. The job sends at most 10 rows to one webhook in a round. Added to the lead's choice: a round starts a send only in the 50 seconds after its claim, and gives the rows that are left back without a counted attempt. The cap of 10 alone does not keep a round under 60 seconds when more than 5 webhooks wait for the 5 parallel sends.
- **W3.** Changed from the reviewer's fix, because a read before each send does not fit in the 40 D1 calls of the job (40 sends in a round): before a send, a round reads `active` and `updated_at` of its webhooks again when its last read is more than 1 second old, in one statement for all of them. A fast round makes no extra call. A webhook that was turned off, deleted, or changed gets at most the send on its way and the sends of the next second. In the job, a read needs a spare call. Without one, the sends that are left wait. A row that was finished or deleted during its send is not reported as a delivery.
- **W4.** `failures` and `failing_since` start again when the attempt before is more than 25 hours old.
- **W5.** `wrangler.jsonc`, `docs/setup.md`, and `docs/spec.md` say what the flag does and that WAF rules do not apply to a Worker's request to its own zone. The form warns from the names (the same last labels), because the app does not know the zones.
- **W6.** A new test row has a `next_attempt_at` that is never due, and only the claim of its own request takes it. A test row that was never claimed ends after an hour, in the daily job.
- **W7.** A click-threshold event of a deleted link ends with `link_deleted`, without a send and without a failure of the webhook.
- **W8, C2.** No request ends the open events of a webhook any more. No round takes an event of a webhook that is off, or an event from before it was turned on again (`webhooks.active_since`, migration `0010`). The daily job ends them, at most 1,000 in a run, within its budget. The delete of a webhook deletes at most 2,000 events in a request, counts 3 rows for each in `api_rows`, and answers `202` while events are left (the webhook is then off). `429` when no event fits.
- **W9.** A read right after the threshold statement says whether an event was left without a row. It looks for one only when the statement wrote 100 rows or more.
- **P2.** `webhook_renamed`, `webhook_url_changed`, `webhook_events_changed`, `webhook_turned_on`, `webhook_turned_off`, one row for each kind in a request. On and off write a row only when the state changes.
- **Open question 1 above (CPU time of the first attempt in a request).** With a write budget, a request round sends at most 4 events (`REQUEST_WEBHOOK_SENDS_FREE` in `src/budget.ts`). Without one it keeps 20, and 4 to one webhook.

After round 2 (a decision of the lead):

- **Only `X-Real-IP` is set. `CF-Connecting-IP` is not set any more.** A webhook request sets `X-Real-IP` to the constant Workers address `2a06:98c0:3600::103`, as Task 9 built it. The explicit `CF-Connecting-IP` of `8da4e1d` is removed. The reasons, from Cloudflare's HTTP headers page ("CF-Connecting-IP in Worker subrequests") and its error 1000 page:
  - A receiver in the Worker's own zone: `CF-Connecting-IP` reflects `x-real-ip`, which the Worker can change. So the `X-Real-IP` constant stays.
  - A receiver in another Cloudflare zone: Cloudflare sets `CF-Connecting-IP` to the Workers address itself.
  - A receiver that is not behind Cloudflare: the Worker controls the client address headers, and both hold the client's address when the Worker forwards the headers of the original request unchanged. The webhook code builds each request from a fixed set of headers and never forwards a header of the request that started the send, so it sends no client address.
  - Error 1000 lists "The request includes a `CF-Connecting-IP` header" as a cause. So the header could stop the delivery to a receiver behind Cloudflare.
- Tests: `test/node/ip-headers.test.ts` allows exactly the one constant `X-Real-IP` write and the one definition of the constant, and its changed copies now have three that set `CF-Connecting-IP` again (with the constant, in the `fetch` call, and in place of `X-Real-IP`). `test/worker/webhook-delivery.test.ts` has a new test: a request with every address header, its own user agent and content type, a cookie, and unknown headers starts a send, and the webhook request has exactly the six fixed header names and no value of that request. `test/worker/webhook-privacy.test.ts` checks the six names on every request it sends.
- `AGENTS.md`, `docs/spec.md` (section 9), and `docs/setup.md` (Webhooks, part B, Privacy) say the same. Part B still asks the owner to read the four headers (`X-Real-IP`, `CF-Connecting-IP`, `X-Forwarded-For`, `True-Client-IP`) at a receiver outside Cloudflare.
- Not verified: all of this is from the documentation and the local runtime. What a receiver gets needs the check after a deploy.

CPU time of a request round, measured on 2026-12-02 as the daily job was measured above (Node.js, a `node:sqlite` D1 shim with the CPU time inside SQLite subtracted, a stub `fetch`, a garbage collection before each run, in a copy of the repository in the scratch folder). Worst case: 5 webhooks on one domain, each send to another webhook, each with another 25-link body of 67 KB. 12 runs for each row. The round's own JavaScript:

| Sends in the round | First run of the process | Warm median | Warm maximum |
|---|---|---|---|
| 1 | 2.2 ms | 0.5 ms | 0.8 ms |
| 2 | 2.8 ms | 0.8 ms | 1.2 ms |
| 4 (each to another webhook) | 3.5 ms | 1.2 ms | 2.0 ms |
| 4 (all to one webhook) | 3.3 ms | 1.1 ms | 1.9 ms |
| 20 (the Paid values) | 9.0 ms | 4.4 ms | 4.9 ms |

- 4 sends keep a warm round under 2 ms, the same line as the daily job. The first round of a new process is about 1.6 ms higher whatever the number of sends, so only a limit of 1 would keep that case near 2 ms (2.2 ms). The limit is 4, as in the daily job. When Cloudflare stops a round at the CPU limit, the response has already gone out, and the rows wait for their retry.
- The daily job was measured again with the final code, with 60 domains of clicks and 4 sends of 64 KB bodies: 1.6 ms (warm median), 2.5 ms (warm maximum), 3.7 ms (first run). The same as before the fixes.
- Without the garbage collection before each run, single runs of both measurements jump to 4 to 10 ms on this computer. The numbers above are with it, as in Task 13.

Test results after round 2: 1,218 tests in 60 files. `npm run typecheck` and `npm run lint` pass. The new tests were also run against the code before the fixes, in a copy: 35 of them failed there.

Still open after the review fixes:

- The owner's check after a deploy, parts A and B (R33, and the two client-address headers). Nothing here is verified on a deploy.
- Click-threshold events on the Free plan still drain at 4 in a run of the daily job (open question 3). Accepted for Phase 3.
- The warning of W5 is a guess from names. It can miss a zone with a name that the last labels do not show, and it can warn about a host of another owner under an unusual public suffix.

