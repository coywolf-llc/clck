import { caseCollisionGroups } from "../plan.ts";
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
  // The same groups as the slug plan (shared/importers/plan.ts).
  return caseCollisionGroups(
    dry.links.map((l) => ({
      key: l.keyword,
      skip: l.reason === "duplicate" || l.destination === null,
    })),
    caseSensitive,
  );
}
