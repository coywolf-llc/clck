-- CLCK Phase 3: the rows that the API writers wrote on one day (Q79): a request that makes a
-- main link with channel links, "Add channel", and bulk create. The stop test of the clicks,
-- the daily job, and the imports add this column to the used rows.
ALTER TABLE write_usage ADD COLUMN api_rows INTEGER NOT NULL DEFAULT 0;
