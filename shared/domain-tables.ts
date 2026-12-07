/** Tables that hold data for one domain. Every query on them filters by domain_id. */
export const DOMAIN_TABLES = [
  "links",
  "link_tags",
  "destination_history",
  "api_tokens",
  "settings",
  "clicks",
  "daily_link_stats",
  "daily_dim_stats",
  "daily_domain_stats",
  "link_totals",
  "import_runs",
  // Phase 3 (migrations/0007_templates_channels_groups.sql).
  "utm_templates",
  "channels",
  "destination_groups",
  // Phase 3 (migrations/0009_webhooks.sql).
  "webhooks",
  "webhook_deliveries",
  // Phase 4 (migrations/0013_fathom.sql and 0014_bio.sql).
  "fathom_daily",
  "bio_pages",
  "bio_items",
  // Phase 6 (migrations/0020_oauth.sql). `oauth_clients` is a table of the install, as
  // `users` is: an app is known to the whole install, and each grant of it is for one domain.
  "oauth_grants",
  "oauth_usage",
  // Added after Phase 6 (migrations/0023_sites.sql): "Your sites" of Share to CLCK.
  "sites",
] as const;
