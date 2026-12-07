import { json } from "../../http/errors";
import { changeSite, createSite, editorSiteViews, removeSite, siteViews } from "../../links/sites";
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
import { isOwner, jsonBody, requireDomainRole, requireSession } from "./index";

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

  // "Your sites" (Share to CLCK): the sites of the user on this domain, each with the UTM
  // template that a shared link of the site can take. Members read, editors change.
  app.get("/domains/:domainId/sites", async (c) => {
    return json({ sites: await siteViews(c.env.DB, c.get("domain").id) });
  });

  app.post("/domains/:domainId/sites", editor, async (c) => {
    const site = await createSite(c.env.DB, c.get("domain").id, await jsonBody(c.req.raw));
    return json({ site }, 201);
  });

  app.patch("/domains/:domainId/sites/:host", editor, async (c) => {
    const site = await changeSite(
      c.env.DB,
      c.get("domain").id,
      c.req.param("host"),
      await jsonBody(c.req.raw),
    );
    return json({ site });
  });

  app.delete("/domains/:domainId/sites/:host", editor, async (c) => {
    await removeSite(c.env.DB, c.get("domain").id, c.req.param("host"));
    return new Response(null, { status: 204 });
  });

  // The share screen: the sites of every domain on which the user can make links, in one read
  // after the session (no request for each domain). Never a site of a domain where the user is
  // a viewer or has no role.
  app.get("/sites", requireSession(), async (c) => {
    const session = c.get("session");
    const sites = await editorSiteViews(c.env.DB, {
      id: session.user_id,
      isOwner: isOwner(session),
    });
    return json({ sites });
  });
}
