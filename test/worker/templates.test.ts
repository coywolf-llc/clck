import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CHANNELS_MAX, SUGGESTED_CHANNELS } from "../../shared/channels";
import { TEMPLATES_MAX } from "../../shared/templates";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * UTM templates and channels on the server (docs/plan-phase-3.md, Task 2): the admin
 * routes, the limits, the domain scope, and that a change never changes a link.
 */

let owner: Owner;
let a: number;
let b: number;

interface ChannelBody {
  key: string;
  name: string;
  source: string;
  medium: string | null;
  suffix: string;
  position: number;
}
interface TemplateBody {
  id: number;
  name: string;
  utm: Record<string, unknown>;
  channels: string[];
}

const bluesky = {
  key: "bluesky",
  name: "Bluesky",
  source: "Bluesky",
  medium: "Social",
  suffix: "bs",
};

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function makeChannel(domainId: number, body: Record<string, unknown>, cookie = owner.cookie) {
  return api(`/domains/${domainId}/channels`, { body, cookie });
}

async function makeTemplate(
  domainId: number,
  body: Record<string, unknown>,
  cookie = owner.cookie,
) {
  return api(`/domains/${domainId}/utm-templates`, { body, cookie });
}

async function list(domainId: number, cookie = owner.cookie) {
  const res = await api(`/domains/${domainId}/utm-templates`, { cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as { templates: TemplateBody[]; channels: ChannelBody[] };
}

describe("UTM templates and channels", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    a = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    b = await seedDomain({ hostname: "b.example.net" });
  });

  it("makes, lists, changes, and deletes a channel", async () => {
    const made = await makeChannel(a, bluesky);
    expect(made.status).toBe(201);
    expect(made.headers.get("Cache-Control")).toBe("no-store");
    expect(((await made.json()) as { channel: ChannelBody }).channel).toMatchObject({
      key: "bluesky",
      name: "Bluesky",
      source: "bluesky",
      medium: "social",
      suffix: "bs",
      position: 0,
    });
    // A new channel goes to the end of the list.
    const second = await makeChannel(a, {
      key: "print",
      name: "Print",
      source: "print",
      suffix: "qr",
    });
    expect(((await second.json()) as { channel: ChannelBody }).channel).toMatchObject({
      medium: null,
      position: 1,
    });

    const listed = await api(`/domains/${a}/channels`, { cookie: owner.cookie });
    expect(
      ((await listed.json()) as { channels: ChannelBody[] }).channels.map((c) => c.key),
    ).toEqual(["bluesky", "print"]);

    const changed = await api(`/domains/${a}/channels/bluesky`, {
      method: "PATCH",
      body: { name: "Bluesky social", medium: null, position: 5, key: "bluesky" },
      cookie: owner.cookie,
    });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { channel: ChannelBody }).channel).toMatchObject({
      key: "bluesky",
      name: "Bluesky social",
      source: "bluesky",
      medium: null,
      suffix: "bs",
      position: 5,
    });
    expect((await list(a)).channels.map((c) => c.key)).toEqual(["print", "bluesky"]);

    const removed = await api(`/domains/${a}/channels/bluesky`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(removed.status).toBe(204);
    expect((await list(a)).channels.map((c) => c.key)).toEqual(["print"]);
    const again = await api(`/domains/${a}/channels/bluesky`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(again.status).toBe(404);
  });

  it("refuses a channel that breaks a rule, a taken key or slug ending, and a key change", async () => {
    for (const [body, code] of [
      [{ ...bluesky, key: "Blue Sky" }, "invalid_channel_key"],
      [{ ...bluesky, suffix: "b-s" }, "invalid_channel_suffix"],
      [{ ...bluesky, name: " " }, "invalid_channel_name"],
      [{ ...bluesky, source: "" }, "invalid_channel_source"],
      [{ key: "bluesky" }, "invalid_request"],
    ] as const) {
      const res = await makeChannel(a, body);
      expect(res.status, code).toBe(400);
      expect(await errorCode(res)).toBe(code);
    }
    expect((await makeChannel(a, bluesky)).status).toBe(201);
    const key = await makeChannel(a, { ...bluesky, suffix: "bx" });
    expect(key.status).toBe(409);
    expect(await errorCode(key)).toBe("channel_key_taken");
    const suffix = await makeChannel(a, { ...bluesky, key: "bsky" });
    expect(suffix.status).toBe(409);
    expect(await errorCode(suffix)).toBe("channel_suffix_taken");
    // The same key and slug ending work on another domain.
    expect((await makeChannel(b, bluesky)).status).toBe(201);

    await makeChannel(a, { key: "mastodon", name: "Mastodon", source: "mastodon", suffix: "ma" });
    const patch = (key: string, body: unknown) =>
      api(`/domains/${a}/channels/${key}`, { method: "PATCH", body, cookie: owner.cookie });
    const taken = await patch("mastodon", { suffix: "bs" });
    expect(taken.status).toBe(409);
    expect(await errorCode(taken)).toBe("channel_suffix_taken");
    // Its own slug ending is not taken.
    expect((await patch("mastodon", { suffix: "ma", name: "Mastodon" })).status).toBe(200);
    const rename = await patch("mastodon", { key: "toot" });
    expect(rename.status).toBe(400);
    expect(await errorCode(rename)).toBe("field_not_changeable");
    expect((await patch("nope", { name: "x" })).status).toBe(404);
    const bad = await patch("mastodon", { source: " " });
    expect(bad.status).toBe(400);
    expect(await errorCode(bad)).toBe("invalid_channel_source");
    expect((await list(a)).channels.find((c) => c.key === "mastodon")).toMatchObject({
      source: "mastodon",
      suffix: "ma",
    });
  });

  it("adds the suggested channels that are missing, one time", async () => {
    // A channel of the owner that has the slug ending of a suggested one.
    await makeChannel(a, { key: "bsky", name: "Bsky", source: "bsky", suffix: "bs" });
    const first = await api(`/domains/${a}/channels/suggested`, { body: {}, cookie: owner.cookie });
    expect(first.status).toBe(201);
    const body = (await first.json()) as { added: string[]; channels: ChannelBody[] };
    expect(body.added).toEqual(SUGGESTED_CHANNELS.map((c) => c.key).filter((k) => k !== "bluesky"));
    expect(body.channels.map((c) => c.key)).toEqual([
      "bsky",
      "mastodon",
      "newsletter",
      "linkedin",
      "threads",
      "print",
    ]);
    expect(body.channels.find((c) => c.key === "print")).toMatchObject({
      name: "Print / QR",
      source: "print",
      medium: "qr",
      suffix: "qr",
      position: 5,
    });
    const again = await api(`/domains/${a}/channels/suggested`, { body: {}, cookie: owner.cookie });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { added: string[] }).added).toEqual([]);
    // Domain B has none of them.
    expect((await list(b)).channels).toEqual([]);
  });

  it("keeps a domain at 20 channels, also for the suggested channels", async () => {
    for (let i = 0; i < CHANNELS_MAX - 2; i++) {
      const res = await makeChannel(a, {
        key: `c${i}`,
        name: `C ${i}`,
        source: `c${i}`,
        suffix: `c${i}`,
      });
      expect(res.status).toBe(201);
    }
    const suggested = await api(`/domains/${a}/channels/suggested`, {
      body: {},
      cookie: owner.cookie,
    });
    expect(suggested.status).toBe(201);
    expect(((await suggested.json()) as { added: string[] }).added).toEqual([
      "bluesky",
      "mastodon",
    ]);
    const full = await makeChannel(a, bluesky);
    expect(full.status).toBe(409);
    expect(await errorCode(full)).toBe("too_many_channels");
    const none = await api(`/domains/${a}/channels/suggested`, { body: {}, cookie: owner.cookie });
    expect(none.status).toBe(409);
    expect(await errorCode(none)).toBe("too_many_channels");
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM channels WHERE domain_id = ?")
      .bind(a)
      .first<number>("n");
    expect(count).toBe(CHANNELS_MAX);
    // The limit is for each domain.
    expect((await makeChannel(b, bluesky)).status).toBe(201);
  });

  it("makes, lists, changes, and deletes a template", async () => {
    await makeChannel(a, bluesky);
    await makeChannel(a, { key: "mastodon", name: "Mastodon", source: "mastodon", suffix: "ma" });
    const made = await makeTemplate(a, {
      name: " Article launch ",
      utm: { source: "EmDash", campaign: "{slug}", extra: { Promo: "{slug}-x" } },
      channels: ["bluesky", "gone", "mastodon", "bluesky"],
    });
    expect(made.status).toBe(201);
    const template = ((await made.json()) as { template: TemplateBody }).template;
    expect(template).toMatchObject({
      name: "Article launch",
      utm: {
        source: "emdash",
        medium: null,
        campaign: "{slug}",
        term: null,
        content: null,
        extra: { promo: "{slug}-x" },
      },
      // Only keys of channels that exist are kept, each one time.
      channels: ["bluesky", "mastodon"],
    });
    const stored = await env.DB.prepare(
      "SELECT channels, extra, created_by FROM utm_templates WHERE id = ?",
    )
      .bind(template.id)
      .first();
    expect(stored).toEqual({
      channels: '["bluesky","mastodon"]',
      extra: '{"promo":"{slug}-x"}',
      created_by: owner.userId,
    });

    const patch = (body: unknown) =>
      api(`/domains/${a}/utm-templates/${template.id}`, {
        method: "PATCH",
        body,
        cookie: owner.cookie,
      });
    // Only the UTM fields in the request change.
    const changed = await patch({ utm: { medium: "Social", source: null } });
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as { template: TemplateBody }).template).toMatchObject({
      name: "Article launch",
      utm: { source: null, medium: "social", campaign: "{slug}", extra: { promo: "{slug}-x" } },
      channels: ["bluesky", "mastodon"],
    });
    const renamed = await patch({ name: "Launch", channels: ["mastodon"] });
    expect(((await renamed.json()) as { template: TemplateBody }).template).toMatchObject({
      name: "Launch",
      utm: { medium: "social", campaign: "{slug}" },
      channels: ["mastodon"],
    });
    const cleared = await patch({ utm: null });
    expect(((await cleared.json()) as { template: TemplateBody }).template.utm).toEqual({
      source: null,
      medium: null,
      campaign: null,
      term: null,
      content: null,
      extra: {},
    });

    const listed = await list(a);
    expect(listed.templates.map((t) => t.name)).toEqual(["Launch"]);
    expect(listed.channels.map((c) => c.key)).toEqual(["bluesky", "mastodon"]);

    const removed = await api(`/domains/${a}/utm-templates/${template.id}`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    expect(removed.status).toBe(204);
    expect((await list(a)).templates).toEqual([]);
    expect((await patch({ name: "x" })).status).toBe(404);
    for (const id of ["abc", "0", "-1", "1.5"]) {
      const res = await api(`/domains/${a}/utm-templates/${id}`, {
        method: "DELETE",
        cookie: owner.cookie,
      });
      expect(res.status, id).toBe(404);
    }
  });

  it("refuses a template that breaks a rule, and a name that the domain has, without case", async () => {
    for (const [body, code] of [
      [{ name: "" }, "invalid_template_name"],
      [{ name: "t", utm: { campaign: "{title}" } }, "invalid_utm"],
      [{ name: "t", utm: { source: "s".repeat(201) } }, "invalid_utm"],
      [{ name: "t", utm: { extra: { "bad key": "x" } } }, "invalid_utm"],
      [{ name: "t", channels: ["Not A Key"] }, "invalid_template_channels"],
      [{ name: "t", channels: "bluesky" }, "invalid_request"],
      [{ utm: {} }, "invalid_request"],
    ] as const) {
      const res = await makeTemplate(a, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await errorCode(res)).toBe(code);
    }
    expect((await makeTemplate(a, { name: "Article launch" })).status).toBe(201);
    const same = await makeTemplate(a, { name: "ARTICLE LAUNCH" });
    expect(same.status).toBe(409);
    expect(await errorCode(same)).toBe("template_name_taken");
    // The same name works on another domain.
    expect((await makeTemplate(b, { name: "Article launch" })).status).toBe(201);
    const other = (await (await makeTemplate(a, { name: "Other" })).json()) as {
      template: TemplateBody;
    };
    const rename = await api(`/domains/${a}/utm-templates/${other.template.id}`, {
      method: "PATCH",
      body: { name: "article launch" },
      cookie: owner.cookie,
    });
    expect(rename.status).toBe(409);
    expect(await errorCode(rename)).toBe("template_name_taken");
    const badPatch = await api(`/domains/${a}/utm-templates/${other.template.id}`, {
      method: "PATCH",
      body: { utm: { term: "a}" } },
      cookie: owner.cookie,
    });
    expect(badPatch.status).toBe(400);
    expect((await list(a)).templates.map((t) => t.name)).toEqual(["Article launch", "Other"]);
  });

  it("refuses a field that it does not know with 400, and saves nothing (follow-up item 5)", async () => {
    // A value in the wrong place, for example `campaign` beside `utm`, must not save a
    // template with empty values.
    const unknown = async (res: Response, field: string) => {
      expect(res.status, field).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code, field).toBe("unknown_field");
      expect(body.error.message, field).toContain(`The field ${field} is not known here.`);
    };
    const patch = (path: string, body: unknown) =>
      api(`/domains/${a}/${path}`, { method: "PATCH", body, cookie: owner.cookie });

    await unknown(await makeChannel(a, { ...bluesky, utm_source: "x" }), "utm_source");
    await unknown(await makeTemplate(a, { name: "T", campaign: "spring" }), "campaign");
    await unknown(
      await makeTemplate(a, { name: "T", utm: { utm_campaign: "spring" } }),
      "utm.utm_campaign",
    );
    await unknown(await makeTemplate(a, { name: "T", utm: {}, channel: ["bluesky"] }), "channel");
    expect((await list(a)).templates).toEqual([]);
    expect((await list(a)).channels).toEqual([]);

    expect((await makeChannel(a, bluesky)).status).toBe(201);
    const made = await makeTemplate(a, { name: "T", utm: { campaign: "spring" } });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { template: { id: number } }).template.id;
    await unknown(await patch("channels/bluesky", { name: "B", ending: "bb" }), "ending");
    await unknown(await patch(`utm-templates/${id}`, { campaign: "summer" }), "campaign");
    await unknown(
      await patch(`utm-templates/${id}`, { utm: { Campaign: "summer" } }),
      "utm.Campaign",
    );
    // The key of the channel itself is fine in its own change, as before.
    expect((await patch("channels/bluesky", { key: "bluesky", name: "Bluesky 2" })).status).toBe(
      200,
    );
    const after = await list(a);
    expect(after.channels[0]).toMatchObject({ name: "Bluesky 2", suffix: "bs" });
    expect(after.templates[0]?.utm).toMatchObject({ campaign: "spring" });

    // "Add channel" on a link.
    const link = await api(`/domains/${a}/links`, {
      body: { destination: "https://example.com/p", slug: "post" },
      cookie: owner.cookie,
    });
    const linkId = ((await link.json()) as { link: { id: number } }).link.id;
    await unknown(
      await api(`/domains/${a}/links/${linkId}/channels`, {
        body: { channels: ["bluesky"], template: 1 },
        cookie: owner.cookie,
      }),
      "template",
    );
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first("n")).toBe(1);
  });

  it("keeps a domain at 50 templates", async () => {
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: TEMPLATES_MAX }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO utm_templates (domain_id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ).bind(a, `T ${i}`, now, now),
      ),
    );
    const full = await makeTemplate(a, { name: "One more" });
    expect(full.status).toBe(409);
    expect(await errorCode(full)).toBe("too_many_templates");
    expect((await list(a)).templates).toHaveLength(TEMPLATES_MAX);
    expect((await makeTemplate(b, { name: "One more" })).status).toBe(201);
  });

  it("drops a deleted channel from a template's list when it is read", async () => {
    await makeChannel(a, bluesky);
    await makeChannel(a, { key: "mastodon", name: "Mastodon", source: "mastodon", suffix: "ma" });
    await makeTemplate(a, { name: "Launch", channels: ["bluesky", "mastodon"] });
    await api(`/domains/${a}/channels/bluesky`, { method: "DELETE", cookie: owner.cookie });
    expect((await list(a)).templates[0]?.channels).toEqual(["mastodon"]);
  });

  it("does not show a template or a channel of domain A on domain B", async () => {
    await makeChannel(a, bluesky);
    const made = (await (await makeTemplate(a, { name: "Only A" })).json()) as {
      template: TemplateBody;
    };
    expect(await list(b)).toEqual({ templates: [], channels: [] });
    // A change or a delete through domain B finds nothing, and changes nothing.
    for (const [method, path, body] of [
      ["PATCH", `/domains/${b}/utm-templates/${made.template.id}`, { name: "Moved" }],
      ["DELETE", `/domains/${b}/utm-templates/${made.template.id}`, undefined],
      ["PATCH", `/domains/${b}/channels/bluesky`, { name: "Moved" }],
      ["DELETE", `/domains/${b}/channels/bluesky`, undefined],
    ] as const) {
      const res = await api(path, { method, ...(body ? { body } : {}), cookie: owner.cookie });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const kept = await list(a);
    expect(kept.templates.map((t) => t.name)).toEqual(["Only A"]);
    expect(kept.channels.map((c) => c.name)).toEqual(["Bluesky"]);
  });

  it("changes no link when a channel or a template changes or is deleted", async () => {
    await makeChannel(a, bluesky);
    const made = (await (
      await makeTemplate(a, { name: "Launch", utm: { campaign: "spring" }, channels: ["bluesky"] })
    ).json()) as { template: TemplateBody };
    const linkId = await seedLink(a, "post-bs", "https://example.com/post", {
      utm_source: "bluesky",
      utm_medium: "social",
      utm_campaign: "spring",
    });
    const before = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(linkId).first();
    await api(`/domains/${a}/channels/bluesky`, {
      method: "PATCH",
      body: { source: "bsky", medium: "web", suffix: "bx" },
      cookie: owner.cookie,
    });
    await api(`/domains/${a}/utm-templates/${made.template.id}`, {
      method: "PATCH",
      body: { utm: { campaign: "fall" } },
      cookie: owner.cookie,
    });
    await api(`/domains/${a}/channels/bluesky`, { method: "DELETE", cookie: owner.cookie });
    await api(`/domains/${a}/utm-templates/${made.template.id}`, {
      method: "DELETE",
      cookie: owner.cookie,
    });
    const after = await env.DB.prepare("SELECT * FROM links WHERE id = ?").bind(linkId).first();
    expect(after).toEqual(before);
  });

  it("lets an editor change them, a viewer only read them, and hides them from others", async () => {
    await makeChannel(a, bluesky);
    const made = (await (await makeTemplate(a, { name: "Launch" })).json()) as {
      template: TemplateBody;
    };
    const editor = await memberSession("ed@example.com", { [a]: "editor" });
    const viewer = await memberSession("v@example.com", { [a]: "viewer" });
    const outsider = await memberSession("out@example.com", { [b]: "editor" });

    expect((await list(a, viewer.cookie)).templates.map((t) => t.name)).toEqual(["Launch"]);
    expect((await api(`/domains/${a}/channels`, { cookie: viewer.cookie })).status).toBe(200);
    const writes: [string, string, unknown][] = [
      ["POST", `/domains/${a}/channels`, { key: "x", name: "X", source: "x", suffix: "x" }],
      ["POST", `/domains/${a}/channels/suggested`, {}],
      ["PATCH", `/domains/${a}/channels/bluesky`, { name: "B" }],
      ["DELETE", `/domains/${a}/channels/bluesky`, undefined],
      ["POST", `/domains/${a}/utm-templates`, { name: "New" }],
      ["PATCH", `/domains/${a}/utm-templates/${made.template.id}`, { name: "Changed" }],
      ["DELETE", `/domains/${a}/utm-templates/${made.template.id}`, undefined],
    ];
    for (const [method, path, body] of writes) {
      const res = await api(path, {
        method,
        ...(body !== undefined ? { body } : {}),
        cookie: viewer.cookie,
      });
      expect(res.status, `viewer ${method} ${path}`).toBe(403);
    }
    for (const path of [`/domains/${a}/channels`, `/domains/${a}/utm-templates`]) {
      expect((await api(path, { cookie: outsider.cookie })).status).toBe(404);
    }
    for (const [method, path, body] of writes) {
      const res = await api(path, {
        method,
        ...(body !== undefined ? { body } : {}),
        cookie: editor.cookie,
      });
      expect(res.status, `editor ${method} ${path}`).toBeLessThan(300);
    }
    const created = await env.DB.prepare(
      "SELECT created_by FROM utm_templates WHERE domain_id = ? AND name = 'New'",
    )
      .bind(a)
      .first<number>("created_by");
    expect(created).toBe(editor.userId);
  });

  it("checks the Origin of every change", async () => {
    const res = await api(`/domains/${a}/channels`, {
      body: bluesky,
      cookie: owner.cookie,
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect((await list(a)).channels).toEqual([]);
  });
});
