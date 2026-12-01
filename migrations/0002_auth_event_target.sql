-- The name of what an event changed, for Cloudflare changes and domain removal.
-- Only a name (a hostname, a zone, a rule, or a setting). Never a value or a token.
ALTER TABLE auth_events ADD COLUMN target TEXT;
