import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { orphanRows, resetDb, sortClicksErrors } from "./helpers/db";

/**
 * Migrations over a database with data. The test drops every table, applies the released
 * Phase 1 migrations, adds rows to every table, and then applies each later migration
 * one at a time. After each one, every row must still be there with the same values.
 * A table that a later migration makes gets its rows too, so the next migration is
 * checked against it. A migration that rebuilds a table (and so loses child rows through
 * a foreign key) fails here.
 */

type Migration = { name: string; queries: string[] };
type Value = string | number | null | Uint8Array;
type Row = Record<string, Value>;

const migrations = (env as unknown as { TEST_MIGRATIONS: Migration[] }).TEST_MIGRATIONS;

/** Released before Phase 2. Phase 2 does not edit them. */
const RELEASED = ["0001_init.sql", "0002_auth_event_target.sql"];

const T = 1_780_000_000_000; // a fixed time in 2026
const DAY = Math.floor(T / 86_400_000);
const bytes = (...values: number[]) => new Uint8Array(values);

/**
 * Rows for every table. Each row sets every column, so a default value cannot hide a
 * lost value. A new migration that makes a table adds rows for it here.
 */
const SEED: Record<string, Row[]> = {
  domains: [
    {
      id: 1,
      hostname: "links.example.com",
      is_primary: 1,
      case_sensitive: 1,
      root_mode: "redirect",
      root_url: "https://example.com/",
      root_status: 301,
      not_found_mode: "redirect_root",
      default_status: 308,
      fathom_site_id: "ABCDEF",
      created_at: T,
    },
    {
      id: 2,
      hostname: "two.example",
      is_primary: 0,
      case_sensitive: 0,
      root_mode: "not_found",
      root_url: null,
      root_status: 302,
      not_found_mode: "page",
      default_status: 302,
      fathom_site_id: null,
      created_at: T + 1,
    },
  ],
  users: [
    {
      id: 1,
      email: "owner@example.com",
      webauthn_user_id: "dXNlci1oYW5kbGUtb25l",
      password_hash: "pbkdf2-sha256$100000$c2FsdA$aGFzaA",
      role: "owner",
      failed_attempts: 2,
      locked_until: T + 900_000,
      created_at: T,
    },
    {
      id: 2,
      email: "editor@example.com",
      webauthn_user_id: "dXNlci1oYW5kbGUtdHdv",
      password_hash: null,
      role: "editor",
      failed_attempts: 0,
      locked_until: null,
      created_at: T + 2,
    },
  ],
  passkeys: [
    {
      id: 1,
      user_id: 1,
      credential_id: "Y3JlZGVudGlhbC1vbmU",
      public_key: bytes(0xa5, 0x01, 0x02, 0x03, 0x26, 0x00, 0xff),
      counter: 7,
      transports: '["internal","hybrid"]',
      device_type: "multiDevice",
      backed_up: 1,
      aaguid: "fbfc3007-154e-4ecc-8c0b-6e020557d7bd",
      name: "iCloud Keychain",
      created_at: T,
      last_used_at: T + 5,
    },
    {
      id: 2,
      user_id: 2,
      credential_id: "Y3JlZGVudGlhbC10d28",
      public_key: bytes(0x00, 0x10, 0x20),
      counter: 0,
      transports: null,
      device_type: null,
      backed_up: 0,
      aaguid: null,
      name: "Security key",
      created_at: T + 3,
      last_used_at: null,
    },
  ],
  totp: [
    {
      user_id: 1,
      secret_encrypted: "v1.aXY.Y3Q",
      confirmed_at: T + 10,
      last_used_step: 59_333_333,
    },
  ],
  recovery_codes: [
    { id: 1, user_id: 1, code_hash: "hash-one", used_at: null },
    { id: 2, user_id: 1, code_hash: "hash-two", used_at: T + 20 },
  ],
  sessions: [
    {
      id_hash: "session-one",
      user_id: 1,
      created_at: T,
      expires_at: T + 30 * 86_400_000,
      ua_summary: "Safari on macOS",
    },
    { id_hash: "session-two", user_id: 2, created_at: T, expires_at: T + 1, ua_summary: null },
  ],
  trusted_browsers: [
    {
      id_hash: "trust-one",
      user_id: 1,
      created_at: T,
      expires_at: T + 30 * 86_400_000,
      ua_summary: "Firefox on Linux",
    },
  ],
  auth_challenges: [
    {
      id_hash: "challenge-one",
      kind: "setup",
      user_id: null,
      challenge: "Y2hhbGxlbmdl",
      data: null,
      created_at: T,
      expires_at: T + 300_000,
    },
    {
      id_hash: "challenge-two",
      kind: "second_factor",
      user_id: 1,
      challenge: null,
      data: '{"trust":true}',
      created_at: T,
      expires_at: T + 300_000,
    },
  ],
  auth_events: [
    {
      id: 1,
      user_id: 1,
      type: "domain_removed",
      created_at: T,
      ua_summary: "Chrome on Windows",
      target: "old.example",
    },
    {
      id: 2,
      user_id: null,
      type: "sign_in_failed",
      created_at: T + 1,
      ua_summary: null,
      target: null,
    },
  ],
  links: [
    {
      id: 10,
      domain_id: 1,
      slug: "Launch",
      destination: "https://example.com/launch?ref=a",
      title: "Launch post",
      status_code: 301,
      query_mode: "pass",
      path_passthrough: 1,
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "launch",
      utm_term: "links",
      utm_content: "header",
      utm_extra: '{"utm_id":"42"}',
      group_id: 3,
      password_hash: "pbkdf2-sha256$100000$c2FsdA$bGluaw",
      preview: 1,
      expires_at: T + 86_400_000,
      max_clicks: 500,
      note: "A note",
      source: "yourls-import",
      external_key: "emdash:site:1",
      imported_click_offset: 12,
      health_status: "ok",
      health_checked_at: T + 30,
      created_by: 1,
      created_at: T,
      updated_at: T + 40,
      deleted_at: null,
    },
    {
      id: 11,
      domain_id: 1,
      slug: "gone",
      destination: "https://example.com/gone",
      title: null,
      status_code: 302,
      query_mode: "drop",
      path_passthrough: 0,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_term: null,
      utm_content: null,
      utm_extra: null,
      group_id: null,
      password_hash: null,
      preview: 0,
      expires_at: null,
      max_clicks: null,
      note: null,
      source: "admin",
      external_key: null,
      imported_click_offset: 4,
      health_status: null,
      health_checked_at: null,
      created_by: null,
      created_at: T + 1,
      updated_at: T + 1,
      deleted_at: T + 50,
    },
    {
      id: 12,
      domain_id: 2,
      slug: "launch",
      destination: "https://two.example/",
      title: "Two",
      status_code: 307,
      query_mode: "pass",
      path_passthrough: 0,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_term: null,
      utm_content: null,
      utm_extra: null,
      group_id: null,
      password_hash: null,
      preview: 0,
      expires_at: null,
      max_clicks: null,
      note: null,
      source: "api",
      external_key: "key-12",
      imported_click_offset: 0,
      health_status: null,
      health_checked_at: null,
      created_by: 2,
      created_at: T + 2,
      updated_at: T + 2,
      deleted_at: null,
    },
  ],
  link_tags: [
    { domain_id: 1, link_id: 10, tag: "news" },
    { domain_id: 1, link_id: 10, tag: "blog" },
    { domain_id: 2, link_id: 12, tag: "promo" },
  ],
  destination_history: [
    {
      id: 1,
      domain_id: 1,
      link_id: 10,
      destination: "https://example.com/old",
      changed_by: 1,
      source: "admin",
      changed_at: T + 40,
    },
    {
      id: 2,
      domain_id: 2,
      link_id: 12,
      destination: "https://two.example/old",
      changed_by: null,
      source: "api",
      changed_at: T + 41,
    },
  ],
  api_tokens: [
    {
      id: 1,
      domain_id: 1,
      name: "EmDash",
      prefix: "clck_abc",
      token_hash: "token-hash-one",
      scopes: "links:read links:write",
      expires_at: T + 86_400_000,
      last_used_at: T + 60,
      created_by: 1,
      created_at: T,
    },
    {
      id: 2,
      domain_id: 2,
      name: "Stats",
      prefix: "clck_def",
      token_hash: "token-hash-two",
      scopes: "stats:read",
      expires_at: null,
      last_used_at: null,
      created_by: null,
      created_at: T,
    },
  ],
  settings: [
    { domain_id: 0, key: "install", value: "1" },
    { domain_id: 1, key: "rollup_day", value: String(DAY - 1) },
    { domain_id: 2, key: "theme", value: '{"a":1}' },
  ],

  // migrations/0003_clicks_reports.sql
  clicks: [
    {
      domain_id: 1,
      day: DAY,
      link_id: 10,
      id: 9_007_199_254_740_991,
      ts: T,
      referrer: "https://news.example/item?id=1",
      referrer_host: "news.example",
      country: "DE",
      device: "mobile",
      browser: "Safari",
      os: "iOS",
      is_bot: 0,
      visitor_hash: bytes(1, 2, 3, 4, 5, 6, 7, 8),
    },
    {
      domain_id: 2,
      day: DAY,
      link_id: 12,
      id: 1,
      ts: T + 1,
      referrer: null,
      referrer_host: null,
      country: null,
      device: null,
      browser: null,
      os: null,
      is_bot: 1,
      visitor_hash: null,
    },
  ],
  salts: [{ day: DAY, salt: new Uint8Array(32).fill(7) }],
  daily_link_stats: [
    {
      domain_id: 1,
      link_id: 10,
      day: DAY - 1,
      clicks: 5,
      uniques: 4,
      bots: 1,
      imported: 3,
      imported_bots: 2,
    },
  ],
  daily_dim_stats: [
    {
      domain_id: 1,
      link_id: 10,
      day: DAY - 1,
      dim: "referrer_host",
      value: "",
      clicks: 2,
      imported: 1,
    },
    {
      domain_id: 1,
      link_id: 10,
      day: DAY - 1,
      dim: "referrer_host",
      value: "(other)",
      clicks: 3,
      imported: 0,
    },
  ],
  daily_domain_stats: [
    { domain_id: 1, day: DAY - 1, clicks: 5, uniques: 4, bots: 1, imported: 3, imported_bots: 2 },
  ],
  link_totals: [{ domain_id: 1, link_id: 10, clicks: 5, bots: 1, imported: 3, imported_bots: 2 }],
  write_usage: [{ day: DAY, click_rows: 32, import_rows: 100, cron_rows: 20, clicks_stopped: 1 }],

  // migrations/0005_users_invites.sql
  user_domains: [
    { user_id: 2, domain_id: 1, role: "editor", created_at: T + 3 },
    { user_id: 2, domain_id: 2, role: "viewer", created_at: T + 4 },
  ],
  invites: [
    {
      id: 1,
      token_hash: "invite-hash-one",
      email: "new@example.com",
      webauthn_user_id: "aW52aXRlLW9uZQ",
      challenge: "aW52aXRlLWNoYWxsZW5nZQ",
      challenge_expires_at: T + 300_000,
      created_by: 1,
      created_at: T,
      expires_at: T + 7 * 86_400_000,
      accepted_at: null,
      revoked_at: null,
      user_id: null,
    },
    {
      id: 2,
      token_hash: "invite-hash-two",
      email: "editor@example.com",
      webauthn_user_id: "dXNlci1oYW5kbGUtdHdv",
      challenge: null,
      challenge_expires_at: null,
      created_by: null,
      created_at: T - 10,
      expires_at: T - 10 + 7 * 86_400_000,
      accepted_at: T + 2,
      revoked_at: null,
      user_id: 2,
    },
  ],
  invite_domains: [
    { invite_id: 1, domain_id: 2, role: "viewer" },
    { invite_id: 2, domain_id: 1, role: "editor" },
    { invite_id: 2, domain_id: 2, role: "viewer" },
  ],

  // migrations/0006_import_runs.sql
  import_runs: [
    {
      id: 1,
      domain_id: 1,
      kind: "yourls",
      source: "admin",
      status: "done",
      fingerprint: "a".repeat(64),
      settings: '{"prefix":"yourls_","convert":62}',
      report: '{"counts":{"links":1}}',
      links_total: 1,
      links_done: 1,
      totals_total: 4,
      totals_done: 4,
      rows_written: 13,
      created_by: 1,
      created_at: T + 5,
      updated_at: T + 6,
    },
    {
      id: 2,
      domain_id: 2,
      kind: "yourls",
      source: "cli",
      status: "paused",
      fingerprint: "b".repeat(64),
      settings: '{"prefix":"yo_","convert":36}',
      report: null,
      links_total: 2,
      links_done: 0,
      totals_total: 0,
      totals_done: 0,
      rows_written: 0,
      created_by: null,
      created_at: T + 7,
      updated_at: T + 7,
    },
  ],

  // migrations/0007_templates_channels_groups.sql
  channels: [
    {
      domain_id: 1,
      key: "bluesky",
      name: "Bluesky",
      source: "bluesky",
      medium: "social",
      suffix: "bs",
      position: 2,
      created_at: T + 8,
    },
    {
      domain_id: 2,
      key: "print-qr",
      name: "Print / QR",
      source: "print",
      medium: null,
      suffix: "qr",
      position: 0,
      created_at: T + 9,
    },
  ],
  utm_templates: [
    {
      id: 1,
      domain_id: 1,
      name: "Article launch",
      source: "emdash",
      medium: "social",
      campaign: "{slug}",
      term: "links",
      content: "footer",
      extra: '{"utm_id":"{slug}"}',
      channels: '["bluesky"]',
      created_by: 1,
      created_at: T + 10,
      updated_at: T + 11,
    },
    {
      id: 2,
      domain_id: 2,
      name: "Empty",
      source: null,
      medium: null,
      campaign: null,
      term: null,
      content: null,
      extra: null,
      channels: "[]",
      created_by: null,
      created_at: T + 12,
      updated_at: T + 12,
    },
  ],
  // 0023_sites.sql: "Your sites" of the share screen, one with a template and one without.
  sites: [
    {
      domain_id: 1,
      host: "coywolf.com",
      template_id: 1,
      created_at: T + 13,
      updated_at: T + 14,
    },
    {
      domain_id: 2,
      host: "example.org",
      template_id: null,
      created_at: T + 15,
      updated_at: T + 15,
    },
  ],
  // The group of link 10, which has had group_id 3 since the Phase 1 seed.
  destination_groups: [
    {
      id: 3,
      domain_id: 1,
      name: "Launch",
      destination: "https://example.com/launch?ref=a",
      created_at: T + 13,
      updated_at: T + 14,
    },
  ],

  // migrations/0009_webhooks.sql
  webhooks: [
    {
      id: 900_719_925_474,
      domain_id: 1,
      name: "Zapier",
      url_encrypted: "v1.aXY.Y3Q",
      host: "hooks.example.org",
      events: "links.created links.deleted",
      secret_encrypted: "v1.aXY.c2VjcmV0",
      active: 1,
      disabled_reason: null,
      failures: 0,
      failing_since: null,
      last_code: "200",
      last_attempt_at: T + 15,
      last_success_at: T + 15,
      created_by: 1,
      created_at: T + 14,
      updated_at: T + 14,
    },
    {
      id: 7,
      domain_id: 2,
      name: "Off",
      url_encrypted: "v1.aXY.Y3Q",
      host: "receiver.example.net",
      events: "link.click_threshold",
      secret_encrypted: "v1.aXY.c2VjcmV0",
      active: 0,
      disabled_reason: "gone",
      failures: 6,
      failing_since: T + 10,
      last_code: "410",
      last_attempt_at: T + 16,
      last_success_at: null,
      created_by: null,
      created_at: T + 9,
      updated_at: T + 16,
    },
  ],
  webhook_deliveries: [
    {
      domain_id: 1,
      webhook_id: 900_719_925_474,
      id: 41,
      event_type: "links.created",
      subject: '{"ids":[10]}',
      status: "delivered",
      attempts: 1,
      next_attempt_at: T + 60_015,
      last_code: "200",
      created_at: T + 15,
      first_attempt_at: T + 15,
      finished_at: T + 15,
    },
    {
      domain_id: 2,
      webhook_id: 7,
      id: -5,
      event_type: "link.click_threshold",
      subject: '{"link_id":12,"threshold":100,"clicks":104,"day":20000}',
      status: "pending",
      attempts: 0,
      next_attempt_at: T + 16,
      last_code: null,
      created_at: T + 16,
      first_attempt_at: null,
      finished_at: null,
    },
  ],

  // migrations/0013_fathom.sql
  fathom_daily: [
    {
      domain_id: 1,
      day: DAY - 1,
      campaign: "launch",
      source: "newsletter",
      visits: 40,
      conversions: 3,
    },
    { domain_id: 1, day: DAY - 1, campaign: "launch", source: "", visits: 7, conversions: 0 },
    {
      domain_id: 2,
      day: DAY - 2,
      campaign: "spring",
      source: "(other)",
      visits: 2,
      conversions: 1,
    },
  ],

  // migrations/0014_bio.sql
  bio_pages: [
    {
      domain_id: 1,
      title: "Links of Example",
      intro: "Two lines\nof text",
      published: 1,
      updated_by: 1,
      created_at: T + 20,
      updated_at: T + 21,
    },
    {
      domain_id: 2,
      title: "Draft",
      intro: null,
      published: 0,
      updated_by: null,
      created_at: T + 22,
      updated_at: T + 22,
    },
  ],
  bio_items: [
    { id: 1, domain_id: 1, position: 0, label: "Launch post", link_id: 10, url: null },
    {
      id: 2,
      domain_id: 1,
      position: 1,
      label: "Shop",
      link_id: null,
      url: "https://shop.example.com/?ref=bio",
    },
    { id: 3, domain_id: 2, position: 0, label: "Two", link_id: 12, url: null },
  ],

  // migrations/0020_oauth.sql (Phase 6): a registered app with a secret, a document app, a
  // grant after a refresh, a grant with a code only, and the usage rows of both resources.
  oauth_clients: [
    {
      id: 1,
      client_id: "clck_app_AAAAAAAAAAAAAAAAAAAAAA",
      kind: "registered",
      name: "Claude",
      redirect_uris: '["https://claude.ai/api/mcp/auth_callback"]',
      secret_hash: "secret-hash-one",
      members: 1,
      document_hash: null,
      document_read_at: null,
      disabled_at: null,
      created_by: 1,
      created_at: T,
      updated_at: T + 1,
      last_used_at: T + 2,
    },
    {
      id: 2,
      client_id: "https://chatgpt.example/oauth/client.json",
      kind: "document",
      name: "ChatGPT",
      redirect_uris: '["https://chatgpt.example/callback"]',
      secret_hash: null,
      members: 0,
      document_hash: "document-hash-two",
      document_read_at: T + 3,
      disabled_at: T + 4,
      created_by: null,
      created_at: T + 3,
      updated_at: T + 4,
      last_used_at: null,
    },
  ],
  oauth_grants: [
    {
      id: 1,
      domain_id: 1,
      user_id: 2,
      client_id: 1,
      resource: "mcp",
      scopes: "links:read stats:read links:write",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_hash: null,
      code_challenge: null,
      code_expires_at: T + 60_000,
      code_used_at: T + 10_000,
      access_handle_hash: "access-handle-one",
      access_hash: "access-hash-one",
      access_expires_at: T + 3_700_000,
      prev_access_hash: "access-hash-zero",
      prev_access_expires_at: T + 3_610_000,
      refresh_handle_hash: "refresh-handle-one",
      refresh_hash: "refresh-hash-one",
      refresh_expires_at: T + 30 * 86_400_000,
      refresh_day: DAY,
      day_refreshes: 2,
      created_at: T,
      expires_at: T + 90 * 86_400_000,
      last_used_at: T + 100_000,
    },
    {
      id: 2,
      domain_id: 2,
      user_id: 1,
      client_id: 2,
      resource: "api",
      scopes: "links:read",
      redirect_uri: "https://chatgpt.example/callback",
      code_hash: "code-hash-two",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_expires_at: T + 60_000,
      code_used_at: null,
      access_handle_hash: null,
      access_hash: null,
      access_expires_at: null,
      prev_access_hash: null,
      prev_access_expires_at: null,
      refresh_handle_hash: null,
      refresh_hash: null,
      refresh_expires_at: null,
      refresh_day: 0,
      day_refreshes: 0,
      created_at: T + 5,
      expires_at: T + 5 + 90 * 86_400_000,
      last_used_at: null,
    },
  ],
  oauth_usage: [
    {
      domain_id: 1,
      user_id: 2,
      resource: "mcp",
      minute_start: T - (T % 60_000),
      minute_calls: 3,
      usage_day: DAY,
      day_units: 17,
      call_mark: "mark-one",
    },
    {
      domain_id: 2,
      user_id: 1,
      resource: "api",
      minute_start: 0,
      minute_calls: 0,
      usage_day: 0,
      day_units: 0,
      call_mark: null,
    },
  ],
};

