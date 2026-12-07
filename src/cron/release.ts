import { type ReleaseCode, UPSTREAM_REPO } from "../../shared/version";
import type { ReleaseStatus, UpdateState } from "../db/release";
import { type OutboundAnswer, sendOutbound } from "../outbound/fetch";
import type { ChecksContext } from "./checks";

/**
 * The update check (docs/spec.md sections 9 and 13): one request a day, in the checks run, to
 * GitHub's page of the latest CLCK release. It is on for every install, and the owner can turn
 * it off (the switch `update_check`, src/db/release.ts).
 *
 * - The address is a constant. The request has no value of the install: no hostname, no
 *   version, no ID, and no query. It goes through `sendOutbound()` (src/outbound/fetch.ts),
 *   with the fixed headers of the kind `release`.
 * - GitHub answers the page with a redirect to the page of the release
 *   (`/releases/tag/v1.2.3`), or to the list of releases when there is none. Only the
 *   `Location` of that redirect is read, never a body. This is not GitHub's REST API, so the
 *   limit of 60 requests an hour for an address, which Workers share, does not apply to it.
 *   GitHub can still refuse a request without a sign-in (`429` or `403`): that is the code `rate`.
 * - Only the three numbers of the version, a fixed code, and two times are stored
 *   (`release_status`), never the `Location`. A request that fails keeps the last version and
 *   the time of its answer: the next run asks again, and nothing warns.
 * - It has no code in `checks_status`, so it never changes `last_ok_at` or makes a warning.
 *
 * Nothing is logged.
 */

/** The page of the latest release. A constant: nothing of the install is in it. */
export const RELEASE_URL = `https://github.com/${UPSTREAM_REPO}/releases/latest`;

/** The time limit of the request. */
export const RELEASE_TIMEOUT_MS = 5000;

/** The rows that the result writes: one settings row, and its count in the last call. */
export const RELEASE_ROWS = 2;

const REPO_PATTERN = UPSTREAM_REPO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const RELEASE_TAG = new RegExp(
  `^https://github\\.com/${REPO_PATTERN}/releases/tag/v(0|[1-9]\\d{0,4})\\.(0|[1-9]\\d{0,4})\\.(0|[1-9]\\d{0,4})$`,
);
const NO_RELEASE = `https://github.com/${UPSTREAM_REPO}/releases`;

/** The result of an answer: a fixed code and, for `ok`, the numbers of the version. */
export function readReleaseAnswer(answer: OutboundAnswer): {
  code: ReleaseCode;
  version: { major: number; minor: number; patch: number } | null;
} {
  if (!answer.ok) {
    const code = answer.code;
    return {
      code: code === "timeout" || code === "network" || code === "limit" ? code : "error",
      version: null,
    };
  }
  const { status, location } = answer;
  if (status >= 300 && status <= 399) {
    const m = location === null ? null : RELEASE_TAG.exec(location);
    if (m) {
      return {
        code: "ok",
        version: { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) },
      };
    }
    return { code: location === NO_RELEASE ? "none" : "invalid", version: null };
  }
  if (status === 429 || status === 403) return { code: "rate", version: null };
  return { code: "error", version: null };
}

/** The next stored value after a check that ran at `now`. */
export function nextReleaseStatus(
  last: ReleaseStatus | null,
  now: number,
  result: ReturnType<typeof readReleaseAnswer>,
): ReleaseStatus {
  if (result.code === "ok" || result.code === "none") {
    return {
      checked_at: now,
      code: result.code,
      ok_at: now,
      major: result.version?.major ?? null,
      minor: result.version?.minor ?? null,
      patch: result.version?.patch ?? null,
    };
  }
  // No answer: the last version, and the time of its answer, stay.
  return {
    checked_at: now,
    code: result.code,
    ok_at: last?.ok_at ?? null,
    major: last?.major ?? null,
    minor: last?.minor ?? null,
    patch: last?.patch ?? null,
  };
}

/**
 * The step of the checks run. Sends the request when the check is on and the write budget has
 * the rows of its result, and returns the value to write in the last call of the run, also when
 * the sender refused the request before it left (`limit`). Null: the step did not run (the
 * check is off, or the budget has no room), and nothing is written. Never throws.
 */
export async function releaseStep(
  ctx: ChecksContext,
  state: UpdateState,
): Promise<ReleaseStatus | null> {
  if (!state.check) return null;
  if (ctx.job.rowsLeft() < RELEASE_ROWS) return null;
  const answer = await sendOutbound(
    { kind: "release", url: RELEASE_URL, timeoutMs: RELEASE_TIMEOUT_MS },
    ctx.runtime.outbound,
  );
  // `limit` and `blocked`: nothing left the Worker.
  if (answer.ok || (answer.code !== "limit" && answer.code !== "blocked")) ctx.counts.requests += 1;
  return nextReleaseStatus(state.status, ctx.runtime.clock(), readReleaseAnswer(answer));
}
