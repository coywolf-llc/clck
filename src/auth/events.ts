import { run } from "../db/query";

/**
 * Audit log types. No IP address is stored. `target` holds only the name of what changed
 * (a hostname, a zone, a rule, a setting, or the email address of an invited or changed
 * user), never a value or a token.
 */
export type AuthEventType =
  | "setup"
  | "sign_in_passkey"
  | "sign_in_password"
  | "sign_in_failed"
  | "sign_out"
  | "passkey_added"
  | "passkey_removed"
  | "passkey_renamed"
  | "totp_enabled"
  | "totp_removed"
  | "password_set"
  | "password_removed"
  | "recovery_codes_made"
  | "recovery_code_used"
  | "session_revoked"
  | "locked"
  | "domain_removed"
  | "invite_created"
  | "invite_revoked"
  | "invite_accepted"
  | "user_roles_changed"
  | "user_removed"
  | "import_started"
  | "import_cleared"
  | "import_finished"
  | "cf_baseline_applied"
  | "cf_security_level_changed"
  | "cf_browser_check_changed"
  | "cf_cache_purged"
  | "cf_rule_added"
  | "cf_rule_changed"
  | "cf_rule_deleted"
  | "cf_rate_limit_set"
  | "cf_change_failed";

export async function logEvent(
  db: D1Database,
  userId: number | null,
  type: AuthEventType,
  uaSummary: string | null,
  now = Date.now(),
  target: string | null = null,
): Promise<void> {
  await run(
    db,
    "INSERT INTO auth_events (user_id, type, created_at, ua_summary, target) VALUES (?, ?, ?, ?, ?)",
    userId,
    type,
    now,
    uaSummary,
    target === null ? null : target.slice(0, 200),
  );
}
