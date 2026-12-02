-- CLCK Phase 5: the importer that made a link (Q130).
-- NULL for a link that no CSV or Bitly import made (the admin, the API, EmDash, YOURLS).
-- `csv` or `bitly` for a link of such an import. Its `source` is `csv-import`.
-- No CHECK list: the code checks the values, so the list can grow without a table rebuild.
-- No index: a statement that reads it names its links by slug or walks them by ID.
ALTER TABLE links ADD COLUMN import_kind TEXT;
