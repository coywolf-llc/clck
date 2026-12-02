-- CLCK Phase 6: apps (OAuth clients), grants, and the call limit (docs/plan-phase-6.md,
-- section 2). No table is rebuilt. Each new column has NULL or a constant default, so no row
-- of `links` or `write_usage` is rewritten.

-- An app. It belongs to the install, not to a domain: the authorization server is one for
-- the install. A grant is for one domain.
-- No CHECK lists: the code checks the values, so a list can grow without a table rebuild.
CREATE TABLE oauth_clients (
  id                INTEGER PRIMARY KEY,
  client_id         TEXT    NOT NULL UNIQUE,   -- `clck_app_` + 22 characters, or the https URL of a metadata document
  kind              TEXT    NOT NULL,          -- 'registered' or 'document'
  name              TEXT    NOT NULL,          -- shown on the approval screen
  redirect_uris     TEXT    NOT NULL,          -- JSON array of exact strings, at most 10
  secret_hash       TEXT,                      -- SHA-256 of the client secret. NULL: a public app.
  members           INTEGER NOT NULL DEFAULT 0,-- 1: users who are not the owner may approve and use it (Q161)
  document_hash     TEXT,                      -- SHA-256 of the document as the owner allowed it
  document_read_at  INTEGER,
  disabled_at       INTEGER,
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_used_at      INTEGER                    -- written at most one time an hour
) STRICT;

-- A grant: one approval of one app by one user for one domain and one resource.
-- It holds the code, the access token, and the refresh token of the approval, as hashes.
-- A token is `<prefix><handle><secret>`. The handle finds the row and never changes. The
-- hash of the whole token is compared. So a refresh changes no indexed column.
-- No foreign key deletes a grant: a user, a domain, and an app are removed only after their
-- grants are gone, in counted steps.
CREATE TABLE oauth_grants (
  id                      INTEGER PRIMARY KEY,
  domain_id               INTEGER NOT NULL REFERENCES domains (id),
  user_id                 INTEGER NOT NULL REFERENCES users (id),
  client_id               INTEGER NOT NULL REFERENCES oauth_clients (id),
  resource                TEXT    NOT NULL,    -- 'mcp' or 'api'
  scopes                  TEXT    NOT NULL,    -- space-separated, as approved
  redirect_uri            TEXT    NOT NULL,    -- as approved
  code_hash               TEXT,                -- cleared by the first refresh
  code_challenge          TEXT,
  code_expires_at         INTEGER,
  code_used_at            INTEGER,
  access_handle_hash      TEXT,
  access_hash             TEXT,
  access_expires_at       INTEGER,
  prev_access_hash        TEXT,                -- the access token before the last refresh (Q177)
  prev_access_expires_at  INTEGER,
  refresh_handle_hash     TEXT,
  refresh_hash            TEXT,
  refresh_expires_at      INTEGER,             -- 30 days after the last refresh
  refresh_day             INTEGER NOT NULL DEFAULT 0,   -- the UTC day of `day_refreshes`
  day_refreshes           INTEGER NOT NULL DEFAULT 0,
  created_at              INTEGER NOT NULL,
  expires_at              INTEGER NOT NULL,    -- created_at + 90 days. Then the user approves again.
  last_used_at            INTEGER              -- written at most one time an hour
) STRICT;
CREATE UNIQUE INDEX oauth_grants_code    ON oauth_grants (code_hash)           WHERE code_hash IS NOT NULL;
CREATE UNIQUE INDEX oauth_grants_access  ON oauth_grants (access_handle_hash)  WHERE access_handle_hash IS NOT NULL;
CREATE UNIQUE INDEX oauth_grants_refresh ON oauth_grants (refresh_handle_hash) WHERE refresh_handle_hash IS NOT NULL;
-- The lists, counts, and deletes of one domain and one user, or of one domain.
CREATE INDEX oauth_grants_domain_user   ON oauth_grants (domain_id, user_id);
-- The grants of one app on one domain. The app comes first, so the check of the foreign key
-- when an app is deleted reads its own grants only, not every grant of the install.
CREATE INDEX oauth_grants_client_domain ON oauth_grants (client_id, domain_id);
-- The same for the check of the foreign key when a user is deleted.
CREATE INDEX oauth_grants_user          ON oauth_grants (user_id);

-- The call limit of one user on one domain and one resource (Q167). Every grant of that
-- user on that domain and resource shares the row. Made with the first approval.
CREATE TABLE oauth_usage (
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  user_id       INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  resource      TEXT    NOT NULL,              -- 'mcp' or 'api'
  minute_start  INTEGER NOT NULL DEFAULT 0,
  minute_calls  INTEGER NOT NULL DEFAULT 0,
  usage_day     INTEGER NOT NULL DEFAULT 0,
  day_units     INTEGER NOT NULL DEFAULT 0,
  call_mark     TEXT,                          -- a random value of the last allowed call
  PRIMARY KEY (domain_id, user_id, resource)
) STRICT, WITHOUT ROWID;

-- The units of every app call of the install on one UTC day.
ALTER TABLE write_usage ADD COLUMN oauth_units INTEGER NOT NULL DEFAULT 0;

-- 1: an app made this link or changed its destination, and no person saved it since.
-- The checks run sends no request to its destination (Q182). No index.
ALTER TABLE links ADD COLUMN app_hold INTEGER;
