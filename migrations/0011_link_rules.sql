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
-- more written row for each channel link, and none for other links. `listLinks()` in
-- src/db/links.ts uses it for `channels=only` and `channel=`, and `API_ROWS.channel` in
-- src/links/create-many.ts counts its row.
--
-- The condition is `channel > ''`, not `channel IS NOT NULL`: a channel key is never empty,
-- so both name the same links. With `IS NOT NULL`, SQLite also chose this index for the
-- statements of a group (`group_id = … AND channel IS NOT NULL`) and read every channel link
-- of the domain, not the few links of the group from `links_group_channel` (measured: 2,649
-- rows for one bulk read). Only a statement that has `channel > ''` itself can use this index.
CREATE INDEX links_channel ON links (domain_id, channel, created_at DESC, id DESC)
  WHERE channel > '';
