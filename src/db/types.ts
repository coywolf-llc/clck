import type { Device } from "../../shared/user-agent";

/** Row types for the D1 tables (migrations/). */

export type RootMode = "redirect" | "bio" | "not_found";
export type NotFoundMode = "page" | "redirect_root";
export type StatusCode = 301 | 302 | 307 | 308;
export type QueryMode = "pass" | "drop";
export type Role = "owner" | "editor" | "viewer";
export type LinkSource = "admin" | "api" | "emdash" | "yourls-import" | "csv-import";

/**
 * The importer of a run (`import_runs.kind`, shared/importers/types.ts). `bitly` and `csv` are
 * link-only runs (docs/plan-phase-5.md).
 */
export type { ImportKind, LinkImportKind } from "../../shared/importers/types";

export interface DomainRow {
  id: number;
  hostname: string;
  is_primary: 0 | 1;
  case_sensitive: 0 | 1;
  root_mode: RootMode;
  root_url: string | null;
  root_status: 301 | 302;
  not_found_mode: NotFoundMode;
  default_status: StatusCode;
  fathom_site_id: string | null;
  created_at: number;
  /** The Fathom event that counts as a conversion (Phase 4, migrations/0013, Q118), or NULL. */
  fathom_event: string | null;
}

export interface UserRow {
  id: number;
  email: string;
  webauthn_user_id: string;
  password_hash: string | null;
  role: Role;
  failed_attempts: number;
  locked_until: number | null;
  created_at: number;
  /**
   * 1: the admin asks before the user deletes links (the default). 0: it deletes at once
   * (migrations/0024_confirm_delete.sql). A choice of the user's own screens only.
   */
  confirm_delete: 0 | 1;
}

export interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: ArrayBuffer;
  counter: number;
  transports: string | null;
  device_type: string | null;
  backed_up: 0 | 1;
  aaguid: string | null;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export interface TotpRow {
  user_id: number;
  secret_encrypted: string;
  confirmed_at: number | null;
  last_used_step: number | null;
}

export interface SessionRow {
  id_hash: string;
  user_id: number;
  created_at: number;
  expires_at: number;
  ua_summary: string | null;
}

export type ChallengeKind = "setup" | "passkey_register" | "passkey_auth" | "second_factor";

export interface ChallengeRow {
  id_hash: string;
  kind: ChallengeKind;
  user_id: number | null;
  challenge: string | null;
  data: string | null;
  created_at: number;
  expires_at: number;
}

