import { normalizeSlug, slugProblem } from "../../shared/slug";
import { slugsWithPrefix } from "../db/domains";
import type { Reader } from "../db/replica";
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
 * The not-found behavior of a domain (spec section 7) for a path that is not a link, or for a
 * link that does not redirect (Phase 4: expired, at its click limit, and the other cases of
 * src/links/resolve.ts, Q125). `requested` is the first path segment, or null when the path
 * has none to suggest from. `now` is the time of the request: links that are expired or at
 * their limit then are not suggested. A visitor's request passes its session reader
 * (src/db/replica.ts): the suggestions can then come from a replica and lag behind a change.
 */
export async function notFound(
  db: Reader,
  domain: DomainRow,
  requested: string | null,
  now: number = Date.now(),
): Promise<Response> {
  if (domain.not_found_mode === "redirect_root") return redirect("/", 302);
  return notFoundPage(db, domain, requested, now);
}

/**
 * The 404 page with up to 5 similar slugs. Never redirects (the root uses it too). A slug that
 * no longer redirects is not suggested (`slugsWithPrefix()`), and neither is the requested slug
 * itself: a link that is there but does not redirect for this request (for example a limited
 * link on a day when clicks are stopped) would point to itself.
 */
export async function notFoundPage(
  db: Reader,
  domain: DomainRow,
  requested: string | null,
  now: number = Date.now(),
): Promise<Response> {
  let suggestions: string[] = [];
  if (requested && requested.length >= SIMILAR_PREFIX && slugProblem(requested) === null) {
    const slug = normalizeSlug(requested, domain.case_sensitive === 1);
    const candidates = await slugsWithPrefix(
      db,
      domain.id,
      slug.slice(0, SIMILAR_PREFIX),
      MAX_CANDIDATES,
      now,
    );
    suggestions = nearSlugs(
      slug,
      candidates.filter((c) => c !== slug),
    );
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
