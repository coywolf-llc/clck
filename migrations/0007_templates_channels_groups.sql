-- CLCK Phase 3: UTM templates, channels, and destination groups.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- A channel of a domain (Q71), for example Bluesky. A channel link gets the channel's
-- utm_source and utm_medium, and its slug is "<main slug>-<suffix>".
-- `key` never changes: it is part of the EmDash external keys.
CREATE TABLE channels (
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  key         TEXT    NOT NULL,                      -- a-z, 0-9, and "-". 1 to 30 characters.
  name        TEXT    NOT NULL,                      -- shown in the admin, for example "Bluesky"
  source      TEXT    NOT NULL,                      -- utm_source, lowercase
  medium      TEXT,                                  -- utm_medium, lowercase
  suffix      TEXT    NOT NULL,                      -- a-z and 0-9. 1 to 10 characters.
  position    INTEGER NOT NULL DEFAULT 0,            -- the order in lists
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (domain_id, key)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX channels_domain_suffix ON channels (domain_id, suffix);

-- A UTM template of a domain. The value columns have the names of spec section 6.
-- A value can hold the text "{slug}": the slug of the main link (Q75).
CREATE TABLE utm_templates (
  id          INTEGER PRIMARY KEY,
  domain_id   INTEGER NOT NULL REFERENCES domains (id),
  name        TEXT    NOT NULL,
  source      TEXT,
  medium      TEXT,
  campaign    TEXT,
  term        TEXT,
  content     TEXT,
  extra       TEXT,                                  -- JSON object of custom parameters
  channels    TEXT    NOT NULL DEFAULT '[]',         -- JSON array of channel keys: the channels that the admin form selects
  created_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX utm_templates_domain_name ON utm_templates (domain_id, name COLLATE NOCASE);

-- A main link and its channel links. `destination` is the destination of every link of
-- the group. Every writer keeps links.destination equal to it, in the same batch (Q72).
-- `id` is a random 53-bit number that the Worker makes.
CREATE TABLE destination_groups (
  id           INTEGER PRIMARY KEY,
  domain_id    INTEGER NOT NULL REFERENCES domains (id),
  name         TEXT    NOT NULL,                     -- the slug of the main link when the group was made
  destination  TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

-- The channel key of a channel link. NULL for a main link and for a link without a group.
-- A channel link is always in a group.
ALTER TABLE links ADD COLUMN channel TEXT CHECK (channel IS NULL OR group_id IS NOT NULL);

-- A group has one main link and one link for each channel. Deleted links count, as slugs
-- do. The index also finds the links of a group. Only links in a group have a row in it.
CREATE UNIQUE INDEX links_group_channel ON links (domain_id, group_id, ifnull(channel, ''))
  WHERE group_id IS NOT NULL;
