import { json } from "../../http/errors";
import {
  addSuggestedChannels,
  changeChannel,
  changeTemplate,
  channelViews,
  createChannel,
  createTemplate,
  removeChannel,
  removeTemplate,
  templatesAndChannels,
} from "../../links/templates";
import type { AdminApp } from "./index";
import { jsonBody, requireDomainRole } from "./index";

/**
 * UTM templates and channels of a domain (docs/plan-phase-3.md, section 3, Q88). Every
 * member of the domain reads them. Editors and the owner change them. The session and the
 * domain access are checked by the middleware of manageRoutes(), so register these after
 * it. Deleting a template or a channel changes no link.
 */
export function templateRoutes(app: AdminApp): void {
  const editor = requireDomainRole("editor");

  app.get("/domains/:domainId/channels", async (c) => {
    return json({ channels: await channelViews(c.env.DB, c.get("domain").id) });
  });

  app.post("/domains/:domainId/channels", editor, async (c) => {
    const channel = await createChannel(c.env.DB, c.get("domain").id, await jsonBody(c.req.raw));
    return json({ channel }, 201);
  });

  // Adds the six suggested channels (Q71) that the domain does not have.
  app.post("/domains/:domainId/channels/suggested", editor, async (c) => {
    const result = await addSuggestedChannels(c.env.DB, c.get("domain").id);
    return json(result, result.added.length > 0 ? 201 : 200);
  });

  app.patch("/domains/:domainId/channels/:key", editor, async (c) => {
    const channel = await changeChannel(
      c.env.DB,
      c.get("domain").id,
      c.req.param("key"),
      await jsonBody(c.req.raw),
    );
    return json({ channel });
  });

  app.delete("/domains/:domainId/channels/:key", editor, async (c) => {
    await removeChannel(c.env.DB, c.get("domain").id, c.req.param("key"));
    return new Response(null, { status: 204 });
  });

  // The templates, and the channels that their lists name.
  app.get("/domains/:domainId/utm-templates", async (c) => {
    return json(await templatesAndChannels(c.env.DB, c.get("domain").id));
  });

  app.post("/domains/:domainId/utm-templates", editor, async (c) => {
    const template = await createTemplate(
      c.env.DB,
      c.get("domain").id,
      await jsonBody(c.req.raw),
      c.get("session").user_id,
    );
    return json({ template }, 201);
  });

  app.patch("/domains/:domainId/utm-templates/:templateId", editor, async (c) => {
    const template = await changeTemplate(
      c.env.DB,
      c.get("domain").id,
      Number(c.req.param("templateId")),
      await jsonBody(c.req.raw),
    );
    return json({ template });
  });

  app.delete("/domains/:domainId/utm-templates/:templateId", editor, async (c) => {
    await removeTemplate(c.env.DB, c.get("domain").id, Number(c.req.param("templateId")));
    return new Response(null, { status: 204 });
  });
}
