import { checkLink, checkTagList, LinkRuleError } from "../link-rules.ts";
import type { UtmInput } from "../utm.ts";
import type { LinkRowJson } from "./sql.ts";

/**
 * A link of an import, checked with the rules of every link (shared/link-rules.ts) and
 * turned into the row that the link statements of shared/importers/sql.ts read. The admin
 * import route (src/routes/admin-api/import.ts) and the command-line importers both use this
 * function, so a link is checked and stored the same way on both paths.
 */

/** A link as the importer core gives it (`ImportLink`). */
export interface ImportLinkInput {
  slug: string;
  destination: string;
  title: string | null;
  note?: string | null;
  utm?: UtmInput | null;
  /** Null: a new link gets the run's date, a matched link keeps its date. */
  created_at: number | null;
  /** Null: a new link gets 0, a matched link keeps its offset. */
  imported_click_offset: number | null;
  /** The tags of a link of a link-only run: at most 20, with the rules of every tag. */
  tags?: readonly string[] | null;
  /** A tombstone of a link-only run: made as a deleted link, with no tags and the offset 0. */
  deleted?: boolean;
}

export type CheckedImportLink =
  | { ok: true; link: LinkRowJson }
  | { ok: false; code: string; field: string; message: string };

/**
 * The row of a link that passed every rule, or the rule that it breaks. The slug is stored
 * as the domain stores it: lowercase on a domain that is not case-sensitive. Reserved paths
 * are refused in any case (spec section 17). Tags are made lowercase, and a tag two times is
 * one tag. A tombstone keeps no tags.
 *
 * The row has the keys `tags` and `deleted` only when they have a value, so the row of a
 * YOURLS link is the same as before Phase 5.
 */
export function checkImportLink(input: ImportLinkInput, caseSensitive: boolean): CheckedImportLink {
  const check = checkLink(
    {
      slug: input.slug,
      destination: input.destination,
      title: input.title,
      note: input.note ?? null,
      utm: input.utm ?? null,
    },
    caseSensitive,
  );
  if (!check.ok) return check;
  let tags: string[] = [];
  if (input.tags !== undefined && input.tags !== null && input.deleted !== true) {
    try {
      tags = checkTagList(input.tags);
    } catch (e) {
      if (!(e instanceof LinkRuleError)) throw e;
      return { ok: false, code: e.code, field: e.field, message: e.message };
    }
  }
  const u = check.link.utm;
  const link: LinkRowJson = {
    slug: check.link.slug,
    destination: check.link.destination,
    title: check.link.title,
    note: check.link.note,
    utm_source: u.source,
    utm_medium: u.medium,
    utm_campaign: u.campaign,
    utm_term: u.term,
    utm_content: u.content,
    utm_extra: Object.keys(u.extra).length > 0 ? JSON.stringify(u.extra) : null,
    created_at: input.created_at,
    offset: input.deleted === true ? 0 : input.imported_click_offset,
  };
  if (tags.length > 0) link.tags = tags;
  if (input.deleted === true) link.deleted = true;
  return { ok: true, link };
}
