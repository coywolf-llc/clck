-- CLCK Phase 2: roles for each domain, and invites.

-- The role of a user on one domain. The owner has no rows: the owner has every domain.
-- No row means no access (Q44).
CREATE TABLE user_domains (
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  role        TEXT    NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, domain_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX user_domains_domain ON user_domains (domain_id);

-- An invite link (Q45). The token is shown one time. Only its SHA-256 is stored.
-- The row also holds the one-time WebAuthn challenge of the accept step, so
-- auth_challenges and its CHECK list do not change.
CREATE TABLE invites (
  id                    INTEGER PRIMARY KEY,
  token_hash            TEXT    NOT NULL UNIQUE,
  email                 TEXT    NOT NULL,              -- lowercase. The invite works for this address only.
  webauthn_user_id      TEXT    NOT NULL UNIQUE,       -- the user handle of the account that the invite makes
  challenge             TEXT,
  challenge_expires_at  INTEGER,
  created_by            INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at            INTEGER NOT NULL,
  expires_at            INTEGER NOT NULL,              -- created_at + 7 days
  accepted_at           INTEGER,
  revoked_at            INTEGER,
  user_id               INTEGER REFERENCES users (id) ON DELETE SET NULL
) STRICT;
-- One open invite for an email address.
CREATE UNIQUE INDEX invites_open_email ON invites (email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE invite_domains (
  invite_id  INTEGER NOT NULL REFERENCES invites (id) ON DELETE CASCADE,
  domain_id  INTEGER NOT NULL REFERENCES domains (id),
  role       TEXT    NOT NULL CHECK (role IN ('editor', 'viewer')),
  PRIMARY KEY (invite_id, domain_id)
) STRICT, WITHOUT ROWID;
