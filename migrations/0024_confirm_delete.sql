-- CLCK, added after Phase 6 on the owner's request (2026-12-07): "Ask before links are
-- deleted" on the Account screen (docs/spec.md sections 6 and 12).
--
-- The choice of each user: 1 (the default) asks before a link is deleted, with the dialog of
-- one link and the typed number of a bulk delete. 0 deletes at once. It is a choice of the
-- user's own screens only: the server checks the same things for each delete, also the count
-- of a bulk delete. A Worker of an older release never reads the column and always asks.
ALTER TABLE users ADD COLUMN confirm_delete INTEGER NOT NULL DEFAULT 1 CHECK (confirm_delete IN (0, 1));
