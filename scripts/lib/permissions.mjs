// The two Cloudflare API tokens. docs/setup.md lists the same permissions; a test checks.

/** The setup token stays on the owner's computer (CLOUDFLARE_API_TOKEN). */
export const SETUP_TOKEN_PERMISSIONS = [
  {
    label: "Account > Workers Scripts > Edit",
    use: "Deploy, secrets, versions, rollback, and custom domains",
  },
  {
    label: "Account > D1 > Edit",
    use: "Make the database, apply migrations, import from YOURLS on the command line, and turn read replicas on or off",
  },
  { label: "Account > Account Settings > Read", use: "Find the account" },
  { label: "Zone > Zone > Read", use: "Find the zone of a domain" },
  { label: "Zone > DNS > Edit", use: "Delete DNS records that block a custom domain" },
  { label: "Zone > Workers Routes > Edit", use: "Attach and detach custom domains" },
  { label: "Zone > Zone WAF > Edit", use: "The sign-in rate-limiting rule (optional)" },
];

/** The admin token is stored in the Worker as CF_API_TOKEN. The list is in shared/. */
export { ADMIN_TOKEN_PERMISSIONS } from "../../shared/token-policy.mjs";

export function printPermissions(io, list) {
  for (const p of list) io.print(`  - ${p.label} (${p.use})`);
}
