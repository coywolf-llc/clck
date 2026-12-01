import { run } from "../db/query";

/** Audit log types. No IP address is stored. */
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
  | "locked";

export async function logEvent(
  db: D1Database,
  userId: number | null,
  type: AuthEventType,
  uaSummary: string | null,
  now = Date.now(),
): Promise<void> {
  await run(
    db,
    "INSERT INTO auth_events (user_id, type, created_at, ua_summary) VALUES (?, ?, ?, ?)",
    userId,
    type,
    now,
    uaSummary,
  );
}
