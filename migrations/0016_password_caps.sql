-- CLCK Phase 4 review fixes: the daily caps of link password checks.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- The checks of a link password on one UTC day that did not end with the right password
-- (a wrong password, or a check that Cloudflare ended). At 100, the form of the link refuses
-- checks until 00:00 UTC. A correct password gives its place back. password_day is the UTC day
-- of the count (ts / 86400000), NULL before the first check. The lock row of a group (the
-- oldest link of the group with the same password) holds the count of every link with that
-- password, as it holds the lock (src/db/links.ts). No value of a visitor is stored.
ALTER TABLE links ADD COLUMN password_day INTEGER;
ALTER TABLE links ADD COLUMN password_day_tries INTEGER NOT NULL DEFAULT 0;

-- The rows of link password checks on one UTC day. They are counted in api_rows too, so every
-- sum of the used rows stays as it is. Visitor password checks stop at their own share of the
-- budget (attemptRowsPerDay() in src/budget.ts), which the click limit of a day, the daily job,
-- and imports leave free. So password checks never take the rows of clicks or of the daily job.
ALTER TABLE write_usage ADD COLUMN attempt_rows INTEGER NOT NULL DEFAULT 0;
