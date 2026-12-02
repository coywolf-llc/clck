-- CLCK Phase 6: `/.well-known` becomes a reserved path (Q151, Q152).
-- This file stops the migration, and so `npm run deploy` before the new Worker is sent,
-- when a link that is not deleted has that slug in any case. The name of the constraint is
-- the error text. See docs/setup.md, "Update".
-- A failed migration is rolled back, so the table is not left. The first line is for a
-- database where it was left anyway.
DROP TABLE IF EXISTS phase6_reserved_check;
CREATE TABLE phase6_reserved_check (
  slug TEXT CONSTRAINT a_link_uses_the_reserved_path_well_known_see_docs_setup_md CHECK (0)
) STRICT;
INSERT INTO phase6_reserved_check (slug)
  SELECT slug FROM links WHERE lower(slug) = '.well-known' AND deleted_at IS NULL LIMIT 1;
DROP TABLE phase6_reserved_check;
