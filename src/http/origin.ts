import type { AppEnv } from "../env";
import { jsonError } from "./errors";
import { adminOrigin } from "./host";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The admin API checks every request that changes data (spec section 10):
 * - `Origin` must be the admin origin (`https://<PRIMARY_DOMAIN>`).
 * - The body must be JSON (`Content-Type: application/json`), so a plain HTML form
 *   from another site cannot send the request.
 * Returns an error response, or null when the request may go on.
 */
export function checkOrigin(request: Request, env: AppEnv, url: URL): Response | null {
  if (SAFE_METHODS.has(request.method)) return null;
  const origin = request.headers.get("Origin");
  if (origin === null || origin !== adminOrigin(env, url)) {
    return jsonError(403, "bad_origin", "This request must come from the admin interface.");
  }
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    return jsonError(415, "json_required", "Send the request body as JSON.");
  }
  return null;
}
