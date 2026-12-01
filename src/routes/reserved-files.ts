const ROBOTS = `User-agent: *
Disallow: /admin
Disallow: /login
Disallow: /api
Disallow: /yourls-api.php
`;

/** `/robots.txt`: allow all, but not the app's own paths. */
export function robotsTxt(): Response {
  return new Response(ROBOTS, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** `/favicon.ico`: reserved, and returns 404. */
export function favicon(): Response {
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
}
