/** Row types for the Phase 1 tables (migrations/0001_init.sql). */

export type RootMode = "redirect" | "bio" | "not_found";
export type NotFoundMode = "page" | "redirect_root";
export type StatusCode = 301 | 302 | 307 | 308;
export type QueryMode = "pass" | "drop";
export type Role = "owner" | "editor" | "viewer";
export type LinkSource = "admin" | "api" | "emdash" | "yourls-import" | "csv-import";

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
