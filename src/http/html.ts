import { pageHeaders, publicPageHeaders } from "./security-headers";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/*
 * The styles of every server-made page. Text has at least 4.5:1 contrast on its background,
 * and borders of controls at least 3:1. Inputs are 16px or larger, so iOS does not zoom.
 */
const STYLE = `
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #17181c; background: #f6f6f3; }
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; min-block-size: 100svh; display: grid; place-items: center; }
main { inline-size: min(36rem, 100% - 2rem); margin-block: 1rem; padding: 2rem; background: #fff; border: 1px solid #e4e4df; border-radius: 14px; }
h1 { font-size: 1.5rem; margin-block: 0 0.75rem; text-wrap: balance; }
p, li { line-height: 1.5; color: #5a5f6b; }
a { color: #2450c4; text-underline-offset: 0.15em; }
:focus-visible { outline: 3px solid #2450c4; outline-offset: 2px; }
label { display: block; font-weight: 600; color: #17181c; margin-block-end: 0.25rem; }
input { display: block; inline-size: 100%; font: inherit; font-size: 1rem; padding: 0.5rem 0.75rem; color: #17181c; background: #fff; border: 1px solid #767b87; border-radius: 8px; }
.error { color: #b42318; font-weight: 600; margin-block: 0.25rem 0.5rem; }
.warning { color: #b42318; }
.button { display: inline-block; margin-block-start: 1rem; padding: 0.625rem 1.25rem; font: inherit; font-weight: 600; color: #fff; background: #2450c4; border: 1px solid #2450c4; border-radius: 8px; text-decoration: none; cursor: pointer; }
.host { color: #17181c; font-size: 1.125rem; margin-block: 0 0.5rem; overflow-wrap: anywhere; }
.url { color: #17181c; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9375rem; overflow-wrap: anywhere; padding: 0.5rem 0.75rem; background: #f6f6f3; border-radius: 8px; }
`;

export interface PageOptions {
  /** The Content-Security-Policy (`PAGE_CSP` when not given). */
  csp?: string;
  /** More headers, for example `Set-Cookie` or `Retry-After`. */
  headers?: Record<string, string>;
  /** More elements for `<head>`, as escaped HTML (for example a `<meta http-equiv="refresh">`). */
  head?: string;
}

/**
 * The HTML document of a server-made page. `head` and `body` must be escaped HTML. `noindex`
 * adds `<meta name="robots" content="noindex">`.
 */
function documentHtml(parts: {
  title: string;
  style: string;
  body: string;
  head?: string | undefined;
  noindex: boolean;
}): string {
  const head = [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    ...(parts.noindex ? ['<meta name="robots" content="noindex">'] : []),
    ...(parts.head ? [parts.head] : []),
  ].join("\n");
  return `<!doctype html>
<html lang="en">
<head>
${head}
<title>${escapeHtml(parts.title)}</title>
<style>${parts.style}</style>
</head>
<body>
<main>
${parts.body}
</main>
</body>
</html>`;
}

/**
 * A small server-made page. `body` must be escaped HTML. No script, and nothing from
 * another host. `X-Robots-Tag: noindex` and `no-store` (`pageHeaders()`).
 */
export function htmlPage(
  title: string,
  body: string,
  status: number,
  options: PageOptions = {},
): Response {
  const html = documentHtml({ title, style: STYLE, body, head: options.head, noindex: true });
  const headers = pageHeaders(options.csp);
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.append(name, value);
  return new Response(html, { status, headers });
}

/**
 * A public page that search engines may index (the link-in-bio page, Q123): status `200`, no
 * `noindex`, and `Cache-Control: public, max-age=60` (`publicPageHeaders()`). `head` and `body`
 * must be escaped HTML, and `style` must be a constant of the code. No script, nothing from
 * another host, and no cookie.
 */
export function publicPage(parts: {
  title: string;
  head: string;
  style: string;
  body: string;
}): Response {
  const html = documentHtml({ ...parts, noindex: false });
  return new Response(html, { status: 200, headers: publicPageHeaders() });
}