export interface LinkRow {
  id: number;
  domain_id: number;
  slug: string;
  destination: string;
  title: string | null;
  status_code: StatusCode;
  query_mode: QueryMode;
  path_passthrough: 0 | 1;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  utm_extra: string | null;
  group_id: number | null;
  password_hash: string | null;
  preview: 0 | 1;
  expires_at: number | null;
  max_clicks: number | null;
  note: string | null;
  source: LinkSource;
  external_key: string | null;
  imported_click_offset: number;
  health_status: string | null;
  health_checked_at: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  /**
   * The channel key of a channel link (Phase 3, migrations/0007). NULL for a main link and
   * for a link without a group. A channel link always has a `group_id`.
   */
  channel: string | null;
  /*
   * Phase 4 (migrations/0011_link_rules.sql and 0012_link_checks.sql).
   */
  /** The clicks that count toward `max_clicks`. It starts at 0 when a limit is set (Q101). */
  counted_clicks: number;
  /** Targeting rules and the A/B split as JSON (shared/targeting.ts), or NULL. */
  targeting: string | null;
  /** Finished wrong password checks in a row (Q103). */
  password_fails: number;
  /** The end of a password lock, or NULL. */
  password_locked_until: number | null;
  /** Password checks that started in the 60 seconds after `password_pending_at`. */
  password_pending: number;
  password_pending_at: number | null;
  /**
   * The UTC day of `password_day_tries`, or NULL (migration 0016, Phase 4 review). The lock row
   * of a group holds the counters of every link with the same password (src/db/links.ts).
   */
  password_day: number | null;
  /** Password checks of `password_day` that did not end with the right password. */
  password_day_tries: number;
  /** The last HTTP status of a health check, or NULL. */
  health_code: number | null;
  /** The redirects that the last health check followed, or NULL. */
  health_hops: number | null;
  /** A fixed code of shared/health.ts when the last check had no HTTP status, or NULL. */
  health_reason: string | null;
  /** Failed health checks in a row. */
  health_fails: number;
  /** NULL (never checked), `pending`, `ok`, or `flagged` (Safe Browsing). */
  safety_status: string | null;
  safety_checked_at: number | null;
  /** The threat type of a flagged link, or NULL. */
  safety_threat: string | null;
  /**
   * The time when the match of a flagged link stops being valid (the `cache_duration` of
   * Google's answer after the check, migration 0015). A warning is shown only before it.
   */
  safety_valid_until: number | null;
  /*
   * Phase 5 (migrations/0018_import_kind.sql).
   */
  /**
   * The link-only import that made the link: `csv` or `bitly` (its `source` is `csv-import`).
   * NULL for every other link (Q130). Read only by the import statements, and shown read-only.
   */
  import_kind: string | null;
  /*
   * Phase 6 (migrations/0020_oauth.sql).
   */
  /**
   * 1: an app (an OAuth access token) made the link or changed its destination, and no person
   * saved it since. The checks run sends no request to its destination (Q182). NULL else.
   */
  app_hold: number | null;
}

export interface ApiTokenRow {
  id: number;
  domain_id: number;
  name: string;
  prefix: string;
  token_hash: string;
  scopes: string;
  expires_at: number | null;
  last_used_at: number | null;
  created_by: number | null;
  created_at: number;
}

/* Row types for the Phase 2 click and report tables (migrations/0003_clicks_reports.sql). */

/** The device of a click (shared/user-agent.ts). */
export type { Device };

/**
 * A breakdown in daily_dim_stats. The column has no CHECK list. The code checks the value.
 * `variant` (Phase 4, Q110) holds the clicks of each targeting rule (`r:<id>`) and A/B variant
 * (`s:<id>`) of a link. The reports show it as `variants`, not with the five breakdowns.
 */
export type StatsDim = "referrer_host" | "country" | "device" | "browser" | "os" | "variant";

export interface ClickRow {
  domain_id: number;
  /** The UTC day of `ts` (shared/day.ts). */
  day: number;
  link_id: number;
  /** A random 53-bit number, made in the Worker. */
  id: number;
  ts: number;
  referrer: string | null;
  referrer_host: string | null;
  country: string | null;
  device: Device | null;
  browser: string | null;
  os: string | null;
  is_bot: 0 | 1;
  /** The first 8 bytes of the uniques hash, until the daily job rolls up the day (Q70). */
  visitor_hash: ArrayBuffer | null;
  /** The targeting rule or A/B variant of the click: `r:<id>` or `s:<id>` (Phase 4), or NULL. */
  variant: string | null;
}

export interface SaltRow {
  day: number;
  salt: ArrayBuffer;
}

export interface DailyLinkStatsRow {
  domain_id: number;
  link_id: number;
  day: number;
  clicks: number;
  uniques: number;
  bots: number;
  imported: number;
  imported_bots: number;
}

export interface DailyDimStatsRow {
  domain_id: number;
  link_id: number;
  day: number;
  dim: StatsDim;
  /** '' when the click had no value. '(other)' for referrer hosts after the top 20 (Q69). */
  value: string;
  clicks: number;
  imported: number;
}

export interface DailyDomainStatsRow {
  domain_id: number;
  day: number;
  clicks: number;
  uniques: number;
  bots: number;
  imported: number;
  imported_bots: number;
}

export interface LinkTotalsRow {
  domain_id: number;
  link_id: number;
  clicks: number;
  bots: number;
  imported: number;
  imported_bots: number;
  /** `links.imported_click_offset` + `clicks` + `imported`: the key of the sort by clicks (Q52). */
  sort_clicks: number;
}

