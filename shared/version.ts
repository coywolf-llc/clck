/**
 * The version of CLCK (docs/spec.md section 12, "The version of CLCK"). A version is a
 * numbered release, `MAJOR.MINOR.PATCH`. The same number is in `package.json` and
 * `package-lock.json` (test/node/version.test.ts compares them). Raise all three in the pull
 * request that installs should take: `.github/workflows/release.yml` then publishes the release
 * `v<VERSION>` on GitHub when the pull request merges.
 *
 * The Worker and the admin both import this file, so the version of the Worker (`/admin/api/me`)
 * and the version of the open page (the sidebar) come from the same build. No runtime API, so
 * every toolchain of the repository can load it.
 */
export const VERSION = "1.0.0";

/** The repository on GitHub whose releases the update check reads (`src/cron/release.ts`). */
export const UPSTREAM_REPO = "coywolf-llc/clck";

/** The three numbers of a version. */
export interface VersionNumbers {
  major: number;
  minor: number;
  patch: number;
}

/** A version as `1.2.3`: three whole numbers of at most 5 digits, with no `v` and no suffix. */
const VERSION_PATTERN = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;

/** The numbers of a version text, or null for any other text. */
export function parseVersion(text: string): VersionNumbers | null {
  const m = VERSION_PATTERN.exec(text);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** -1 when `a` is lower than `b`, 0 when they are the same, and 1 when `a` is higher. */
export function compareVersions(a: VersionNumbers, b: VersionNumbers): -1 | 0 | 1 {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return 0;
}

export function formatVersion(v: VersionNumbers): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/** The page of a release on GitHub, made from the numbers only. */
export function releaseNotesUrl(v: VersionNumbers): string {
  return `https://github.com/${UPSTREAM_REPO}/releases/tag/v${formatVersion(v)}`;
}

/**
 * The update steps of `docs/setup.md` on GitHub, as they are in a release: the steps of that
 * version, never the newer text of `main`.
 */
export function updateDocUrl(v: VersionNumbers): string {
  return `https://github.com/${UPSTREAM_REPO}/blob/v${formatVersion(v)}/docs/setup.md#update`;
}

/**
 * The result of the last update check (`release_status`, src/cron/release.ts). Only these fixed
 * codes are stored, never a header or a message of the answer:
 * - `ok`: GitHub named the latest release.
 * - `none`: the repository has no release yet.
 * - `rate`: GitHub refused the request for its rate limit (`429` or `403`).
 * - `timeout`, `network`, `limit`: no answer (the codes of src/outbound/fetch.ts).
 * - `invalid`: a redirect to an address that is not a release with a version.
 * - `error`: any other answer.
 */
export const RELEASE_CODES = [
  "ok",
  "none",
  "rate",
  "timeout",
  "network",
  "limit",
  "invalid",
  "error",
] as const;
export type ReleaseCode = (typeof RELEASE_CODES)[number];

export function isReleaseCode(value: unknown): value is ReleaseCode {
  return typeof value === "string" && (RELEASE_CODES as readonly string[]).includes(value);
}
