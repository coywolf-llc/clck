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
