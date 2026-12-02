-- CLCK Phase 4: how long a Safe Browsing match may be shown.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- Google's rule for the Safe Browsing APIs: a warning may be shown only while the answer that
-- found the match is valid (the `cache_duration` of the answer, added to the time of the
-- check). The time when the match of a flagged link stops being valid. NULL for every other
-- status. After that time, a flagged link gets the neutral "not checked recently" page, with
-- no word of Google, until the checks run checks it again. No index: the redirect reads it
-- with the link row, and the checks run reads every link anyway.
ALTER TABLE links ADD COLUMN safety_valid_until INTEGER;
