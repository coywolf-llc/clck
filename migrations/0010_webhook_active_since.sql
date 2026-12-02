-- CLCK Phase 3: the time a webhook was last turned on again.
-- Times are UTC in integer milliseconds. No table has a column for an IP address.

-- NULL for a webhook that was never turned off and on. A delivery that is older than this
-- time is never sent: a webhook that was off does not get the events from before. Turning a
-- webhook off or on writes one row. The daily job ends the old deliveries in limited steps.
ALTER TABLE webhooks ADD COLUMN active_since INTEGER;