/**
 * Columns that a later migration adds to a table that has seed rows, with the value that each
 * old row must get. A new column without a default here fails the test, so each new column is
 * checked on old rows.
 */
const NEW_COLUMNS: Record<string, Record<string, Value>> = {
  // 0011_link_rules.sql and 0012_link_checks.sql
  links: {
    counted_clicks: 0,
    targeting: null,
    password_fails: 0,
    password_locked_until: null,
    password_pending: 0,
    password_pending_at: null,
    health_code: null,
    health_hops: null,
    health_reason: null,
    health_fails: 0,
    safety_status: null,
    safety_checked_at: null,
    safety_threat: null,
    // 0015_safety_valid_until.sql
    safety_valid_until: null,
    // 0016_password_caps.sql
    password_day: null,
    password_day_tries: 0,
    // 0018_import_kind.sql: no old link was made by a CSV or Bitly import (Q130).
    import_kind: null,
    // 0020_oauth.sql: no old link was made or changed by an app (Q182).
    app_hold: null,
  },
  clicks: { variant: null },
  // 0013_fathom.sql
  domains: { fathom_event: null },
  // 0008 and 0010: older tables, the same check.
  // 0022_oauth_heavy.sql: no heavy call of an app is open on an old row (review C3).
  write_usage: { api_rows: 0, attempt_rows: 0, oauth_units: 0, heavy_open: 0, heavy_at: 0 },
  oauth_usage: { heavy_at: null },
  // 0017_bio_url_checks.sql
  bio_items: { safety_checked_at: null },
  webhooks: { active_since: null },
  // 0024_confirm_delete.sql: every old user still asks before a delete.
  users: { confirm_delete: 1 },
};