export interface WriteUsageRow {
  day: number;
  /** An estimate: 1 click in 16 adds 16. */
  click_rows: number;
  import_rows: number;
  cron_rows: number;
  /** Rows of the API writers that count (Q79): channel links, "Add channel", bulk create. */
  api_rows: number;
  clicks_stopped: 0 | 1;
}

/* Row types for roles and invites (migrations/0005_users_invites.sql). */

/** The role of a user who is not the owner, on one domain (Q44). */
export type MemberRole = "editor" | "viewer";

/** What a user may do on one domain: the owner has every domain. */
export type DomainRole = "owner" | MemberRole;

export interface UserDomainRow {
  user_id: number;
  domain_id: number;
  role: MemberRole;
  created_at: number;
}

export interface InviteRow {
  id: number;
  /** SHA-256 of the token. The token itself is never stored. */
  token_hash: string;
  email: string;
  webauthn_user_id: string;
  challenge: string | null;
  challenge_expires_at: number | null;
  created_by: number | null;
  created_at: number;
  expires_at: number;
  accepted_at: number | null;
  revoked_at: number | null;
  user_id: number | null;
}

export interface InviteDomainRow {
  invite_id: number;
  domain_id: number;
  role: MemberRole;
}

/** A row of `import_runs` (migrations/0006_import_runs.sql). */
export interface ImportRunRow {
  id: number;
  domain_id: number;
  kind: string;
  source: string;
  status: string;
  fingerprint: string;
  settings: string;
  report: string | null;
  links_total: number;
  links_done: number;
  totals_total: number;
  totals_done: number;
  rows_written: number;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

/* Row types for UTM templates, channels, and groups (migrations/0007_templates_channels_groups.sql). */

/** A channel of a domain (Q71). The key never changes. */
export interface ChannelRow {
  domain_id: number;
  key: string;
  name: string;
  /** utm_source, lowercase. */
  source: string;
  /** utm_medium, lowercase. */
  medium: string | null;
  /** The slug ending of a channel link: `<main slug>-<suffix>`. */
  suffix: string;
  position: number;
  created_at: number;
}

/** A UTM template of a domain. A value can hold `{slug}` (Q75). */
export interface UtmTemplateRow {
  id: number;
  domain_id: number;
  name: string;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  term: string | null;
  content: string | null;
  /** JSON object of custom parameters, or NULL. */
  extra: string | null;
  /** JSON array of channel keys. A key whose channel is gone is dropped when it is read. */
  channels: string;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

/** A main link and its channel links (Q72). `id` is a random 53-bit number. */
export interface DestinationGroupRow {
  id: number;
  domain_id: number;
  /** The slug of the main link when the group was made. */
  name: string;
  /** The destination of every link of the group. */
  destination: string;
  created_at: number;
  updated_at: number;
}

/* Row types for webhooks (migrations/0009_webhooks.sql). */

/** Why a webhook is off: the owner turned it off, it failed too long, or it answered 410. */
export type WebhookDisabledReason = "owner" | "failures" | "gone";

/**
 * A webhook of a domain. `id` is a random 53-bit number. The URL and the secret are
 * encrypted (contexts `webhook-url:<id>` and `webhook-secret:<id>`). `host` is in clear text
 * for lists, audit rows, and the typed confirm of a delete.
 */
export interface WebhookRow {
  id: number;
  domain_id: number;
  name: string;
  url_encrypted: string;
  host: string;
  /** Space-separated event names. */
  events: string;
  secret_encrypted: string;
  active: 0 | 1;
  disabled_reason: WebhookDisabledReason | null;
  failures: number;
  failing_since: number | null;
  /** An HTTP status or a fixed code. Never a response body. */
  last_code: string | null;
  last_attempt_at: number | null;
  last_success_at: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  /**
   * The time the webhook was last turned on again (migrations/0010), or NULL. An older
   * delivery is never sent.
   */
  active_since: number | null;
}

export type DeliveryStatus = "pending" | "delivered" | "failed";

/**
 * One event for one webhook (the outbox, Q84). `id` is the same for every webhook of one
 * event: the `webhook-id` of the request. `subject` is JSON: link IDs, field names, numbers.
 */
export interface WebhookDeliveryRow {
  domain_id: number;
  webhook_id: number;
  id: number;
  event_type: string;
  subject: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: number;
  last_code: string | null;
  created_at: number;
  first_attempt_at: number | null;
  finished_at: number | null;
}

/* Row types for Phase 4 (migrations/0013_fathom.sql and 0014_bio.sql). */

/** Fathom visits and conversions of one UTC day, campaign, and source (Q119, Q120). */
export interface FathomDailyRow {
  domain_id: number;
  day: number;
  /** Lowercase, at most 100 characters. */
  campaign: string;
  /** Lowercase, at most 100 characters. '' without a source, '(other)' for sources no link uses. */
  source: string;
  visits: number;
  conversions: number;
}

/** The link-in-bio page of a domain (Q122). */
export interface BioPageRow {
  domain_id: number;
  title: string;
  intro: string | null;
  published: 0 | 1;
  updated_by: number | null;
  created_at: number;
  updated_at: number;
}

/** An item of a bio page: a short link of the same domain or a URL, never both. */
export interface BioItemRow {
  id: number;
  domain_id: number;
  position: number;
  label: string;
  link_id: number | null;
  url: string | null;
}

/* Row types for the Phase 6 tables (migrations/0020_oauth.sql). */

/** What a grant is for: the MCP endpoint (`/api/mcp`) or the REST API (`/api/v1`) of a domain. */
export type OAuthResource = "mcp" | "api";

/** A registered app (the owner typed it) or a document app (allowed by its address, Q154). */
export type OAuthClientKind = "registered" | "document";

/** An app (an OAuth client). A table of the install: no `domain_id`. */
export interface OAuthClientRow {
  id: number;
  /** `clck_app_` + 22 characters, or the `https` URL of a Client ID Metadata Document. */
  client_id: string;
  kind: OAuthClientKind;
  name: string;
  /** A JSON array of exact strings, at most 10. */
  redirect_uris: string;
  /** SHA-256 of the client secret, or NULL for a public app. Never in an answer. */
  secret_hash: string | null;
  /** 1: users who are not the owner may approve and use the app (Q161). */
  members: 0 | 1;
  /** SHA-256 of the document as the owner allowed it (a document app only). */
  document_hash: string | null;
  document_read_at: number | null;
  disabled_at: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

/**
 * One approval of one app by one user for one domain and one resource. Codes and tokens are
 * stored as hashes only: never in an answer, a log, or an audit row.
 */
export interface OAuthGrantRow {
  id: number;
  domain_id: number;
  user_id: number;
  /** `oauth_clients.id`, not the client ID text. */
  client_id: number;
  resource: OAuthResource;
  /** Space-separated, as approved (or narrowed by a refresh, Q178). */
  scopes: string;
  redirect_uri: string;
  code_hash: string | null;
  code_challenge: string | null;
  code_expires_at: number | null;
  code_used_at: number | null;
  access_handle_hash: string | null;
  access_hash: string | null;
  access_expires_at: number | null;
  prev_access_hash: string | null;
  prev_access_expires_at: number | null;
  refresh_handle_hash: string | null;
  refresh_hash: string | null;
  refresh_expires_at: number | null;
  refresh_day: number;
  day_refreshes: number;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
}

/** The call limit of one user on one domain and one resource (Q167). */
export interface OAuthUsageRow {
  domain_id: number;
  user_id: number;
  resource: OAuthResource;
  minute_start: number;
  minute_calls: number;
  usage_day: number;
  day_units: number;
  call_mark: string | null;
  /** When the open heavy call of this row started, or null (migrations/0022_oauth_heavy.sql). */
  heavy_at: number | null;
}
