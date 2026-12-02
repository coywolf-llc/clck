-- CLCK Phase 6 review (C7): `oauth_usage.user_id` refers to `users` with ON DELETE CASCADE, and
-- its primary key starts with `domain_id`. So the removal of a user had no index to find the
-- user's usage rows, and read every row of the table (measured: 22,045 rows read with 6,000
-- usage rows). This index names them. It adds 1 written row to an approval that makes a new
-- usage row (the first approval of a user on a domain and a resource), and no row to a call:
-- a counted call changes no indexed column.
CREATE INDEX oauth_usage_user ON oauth_usage (user_id);
