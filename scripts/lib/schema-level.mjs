// The schema level of a version of the Worker: the number of the last migration that its code
// knows (`migrations/0017_….sql` is level 17). `npm run deploy` marks each new version with it,
// as the version's tag, and `npm run cf -- rollback` reads the mark of the version that it
// goes back to.
//
// Why a tag: `wrangler deploy --tag` stores it on the version itself (the annotation
// `workers/tag`), and `wrangler versions view <id> --json` returns it. A message
// (`--message`) is also copied to the deployment and is replaced by the text of a rollback, so
// it is a weaker mark. A version that another command made (a secret change, the dashboard, a
// plain `wrangler deploy`) has no tag: it counts as "no mark".

import { readdirSync } from "node:fs";

/** The first schema level whose code knows the link rules (migration 0011, Phase 4). */
export const LINK_RULES_LEVEL = 11;

/**
 * The first schema level whose code knows apps (migration 0020, Phase 6): the hold on the links
 * that apps made (`links.app_hold`), OAuth, and the hosted MCP endpoint.
 */
export const APP_HOLDS_LEVEL = 20;

const TAG = /^clck-schema-(\d{4})$/;

/** The highest migration number in a folder, or null when it has no migration. */
export function schemaLevel(dir, readdir = readdirSync) {
  let level = null;
  for (const name of readdir(dir)) {
    const m = /^(\d{4})_[A-Za-z0-9_]+\.sql$/.exec(name);
    if (m) level = Math.max(level ?? 0, Number(m[1]));
  }
  return level;
}

/** The tag of a version with this schema level, for example `clck-schema-0017`. */
export function versionTag(level) {
  if (!Number.isSafeInteger(level) || level < 1 || level > 9999) {
    throw new Error("The schema level must be a number from 1 to 9999.");
  }
  return `clck-schema-${String(level).padStart(4, "0")}`;
}

/** The schema level of a version tag, or null for a missing tag or any other text. */
export function tagLevel(tag) {
  if (typeof tag !== "string") return null;
  const m = TAG.exec(tag);
  if (!m) return null;
  const level = Number(m[1]);
  return level >= 1 ? level : null;
}
