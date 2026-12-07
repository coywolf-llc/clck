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
  // Phase 5: the owner stopped an open import, and a CSV or Bitly import that sets its click
  // counts to 0 (written before the run row). The target is the hostname.
  | "import_stopped"
  | "import_offsets_reset"
  | "cf_baseline_applied"
  | "cf_security_level_changed"
  | "cf_browser_check_changed"
  | "cf_cache_purged"
  | "cf_rule_added"
  | "cf_rule_changed"
  | "cf_rule_deleted"
  | "cf_rate_limit_set"
  | "cf_change_failed"
  // "Delete" of the bulk bar of the links list: the target is the number of links and the
  // hostname ("12 links on clck.io"), never a slug.
  | "links_bulk_deleted"
  // API tokens: the target is the name of the token and the hostname of its domain, never
  // the token, its hash, or its prefix.
  | "api_token_created"
  | "api_token_removed"
  // Webhooks (docs/plan-phase-3.md): the target is the host of the webhook URL, never the
  // full URL and never the secret. `webhook_disabled` is written by the app (no user).
  | "webhook_created"
  | "webhook_renamed"
  | "webhook_url_changed"
  | "webhook_events_changed"
  | "webhook_turned_on"
  | "webhook_turned_off"
  | "webhook_secret_made"
  | "webhook_removed"
  | "webhook_disabled"
  // Link passwords (docs/plan-phase-4.md, Q102): the target is `<hostname>/<slug>`, never the
  // password, its hash, or a URL with a query. Written in the batch of the link change
  // (src/db/links.ts). `link_lock_cleared` is "Unlock now" of an editor (Q103).
  | "link_password_set"
  | "link_password_removed"
  | "link_lock_cleared"
  // Fathom (docs/plan-phase-4.md, Q121): a new Fathom site of a domain, which deletes the
  // stored Fathom numbers of the domain. The target is the hostname, never the token. Written
  // first in the batch of the change (src/routes/admin-api/manage.ts).
  | "fathom_site_changed"
  // The link-in-bio page of a domain (docs/plan-phase-4.md, Q122): the target is the hostname.
  // Written first in the batch of a save or a delete, after the gate of the write budget
  // (src/db/bio.ts). `bio_published` and `bio_unpublished` when the page starts or stops being
  // public, `bio_saved` for every other save, and `bio_deleted` for the delete of a page that
  // was not published.
  | "bio_published"
  | "bio_unpublished"
  | "bio_saved"
  | "bio_deleted"
  // Apps (docs/plan-phase-6.md, section 2). The target is the name of the app, or the name of
  // the app and the hostname ("Claude on clck.io"), or the hostname for a switch of a domain.
  // Never a token, a hash, a secret, a code, or a full redirect URI.
  // The owner's switches (Q153).
  | "oauth_turned_on"
  | "oauth_turned_off"
  | "mcp_turned_on"
  | "mcp_turned_off"
  | "mcp_create_turned_on"
  | "mcp_create_turned_off"
  | "mcp_update_turned_on"
  | "mcp_update_turned_off"
  // The update check (docs/spec.md section 12, "The version of CLCK"): the owner turned the
  // daily check of GitHub on or off. No target.
  | "update_check_turned_on"
  | "update_check_turned_off"
  // The app registry. `oauth_app_allowed` is a document app, written before its document is
  // read again for the save.
  | "oauth_app_registered"
  | "oauth_app_changed"
  | "oauth_app_secret_made"
  | "oauth_app_allowed"
  | "oauth_app_document_read"
  | "oauth_app_disabled"
  | "oauth_app_enabled"
  | "oauth_app_removed"
  // Grants. `oauth_grant_revoked` has the person who revoked (the user or the owner).
  // `oauth_grant_replaced` is the oldest grant that a sixth approval ended.
  // `oauth_grants_ended` is one counted step that ended grants of a removed user, role, domain,
  // redirect address, or app. The last three are written by the app when it ends a grant,
  // with the user of the grant: the revoke endpoint, and a refresh token or a code used a
  // second time. A valid code with a wrong verifier ends nothing and writes no row (Q183).
  | "oauth_grant_approved"
  | "oauth_grant_replaced"
  | "oauth_grant_revoked"
  | "oauth_grants_ended"
  | "oauth_grant_revoked_by_app"
  | "oauth_refresh_reused"
  | "oauth_code_reused";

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
