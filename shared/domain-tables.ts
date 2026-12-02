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
] as const;
