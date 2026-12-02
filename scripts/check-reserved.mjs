// A step of every `npm run deploy`, before the migrations: stops the deploy while a link that
// is not deleted has the slug `.well-known`, in any case.
//
// `/.well-known` is a reserved path since the update to apps (Phase 6): the Worker answers it
// before it looks for a link, so a link with that slug does not redirect. The migration
// `0019_reserved_check.sql` checks for such a link, but a migration runs one time. A Worker of
// an older release does not know the reserved path, so it can make such a link in the seconds
// of a later update, and so can a version that a rollback brought back (Phase 6 review, F4).
// This step runs the same SELECT on every deploy, and stops with the same text.
//
// It only reads: one `wrangler d1 execute DB --remote --command "SELECT …"`, with the token of
// the owner's shell, as the migration step after it. It writes nothing and changes no setting.
// A database with no `links` table yet (the first deploy) has no link, so the deploy goes on.
// When the check cannot run for another reason, the deploy stops: a failed check is not "no
// such link".

import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runWrangler } from "./lib/wrangler.mjs";

/** The SELECT of `migrations/0019_reserved_check.sql`. */
export const RESERVED_CHECK_SQL =
  "SELECT slug FROM links WHERE lower(slug) = '.well-known' AND deleted_at IS NULL LIMIT 1";

/** The text that the migration fails with: the name of its constraint. */
export const RESERVED_CHECK_ERROR =
  "CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md";

/** The arguments of the read. On Windows the command line goes through a shell: one quoted argument. */
export function reservedCheckArgs(windows = process.platform === "win32") {
  const sql = windows ? `"${RESERVED_CHECK_SQL}"` : RESERVED_CHECK_SQL;
  return ["d1", "execute", "DB", "--remote", "--json", "--command", sql];
}

/** The JSON value in the output of wrangler, or null. */
function jsonOf(text) {
  const candidates = [
    [text.indexOf("["), text.lastIndexOf("]")],
    [text.indexOf("{"), text.lastIndexOf("}")],
  ];
  for (const [start, end] of candidates) {
    if (start === -1 || end <= start) continue;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // Try the other form.
    }
  }
  return null;
}

/**
 * Reads the output of the check. `ok`: no such link (or no `links` table yet). `link`: a link
 * has the slug. `unknown`: the check did not run, or its answer cannot be read.
 */
export function readReservedCheck({ code, stdout = "", stderr = "" }) {
  const output = `${stdout}\n${stderr}`;
  if (code !== 0) {
    // The first deploy: the migrations have not made the table yet.
    if (/no such table: links\b/.test(output)) return { kind: "ok", firstDeploy: true };
    return { kind: "unknown" };
  }
  const parsed = jsonOf(stdout);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || typeof first !== "object" || first.success === false) return { kind: "unknown" };
  if (!Array.isArray(first.results)) return { kind: "unknown" };
  if (first.results.length === 0) return { kind: "ok", firstDeploy: false };
  const slug = first.results[0]?.slug;
  return { kind: "link", slug: typeof slug === "string" ? slug : ".well-known" };
}

/**
 * Runs the check. Returns the exit code of the step (0: go on) and the lines to print. It
 * never prints the token: the output of wrangler is shown only when the check did not run.
 */
export async function checkReserved(options = {}) {
  const { windows, ...runOptions } = options;
  let res;
  try {
    res = await runWrangler(reservedCheckArgs(windows), runOptions);
  } catch (error) {
    res = { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  const answer = readReservedCheck(res);
  if (answer.kind === "ok") return { code: 0, lines: [] };
  if (answer.kind === "link") {
    return {
      code: 1,
      lines: [
        `✘ [ERROR] ${RESERVED_CHECK_ERROR}`,
        "",
        `A link has the slug ${answer.slug}. /.well-known is a reserved path, so this link does not redirect with the current version of CLCK.`,
        "The deploy stopped. No migration ran, and the new Worker was not sent. The deployed Worker goes on.",
        "The slug of a link cannot change. Delete that link in the admin, and make a new link with another slug if you still need it. Then run npm run deploy again.",
        'See docs/setup.md, "Update". This command lists such links (it only reads):',
        `npx wrangler d1 execute DB --remote --command "SELECT d.hostname, l.slug FROM links l JOIN domains d ON d.id = l.domain_id WHERE lower(l.slug) = '.well-known' AND l.deleted_at IS NULL"`,
      ],
    };
  }
  const detail = `${res.stderr ?? ""}\n${res.stdout ?? ""}`.trim().slice(0, 2_000);
  return {
    code: 1,
    lines: [
      "Could not check for a link with the slug .well-known, so the deploy stopped. Nothing changed.",
      "The check reads the remote database with wrangler (it only reads). Set CLOUDFLARE_API_TOKEN to your setup token, or run npx wrangler login, and run npm run deploy again.",
      ...(detail ? ["", "wrangler said:", detail] : []),
    ],
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const result = await checkReserved({ cwd: root, env: process.env });
  for (const line of result.lines) console.error(line);
  process.exit(result.code);
}