/** Added columns whose values on old rows are checked by their own part of the test below. */
const CHECKED_BELOW: Record<string, string[]> = {
  link_totals: ["sort_clicks"],
  links: ["channel"],
};

/**
 * Rows that a migration adds, by design, to a table that has rows. After that migration,
 * the check expects the seed rows and these rows, and nothing else.
 */
const ADDED: Record<string, Record<string, Row[]>> = {
  // Every link gets a link_totals row (Q52), deleted links too, with 0 clicks.
  "0004_link_totals_sort.sql": {
    link_totals: [
      { domain_id: 1, link_id: 11, clicks: 0, bots: 0, imported: 0, imported_bots: 0 },
      { domain_id: 2, link_id: 12, clicks: 0, bots: 0, imported: 0, imported_bots: 0 },
    ],
  },
};

/** The rows that `ADDED` put into each table so far. */
const added: Record<string, Row[]> = {};

/** Every table and its columns, from the database, oldest table first (parents first). */
async function schema(): Promise<Map<string, string[]>> {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY rowid",
  ).all<{ name: string }>();
  const out = new Map<string, string[]>();
  for (const { name } of tables.results) {
    const cols = await env.DB.prepare(`PRAGMA table_info(${name})`).all<{ name: string }>();
    out.set(
      name,
      cols.results.map((c) => c.name),
    );
  }
  return out;
}

