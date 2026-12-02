import { checkLink } from "../link-rules.ts";
import { normalizeSlug, slugProblem } from "../slug.ts";
import type { MappedDestination } from "./map.ts";
import type { ExistingLink, ExistingLinks, YourlsReservation } from "./types.ts";
import { isSequentialKeyword } from "./yourls/keywords.ts";

/**
 * The slug plan that every importer shares (docs/plan-phase-5.md, section 3), taken out of
 * shared/importers/yourls/index.ts with no change in behavior for YOURLS. It decides, for each
 * row of a file, the slug and what the import does with it:
 *
 * | Case                                                         | Action                      |
 * |--------------------------------------------------------------|-----------------------------|
 * | The same key two times in the file                           | The first row is used. The  |
 * |                                                              | others: skip, `duplicate`   |
 * | A destination that cannot be imported                        | skip, `invalid_destination` |
 * | A reserved path, in any case (shared/reserved.ts)            | skip (default) or rename    |
 * |                                                              | with `-1`, `reserved`       |
 * | A slug that CLCK does not allow (characters, `.`, `..`, `~`) | skip (default) or rename,   |
 * |                                                              | `invalid_slug`. Over 100    |
 * |                                                              | characters: a rename cannot |
 * |                                                              | fix it (`cannot_rename`)    |
 * | Keys that differ only in case, on a domain that is not       | The owner picks the key     |
 * | case-sensitive                                               | that keeps the slug. The    |
 * |                                                              | others: skip or rename,     |
 * |                                                              | `case_collision`. No pick:  |
 * |                                                              | the import cannot start     |
 * | A link of the run's own kind, the same destination, live     | `match`                     |
 * | The same, with another destination, and the click counts set | `match`,                    |
 * | to 0 (`anyDestination`)                                      | `other_destination`: only   |
 * |                                                              | its count changes           |
 * | Another link (another kind or destination)                   | keep, `other_link`          |
 * | A deleted link                                               | keep, `deleted`             |
 * | A slug that YOURLS gave out and that is not a link (Q54)     | skip, `yourls_reserved`     |
 * | A link that breaks another rule of every link                | skip, `rule`                |
 *
 * A tombstone row (a Bitly link that is deleted at Bitly) is made only on a free slug. A
 * tombstone of the run's own kind with the same destination is `match` (a second run of the
 * same file), and every other link on the slug is `keep`. A tombstone is never renamed: a
 * tombstone on another slug protects no old address, and every run would make one more
 * (`admin-1`, `admin-2`, …). It is skipped, with the reason of its key.
 *
 * A renamed row finds the link of an earlier import of its key (the run's own kind and the
 * same destination) on `key-1`: live, it is `match`; deleted by the owner, it is `keep` with
 * the reason `deleted`, so a deleted link is never made again on `key-2`.
 *
 * No database and no runtime API: the admin runs it in the browser's Web Worker, and the CLI
 * in Node.js.
 */

/** What happens to a row of the file. */
export type SlugAction = "create" | "rename" | "match" | "keep" | "skip";

/** Why a row is renamed, kept, or skipped. */
export type SlugReason =
  | "duplicate"
  | "invalid_destination"
  | "reserved"
  | "invalid_slug"
  | "cannot_rename"
  | "case_collision"
  | "deleted"
  | "other_link"
  /** Matched for its click count only: the link has another destination in CLCK (`reset`). */
  | "other_destination"
  | "rule"
  | "yourls_reserved";

/** One row of a file, as the plan needs it. */
export interface SlugPlanEntry {
  /** The slug as the file has it: a YOURLS keyword, a CSV slug, or a Bitly back-half. */
  key: string;
  destination: MappedDestination;
  title: string | null;
  note?: string | null;
  /** A tombstone: made as a deleted link, only on a free slug. */
  deleted?: boolean;
  /**
   * The importer skips the row for a reason of its own (a cell that breaks a rule, a Bitly
   * link that is deleted and the setting "Skip"). The row is planned as `skip` with no reason
   * (the importer gives its own). Its key is still taken, so no renamed slug lands on it, and
   * it is in no case collision group.
   */
  skip?: boolean;
}

/** The owner's choices for the rows that need one. */
export interface SlugChoices {
  /** Keys that are reserved paths. Default `skip`. */
  reserved?: "skip" | "rename";
  /** Keys with characters that CLCK does not allow. Default `skip`. */
  invalid?: "skip" | "rename";
  /**
   * Case collisions on a domain that is not case-sensitive, by the lowercase slug: the key
   * that keeps the slug, and what happens to the others.
   */
  caseCollisions?: Record<string, { keep: string; others: "skip" | "rename" }>;
}

