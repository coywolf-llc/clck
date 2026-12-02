// The last step of `npm run deploy`: `wrangler deploy`, with the schema level of this code as
// the tag of the new version (scripts/lib/schema-level.mjs). `npm run cf -- rollback` reads the
// tag before it goes back to a version, because a version from before the link rules ignores
// link passwords, expiry dates, click limits, targeting, and Safe Browsing results.
//
// Arguments after `npm run deploy --` go to wrangler, for example `--dry-run`.

import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { schemaLevel, versionTag } from "./lib/schema-level.mjs";
import { runWrangler } from "./lib/wrangler.mjs";

/** The arguments of `wrangler deploy` for the migrations in `migrationsDir`. */
export function deployArgs(migrationsDir, extra = [], readdir = undefined) {
  const level = schemaLevel(migrationsDir, readdir);
  if (level === null) throw new Error(`No migration found in ${migrationsDir}.`);
  // A tag or message of the caller would replace the mark, so it is refused.
  for (const arg of extra) {
    if (/^--(tag|message)(=|$)/.test(arg)) {
      throw new Error(
        `Do not pass ${arg.split("=")[0]} to npm run deploy. The deploy sets the tag of the version itself.`,
      );
    }
  }
  return ["deploy", "--tag", versionTag(level), ...extra];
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
  let args;
  try {
    args = deployArgs(`${root}/migrations`, process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const res = await runWrangler(args, { cwd: root, env: process.env, inherit: true });
  process.exit(res.code === 0 ? 0 : 1);
}
