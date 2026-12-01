/** Tables that hold data for one domain. Every query on them filters by domain_id. */
export const DOMAIN_TABLES = [
  "links",
  "link_tags",
  "destination_history",
  "api_tokens",
  "settings",
] as const;
