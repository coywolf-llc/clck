-- CLCK Phase 2: importer runs. An import is for one domain, so the table has domain_id (Q39).
-- status: running, paused (the write budget of the day is used up), done, stopped (a newer
-- run of the domain started), cleared (its numbers were removed). The code checks the values,
-- so the list can grow without a table rebuild.
CREATE TABLE import_runs (
  id            INTEGER PRIMARY KEY,
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  kind          TEXT    NOT NULL,                      -- yourls
  source        TEXT    NOT NULL,                      -- admin or cli
  status        TEXT    NOT NULL,
  fingerprint   TEXT    NOT NULL,                      -- SHA-256 of the dump and the settings, to resume the same run
  settings      TEXT    NOT NULL,                      -- JSON: prefix, convert, time zones, choices. No file content.
  report        TEXT,                                  -- JSON: the numbers of the dry run. No IP address, no user agent.
  links_total   INTEGER NOT NULL DEFAULT 0,
  links_done    INTEGER NOT NULL DEFAULT 0,
  totals_total  INTEGER NOT NULL DEFAULT 0,
  totals_done   INTEGER NOT NULL DEFAULT 0,
  rows_written  INTEGER NOT NULL DEFAULT 0,
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX import_runs_domain ON import_runs (domain_id, created_at);
