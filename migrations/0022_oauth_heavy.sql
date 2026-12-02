-- CLCK Phase 6 review (C3): the day limits of app calls are checked when a call starts, so
-- many heavy calls (a list with a search or a filter, or a stats call) that start at the same
-- time all passed together, and each one read its rows.
--
-- `oauth_usage.heavy_at` is the time at which the open heavy call of this user, domain, and
-- resource started. The limit statement sets it, the count after the call clears it, and a time
-- that is more than 60 seconds old counts as closed (a call that died). So one user on one
-- domain has one open heavy call. The column is in no index: the check reads the two usage rows
-- of the user on the domain by their primary key.
ALTER TABLE oauth_usage ADD COLUMN heavy_at INTEGER;

-- The open heavy calls of the whole install: a count, and the time at which the newest one
-- started. When that time is more than 60 seconds old, every call of the count is closed or
-- dead, and the count starts again at 0. With the Free plan values the install has four open
-- heavy calls at most.
ALTER TABLE write_usage ADD COLUMN heavy_open INTEGER NOT NULL DEFAULT 0;
ALTER TABLE write_usage ADD COLUMN heavy_at   INTEGER NOT NULL DEFAULT 0;