/** A value in a form that compares: BLOB values become hex text. */
function normalize(value: unknown): unknown {
  let view: Uint8Array | null = null;
  if (value instanceof ArrayBuffer) view = new Uint8Array(value);
  else if (ArrayBuffer.isView(value)) {
    view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else if (Array.isArray(value)) view = Uint8Array.from(value as number[]);
  if (view) return `blob:${[...view].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return value;
}

/** The rows as sorted text, with the given columns in this order. */
function rowsAsText(rows: Record<string, unknown>[], columns: string[]): string[] {
  return rows.map((r) => JSON.stringify(columns.map((c) => normalize(r[c])))).sort();
}

/** The rows of a table, read from the database, with the seed's columns. */
async function stored(table: string, columns: string[]): Promise<string[]> {
  const rows = await env.DB.prepare(`SELECT ${columns.join(", ")} FROM ${table}`).all<
    Record<string, unknown>
  >();
  return rowsAsText(rows.results, columns);
}

async function seedTable(table: string, rows: Row[]): Promise<void> {
  const statements = rows.map((row) => {
    const cols = Object.keys(row);
    return env.DB.prepare(
      `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ).bind(...cols.map((c) => row[c] ?? null));
  });
  await env.DB.batch(statements);
}

/** Checks every seeded table against its seed rows and the rows that migrations added. */
async function expectSeedRows(seeded: string[], after: string): Promise<void> {
  for (const table of seeded) {
    const rows = [...(SEED[table] ?? []), ...(added[table] ?? [])];
    const columns = Object.keys(rows[0] ?? {});
    expect(await stored(table, columns), `${table} after ${after}`).toEqual(
      rowsAsText(rows, columns),
    );
  }
}

