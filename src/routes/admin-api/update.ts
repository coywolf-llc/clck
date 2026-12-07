import { writeUpdateCheck } from "../../db/release";
import { json } from "../../http/errors";
import { onlyKnownFields, ServiceError } from "../../links/service";
import type { AdminApp } from "./index";
import { jsonBody, requireFresh, requireSession } from "./index";

/**
 * The owner's switch of the update check (docs/spec.md section 12, "The version of CLCK"). The
 * check is on for every install; the owner can turn it off and on again. A change needs a
 * session younger than 15 minutes and writes an audit row. The state and the last result are
 * in `/admin/api/me`. This route sends no request: only the checks run asks GitHub
 * (src/cron/release.ts).
 */
export function updateRoutes(app: AdminApp): void {
  app.use("/update-check", requireSession("owner"));

  app.put("/update-check", requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw, 8 * 1024);
    onlyKnownFields(body, ["on"]);
    if (typeof body.on !== "boolean") {
      throw new ServiceError(400, "invalid_request", "on must be true or false.", "on");
    }
    const changed = await writeUpdateCheck(c.env.DB, body.on, {
      userId: c.get("session").user_id,
      ua: c.get("ua"),
      now: Date.now(),
    });
    return json({ on: body.on, changed });
  });
}
