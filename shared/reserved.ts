/**
 * Reserved first path segments (spec section 5). They are never slugs, in any case.
 * The root (`/`) is also reserved: an empty slug is never valid.
 * One list for the UI, the REST API, the YOURLS API, and the importers.
 */
export const RESERVED_SEGMENTS = [
  "login",
  "admin",
  "api",
  "yourls-api.php",
  "_health",
  "robots.txt",
  "favicon.ico",
  // Phase 6 (Q151): the OAuth metadata. The OAuth paths are under /api and /admin, and the
  // MCP endpoint is /api/mcp, so no other segment is reserved for them.
  ".well-known",
] as const;

/** The reserved paths as users see them, for help text in the admin. */
export const RESERVED_PATHS = [
  "/",
  "/login",
  "/admin",
  "/api",
  "/yourls-api.php",
  "/_health",
  "/robots.txt",
  "/favicon.ico",
  "/.well-known",
] as const;

/** The canonical (lowercase) reserved segment that matches, or undefined. */
export function reservedSegment(segment: string): string | undefined {
  const lower = segment.toLowerCase();
  return RESERVED_SEGMENTS.find((r) => r === lower);
}

/** True when a slug is a reserved path, compared without case. */
export function isReservedSlug(slug: string): boolean {
  return slug === "" || reservedSegment(slug) !== undefined;
}
