-- CLCK Phase 4 review fixes, round 2: which URL items of a link-in-bio page were checked.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- When Google Safe Browsing last checked the URL of the item, with a key, before a save.
-- NULL: never, for example an item that was saved while no key was set, and every short-link
-- item (a short link has its own result in `links`). A save checks only the URL items that are
-- new, changed, or not checked yet, so a URL that was stored before the key was set is checked
-- by the first save after it (review finding K5). Only a time is stored: nothing of Google's
-- answer.
ALTER TABLE bio_items ADD COLUMN safety_checked_at INTEGER;
