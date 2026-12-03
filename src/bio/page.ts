import { type BioLinkView, bioDescription, bioLinks } from "../../shared/bio";
import type { BioPublicRow } from "../db/bio";
import { escapeHtml, publicPage } from "../http/html";

/**
 * The public link-in-bio page of a domain (docs/plan-phase-4.md, section 3, "Link-in-bio page",
 * Q122, Q123), at `/` when the root of the domain is `bio` and the page is published.
 *
 * - HTML made here, with every value escaped (`escapeHtml()`): a heading, the text of the page,
 *   and a list of links. Text only: no image, no theme, no HTML, no Markdown of a user.
 * - A short-link item goes to `/<slug>` on the same domain, so its click is counted like every
 *   click, with the page as the referrer. A URL item goes straight to its URL.
 * - `<title>`, a description, a canonical URL, and Open Graph tags. No `noindex`: the page is
 *   meant to be found.
 * - `PAGE_CSP` (no script, inline styles only, nothing from another host), `Cache-Control:
 *   public, max-age=60`, no cookie, and no counter of views: the page writes nothing.
 * - User text has `dir="auto"`, so a title in a right-to-left script shows the right way.
 *
 * This file makes no request to another host and no write (a test checks both).
 */

/** What the page shows. `links` comes from `bioLinks()` of shared/bio.ts. */
export interface PublicBio {
  title: string;
  intro: string | null;
  links: BioLinkView[];
}

/** The page of the rows of `bioRootStatement()`, or null when there is no published page. */
export function publicBioOf(rows: readonly BioPublicRow[]): PublicBio | null {
  const first = rows[0];
  if (!first) return null;
  const items = rows.flatMap((r) =>
    r.label === null ? [] : [{ label: r.label, slug: r.slug, url: r.url }],
  );
  return { title: first.title, intro: first.intro, links: bioLinks(items) };
}

/*
 * The styles of the page. Text has at least 4.5:1 contrast on its background, the border of a
 * link at least 3:1, and every link is at least 44px high. It fits at 320px: the card has a
 * smaller padding on a narrow screen, and long words wrap.
 */
const BIO_STYLE = `
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #17181c; background: #f6f6f3; }
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; min-block-size: 100svh; display: grid; justify-items: center; align-content: start; }
main { inline-size: min(36rem, 100% - 2rem); margin-block: clamp(1rem, 6vw, 3rem); padding: clamp(1.25rem, 5vw, 2rem); background: #fff; border: 1px solid #e4e4df; border-radius: 14px; }
h1 { font-size: 1.5rem; line-height: 1.25; margin-block: 0 0.75rem; text-align: center; text-wrap: balance; overflow-wrap: anywhere; }
.intro { margin-block: 0 1.25rem; line-height: 1.5; color: #5a5f6b; text-align: center; white-space: pre-line; overflow-wrap: anywhere; text-wrap: pretty; }
.links { display: flex; flex-direction: column; gap: 0.75rem; margin: 0; padding: 0; list-style: none; }
.links a { display: flex; align-items: center; justify-content: center; min-block-size: 2.75rem; padding: 0.625rem 1rem; color: #17181c; background: #fff; border: 1px solid #767b87; border-radius: 10px; font-weight: 600; line-height: 1.35; text-align: center; text-decoration: none; overflow-wrap: anywhere; }
.links a:hover { background: #eaf0fd; border-color: #2450c4; text-decoration: underline; text-underline-offset: 0.15em; }
:focus-visible { outline: 3px solid #2450c4; outline-offset: 2px; }
@media (forced-colors: active) { .links a { border-color: LinkText; } }
`;

/** The `<head>` elements of the page, escaped. `canonical` is the URL of the root. */
function headHtml(page: PublicBio, canonical: string): string {
  const description = bioDescription(page.intro);
  const meta = (attr: "name" | "property", name: string, content: string) =>
    `<meta ${attr}="${name}" content="${escapeHtml(content)}">`;
  return [
    '<meta name="color-scheme" content="light">',
    ...(description ? [meta("name", "description", description)] : []),
    `<link rel="canonical" href="${escapeHtml(canonical)}">`,
    meta("property", "og:type", "website"),
    meta("property", "og:title", page.title),
    ...(description ? [meta("property", "og:description", description)] : []),
    meta("property", "og:url", canonical),
  ].join("\n");
}

/** The `<main>` content of the page, escaped. */
export function bioBodyHtml(page: PublicBio): string {
  const parts = [`<h1 dir="auto">${escapeHtml(page.title)}</h1>`];
  if (page.intro) parts.push(`<p class="intro" dir="auto">${escapeHtml(page.intro)}</p>`);
  if (page.links.length > 0) {
    // `role="list"`: Safari drops the list semantics of a list with `list-style: none`.
    const items = page.links.map((l) => {
      const rel = l.external ? ' rel="noopener"' : "";
      return `<li><a href="${escapeHtml(l.href)}"${rel} dir="auto">${escapeHtml(l.label)}</a></li>`;
    });
    parts.push(`<ul class="links" role="list">\n${items.join("\n")}\n</ul>`);
  }
  return parts.join("\n");
}

/** The response of the page. `canonical` is the URL of the root of the domain. */
export function bioPageResponse(page: PublicBio, canonical: string): Response {
  return publicPage({
    title: page.title,
    head: headHtml(page, canonical),
    style: BIO_STYLE,
    body: bioBodyHtml(page),
  });
}
