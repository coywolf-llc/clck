import { isFresh } from "../../auth/sessions";
import { json, jsonError } from "../../http/errors";
import { onlyKnownFields } from "../../links/service";
import {
  changeNeedsFresh,
  changeWebhook,
  createWebhook,
  getWebhookWithUrl,
  listDeliveryViews,
  listWebhookViews,
  newWebhookSecret,
  removeWebhook,
  sendTestEvent,
} from "../../webhooks/service";
import type { AdminApp } from "./index";
import { jsonBody, requireFresh, requireOwner } from "./index";

/**
 * Webhooks of a domain (docs/plan-phase-3.md, section 3, "Admin API", Q88, Q95). Only the
 * owner. The session and the domain access are checked by the middleware of manageRoutes(),
 * so register these after it.
 *
 * - A fresh session (15 minutes) to make a webhook, to see its full URL, to make a new
 *   secret, and for a change of the URL or the events or turning it on.
 * - Turning a webhook off and deleting it need no fresh session: they only take access
 *   away. A delete needs the typed host, checked here on the server.
 * - The list and the deliveries have no secret and no full URL.
 * - A body with a field that the route does not know is refused with `400 unknown_field`.
 */
export function webhookRoutes(app: AdminApp): void {
  const id = (value: string): number => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : -1;
  };
  // For a route that takes no field: no body, or `{}`. Any field is `400 unknown_field`.
  const noFields = async (request: Request): Promise<void> => {
    if ((await request.clone().text()).trim() !== "") onlyKnownFields(await jsonBody(request), []);
  };
  const audit = (c: { get(k: "session"): { user_id: number }; get(k: "ua"): string | null }) => ({
    userId: c.get("session").user_id,
    ua: c.get("ua"),
    now: Date.now(),
  });

  app.get("/domains/:domainId/webhooks", requireOwner, async (c) => {
    return json({ webhooks: await listWebhookViews(c.env.DB, c.get("domain").id) });
  });

  app.post("/domains/:domainId/webhooks", requireOwner, requireFresh, async (c) => {
    const body = await jsonBody(c.req.raw);
    onlyKnownFields(body, ["name", "url", "events"]);
    const made = await createWebhook(c.env, c.get("domain").id, body, audit(c));
    return json(made, 201);
  });

  // One webhook with its full URL (decrypted). Never the secret.
  app.get("/domains/:domainId/webhooks/:webhookId", requireOwner, requireFresh, async (c) => {
    return json({
      webhook: await getWebhookWithUrl(c.env, c.get("domain").id, id(c.req.param("webhookId"))),
    });
  });

  app.patch("/domains/:domainId/webhooks/:webhookId", requireOwner, async (c) => {
    const body = await jsonBody(c.req.raw);
    onlyKnownFields(body, ["name", "url", "events", "active"]);
    if (changeNeedsFresh(body) && !isFresh(c.get("session"))) {
      return jsonError(
        403,
        "reauth_required",
        "For your security, sign in again to make this change.",
      );
    }
    const webhook = await changeWebhook(
      c.env,
      c.get("domain").id,
      id(c.req.param("webhookId")),
      body,
      audit(c),
    );
    return json({ webhook });
  });

  // A new secret. It is in the answer this one time. The old one stops at once.
  app.post(
    "/domains/:domainId/webhooks/:webhookId/secret",
    requireOwner,
    requireFresh,
    async (c) => {
      // The server makes the secret. A body with a field (a secret of the client) is refused.
      await noFields(c.req.raw);
      const made = await newWebhookSecret(
        c.env,
        c.get("domain").id,
        id(c.req.param("webhookId")),
        audit(c),
      );
      return json(made);
    },
  );

  // "Send test event": sent now, through the outbox. The answer has the status or the code.
  app.post("/domains/:domainId/webhooks/:webhookId/test", requireOwner, async (c) => {
    await noFields(c.req.raw);
    const result = await sendTestEvent(c.env, c.get("domain").id, id(c.req.param("webhookId")));
    return json({ result });
  });

  // The last 20 deliveries: event, time, attempts, status, code. No body.
  app.get("/domains/:domainId/webhooks/:webhookId/deliveries", requireOwner, async (c) => {
    return json({
      deliveries: await listDeliveryViews(
        c.env.DB,
        c.get("domain").id,
        id(c.req.param("webhookId")),
      ),
    });
  });

  // Delete: `{ "confirm": "<host of the webhook>" }`. The audit row is written first (Q95).
  // 204 when the webhook is deleted. 202 with `{ "removed": false }` when deliveries are
  // left: a request deletes a limited number of rows, and the same request again goes on.
  app.delete("/domains/:domainId/webhooks/:webhookId", requireOwner, async (c) => {
    const body = await jsonBody(c.req.raw);
    onlyKnownFields(body, ["confirm"]);
    const removed = await removeWebhook(
      c.env,
      c.get("domain").id,
      id(c.req.param("webhookId")),
      body.confirm,
      audit(c),
    );
    if (!removed) return json({ removed: false }, 202);
    return new Response(null, { status: 204 });
  });
}
