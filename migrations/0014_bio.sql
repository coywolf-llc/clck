-- CLCK Phase 4: the link-in-bio page of a domain (spec section 7, root mode `bio`).
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- One page for each domain (Q122). Plain text only: the Worker escapes every value.
CREATE TABLE bio_pages (
  domain_id    INTEGER PRIMARY KEY REFERENCES domains (id),
  title        TEXT    NOT NULL,                      -- 1 to 80 characters
  intro        TEXT,                                  -- at most 300 characters
  published    INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  updated_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

-- The items of a page, in the order of `position`. An item is a short link of the same
-- domain (`link_id`) or another URL (`url`), never both. The foreign key on `link_id`
-- cannot name the domain, so the code checks it: an item is inserted with a read of
-- `links` by `domain_id` and `id`, and the public page joins on `links.domain_id` too.
CREATE TABLE bio_items (
  id         INTEGER PRIMARY KEY,
  domain_id  INTEGER NOT NULL REFERENCES bio_pages (domain_id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  label      TEXT    NOT NULL,                        -- 1 to 80 characters
  link_id    INTEGER REFERENCES links (id),
  url        TEXT,                                    -- http or https
  CHECK ((link_id IS NULL) <> (url IS NULL))
) STRICT;
CREATE INDEX bio_items_domain ON bio_items (domain_id, position);
