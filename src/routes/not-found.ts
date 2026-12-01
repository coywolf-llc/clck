import { normalizeSlug, slugProblem } from "../../shared/slug";
import { slugsWithPrefix } from "../db/domains";
import type { DomainRow } from "../db/types";
import { redirect } from "../http/errors";
import { escapeHtml, htmlPage } from "../http/html";

/** Number of leading characters that a candidate shares with the requested slug. */
const SIMILAR_PREFIX = 3;
/** Number of candidates that are read and compared. */
const MAX_CANDIDATES = 50;
/** A slug is "similar" when it is at most this many edits from the requested slug. */
const MAX_EDITS = 2;
const MAX_SUGGESTIONS = 5;

/**
 * The Levenshtein distance between two strings: the number of characters to add,
 * remove, or change to get from one to the other. Returns `max + 1` when it is more
 * than `max`.
 */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      );
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
    previous = current;
  }
  return Math.min(previous[b.length] as number, max + 1);
}

/**
 * The candidates that are near the requested slug, best match first (spec section 7).
 * Both sides are compared in lowercase. A shared prefix alone is not a match, so the
 * 404 page cannot be used to list slugs by prefix.
 */
export function nearSlugs(requested: string, candidates: string[]): string[] {
  const target = requested.toLowerCase();
  return candidates
    .map((slug) => ({ slug, edits: editDistance(target, slug.toLowerCase(), MAX_EDITS) }))
    .filter((c) => c.edits <= MAX_EDITS)
    .sort((x, y) => x.edits - y.edits || (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0))
    .slice(0, MAX_SUGGESTIONS)
    .map((c) => c.slug);
}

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
    const slug = normalizeSlug(requested, domain.case_sensitive === 1);
    const candidates = await slugsWithPrefix(
      db,
      domain.id,
      slug.slice(0, SIMILAR_PREFIX),
      MAX_CANDIDATES,
    );
    suggestions = nearSlugs(slug, candidates);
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