/** The links of the run's own kind (shared/importers/sql.ts, `kindTarget`). */
export interface OwnKind {
  source: string;
  importKind: string | null;
}

export interface SlugPlanContext {
  /** The domain's `case_sensitive` setting. */
  caseSensitive: boolean;
  /** The links that exist on the domain, by stored slug. */
  existing?: ExistingLinks;
  /** The source and the import kind that a match needs: the run's own kind. */
  own: OwnKind;
  /** YOURLS keyword numbers of the domain (Q54). Only a link-only run passes them. */
  reservation?: YourlsReservation | null;
  /**
   * A link-only run with the click counts set to 0 (`reset`, Q132): a live link of the run's
   * own kind matches also when the owner changed its destination in CLCK. Only its count
   * changes (`other_destination`). Without this, such a link could never go back to 0.
   */
  anyDestination?: boolean;
}

/** What the plan does with one row, in the order of the file. */
export interface SlugPlanItem {
  /** The slug as stored. Null when the row is skipped. */
  slug: string | null;
  action: SlugAction;
  reason: SlugReason | null;
}

/** A case collision group: keys that are the same in lowercase, and the owner's pick. */
export interface PlanCollision {
  /** The slug that the keys share, in lowercase. */
  slug: string;
  /** The keys of the group, in the order of the file. */
  keywords: string[];
  keep: string | null;
  others: "skip" | "rename" | null;
}

export interface SlugPlan {
  items: SlugPlanItem[];
  collisions: PlanCollision[];
  /** A group has no valid pick: the import cannot start. */
  unresolvedCollisions: boolean;
}

/** True when an existing link has the run's own source and import kind. */
export function isOwnLink(existing: ExistingLink, own: OwnKind): boolean {
  return existing.source === own.source && (existing.importKind ?? null) === own.importKind;
}

/** A key that can take part in a case collision: not a duplicate, a valid destination and slug. */
export interface CollisionCandidate {
  key: string;
  skip: boolean;
}

/**
 * The case collision groups of a file: keys that can be imported and are the same in
 * lowercase, on a domain that is not case-sensitive. In the order of the file.
 */
export function caseCollisionGroups(
  candidates: Iterable<CollisionCandidate>,
  caseSensitive: boolean,
): { slug: string; keywords: string[] }[] {
  if (caseSensitive) return [];
  const groups = new Map<string, string[]>();
  for (const c of candidates) {
    if (c.skip || slugProblem(c.key) !== null) continue;
    const key = c.key.toLowerCase();
    const list = groups.get(key);
    if (list) list.push(c.key);
    else groups.set(key, [c.key]);
  }
  return [...groups]
    .filter(([, keywords]) => keywords.length > 1)
    .map(([slug, keywords]) => ({ slug, keywords }));
}

