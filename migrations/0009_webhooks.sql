-- CLCK Phase 3: webhooks. Only the owner manages them.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- `id` is a random 53-bit number that the Worker makes. The secret and the URL are
-- encrypted with a key from ENCRYPTION_KEY (AES-GCM), each bound to this ID and to its
-- column. Neither is stored in clear text. A URL can hold a token in its path or query.
CREATE TABLE webhooks (
  id                INTEGER PRIMARY KEY,
  domain_id         INTEGER NOT NULL REFERENCES domains (id),
  name              TEXT    NOT NULL,
  url_encrypted     TEXT    NOT NULL,                -- the full URL. https only (Q85).
  host              TEXT    NOT NULL,                -- the host of the URL, lowercase, for lists and audit rows
  events            TEXT    NOT NULL,                -- space-separated event names
  secret_encrypted  TEXT    NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  disabled_reason   TEXT,                            -- NULL, owner, failures, or gone
  failures          INTEGER NOT NULL DEFAULT 0,      -- failed sends in a row
  failing_since     INTEGER,                         -- the first failed send after the last good one
  last_code         TEXT,                            -- an HTTP status or a fixed code. Never a response body.
  last_attempt_at   INTEGER,
  last_success_at   INTEGER,
  created_by        INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;
CREATE INDEX webhooks_domain ON webhooks (domain_id);

-- One row for each event and webhook (the outbox, Q84). The row is written in the same
-- batch as the change that it reports. `subject` names what changed: link IDs, field
-- names, and for a click threshold the numbers. No IP address, no user agent, no
-- referrer. The body of the request is made from the link rows when it is sent.
-- `id` is the same for every webhook of one event. It is the `webhook-id` of the request.
CREATE TABLE webhook_deliveries (
  domain_id        INTEGER NOT NULL REFERENCES domains (id),
  webhook_id       INTEGER NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
  id               INTEGER NOT NULL,
  event_type       TEXT    NOT NULL,
  subject          TEXT    NOT NULL,                 -- JSON
  status           TEXT    NOT NULL DEFAULT 'pending', -- pending, delivered, failed
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER NOT NULL,
  last_code        TEXT,
  created_at       INTEGER NOT NULL,
  first_attempt_at INTEGER,                          -- the 3 days of an event start here, not at created_at
  finished_at      INTEGER,
  PRIMARY KEY (domain_id, webhook_id, id)
) STRICT, WITHOUT ROWID;
-- Only deliveries that are not finished have a row in this index.
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (domain_id, next_attempt_at)
  WHERE finished_at IS NULL;
-- For the list of the last 20 deliveries of a webhook, and for the send order.
CREATE INDEX webhook_deliveries_recent ON webhook_deliveries (domain_id, webhook_id, created_at);
