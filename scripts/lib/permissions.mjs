// The two Cloudflare API tokens. docs/setup.md lists the same permissions; a test checks.

/** The setup token stays on the owner's computer (CLOUDFLARE_API_TOKEN). */
export const SETUP_TOKEN_PERMISSIONS = [
  {
    label: "Account > Workers Scripts > Edit",
    use: "Deploy, secrets, versions, rollback, and custom domains",
  },
  { label: "Account > D1 > Edit", use: "Make the database and apply migrations" },
  { label: "Account > Account Settings > Read", use: "Find the account" },
  { label: "Zone > Zone > Read", use: "Find the zone of a domain" },
  { label: "Zone > DNS > Edit", use: "Delete DNS records that block a custom domain" },
  { label: "Zone > Workers Routes > Edit", use: "Attach and detach custom domains" },
  { label: "Zone > Zone WAF > Edit", use: "The sign-in rate-limiting rule (optional)" },
];

/** The admin token is stored in the Worker as CF_API_TOKEN. Same list as shared/cloudflare.ts. */
export const ADMIN_TOKEN_PERMISSIONS = [
  { label: "Account > Workers Scripts > Read", use: "Worker status" },
  { label: "Zone > Zone > Read", use: "List the zones" },
  { label: "Zone > DNS > Read", use: "Check a domain's DNS records" },
  { label: "Zone > SSL and Certificates > Read", use: "Check the TLS certificate" },
  { label: "Zone > Zone Settings > Edit", use: "Edge security and security level" },
  { label: "Zone > Cache Purge > Purge", use: "Purge the cache" },
  { label: "Zone > Cache Rules > Edit", use: "Cache rules" },
  { label: "Zone > Zone WAF > Edit", use: "Custom rules and the sign-in rate limit" },
];

export function printPermissions(io, list) {
  for (const p of list) io.print(`  - ${p.label} (${p.use})`);
}
