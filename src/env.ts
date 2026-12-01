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
  CF_DOMAINS_API_TOKEN?: string;
}

export type AppEnv = Cloudflare.Env & Secrets;