/** Drops every table, the newest first, so a child table goes before its parent. */
async function dropEveryTable(): Promise<void> {
  await resetDb();
  const all = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid DESC",
  ).all<{ name: string }>();
  await env.DB.batch([
    env.DB.prepare("PRAGMA defer_foreign_keys = ON"),
    ...all.results.map(({ name }) => env.DB.prepare(`DROP TABLE ${name}`)),
  ]);
}

describe("migrations over a database with data", () => {
  // Leave the full schema behind, also when the test fails in the middle.
  afterEach(async () => {
    await applyD1Migrations(env.DB, migrations);
    await resetDb();
  });

  it("the released migrations are first, and Phase 2 adds later ones", () => {
    expect(migrations.slice(0, RELEASED.length).map((m) => m.name)).toEqual(RELEASED);
    expect(migrations.length).toBeGreaterThan(RELEASED.length);
  });

  it("keeps every row of every table when the later migrations apply", async () => {
    await dropEveryTable();
    expect([...(await schema()).keys()]).toEqual([]);

    // The database as Phase 1 left it, with rows in every table.
    await applyD1Migrations(env.DB, migrations.slice(0, RELEASED.length));
    const seeded: string[] = [];
    const seedNewTables = async () => {
      for (const [table, columns] of await schema()) {
        if (seeded.includes(table)) continue;
        const rows = SEED[table];
        expect(rows, `add rows for ${table} to SEED in this test`).toBeDefined();
        expect(rows?.length).toBeGreaterThan(0);
        // Every column has a value in every row, so a default cannot hide a lost value.
        for (const row of rows ?? []) {
          expect(Object.keys(row).sort(), table).toEqual([...columns].sort());
        }
        await seedTable(table, rows ?? []);
        seeded.push(table);
      }
    };
    await seedNewTables();
    expect([...seeded].sort()).toEqual(
      [
        "api_tokens",
        "auth_challenges",
        "auth_events",
        "destination_history",
        "domains",
        "link_tags",
        "links",
        "passkeys",
        "recovery_codes",
        "sessions",
        "settings",
        "totp",
        "trusted_browsers",
        "users",
      ].sort(),
    );
    await expectSeedRows(seeded, "the seed");

    // Each later migration, one at a time.
    for (const migration of migrations.slice(RELEASED.length)) {
      await applyD1Migrations(env.DB, [migration]);
      for (const [table, rows] of Object.entries(ADDED[migration.name] ?? {})) {
        added[table] = [...(added[table] ?? []), ...rows];
      }
      await expectSeedRows(seeded, migration.name);
      const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
      expect(fk.results, `foreign_key_check after ${migration.name}`).toEqual([]);
      await seedNewTables();
    }

    // Every migration is recorded, every table of the final schema has rows, and the
    // rows of the click and report tables belong to a link of their own domain.
    const applied = await env.DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{
      name: string;
    }>();
    expect(applied.results.map((r) => r.name)).toEqual(migrations.map((m) => m.name));
    expect([...seeded].sort()).toEqual([...(await schema()).keys()].sort());
    await expectSeedRows(seeded, "every migration");
    expect(await orphanRows()).toEqual([]);

    // Every column that a later migration added to a table with old rows has its value on
    // those rows: NULL or the default of the column (Phase 4 adds 15 columns, none rewrites
    // a row).
    const finalSchema = await schema();
    for (const table of seeded) {
      const seedColumns = Object.keys(SEED[table]?.[0] ?? {});
      const extra = (finalSchema.get(table) ?? []).filter((c) => !seedColumns.includes(c));
      const defaults = NEW_COLUMNS[table] ?? {};
      expect(extra.sort(), `columns added to ${table}`).toEqual(
        [...Object.keys(defaults), ...(CHECKED_BELOW[table] ?? [])].sort(),
      );
      const names = Object.keys(defaults);
      if (names.length === 0) continue;
      const rows = await env.DB.prepare(`SELECT ${names.join(", ")} FROM ${table}`).all<Row>();
      expect(rows.results.length, table).toBe(
        (SEED[table]?.length ?? 0) + (added[table]?.length ?? 0),
      );
      for (const row of rows.results) expect(row, table).toEqual(defaults);
    }

    // 0011, 0012: the partial indexes have no row of an old link, and the old links of a
    // group are not channel links, so they are not in links_channel.
    for (const [name, where] of [
      ["links_channel", "channel > ''"],
      ["links_health_broken", "health_status = 'broken'"],
      ["links_safety_flagged", "safety_status = 'flagged'"],
    ]) {
      const index = await env.DB.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
      )
        .bind(name)
        .first<{ sql: string }>();
      expect(index?.sql, name).toContain(`WHERE ${where}`);
    }

    // 0014: an item names a short link or a URL, never both and never neither, and the
    // items of a page go with it.
    await expect(
      env.DB.prepare(
        "INSERT INTO bio_items (domain_id, position, label, link_id, url) VALUES (1, 5, 'x', 10, 'https://a.example/')",
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      env.DB.prepare(
        "INSERT INTO bio_items (domain_id, position, label, link_id, url) VALUES (1, 5, 'x', NULL, NULL)",
      ).run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      env.DB.prepare(
        "INSERT INTO bio_items (domain_id, position, label, url) VALUES (3, 0, 'x', 'https://a.example/')",
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await env.DB.prepare("DELETE FROM bio_pages WHERE domain_id = 2").run();
    const items = await env.DB.prepare("SELECT id FROM bio_items ORDER BY id").all();
    expect(items.results).toEqual([{ id: 1 }, { id: 2 }]);

    // 0004: sort_clicks is the YOURLS offset + clicks + imported of every link, and the
    // order "Clicks, all time" has its index.
    const sort = await env.DB.prepare(
      "SELECT domain_id, link_id, sort_clicks FROM link_totals ORDER BY domain_id, link_id",
    ).all();
    expect(sort.results).toEqual([
      { domain_id: 1, link_id: 10, sort_clicks: 12 + 5 + 3 },
      { domain_id: 1, link_id: 11, sort_clicks: 4 },
      { domain_id: 2, link_id: 12, sort_clicks: 0 },
    ]);
    expect(await sortClicksErrors()).toEqual([]);
    const index = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'link_totals_sort'",
    ).first<{ sql: string }>();
    expect(index?.sql).toMatch(/\(domain_id, sort_clicks DESC, link_id DESC\)/);

    // 0007: every old link has no channel. A channel needs a group, and a group has one
    // main link and one link for each channel.
    const channels = await env.DB.prepare(
      "SELECT id, group_id, channel FROM links ORDER BY id",
    ).all();
    expect(channels.results).toEqual([
      { id: 10, group_id: 3, channel: null },
      { id: 11, group_id: null, channel: null },
      { id: 12, group_id: null, channel: null },
    ]);
    await expect(
      env.DB.prepare("UPDATE links SET channel = 'bluesky' WHERE id = 11").run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      env.DB.prepare("UPDATE links SET group_id = 3 WHERE id = 11").run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    await env.DB.prepare("UPDATE links SET group_id = 3, channel = 'bluesky' WHERE id = 11").run();
    await expect(
      env.DB.prepare(
        `INSERT INTO links (id, domain_id, slug, destination, status_code, created_at,
           updated_at, group_id, channel)
         VALUES (13, 1, 'launch-bs', 'https://example.com/', 301, 0, 0, 3, 'bluesky')`,
      ).run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);
    // A channel link cannot leave its group.
    await expect(
      env.DB.prepare("UPDATE links SET group_id = NULL WHERE id = 11").run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // 0008: the old usage rows have 0 rows of the API writers (Q79).
    const usage = await env.DB.prepare("SELECT day, api_rows FROM write_usage ORDER BY day").all();
    expect(usage.results.length).toBeGreaterThan(0);
    for (const row of usage.results) expect(row).toMatchObject({ api_rows: 0 });

    // 0010: a webhook from before has no `active_since`, so none of its events is too old.
    const hooks = await env.DB.prepare("SELECT id, active_since FROM webhooks ORDER BY id").all();
    expect(hooks.results).toEqual([
      { id: 7, active_since: null },
      { id: 900_719_925_474, active_since: null },
    ]);

    // 0009: a delivery needs its webhook, and deleting a webhook deletes its deliveries.
    await expect(
      env.DB.prepare(
        `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject,
           next_attempt_at, created_at) VALUES (1, 12345, 1, 'webhook.test', '{}', 0, 0)`,
      ).run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await env.DB.prepare("DELETE FROM webhooks WHERE id = 7").run();
    const deliveries = await env.DB.prepare(
      "SELECT webhook_id FROM webhook_deliveries ORDER BY webhook_id",
    ).all();
    expect(deliveries.results).toEqual([{ webhook_id: 900_719_925_474 }]);

    // 0020: the hash lookups have unique partial indexes, and the lists have their indexes.
    for (const [name, sql] of [
      ["oauth_grants_code", "(code_hash) WHERE code_hash IS NOT NULL"],
      ["oauth_grants_access", "(access_handle_hash) WHERE access_handle_hash IS NOT NULL"],
      ["oauth_grants_refresh", "(refresh_handle_hash) WHERE refresh_handle_hash IS NOT NULL"],
      ["oauth_grants_domain_user", "(domain_id, user_id)"],
      ["oauth_grants_client_domain", "(client_id, domain_id)"],
      ["oauth_grants_user", "(user_id)"],
      // 0021 (review C7): the removal of a user finds the user's usage rows by an index.
      ["oauth_usage_user", "(user_id)"],
    ]) {
      const row = await env.DB.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
      )
        .bind(name)
        .first<{ sql: string }>();
      expect(row?.sql.replace(/\s+/g, " "), name).toContain(sql);
    }
    // 0020: no foreign key deletes a grant (Q176, section 2). A user, a domain, and an app
    // with a grant cannot be deleted. A usage row goes with its user.
    const grantKeys = await env.DB.prepare("PRAGMA foreign_key_list(oauth_grants)").all<{
      table: string;
      on_delete: string;
    }>();
    expect(grantKeys.results.map((k) => [k.table, k.on_delete]).sort()).toEqual([
      ["domains", "NO ACTION"],
      ["oauth_clients", "NO ACTION"],
      ["users", "NO ACTION"],
    ]);
    for (const sql of [
      "DELETE FROM users WHERE id = 2",
      "DELETE FROM oauth_clients WHERE id = 1",
      "DELETE FROM domains WHERE id = 2",
    ]) {
      await expect(env.DB.prepare(sql).run(), sql).rejects.toThrow(/FOREIGN KEY constraint failed/);
    }
    // Every other table that refers to users, domains, or apps: none deletes a grant through
    // a cascade, because no table refers to oauth_grants.
    for (const table of (await schema()).keys()) {
      const keys = await env.DB.prepare(`PRAGMA foreign_key_list(${table})`).all<{
        table: string;
      }>();
      expect(
        keys.results.map((k) => k.table),
        table,
      ).not.toContain("oauth_grants");
    }
    await env.DB.prepare("DELETE FROM oauth_grants WHERE user_id = 2").run();
    await env.DB.prepare("DELETE FROM user_domains WHERE user_id = 2").run();
    await env.DB.prepare("DELETE FROM users WHERE id = 2").run();
    const usageRows = await env.DB.prepare(
      "SELECT domain_id, user_id FROM oauth_usage ORDER BY domain_id",
    ).all();
    expect(usageRows.results).toEqual([{ domain_id: 2, user_id: 1 }]);
  });

  it("the orphan check finds rows without a link on their own domain", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO domains (id, hostname, created_at) VALUES (1, 'a.example', 0)"),
      env.DB.prepare("INSERT INTO domains (id, hostname, created_at) VALUES (2, 'b.example', 0)"),
      env.DB.prepare(
        `INSERT INTO links (id, domain_id, slug, destination, status_code, created_at, updated_at)
         VALUES (20, 2, 'b', 'https://example.com/', 301, 0, 0)`,
      ),
      // Good rows.
      env.DB.prepare(
        "INSERT INTO clicks (domain_id, day, link_id, id, ts) VALUES (2, 0, 20, 1, 0)",
      ),
      env.DB.prepare("INSERT INTO link_totals (domain_id, link_id, clicks) VALUES (2, 20, 1)"),
      env.DB.prepare("INSERT INTO daily_domain_stats (domain_id, day, clicks) VALUES (2, 0, 1)"),
      // A link that does not exist, a link of another domain, and a domain that does not exist.
      env.DB.prepare(
        "INSERT INTO clicks (domain_id, day, link_id, id, ts) VALUES (1, 0, 99, 1, 0)",
      ),
      env.DB.prepare("INSERT INTO link_totals (domain_id, link_id, clicks) VALUES (1, 20, 1)"),
      env.DB.prepare("INSERT INTO daily_domain_stats (domain_id, day, clicks) VALUES (5, 0, 1)"),
    ]);
    expect(await orphanRows()).toEqual([
      "clicks: domain 1, link 99",
      "link_totals: domain 1, link 20",
      "daily_domain_stats: domain 5, link null",
    ]);
  });
});

