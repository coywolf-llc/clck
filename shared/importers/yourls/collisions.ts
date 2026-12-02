import { slugProblem } from "../../slug.ts";
import type { YourlsDryRun } from "./index.ts";

/**
 * The case collision groups of a dry run: keywords that can be imported and are the same in
 * lowercase, on a domain that is not case-sensitive. The owner chooses for each group which
 * keyword keeps the slug (`choices.caseCollisions`). The admin (admin/src/import/engine.ts)
 * and the command-line importer (scripts/import-yourls.mjs) both list the groups with this
 * function, so the same choices give the same settings and the same fingerprint.
 */

export interface CollisionGroup {
  /** The slug that the keywords share, in lowercase. */
  slug: string;
  /** The keywords of the group, in the order of the dump. */
  keywords: string[];
}

/** Every case collision group of a dry run, in the order of the dump. */
export function collisionGroups(dry: YourlsDryRun, caseSensitive: boolean): CollisionGroup[] {
  if (caseSensitive) return [];
  const groups = new Map<string, string[]>();
  for (const l of dry.links) {
    if (l.reason === "duplicate" || l.destination === null || slugProblem(l.keyword) !== null) {
      continue;
    }
    const key = l.keyword.toLowerCase();
    const list = groups.get(key);
    if (list) list.push(l.keyword);
    else groups.set(key, [l.keyword]);
  }
  return [...groups]
    .filter(([, keywords]) => keywords.length > 1)
    .map(([slug, keywords]) => ({ slug, keywords }));
}
