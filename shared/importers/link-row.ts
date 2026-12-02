import { checkLink } from "../link-rules.ts";
import type { UtmInput } from "../utm.ts";
import type { LinkRowJson } from "./sql.ts";

/**
 * A link of an import, checked with the rules of every link (shared/link-rules.ts) and
 * turned into the row that the link statements of shared/importers/sql.ts read. The admin
 * import route (src/routes/admin-api/import.ts) and the command-line importer
 * (scripts/import-yourls.mjs) both use this function, so a link is checked and stored the
 * same way on both paths.
 */

/** A link as the importer core gives it (`ImportLink`), with an optional note. */
export interface ImportLinkInput {
  slug: string;
  destination: string;
  title: string | null;
  note?: string | null;
  utm?: UtmInput | null;
  created_at: number;
  imported_click_offset: number;
}

export type CheckedImportLink =
  | { ok: true; link: LinkRowJson }
  | { ok: false; code: string; field: string; message: string };

/**
 * The row of a link that passed every rule, or the rule that it breaks. The slug is stored
 * as the domain stores it: lowercase on a domain that is not case-sensitive.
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
  const u = check.link.utm;
  return {
    ok: true,
    link: {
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
      offset: input.imported_click_offset,
    },
  };
}