describe("the check before the Phase 6 migration (0019_reserved_check.sql, Q152)", () => {
  const CHECK = "0019_reserved_check.sql";
  const NAME = "a_link_uses_the_reserved_path_well_known_see_docs_setup_md";
  const index = migrations.findIndex((m) => m.name === CHECK);
  const before = migrations.slice(0, index);
  const check = migrations[index] as Migration;

  afterEach(async () => {
    await applyD1Migrations(env.DB, migrations);
    await resetDb();
  });

  /** The database of an install before the update, with one link of the given slug. */
  async function installWith(slug: string, deletedAt: number | null): Promise<void> {
    await dropEveryTable();
    await applyD1Migrations(env.DB, before);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO domains (id, hostname, case_sensitive, created_at) VALUES (1, 'a.example', 1, 0)",
      ),
      env.DB.prepare(
        `INSERT INTO links (id, domain_id, slug, destination, status_code, created_at, updated_at,
           deleted_at)
         VALUES (1, 1, ?, 'https://example.com/', 301, 0, 0, ?)`,
      ).bind(slug, deletedAt),
      env.DB.prepare(
        `INSERT INTO links (id, domain_id, slug, destination, status_code, created_at, updated_at)
         VALUES (2, 1, 'well-known', 'https://example.com/2', 301, 0, 0)`,
      ),
    ]);
  }

  const leftTables = async () =>
    (
      await env.DB.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'phase6%'").all<{
        name: string;
      }>()
    ).results.map((r) => r.name);

  const applied = async () =>
    (
      await env.DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()
    ).results.map((r) => r.name);

  it("is the migration after 0018, and the OAuth migration follows it", () => {
    expect(migrations[index - 1]?.name).toBe("0018_import_kind.sql");
    expect(migrations[index + 1]?.name).toBe("0020_oauth.sql");
  });

  it("stops while a live link has the slug in any case, and leaves no table", async () => {
    for (const slug of [".Well-Known", ".well-known", ".WELL-KNOWN"]) {
      await installWith(slug, null);
      // Two runs: the second finds no table of the first, and fails the same way.
      for (let run = 0; run < 2; run++) {
        await expect(applyD1Migrations(env.DB, [check]), slug).rejects.toThrow(
          `CHECK constraint failed: ${NAME}`,
        );
        expect(await leftTables(), slug).toEqual([]);
        expect(await applied(), slug).not.toContain(CHECK);
      }
      // The later migrations do not run: the deploy stops at the check.
      expect(await applied()).toEqual(before.map((m) => m.name));
      // The links are still there, unchanged.
      const links = await env.DB.prepare("SELECT id, slug FROM links ORDER BY id").all();
      expect(links.results, slug).toEqual([
        { id: 1, slug },
        { id: 2, slug: "well-known" },
      ]);
      // After the owner deletes the link (a soft delete keeps the slug), the update goes on.
      await env.DB.prepare("UPDATE links SET deleted_at = 1 WHERE id = 1").run();
      await applyD1Migrations(env.DB, migrations);
      expect(await applied()).toEqual(migrations.map((m) => m.name));
      expect(await leftTables()).toEqual([]);
    }
  });

  it("does not stop for a deleted link with the slug", async () => {
    await installWith(".well-known", 5);
    await applyD1Migrations(env.DB, migrations);
    expect(await applied()).toEqual(migrations.map((m) => m.name));
    expect(await leftTables()).toEqual([]);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM links").first<number>("n")) ?? 0).toBe(
      2,
    );
  });

  it("works on a database where a run left its table", async () => {
    await installWith("other", null);
    await env.DB.prepare("CREATE TABLE phase6_reserved_check (slug TEXT)").run();
    await applyD1Migrations(env.DB, [check]);
    expect(await leftTables()).toEqual([]);
  });
});
