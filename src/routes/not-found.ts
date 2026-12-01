import { normalizeSlug, slugProblem } from "../../shared/slug";
import { similarSlugs } from "../db/domains";
import type { DomainRow } from "../db/types";
import { redirect } from "../http/errors";
import { escapeHtml, htmlPage } from "../http/html";

/** Number of leading characters that "similar" slugs share with the requested one. */
const SIMILAR_PREFIX = 3;

/**
 * The not-found behavior of a domain (spec section 7) for a path that is not a link.
 * `requested` is the first path segment, or null when the path has none to suggest from.
 */
export async function notFound(
  db: D1Database,
  domain: DomainRow,
  requested: string | null,
): Promise<Response> {
  if (domain.not_found_mode === "redirect_root") return redirect("/", 302);
  return notFoundPage(db, domain, requested);
}

/** The 404 page with up to 5 similar slugs. Never redirects (the root uses it too). */
export async function notFoundPage(
  db: D1Database,
  domain: DomainRow,
  requested: string | null,
): Promise<Response> {
  let suggestions: string[] = [];
  if (requested && requested.length >= SIMILAR_PREFIX && slugProblem(requested) === null) {
    const prefix = normalizeSlug(requested, domain.case_sensitive === 1).slice(0, SIMILAR_PREFIX);
    suggestions = await similarSlugs(db, domain.id, prefix);
  }
  let body = "<h1>Link not found</h1>\n<p>There is no link at this address.</p>";
  if (suggestions.length > 0) {
    const items = suggestions
      .map((s) => `<li><a href="/${encodeURIComponent(s)}">/${escapeHtml(s)}</a></li>`)
      .join("\n");
    body += `\n<p>Similar links on this domain:</p>\n<ul>\n${items}\n</ul>`;
  }
  return htmlPage("Link not found", body, 404);
}
