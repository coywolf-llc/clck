-- CLCK Phase 4: Fathom numbers. The checks run reads them from the Fathom API.
-- CLCK never sends click data to Fathom. No table has a column for an IP address.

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
