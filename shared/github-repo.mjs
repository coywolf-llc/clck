// The owner's repository on GitHub (`GITHUB_REPO`, docs/spec.md section 4): `owner/name` of the
// fork that Cloudflare Workers Builds deploys. The admin links "Update on GitHub" to its page,
// where "Sync fork" brings a new release and so starts the deploy (docs/setup.md, "Deploy from
// GitHub"). It is only a link: the Worker sends nothing to GitHub for it, and keeps no token.
//
// This file is plain JavaScript, so the Worker, the admin, and the Node scripts load the same
// rule. `github-repo.d.mts` has its types.

/**
 * `owner/name`: an owner of 1 to 39 letters, digits, and hyphens (not at the start or the end),
 * and a name of 1 to 100 letters, digits, `.`, `_`, and `-` (not `.` or `..`).
 */
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** The repository as `owner/name`, or null for a missing value or any other text. */
export function githubRepo(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return REPO.test(text) ? text : null;
}

/** The page of the repository on GitHub, made from a checked `owner/name` only. */
export function githubRepoUrl(repo) {
  const checked = githubRepo(repo);
  return checked ? `https://github.com/${checked}` : null;
}
