import { pageHeaders } from "./security-headers";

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

const STYLE = `
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #17181c; background: #f6f6f3; }
body { margin: 0; min-block-size: 100svh; display: grid; place-items: center; }
main { max-inline-size: 36rem; padding: 2rem; background: #fff; border: 1px solid #e4e4df; border-radius: 14px; }
h1 { font-size: 1.5rem; margin-block: 0 0.75rem; }
p, li { line-height: 1.5; color: #5a5f6b; }
a { color: #2450c4; text-underline-offset: 0.15em; }
`;

/** A small server-made page. `body` must be escaped HTML. */
export function htmlPage(title: string, body: string, status: number): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
  return new Response(html, { status, headers: pageHeaders() });
}
