-- CLCK Phase 1 schema.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.
-- Every table that holds domain data has domain_id, and every query filters by it.
-- D1 enforces foreign keys.

CREATE TABLE domains (
  id              INTEGER PRIMARY KEY,
  hostname        TEXT    NOT NULL UNIQUE,                 -- lowercase, no port
  is_primary      INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  case_sensitive  INTEGER NOT NULL DEFAULT 0 CHECK (case_sensitive IN (0, 1)),
  root_mode       TEXT    NOT NULL DEFAULT 'not_found'
                  CHECK (root_mode IN ('redirect', 'bio', 'not_found')),
  root_url        TEXT,
  root_status     INTEGER NOT NULL DEFAULT 302 CHECK (root_status IN (301, 302)),
  not_found_mode  TEXT    NOT NULL DEFAULT 'page'
                  CHECK (not_found_mode IN ('page', 'redirect_root')),
  default_status  INTEGER NOT NULL DEFAULT 301
                  CHECK (default_status IN (301, 302, 307, 308)),
  fathom_site_id  TEXT,
  created_at      INTEGER NOT NULL,
  CHECK (root_mode <> 'redirect' OR root_url IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX domains_one_primary ON domains (is_primary) WHERE is_primary = 1;

CREATE TABLE users (
  id                INTEGER PRIMARY KEY,
  email             TEXT    NOT NULL UNIQUE,               -- lowercase
  webauthn_user_id  TEXT    NOT NULL UNIQUE,               -- random WebAuthn user handle, base64url
  password_hash     TEXT,                                  -- algorithm and parameters are part of the value
  role              TEXT    NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  failed_attempts   INTEGER NOT NULL DEFAULT 0,
  locked_until      INTEGER,
  created_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE passkeys (
  id             INTEGER PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  credential_id  TEXT    NOT NULL UNIQUE,                  -- base64url
  public_key     BLOB    NOT NULL,
  counter        INTEGER NOT NULL DEFAULT 0,
  transports     TEXT,                                     -- JSON array
  device_type    TEXT,                                     -- singleDevice or multiDevice
  backed_up      INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
  aaguid         TEXT,                                     -- display only
  name           TEXT    NOT NULL,
  created_at     INTEGER NOT NULL,
  last_used_at   INTEGER
) STRICT;
CREATE INDEX passkeys_user ON passkeys (user_id);

CREATE TABLE totp (
  user_id           INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret_encrypted  TEXT    NOT NULL,                      -- AES-GCM, key derived from ENCRYPTION_KEY
  confirmed_at      INTEGER,
  last_used_step    INTEGER                                -- a code works one time in its window
) STRICT;

CREATE TABLE recovery_codes (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  TEXT    NOT NULL UNIQUE,
  used_at    INTEGER
) STRICT;
CREATE INDEX recovery_codes_user ON recovery_codes (user_id);

CREATE TABLE sessions (
  id_hash     TEXT    PRIMARY KEY,                         -- SHA-256 of the session ID
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ua_summary  TEXT                                         -- for example "Chrome on macOS"
) STRICT;
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- "Trust this browser". Kept after sign-out. Ends after 30 days.
CREATE TABLE trusted_browsers (
  id_hash     TEXT    PRIMARY KEY,                         -- SHA-256 of the __Host-clck_trust value
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ua_summary  TEXT
) STRICT;
CREATE INDEX trusted_browsers_user ON trusted_browsers (user_id);

-- One-time server state for WebAuthn challenges and for the step between
-- password and second factor.
CREATE TABLE auth_challenges (
  id_hash     TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL
              CHECK (kind IN ('setup', 'passkey_register', 'passkey_auth', 'second_factor')),
  user_id     INTEGER REFERENCES users (id) ON DELETE CASCADE,
  challenge   TEXT,
  data        TEXT,                                        -- JSON: values that verify must enforce
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX auth_challenges_expires ON auth_challenges (expires_at);

CREATE TABLE auth_events (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  type        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  ua_summary  TEXT
) STRICT;
CREATE INDEX auth_events_user_time ON auth_events (user_id, created_at);

CREATE TABLE links (
  id                     INTEGER PRIMARY KEY,
  domain_id              INTEGER NOT NULL REFERENCES domains (id),
  slug                   TEXT    NOT NULL,                 -- lowercase on a case-insensitive domain
  destination            TEXT    NOT NULL,
  title                  TEXT,
  status_code            INTEGER NOT NULL CHECK (status_code IN (301, 302, 307, 308)),
  query_mode             TEXT    NOT NULL DEFAULT 'pass' CHECK (query_mode IN ('pass', 'drop')),
  path_passthrough       INTEGER NOT NULL DEFAULT 0 CHECK (path_passthrough IN (0, 1)),
  utm_source             TEXT,
  utm_medium             TEXT,
  utm_campaign           TEXT,
  utm_term               TEXT,
  utm_content            TEXT,
  utm_extra              TEXT,                             -- JSON object of custom parameters
  group_id               INTEGER,                          -- destination_groups arrives in Phase 3
  password_hash          TEXT,
  preview                INTEGER NOT NULL DEFAULT 0 CHECK (preview IN (0, 1)),
  expires_at             INTEGER,
  max_clicks             INTEGER,
  note                   TEXT,
  source                 TEXT    NOT NULL DEFAULT 'admin'
                         CHECK (source IN ('admin', 'api', 'emdash', 'yourls-import', 'csv-import')),
  external_key           TEXT,
  imported_click_offset  INTEGER NOT NULL DEFAULT 0,
  health_status          TEXT,
  health_checked_at      INTEGER,
  created_by             INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  deleted_at             INTEGER
) STRICT;
CREATE UNIQUE INDEX links_domain_slug ON links (domain_id, slug);
CREATE UNIQUE INDEX links_domain_external_key ON links (domain_id, external_key)
  WHERE external_key IS NOT NULL;
CREATE INDEX links_domain_created ON links (domain_id, created_at DESC, id DESC);

CREATE TABLE link_tags (
  domain_id  INTEGER NOT NULL REFERENCES domains (id),
  link_id    INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
  tag        TEXT    NOT NULL,                             -- lowercase
  PRIMARY KEY (link_id, tag)
) STRICT;
CREATE INDEX link_tags_domain_tag ON link_tags (domain_id, tag);

CREATE TABLE destination_history (
  id           INTEGER PRIMARY KEY,
  domain_id    INTEGER NOT NULL REFERENCES domains (id),
  link_id      INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
  destination  TEXT    NOT NULL,                           -- the destination before the change
  changed_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  source       TEXT    NOT NULL,
  changed_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX destination_history_link ON destination_history (domain_id, link_id, changed_at);

CREATE TABLE api_tokens (
  id            INTEGER PRIMARY KEY,
  domain_id     INTEGER NOT NULL REFERENCES domains (id),
  name          TEXT    NOT NULL,
  prefix        TEXT    NOT NULL,                          -- first characters, shown in the admin
  token_hash    TEXT    NOT NULL UNIQUE,                   -- SHA-256 of the token
  scopes        TEXT    NOT NULL,                          -- space-separated
  expires_at    INTEGER,
  last_used_at  INTEGER,
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX api_tokens_domain ON api_tokens (domain_id);

CREATE TABLE settings (
  domain_id  INTEGER NOT NULL DEFAULT 0,                   -- 0 = the whole install
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  PRIMARY KEY (domain_id, key)
) STRICT;
