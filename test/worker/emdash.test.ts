import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dayOf } from "../../shared/day";
import { createApiToken, type Scope } from "../../src/auth/api-tokens";
import { groupErrors, resetDb, seedDomain, seedLink, sortClicksErrors } from "./helpers/db";
import { linkTableCounts, seedChannels, seedTemplate } from "./helpers/groups";
import { api, memberSession, type Owner, setupOwner } from "./helpers/request";

/**
 * The EmDash / Coywolf Pack contract (spec section 11) over the REST API, and the admin API
 * routes of channel links (docs/plan-phase-3.md, Task 3).
 */

const A = "https://a.example.net";
const B = "https://b.example.net";
let aId: number;

interface LinkBody {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  external_key: string | null;
  group_id: number | null;
  channel: string | null;
  utm: Record<string, unknown>;
  created?: boolean;
}

interface Made {
  links: LinkBody[];
  skipped: { channel: string; id: number; slug: string; reason: string }[];
}

async function token(domainId: number, scopes: Scope[]): Promise<string> {
  return (
    await createApiToken(env.DB, domainId, { name: "t", scopes, expiresAt: null, createdBy: null })
  ).token;
}

function call(base: string, path: string, tok: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${tok}`);
  if (init.body) headers.set("Content-Type", "application/json");
  return exports.default.fetch(`${base}/api/v1${path}`, { ...init, headers, redirect: "manual" });
}

const post = (tok: string, body: unknown, base = A) =>
  call(base, "/links", tok, { method: "POST", body: JSON.stringify(body) });

const patch = (tok: string, id: number, body: unknown) =>
  call(A, `/links/${id}`, tok, { method: "PATCH", body: JSON.stringify(body) });

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function history(linkId: number): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT destination FROM destination_history WHERE link_id = ? ORDER BY id",
  )
    .bind(linkId)
    .all<{ destination: string }>();
  return rows.results.map((r) => r.destination);
}

describe("the EmDash contract (spec section 11)", () => {
  let tok: string;
  let template: number;

  beforeEach(async () => {
    await resetDb();
    aId = await seedDomain({ hostname: "a.example.net" });
    await seedDomain({ hostname: "b.example.net" });
    await seedChannels(aId, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
      { key: "newsletter", source: "newsletter", medium: "email", suffix: "nl" },
      { key: "linkedin", source: "linkedin", medium: "social", suffix: "li" },
    ]);
    template = await seedTemplate(aId, "Article launch", {
      campaign: "{slug}",
      content: "article",
    });
    tok = await token(aId, ["links:read", "links:write", "stats:read"]);
  });

  const publish = {
    destination: "https://coywolf.example/emdash-review/",
    slug: "emdash-review",
    channels: ["bluesky", "mastodon"],
    external_key: "emdash:site1:42",
  };

  it("publishes, publishes again, adds a channel, and follows a permalink change", async () => {
    // Publish: the main link and one link for each channel.
    const first = await post(tok, { ...publish, template });
    expect(first.status).toBe(201);
    const made = (await first.json()) as Made;
    expect(made.links.map((l) => [l.slug, l.external_key, l.channel, l.created])).toEqual([
      ["emdash-review", "emdash:site1:42", null, true],
      ["emdash-review-bs", "emdash:site1:42:bluesky", "bluesky", true],
      ["emdash-review-ma", "emdash:site1:42:mastodon", "mastodon", true],
    ]);
    expect(made.skipped).toEqual([]);
    expect(made.links[1]?.utm).toMatchObject({
      source: "bluesky",
      medium: "social",
      campaign: "emdash-review",
      content: "article",
    });
    expect(made.links[0]?.short_url).toBe(`${A}/emdash-review`);
    const group = made.links[0]?.group_id;
    expect(group).not.toBeNull();
    expect(made.links.every((l) => l.group_id === group)).toBe(true);
    const rows = await env.DB.prepare("SELECT source FROM links WHERE domain_id = ?")
      .bind(aId)
      .all<{ source: string }>();
    expect(rows.results.every((r) => r.source === "emdash")).toBe(true);

    // Publish again (spec section 17): the same links, 200, and no row changes.
    const before = await linkTableCounts(aId);
    const again = await post(tok, { ...publish, template });
    expect(again.status).toBe(200);
    const same = (await again.json()) as Made;
    expect(same.links.map((l) => l.id)).toEqual(made.links.map((l) => l.id));
    expect(same.links.every((l) => l.created === false)).toBe(true);
    expect(await linkTableCounts(aId)).toEqual(before);

    // Publish again with one more channel: one new link, in the group, with its destination.
    const more = await post(tok, {
      ...publish,
      destination: "https://coywolf.example/ignored/",
      template,
      channels: ["bluesky", "mastodon", "newsletter"],
    });
    expect(more.status).toBe(201);
    const three = (await more.json()) as Made;
    expect(three.links.map((l) => l.created)).toEqual([false, false, false, true]);
    expect(three.links[3]).toMatchObject({
      slug: "emdash-review-nl",
      external_key: "emdash:site1:42:newsletter",
      group_id: group,
      destination: "https://coywolf.example/emdash-review/",
    });

    // Permalink change: PATCH for each link. The first call moves the group.
    const moved = "https://coywolf.example/2026/emdash-review/";
    const ids = three.links.map((l) => l.id);
    const firstPatch = await patch(tok, ids[1] as number, { destination: moved });
    expect(firstPatch.status).toBe(200);
    for (const id of ids) {
      const res = await call(A, `/links/${id}`, tok);
      expect(((await res.json()) as { link: LinkBody }).link.destination).toBe(moved);
    }
    for (const id of ids) {
      expect((await patch(tok, id, { destination: moved })).status).toBe(200);
    }
    for (const id of ids) {
      expect(await history(id)).toEqual(["https://coywolf.example/emdash-review/"]);
    }
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("names a deleted channel link in skipped, and refuses a deleted main link", async () => {
    const made = (await (await post(tok, { ...publish, template })).json()) as Made;
    const ma = made.links[2] as LinkBody;
    expect((await call(A, `/links/${ma.id}`, tok, { method: "DELETE" })).status).toBe(204);
    const again = await post(tok, {
      ...publish,
      template,
      channels: ["bluesky", "mastodon", "linkedin"],
    });
    expect(again.status).toBe(201);
    const body = (await again.json()) as Made;
    expect(body.links.map((l) => l.slug)).toEqual([
      "emdash-review",
      "emdash-review-bs",
      "emdash-review-li",
    ]);
    expect(body.skipped).toEqual([
      { channel: "mastodon", id: ma.id, slug: "emdash-review-ma", reason: "deleted" },
    ]);
    // Deleting the main link deletes its channel links (Q98).
    const main = made.links[0] as LinkBody;
    expect((await call(A, `/links/${main.id}`, tok, { method: "DELETE" })).status).toBe(204);
    const left = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM links WHERE domain_id = ? AND deleted_at IS NULL",
    )
      .bind(aId)
      .first<number>("n");
    expect(left).toBe(0);
    const gone = await post(tok, { ...publish, template });
    expect(gone.status).toBe(409);
    expect(await errorCode(gone)).toBe("external_key_deleted");
    expect(await groupErrors()).toEqual([]);
  });

  it("gives the error codes of the contract", async () => {
    await post(tok, { ...publish, template });
    const asMain = await post(tok, { ...publish, external_key: "emdash:site1:42:bluesky" });
    expect([asMain.status, await errorCode(asMain)]).toEqual([409, "external_key_is_channel_link"]);
    const unknownChannel = await post(tok, { ...publish, external_key: "e:2", channels: ["nope"] });
    expect([unknownChannel.status, await errorCode(unknownChannel)]).toEqual([
      400,
      "unknown_channel",
    ]);
    const unknownTemplate = await post(tok, { ...publish, external_key: "e:3", template: 9999 });
    expect([unknownTemplate.status, await errorCode(unknownTemplate)]).toEqual([
      400,
      "unknown_template",
    ]);
    const taken = await post(tok, { ...publish, external_key: "e:4" });
    expect([taken.status, await errorCode(taken)]).toEqual([409, "slug_taken"]);
    const reserved = await post(tok, { ...publish, external_key: "e:5", slug: "API" });
    expect([reserved.status, await errorCode(reserved)]).toEqual([400, "slug_reserved"]);
    // A token of another domain gets 403 (spec section 17).
    expect((await post(tok, { ...publish, external_key: "e:6" }, B)).status).toBe(403);
  });

  it("answers 429 with Retry-After when the rows do not fit in today's budget (Q79)", async () => {
    await env.DB.prepare("INSERT INTO write_usage (day, click_rows) VALUES (?, ?)")
      .bind(dayOf(Date.now()), 90_000)
      .run();
    const res = await post(tok, { ...publish, template });
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe("budget_reached");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await linkTableCounts(aId)).links).toBe(0);
    // One link without channels is refused too, at the full budget (Phase 6 review, C2): a
    // write of the API keeps the room of the largest write, and counts what it wrote.
    const full = await post(tok, { destination: "https://example.com/one", external_key: "one:1" });
    expect(full.status).toBe(429);
    expect(await errorCode(full)).toBe("budget_reached");
    expect((await linkTableCounts(aId)).links).toBe(0);
    // Where clicks stop (the budget minus the reserve of 5,000 rows), the API still writes.
    await env.DB.prepare("UPDATE write_usage SET click_rows = ? WHERE day = ?")
      .bind(85_000, dayOf(Date.now()))
      .run();
    const one = await post(tok, { destination: "https://example.com/one", external_key: "one:1" });
    expect(one.status).toBe(201);
  });

  it("filters the list by group and channel, and describes the fields in OpenAPI", async () => {
    const made = (await (await post(tok, { ...publish, template })).json()) as Made;
    await post(tok, { ...publish, slug: "other", external_key: "emdash:site1:43" });
    await seedLink(aId, "plain", "https://example.com/plain");
    const group = made.links[0]?.group_id as number;
    const list = async (q: string) =>
      ((await (await call(A, `/links?${q}`, tok)).json()) as { links: LinkBody[] }).links
        .map((l) => l.slug)
        .sort();
    expect(await list(`group=${group}`)).toEqual([
      "emdash-review",
      "emdash-review-bs",
      "emdash-review-ma",
    ]);
    expect(await list("channel=bluesky")).toEqual(["emdash-review-bs", "other-bs"]);
    expect(await list(`group=${group}&channel=mastodon`)).toEqual(["emdash-review-ma"]);
    expect((await call(A, "/links?group=x", tok)).status).toBe(400);
    const doc = (await (await call(A, "/openapi.json", tok)).json()) as {
      components: { schemas: Record<string, { properties: Record<string, unknown> }> };
    };
    expect(Object.keys(doc.components.schemas.LinkInput?.properties ?? {})).toEqual(
      expect.arrayContaining(["template", "channels"]),
    );
    expect(Object.keys(doc.components.schemas.Link?.properties ?? {})).toEqual(
      expect.arrayContaining(["group_id", "channel"]),
    );
    expect(doc.components.schemas.MadeLinks).toBeDefined();
  });
});

describe("channel links in the admin API", () => {
  let owner: Owner;
  let primary: number;

  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
    primary = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
      "id",
    )) as number;
    await seedChannels(primary, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
    ]);
  });

  it("makes channel links, adds channels, folds the list, and shows the group", async () => {
    const res = await api(`/domains/${primary}/links`, {
      cookie: owner.cookie,
      body: { destination: "https://example.com/p", slug: "p", channels: ["bluesky"] },
    });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { link: LinkBody; links: LinkBody[]; skipped: unknown[] };
    expect(made.link.slug).toBe("p");
    expect(made.links.map((l) => l.slug)).toEqual(["p", "p-bs"]);
    const plain = await seedLink(primary, "plain", "https://example.com/plain");

    // An editor adds a channel. A viewer gets 403.
    const editor = await memberSession("ed@example.com", { [primary]: "editor" });
    const viewer = await memberSession("vi@example.com", { [primary]: "viewer" });
    const add = (cookie: string, id: number, channels: string[]) =>
      api(`/domains/${primary}/links/${id}/channels`, { cookie, body: { channels } });
    expect((await add(viewer.cookie, made.link.id, ["mastodon"])).status).toBe(403);
    const added = await add(editor.cookie, made.link.id, ["mastodon"]);
    expect(added.status).toBe(201);
    expect(((await added.json()) as { links: LinkBody[] }).links.map((l) => l.slug)).toEqual([
      "p",
      "p-ma",
    ]);
    const repeat = await add(editor.cookie, made.link.id, ["mastodon"]);
    expect(repeat.status).toBe(200);
    const onChannel = await add(editor.cookie, made.links[1]?.id as number, ["mastodon"]);
    expect([onChannel.status, await errorCode(onChannel)]).toEqual([400, "not_a_main_link"]);
    // A link without a group gets its group.
    expect((await add(editor.cookie, plain, ["bluesky"])).status).toBe(201);

    // The list folds channel links under their main link by default.
    const list = async (q = "") =>
      (
        (await (await api(`/domains/${primary}/links${q}`, { cookie: owner.cookie })).json()) as {
          links: (LinkBody & { channel_links: number })[];
        }
      ).links;
    const folded = await list();
    expect(folded.map((l) => [l.slug, l.channel_links]).sort()).toEqual([
      ["p", 2],
      ["plain", 1],
    ]);
    expect((await list("?channels=only")).map((l) => l.slug).sort()).toEqual([
      "p-bs",
      "p-ma",
      "plain-bs",
    ]);
    expect(await list("?channels=all")).toHaveLength(5);
    // A search reads all links.
    expect((await list("?q=p-")).map((l) => l.slug).sort()).toEqual(["p-bs", "p-ma"]);
    expect(
      (await api(`/domains/${primary}/links?channels=x`, { cookie: owner.cookie })).status,
    ).toBe(400);

    // One link shows its group.
    const one = (await (
      await api(`/domains/${primary}/links/${made.links[1]?.id}`, { cookie: owner.cookie })
    ).json()) as { link: LinkBody; group: { id: number; links: LinkBody[] } | null };
    expect(one.group?.id).toBe(made.link.group_id);
    expect(one.group?.links.map((l) => l.slug)).toEqual(["p", "p-bs", "p-ma"]);
    const joined = (await (
      await api(`/domains/${primary}/links/${plain}`, { cookie: owner.cookie })
    ).json()) as { group: unknown };
    expect(joined.group).not.toBeNull();

    // Deleting the main link deletes its channel links.
    expect(
      (
        await api(`/domains/${primary}/links/${made.link.id}`, {
          method: "DELETE",
          cookie: owner.cookie,
        })
      ).status,
    ).toBe(204);
    expect((await list()).map((l) => l.slug)).toEqual(["plain"]);
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("keeps a link of another domain out of Add channel", async () => {
    const other = await seedDomain({ hostname: "other.example.net" });
    const link = await seedLink(other, "x", "https://example.com/x");
    const res = await api(`/domains/${primary}/links/${link}/channels`, {
      cookie: owner.cookie,
      body: { channels: ["bluesky"] },
    });
    expect(res.status).toBe(404);
    expect((await linkTableCounts(other)).destination_groups).toBe(0);
  });
});
