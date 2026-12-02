-- CLCK Phase 2: an index for the links list sorted by "Clicks, all time" (Q52, changed by
-- the owner). A sorted page reads about one page of index rows, however many links a
-- domain has. The cost: the daily job writes one more index row for each link with clicks.

-- The all-time clicks of the link without bots: the YOURLS offset
-- (links.imported_click_offset), plus clicks, plus imported. Every writer of `clicks`,
-- `imported`, or the offset keeps it equal to that sum.
ALTER TABLE link_totals ADD COLUMN sort_clicks INTEGER NOT NULL DEFAULT 0;

-- From now on every link has a link_totals row, deleted links too. The code that makes a
-- link writes its row in the same transaction. This fills in the rows of the links that
-- exist, and sets sort_clicks on the rows that exist. Before the index, so the backfill
-- writes no index rows.
INSERT INTO link_totals (domain_id, link_id, sort_clicks)
  SELECT l.domain_id, l.id, l.imported_click_offset FROM links l WHERE true
  ON CONFLICT (domain_id, link_id) DO UPDATE SET
    sort_clicks = link_totals.clicks + link_totals.imported + excluded.sort_clicks;

-- The order of the list: most clicks first, then the newest link.
CREATE INDEX link_totals_sort ON link_totals (domain_id, sort_clicks DESC, link_id DESC);
