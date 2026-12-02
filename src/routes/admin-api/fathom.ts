import { isFathomSiteId } from "../../../shared/schemas";
import { type FathomFailure, fathomToken, listEvents, listSites } from "../../fathom/client";
import { json, jsonError } from "../../http/errors";
import { outboundRuntime } from "../../outbound/fetch";
import type { AdminApp } from "./index";
import { requireSession } from "./index";

/**
 * The Fathom lists of the owner (docs/plan-phase-4.md, section 3, "Admin API", Q121): the sites
 * that the token can list, and the event names of a site, read from the Fathom API in the
 * owner's request. The owner picks the site and the conversion event of a domain from them, or
 * types a site ID (`PATCH /domains/:domainId`).
 *
 * - Owner only. `409` (`no_token`) without `FATHOM_API_TOKEN`.
 * - Each list is one read request to Fathom through src/fathom/client.ts, with the fixed headers
 *   of src/outbound/fetch.ts. Fathom counts it as one pageview of the account.
 * - A "Read some sites" token cannot list the sites of the account (Fathom's docs): the answer
 *   is `409` (`fathom_cannot_list`), and the admin asks for the site ID. The event list of a
 *   typed ID shows that the token can read the site.
 * - The token is never in an answer, and an error is a fixed code and text.
 */

/** The answer to a failed list call: a fixed code and text. */
function fathomError(code: FathomFailure, list: "sites" | "events"): Response {
  switch (code) {
    case "auth":
      return jsonError(
        502,
        "fathom_auth",
        "Fathom refused the token. Check FATHOM_API_TOKEN: npm run cf -- secrets set FATHOM_API_TOKEN",
      );
    case "forbidden":
      return list === "sites"
        ? jsonError(
            409,
            "fathom_cannot_list",
            "This token cannot list the sites of the Fathom account. Type the site ID instead.",
          )
        : jsonError(409, "fathom_forbidden", "The token cannot read this Fathom site.");
    case "site":
      return jsonError(
        404,
        "fathom_site_not_found",
        "Fathom has no such site, or the token cannot read it.",
      );
    case "rate":
      return jsonError(
        429,
        "fathom_rate",
        "Fathom's rate limit was reached. Try again in a few minutes.",
      );
    default:
      return jsonError(502, "fathom_error", "Fathom did not answer. Try again later.");
  }
}

function noToken(): Response {
  return jsonError(
    409,
    "no_token",
    "Fathom is not set up. Set the token first: npm run cf -- secrets set FATHOM_API_TOKEN",
  );
}

export function fathomRoutes(app: AdminApp): void {
  app.use("/fathom/*", requireSession("owner"));

  app.get("/fathom/sites", async (c) => {
    const token = fathomToken(c.env);
    if (token === null) return noToken();
    const result = await listSites({ token, runtime: outboundRuntime });
    if (!result.ok) return fathomError(result.code, "sites");
    return json({ sites: result.value.sites, more: result.value.more });
  });

  app.get("/fathom/sites/:siteId/events", async (c) => {
    const siteId = c.req.param("siteId");
    if (!isFathomSiteId(siteId)) {
      return jsonError(
        400,
        "invalid_fathom_site",
        "A Fathom site ID has 1 to 32 letters and digits only, for example CDBUGS.",
      );
    }
    const token = fathomToken(c.env);
    if (token === null) return noToken();
    const result = await listEvents(siteId, { token, runtime: outboundRuntime });
    if (!result.ok) return fathomError(result.code, "events");
    return json({ events: result.value.events, more: result.value.more });
  });
}
