/**
 * Secrets are not in `wrangler.jsonc`, so `wrangler types` does not know them.
 * They are optional here because an install can miss one. Code that needs a
 * secret checks for it and fails with a clear error.
 */
export interface Secrets {
  SETUP_TOKEN?: string;
  SESSION_SECRET?: string;
  ENCRYPTION_KEY?: string;
  FATHOM_API_TOKEN?: string;
  SAFE_BROWSING_API_KEY?: string;
  /**
   * Optional. The admin token for Cloudflare management (zone settings, rules, purge, and
   * read-only Worker status). It must have only the permissions of the allow-list in
   * shared/token-policy.mjs, never Workers Scripts: Edit.
   */
  CF_API_TOKEN?: string;
}

/**
 * Vars that the committed `wrangler.jsonc` does not list, so `wrangler types` does not know them.
 * An install sets one with `npm run cf -- vars set`, or a build sets it from a build variable
 * (`scripts/ci-config.mjs`).
 */
export interface OptionalVars {
  /**
   * Optional. The owner's fork on GitHub as `owner/name` (docs/setup.md, "Deploy from GitHub").
   * Only for the link "Update on GitHub" of the admin. The Worker sends nothing to GitHub for it.
   */
  GITHUB_REPO?: string;
}

export type AppEnv = Cloudflare.Env & Secrets & OptionalVars;
