import { readConfig } from "../config";
import type { AppEnv } from "../env";
import { safetyKey } from "../safety/service";

/**
 * True when a step of the checks run is on: link health (`LINK_HEALTH` is not `off`), Safe
 * Browsing (a key is set), or Fathom (a token is set). The admin warns the owner when such an
 * install has no `checks_status`: the second Cron Trigger may be missing.
 *
 * It is in a file of its own because a route reads it. A route must never import the run
 * itself (src/cron/checks.ts): that file loads the link health check, and no code of a request
 * may reach a request to a link destination (Phase 4 review, S5; test/node/outbound-source.test.ts).
 */
export function checksOn(env: AppEnv): boolean {
  const set = (v: unknown) => typeof v === "string" && v.trim() !== "";
  return readConfig(env).linkHealth || safetyKey(env) !== null || set(env.FATHOM_API_TOKEN);
}
