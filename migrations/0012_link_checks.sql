-- CLCK Phase 4: link health and Safe Browsing results.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.
-- Every stored result is a fixed code or a number: never a response body, never a
-- `Location` header, never an error message.

-- links.health_status (since 0001) is NULL (never checked), ok, failing (one failed check),
-- broken (two failed checks in a row), or unknown (the answer does not say, or the
-- destination cannot be checked). links.health_checked_at is the time of the last check.
-- No CHECK list on the codes: the code checks them (shared/health.ts).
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