/** What happens to each row, in the order of the file. */
export function planSlugs(
  entries: readonly SlugPlanEntry[],
  choices: SlugChoices,
  ctx: SlugPlanContext,
): SlugPlan {
  const cs = ctx.caseSensitive;
  // Every key of the file is taken, also one that is skipped (docs/plan-phase-2.md).
  const taken = new Set<string>();
  const seen = new Set<string>();
  const duplicate = new Set<number>();
  entries.forEach((e, i) => {
    if (seen.has(e.key)) duplicate.add(i);
    seen.add(e.key);
    taken.add(normalizeSlug(e.key, cs));
  });
  const isTaken = (slug: string) => taken.has(slug) || ctx.existing?.get(slug) !== undefined;

  /**
   * `key-1`, `key-2`, … : the first that is free and valid. A link of an earlier import of
   * the same key (the run's own kind and the same destination) is not taken: the import
   * finds it (`found`), so a second import does not make `key-2`. Also when the owner deleted
   * that link: a deleted link is never made again on another slug.
   */
  const rename = (
    key: string,
    destination: string,
  ): { slug: string; found: "none" | "live" | "deleted" } | null => {
    for (let n = 1; n <= 1000; n++) {
      const candidate = `${key}-${n}`;
      if (slugProblem(candidate) !== null) return null;
      const slug = normalizeSlug(candidate, cs);
      if (taken.has(slug)) continue;
      const existing = ctx.existing?.get(slug);
      const earlier =
        existing !== undefined &&
        isOwnLink(existing, ctx.own) &&
        existing.destination === destination;
      if (!isTaken(slug) || earlier) {
        taken.add(slug);
        return { slug, found: !earlier ? "none" : existing.deleted ? "deleted" : "live" };
      }
    }
    return null;
  };

  // Case collisions: keys that can be imported and are the same in lowercase.
  const collisions: PlanCollision[] = [];
  let unresolvedCollisions = false;
  for (const g of caseCollisionGroups(
    entries.map((e, i) => ({
      key: e.key,
      skip: duplicate.has(i) || !e.destination.ok || e.skip === true,
    })),
    cs,
  )) {
    const choice = choices.caseCollisions?.[g.slug];
    const ok = choice !== undefined && g.keywords.includes(choice.keep);
    if (!ok) unresolvedCollisions = true;
    collisions.push({
      slug: g.slug,
      keywords: g.keywords,
      keep: ok ? choice.keep : null,
      others: ok ? choice.others : null,
    });
  }
  const collisionOf = new Map(collisions.map((c) => [c.slug, c]));

  const items = entries.map((e, i): SlugPlanItem => {
    let action: SlugAction = "create";
    let reason: SlugReason | null = null;
    let slug: string | null = null;
    let renamed = false;
    const problem = slugProblem(e.key);
    const group = !cs && problem === null ? collisionOf.get(e.key.toLowerCase()) : undefined;
    const tombstone = e.deleted === true;

    /** The renamed slug of a row, and what the rename found there. `why`: the reason of the key. */
    const renameRow = (why: SlugReason): SlugPlanItem => {
      const r = rename(e.key, e.destination.ok ? e.destination.destination : "");
      if (!r) return { slug: null, action: "skip", reason: "cannot_rename" };
      if (r.found === "live") return { slug: r.slug, action: "match", reason: why };
      // The owner deleted the link of the earlier import: it stays deleted.
      if (r.found === "deleted") return { slug: r.slug, action: "keep", reason: "deleted" };
      return { slug: r.slug, action: "rename", reason: why };
    };

    if (e.skip === true) {
      action = "skip";
    } else if (duplicate.has(i)) {
      action = "skip";
      reason = "duplicate";
    } else if (!e.destination.ok) {
      action = "skip";
      reason = "invalid_destination";
    } else if (problem !== null) {
      reason = problem === "reserved" ? "reserved" : "invalid_slug";
      const choice = (problem === "reserved" ? choices.reserved : choices.invalid) ?? "skip";
      action = "skip";
      // A tombstone is never renamed (see above).
      if (choice === "rename" && !tombstone) {
        ({ slug, action, reason } = renameRow(reason));
        renamed = slug !== null;
      }
    } else if (group && group.keep !== e.key) {
      reason = "case_collision";
      action = "skip";
      if (group.keep !== null && group.others === "rename" && !tombstone) {
        ({ slug, action, reason } = renameRow(reason));
        renamed = slug !== null;
      }
    } else {
      slug = normalizeSlug(e.key, cs);
    }

    // A slug that is a CLCK link already. A renamed slug is a free slug, or the link of an
    // earlier import of this key (matched above).
    if (slug !== null && !renamed && e.destination.ok) {
      const existing = ctx.existing?.get(slug);
      if (tombstone && existing) {
        // An import never changes a link into a tombstone, and never makes a tombstone live.
        const same =
          existing.deleted &&
          isOwnLink(existing, ctx.own) &&
          existing.destination === e.destination.destination;
        action = same ? "match" : "keep";
        reason = same ? null : existing.deleted ? "deleted" : "other_link";
      } else if (existing?.deleted) {
        action = "keep";
        reason = "deleted";
      } else if (existing) {
        const own = isOwnLink(existing, ctx.own);
        const same = own && existing.destination === e.destination.destination;
        if (same) {
          action = "match";
          reason = null;
        } else if (own && ctx.anyDestination === true) {
          // `reset`: the count of the link goes to 0, and nothing else of it changes.
          action = "match";
          reason = "other_destination";
        } else {
          action = "keep";
          reason = "other_link";
        }
      } else if (
        ctx.reservation &&
        isSequentialKeyword(slug, ctx.reservation.nextId, ctx.reservation.convert, cs)
      ) {
        // YOURLS gave this keyword out, and it is not a link (Q54): the links service refuses
        // it too, so a deleted YOURLS link never points to a new place.
        action = "skip";
        reason = "yourls_reserved";
      }
    }

    // The last gate: the rules of every link (shared/link-rules.ts).
    if ((action === "create" || action === "rename" || action === "match") && slug !== null) {
      const destination = e.destination.ok ? e.destination.destination : "";
      const utm = e.destination.ok ? e.destination.utm : null;
      const check = checkLink({ slug, destination, title: e.title, note: e.note, utm }, cs);
      if (!check.ok) {
        action = "skip";
        reason = "rule";
      }
    }

    return { slug: action === "skip" ? null : slug, action, reason };
  });
  return { items, collisions, unresolvedCollisions };
}
