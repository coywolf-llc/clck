import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildDestination } from "../../shared/build-url";
import { dayOf } from "../../shared/day";
import { clickLimits } from "../../src/budget";
import { insertClick } from "../../src/db/clicks";
import { findDomainById } from "../../src/db/domains";
import { insertMainLinksStatement, mainLinksGate } from "../../src/db/groups";
import { NO_RULES } from "../../src/db/links";
import type { DomainRow, LinkRow } from "../../src/db/types";
import {
  API_ROWS,
  addChannels,
  createBulk,
  createLinks,
  type GroupRandom,
  type ManyOptions,
  type ManyResult,
} from "../../src/links/create-many";
import {
  changeLink,
  createLink,
  getLink,
  removeLink,
  ServiceError,
  utmOf,
} from "../../src/links/service";
import { CASE_CHANNELS, CHANNEL_LINK_CASES } from "../fixtures/channel-links";
import { groupErrors, resetDb, seedDomain, sortClicksErrors } from "./helpers/db";
import {
  countingDb,
  heldWrites,
  linkTableCounts,
  rowCount,
  seedChannels,
  seedTemplate,
} from "./helpers/groups";

/**
 * Channel links, groups, and the get-or-create rules of `POST /links` with channels
 * (docs/plan-phase-3.md, Task 3, section 3 "POST /links" and "Groups", Q72 to Q79, Q98).
 */

const api = { userId: null, source: "api" as const };
const admin = { userId: null, source: "admin" as const };
const noBudget: ManyOptions = { config: { d1WriteBudget: 0 } };
let a: DomainRow;
let b: DomainRow;

async function domain(hostname: string): Promise<DomainRow> {
  const id = await seedDomain({ hostname });
  return (await findDomainById(env.DB, id)) as DomainRow;
}

async function failure(p: Promise<unknown>): Promise<ServiceError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ServiceError) return e;
    throw e;
  }
  throw new Error("expected a ServiceError");
}

async function expectError(p: Promise<unknown>, status: number, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy(
    (e: unknown) => e instanceof ServiceError && e.status === status && e.code === code,
  );
}

function make(input: Record<string, unknown>, options: ManyOptions = noBudget, db = env.DB) {
  return createLinks(db, a, input, api, options);
}

const slugs = (r: ManyResult) => r.links.map((l) => l.link.slug);
const ids = (r: ManyResult) => r.links.map((l) => l.link.id);

/** Random values that a test sets: the given values first, then real random ones. */
function fixedRandom(o: { slugs?: string[]; groupIds?: number[] }): GroupRandom {
  const s = [...(o.slugs ?? [])];
  const g = [...(o.groupIds ?? [])];
  let n = 0;
  return {
    slug: () => s.shift() ?? `rnd${(n++).toString(36).padStart(3, "a")}`,
    groupId: () => g.shift() ?? 1_000_000 + Math.floor(Math.random() * 1_000_000_000),
  };
}

async function linkBySlug(domainId: number, slug: string): Promise<LinkRow> {
  const row = await env.DB.prepare("SELECT * FROM links WHERE domain_id = ? AND slug = ?")
    .bind(domainId, slug)
    .first<LinkRow>();
  if (!row) throw new Error(`no link ${slug}`);
  return row;
}

async function groupRow(groupId: number) {
  return env.DB.prepare("SELECT * FROM destination_groups WHERE id = ?")
    .bind(groupId)
    .first<{ domain_id: number; name: string; destination: string }>();
}

async function historyOf(linkId: number): Promise<string[]> {
  const rows = await env.DB.prepare(
    "SELECT destination FROM destination_history WHERE link_id = ? ORDER BY id",
  )
    .bind(linkId)
    .all<{ destination: string }>();
  return rows.results.map((r) => r.destination);
}

describe("channel links and groups", () => {
  beforeEach(async () => {
    await resetDb();
    a = await domain("a.example");
    b = await domain("b.example");
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
      { key: "newsletter", source: "newsletter", medium: "email", suffix: "nl" },
      { key: "print", source: "print", suffix: "qr" },
    ]);
    await seedChannels(b.id, [{ key: "bluesky", source: "bluesky", suffix: "bs" }]);
  });

  it("makes a main link and one link for each channel, in one group (Q73, Q74)", async () => {
    const result = await make({
      destination: "https://example.com/post",
      slug: "post",
      title: "A post",
      tags: ["News", "launch"],
      status_code: 302,
      query_mode: "drop",
      utm: { campaign: "spring" },
      channels: ["bluesky", "print", "bluesky"],
    });
    expect(slugs(result)).toEqual(["post", "post-bs", "post-qr"]);
    expect(result.links.map((l) => l.created)).toEqual([true, true, true]);
    expect(result.skipped).toEqual([]);
    const [main, bs, qr] = result.links.map((l) => l.link) as [LinkRow, LinkRow, LinkRow];
    expect(main.group_id).not.toBeNull();
    expect(main.channel).toBeNull();
    for (const [link, channel] of [
      [bs, "bluesky"],
      [qr, "print"],
    ] as const) {
      expect(link).toMatchObject({
        group_id: main.group_id,
        channel,
        destination: "https://example.com/post",
        title: "A post",
        status_code: 302,
        query_mode: "drop",
        utm_campaign: "spring",
        source: "api",
        external_key: null,
      });
    }
    expect(bs).toMatchObject({ utm_source: "bluesky", utm_medium: "social" });
    // A channel without a medium keeps the main link's medium (none here).
    expect(qr).toMatchObject({ utm_source: "print", utm_medium: null });
    for (const l of result.links) expect(l.tags).toEqual(["launch", "news"]);
    expect(await groupRow(main.group_id as number)).toMatchObject({
      domain_id: a.id,
      name: "post",
      destination: "https://example.com/post",
    });
    expect(await linkTableCounts(a.id)).toEqual({
      links: 3,
      destination_groups: 1,
      link_totals: 3,
      link_tags: 6,
    });
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("utm wins over the template, and the channel wins over both for source and medium (Q75)", async () => {
    const template = await seedTemplate(
      a.id,
      "Launch",
      { source: "tmpl", medium: "tmplmed", campaign: "{slug}", content: "from-template" },
      { ref: "{slug}-x" },
    );
    const result = await make({
      destination: "https://example.com/p",
      slug: "Big-Post",
      template,
      utm: { content: "Mine", extra: { ref: "own" } },
      channels: ["bluesky", "print"],
    });
    const [main, bs, qr] = result.links.map((l) => l.link) as [LinkRow, LinkRow, LinkRow];
    expect(main).toMatchObject({
      slug: "big-post",
      utm_source: "tmpl",
      utm_medium: "tmplmed",
      utm_campaign: "big-post",
      utm_content: "mine",
      utm_extra: JSON.stringify({ ref: "own" }),
    });
    expect(bs).toMatchObject({
      slug: "big-post-bs",
      utm_source: "bluesky",
      utm_medium: "social",
      utm_campaign: "big-post",
      utm_content: "mine",
    });
    expect(qr).toMatchObject({ utm_source: "print", utm_medium: "tmplmed" });
    // The single-link path applies a template too.
    const one = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/1", slug: "one", template },
      api,
    );
    expect(one.link).toMatchObject({ utm_campaign: "one", utm_extra: '{"ref":"one-x"}' });
    await expectError(
      createLink(env.DB, a, { destination: "https://example.com/2", template: 999_999 }, api),
      400,
      "unknown_template",
    );
  });

  it("returns the same links for the same external key, and writes nothing (spec section 17)", async () => {
    const input = {
      destination: "https://example.com/k",
      external_key: "emdash:1:2",
      tags: ["a"],
      channels: ["bluesky", "mastodon"],
    };
    const first = await make(input);
    const before = await linkTableCounts(a.id);
    const counted = countingDb();
    const again = await make(
      { ...input, destination: "https://example.com/other", title: "new" },
      noBudget,
      counted.db,
    );
    expect(ids(again)).toEqual(ids(first));
    expect(again.links.map((l) => l.created)).toEqual([false, false, false]);
    expect(again.links[0]?.link.destination).toBe("https://example.com/k");
    expect(again.links.map((l) => l.tags)).toEqual([["a"], ["a"], ["a"]]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect(counted.written()).toBe(0);
    expect(first.links.map((l) => l.link.external_key)).toEqual([
      "emdash:1:2",
      "emdash:1:2:bluesky",
      "emdash:1:2:mastodon",
    ]);
    expect(await groupErrors()).toEqual([]);
  });

  it("returns the links after the template or a channel was deleted, and refuses a new link with a deleted template (Q76)", async () => {
    const template = await seedTemplate(a.id, "T", { campaign: "{slug}" });
    const input = {
      destination: "https://example.com/t",
      external_key: "k:1",
      template,
      channels: ["bluesky", "mastodon"],
    };
    const first = await make(input);
    const before = await linkTableCounts(a.id);
    await env.DB.prepare("DELETE FROM channels WHERE domain_id = ? AND key = 'mastodon'")
      .bind(a.id)
      .run();
    expect(ids(await make(input))).toEqual(ids(first));
    await env.DB.prepare("DELETE FROM utm_templates WHERE id = ?").bind(template).run();
    expect(ids(await make(input))).toEqual(ids(first));
    // Both gone, and the single-link path too.
    expect(ids(await make({ ...input, channels: ["mastodon"] }))).toEqual([
      ids(first)[0],
      ids(first)[2],
    ]);
    const single = await createLinks(env.DB, a, { ...input, channels: [] }, api, noBudget);
    expect(ids(single)).toEqual([ids(first)[0]]);
    expect(await linkTableCounts(a.id)).toEqual(before);
    // A link must be made: the template is checked, and so is the channel.
    await expectError(make({ ...input, channels: ["newsletter"] }), 400, "unknown_template");
    await expectError(
      make({ ...input, template: undefined, channels: ["mastodon", "newsletter", "nope"] }),
      400,
      "unknown_channel",
    );
    expect(await linkTableCounts(a.id)).toEqual(before);
  });

  it("checks the kind of each link that a key finds (Q76)", async () => {
    await make({
      destination: "https://example.com/k",
      external_key: "emdash:1:9",
      channels: ["bluesky"],
    });
    // A main key that is the derived key of a channel link.
    await expectError(
      make({ destination: "https://example.com/x", external_key: "emdash:1:9:bluesky" }),
      409,
      "external_key_is_channel_link",
    );
    await expectError(
      make({
        destination: "https://example.com/x",
        external_key: "emdash:1:9:bluesky",
        channels: ["mastodon"],
      }),
      409,
      "external_key_is_channel_link",
    );
    // A derived key that another link holds as its own key: nothing is made.
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/own", slug: "own", external_key: "post:7:mastodon" },
      api,
    );
    const before = await linkTableCounts(a.id);
    await expectError(
      make({
        destination: "https://example.com/p7",
        external_key: "post:7",
        channels: ["bluesky", "mastodon"],
      }),
      409,
      "external_key_taken",
    );
    expect(await linkTableCounts(a.id)).toEqual(before);
    // The same for a main link that exists and has a group.
    await make({
      destination: "https://example.com/p8",
      external_key: "post:8",
      channels: ["bluesky"],
    });
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/own2", slug: "own2", external_key: "post:8:mastodon" },
      api,
    );
    await expectError(
      make({
        destination: "https://example.com/p8",
        external_key: "post:8",
        channels: ["mastodon"],
      }),
      409,
      "external_key_taken",
    );
    // "Add channel" on a channel link.
    const bs = await linkBySlug(a.id, (await linkBySlug(a.id, "own")).slug);
    expect(bs.channel).toBeNull();
    const channelLink = await env.DB.prepare(
      "SELECT id FROM links WHERE domain_id = ? AND external_key = 'emdash:1:9:bluesky'",
    )
      .bind(a.id)
      .first<number>("id");
    await expectError(
      addChannels(env.DB, a, channelLink as number, { channels: ["mastodon"] }, admin, noBudget),
      400,
      "not_a_main_link",
    );
    expect(await groupErrors()).toEqual([]);
  });

  it("fails the whole request for a taken, reserved, or long channel slug, and leaves no group row", async () => {
    await createLink(env.DB, a, { destination: "https://example.com/t", slug: "taken-bs" }, api);
    const before = await linkTableCounts(a.id);
    await expectError(
      make({ destination: "https://example.com/n", slug: "taken", channels: ["bluesky"] }),
      409,
      "slug_taken",
    );
    await expectError(
      make({ destination: "https://example.com/n", slug: "x".repeat(98), channels: ["bluesky"] }),
      400,
      "slug_invalid",
    );
    await expectError(
      make({ destination: "https://example.com/n", slug: "Admin", channels: ["bluesky"] }),
      400,
      "slug_reserved",
    );
    await expectError(
      make({
        destination: "https://example.com/n",
        slug: "fine",
        channels: ["bluesky", "unknown"],
      }),
      400,
      "unknown_channel",
    );
    await expectError(
      make({ destination: "https://example.com/n", template: 424242, channels: ["bluesky"] }),
      400,
      "unknown_template",
    );
    await expectError(
      make({
        destination: "https://example.com/n",
        external_key: "k".repeat(190),
        channels: ["newsletter"],
      }),
      400,
      "external_key_too_long",
    );
    await expectError(
      make({
        destination: "https://example.com/n",
        channels: Array.from({ length: 11 }, (_, i) => `c${i}`),
      }),
      400,
      "invalid_request",
    );
    expect(await linkTableCounts(a.id)).toEqual(before);
  });

  it("makes a new random slug when a random slug or its channel slug is taken", async () => {
    await createLink(env.DB, a, { destination: "https://example.com/t", slug: "aaaaaa" }, api);
    await createLink(env.DB, a, { destination: "https://example.com/t", slug: "bbbbbb-bs" }, api);
    const result = await make(
      { destination: "https://example.com/r", channels: ["bluesky"] },
      { ...noBudget, random: fixedRandom({ slugs: ["aaaaaa", "bbbbbb", "cccccc"] }) },
    );
    expect(slugs(result)).toEqual(["cccccc", "cccccc-bs"]);
    expect(await groupErrors()).toEqual([]);
  });

  it("makes a new group ID when one is taken, and never joins a group of another domain", async () => {
    const onB = await createLinks(
      env.DB,
      b,
      { destination: "https://b.example/x", slug: "x", channels: ["bluesky"] },
      api,
      noBudget,
    );
    const groupOfB = onB.links[0]?.link.group_id as number;
    const result = await make(
      { destination: "https://example.com/g", slug: "g", channels: ["bluesky"] },
      { ...noBudget, random: fixedRandom({ groupIds: [groupOfB, 77_777] }) },
    );
    expect(result.links.map((l) => l.link.group_id)).toEqual([77_777, 77_777]);
    expect(await groupRow(groupOfB)).toMatchObject({ domain_id: b.id, name: "x" });
    expect(await groupErrors()).toEqual([]);
    // Three rounds that all fail: 503, and nothing is written.
    const before = await linkTableCounts(a.id);
    await expectError(
      make(
        { destination: "https://example.com/h", slug: "h", channels: ["bluesky"] },
        { ...noBudget, random: fixedRandom({ groupIds: [groupOfB, groupOfB, groupOfB] }) },
      ),
      503,
      "try_again",
    );
    expect(await linkTableCounts(a.id)).toEqual(before);
  });

  it("adds channels to a main link that has no group, and to one that has a group", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      {
        destination: "https://example.com/m",
        slug: "m",
        tags: ["t1"],
        external_key: "main:1",
        utm: { source: "web", medium: "site", campaign: "c" },
      },
      api,
    );
    const first = await addChannels(
      env.DB,
      a,
      link.id,
      { channels: ["bluesky", "print"] },
      admin,
      noBudget,
    );
    expect(slugs(first)).toEqual(["m", "m-bs", "m-qr"]);
    expect(first.links.map((l) => l.created)).toEqual([false, true, true]);
    const [main, bs, qr] = first.links.map((l) => l.link) as [LinkRow, LinkRow, LinkRow];
    expect(main.group_id).not.toBeNull();
    expect(bs).toMatchObject({
      group_id: main.group_id,
      external_key: "main:1:bluesky",
      source: "admin",
      utm_source: "bluesky",
      utm_medium: "social",
      utm_campaign: "c",
    });
    expect(qr).toMatchObject({ utm_source: "print", utm_medium: "site" });
    expect(first.links.map((l) => l.tags)).toEqual([["t1"], ["t1"], ["t1"]]);
    const second = await addChannels(
      env.DB,
      a,
      link.id,
      { channels: ["print", "newsletter"] },
      admin,
      noBudget,
    );
    expect(slugs(second)).toEqual(["m", "m-qr", "m-nl"]);
    expect(second.links.map((l) => l.created)).toEqual([false, false, true]);
    expect(await rowCount("destination_groups", a.id)).toBe(1);
    // A deleted channel link is not made again.
    await removeLink(env.DB, a.id, qr.id);
    const third = await addChannels(env.DB, a, link.id, { channels: ["print"] }, admin, noBudget);
    expect(slugs(third)).toEqual(["m"]);
    expect(third.skipped).toEqual([
      { channel: "print", id: qr.id, slug: "m-qr", reason: "deleted" },
    ]);
    await expectError(
      addChannels(env.DB, a, 999_999, { channels: ["print"] }, admin, noBudget),
      404,
      "not_found",
    );
    await expectError(
      addChannels(env.DB, b, link.id, { channels: ["bluesky"] }, admin, noBudget),
      404,
      "not_found",
    );
    await expectError(
      addChannels(env.DB, a, link.id, { channels: [] }, admin, noBudget),
      400,
      "invalid_request",
    );
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("deletes the channel links of a main link in the same batch (Q98)", async () => {
    const made = await make({
      destination: "https://example.com/d",
      external_key: "del:1",
      channels: ["bluesky", "mastodon", "print"],
    });
    const [main, bs, ma, qr] = made.links.map((l) => l.link) as LinkRow[] as [
      LinkRow,
      LinkRow,
      LinkRow,
      LinkRow,
    ];
    // Deleting a channel link deletes only that link.
    expect((await removeLink(env.DB, a.id, ma.id)).links.map((l) => l.id)).toEqual([ma.id]);
    expect(await getLink(env.DB, a.id, bs.id)).not.toBeNull();
    const deleted = await removeLink(env.DB, a.id, main.id);
    expect(deleted.links.map((l) => l.id)).toEqual([main.id, bs.id, qr.id]);
    const rows = await env.DB.prepare(
      "SELECT id, deleted_at FROM links WHERE domain_id = ? ORDER BY id",
    )
      .bind(a.id)
      .all<{ id: number; deleted_at: number | null }>();
    expect(rows.results.every((r) => r.deleted_at !== null)).toBe(true);
    const at = rows.results.find((r) => r.id === main.id)?.deleted_at;
    expect(rows.results.find((r) => r.id === bs.id)?.deleted_at).toBe(at);
    await expectError(removeLink(env.DB, a.id, main.id), 404, "not_found");
    // A publish again gets 409 for the main key.
    await expectError(
      make({ destination: "https://example.com/d", external_key: "del:1", channels: ["bluesky"] }),
      409,
      "external_key_deleted",
    );
    expect(await groupErrors()).toEqual([]);
  });

  it("moves the whole group on a destination change of any link, with one history row each (Q77)", async () => {
    const made = await make({
      destination: "https://example.com/old",
      slug: "g",
      channels: ["bluesky", "mastodon"],
    });
    const [main, bs, ma] = made.links.map((l) => l.link) as [LinkRow, LinkRow, LinkRow];
    await removeLink(env.DB, a.id, ma.id);
    const changed = await changeLink(
      env.DB,
      a,
      bs.id,
      { destination: "https://example.com/new", title: "Only here" },
      api,
    );
    expect(changed.link).toMatchObject({
      destination: "https://example.com/new",
      title: "Only here",
    });
    expect((await getLink(env.DB, a.id, main.id))?.link).toMatchObject({
      destination: "https://example.com/new",
      title: null,
    });
    // A deleted link of the group gets the destination too, so the group stays equal.
    expect((await linkBySlug(a.id, "g-ma")).destination).toBe("https://example.com/new");
    expect((await groupRow(main.group_id as number))?.destination).toBe("https://example.com/new");
    expect(await historyOf(main.id)).toEqual(["https://example.com/old"]);
    expect(await historyOf(bs.id)).toEqual(["https://example.com/old"]);
    expect(await historyOf(ma.id)).toEqual([]);
    // The same destination again changes nothing and writes no history.
    await changeLink(env.DB, a, main.id, { destination: "https://example.com/new" }, api);
    expect(await historyOf(main.id)).toHaveLength(1);
    expect(await historyOf(bs.id)).toHaveLength(1);
    // A template or channels in a change are refused.
    await expectError(
      changeLink(env.DB, a, main.id, { template: 1 }, api),
      400,
      "field_not_changeable",
    );
    await expectError(
      changeLink(env.DB, a, main.id, { channels: ["print"] }, api),
      400,
      "field_not_changeable",
    );
    expect(await groupErrors()).toEqual([]);
  });

  it("keeps a link of another domain out of the statements (domain_id is bound)", async () => {
    const onA = await make({
      destination: "https://example.com/a",
      slug: "same",
      channels: ["bluesky"],
    });
    const onB = await createLinks(
      env.DB,
      b,
      { destination: "https://b.example/b", slug: "same", channels: ["bluesky"] },
      api,
      noBudget,
    );
    expect(onA.links[0]?.link.group_id).not.toBe(onB.links[0]?.link.group_id);
    // A change on A does not reach the group of B, which has the same slugs.
    await changeLink(
      env.DB,
      a,
      onA.links[0]?.link.id as number,
      { destination: "https://example.com/z" },
      api,
    );
    expect((await linkBySlug(b.id, "same-bs")).destination).toBe("https://b.example/b");
    // Add channel with the ID of B's link on domain A finds nothing.
    await expectError(
      addChannels(
        env.DB,
        a,
        onB.links[0]?.link.id as number,
        { channels: ["mastodon"] },
        admin,
        noBudget,
      ),
      404,
      "not_found",
    );
    // Deleting A's main link leaves B's links.
    await removeLink(env.DB, a.id, onA.links[0]?.link.id as number);
    expect((await linkBySlug(b.id, "same-bs")).deleted_at).toBeNull();
    expect(await groupErrors()).toEqual([]);
  });
});

describe("the links of the preview table (test/fixtures/channel-links.ts, Task 7)", () => {
  beforeEach(async () => {
    await resetDb();
  });

  // The new-link form shows these links before the save (admin/test/link-form.test.tsx runs
  // the same table through its preview). Here the server makes them.
  for (const c of CHANNEL_LINK_CASES) {
    it(c.name, async () => {
      const id = await seedDomain({
        hostname: "p.example",
        case_sensitive: c.caseSensitive ? 1 : 0,
      });
      const d = (await findDomainById(env.DB, id)) as DomainRow;
      await seedChannels(id, CASE_CHANNELS);
      const template = c.template
        ? await seedTemplate(id, "Case", c.template.utm, c.template.extra ?? null)
        : undefined;
      const result = await createLinks(
        env.DB,
        d,
        { ...c.input, ...(template === undefined ? {} : { template }) },
        admin,
        noBudget,
      );
      const made = result.links.map(({ link }) => ({
        slug: link.slug,
        final: buildDestination(link.destination, link.query_mode, utmOf(link), ""),
      }));
      expect(made).toEqual(c.expect);
      expect(await groupErrors()).toEqual([]);
    });
  }
});

describe("channel links at the same time", () => {
  beforeEach(async () => {
    await resetDb();
    a = await domain("a.example");
    await seedChannels(a.id, [
      { key: "bluesky", source: "bluesky", medium: "social", suffix: "bs" },
      { key: "mastodon", source: "mastodon", medium: "social", suffix: "ma" },
      { key: "newsletter", source: "newsletter", medium: "email", suffix: "nl" },
    ]);
  });

  /**
   * Runs two requests that both read before either writes. `first` writes first. The second
   * request's first batch must fail, and its second round must write or return what exists:
   * the test checks that it sent `secondBatches` write batches (2 when its second round
   * writes, 1 when it only reads).
   */
  async function race<T, U>(
    first: (db: D1Database) => Promise<T>,
    second: (db: D1Database) => Promise<U>,
    secondBatches = 2,
  ): Promise<[T, U]> {
    const one = heldWrites();
    const two = heldWrites();
    const p1 = first(one.db);
    const p2 = second(two.db).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await Promise.all([one.atWrite, two.atWrite]);
    one.release();
    const r1 = await p1;
    two.release();
    const r2 = await p2;
    // The invariants first, whatever the second request answered (review finding C5 (c)):
    // a race that breaks a group must fail here, not only by its number of batches.
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
    if ("error" in r2) throw r2.error;
    expect(one.writeBatches()).toBe(1);
    expect(two.writeBatches()).toBe(secondBatches);
    return [r1, r2.value];
  }

  it("makes a fixed main slug one time, and tells the request that lost (C5 a)", async () => {
    // Two bulk requests for the same slug, without a key and without channels, both read
    // before either writes. The insert of the main link of the second one must fail its
    // batch: a statement that skipped the taken slug would answer with the link of the
    // first request as its own, with `created: true`.
    const bulkOptions = { config: { d1WriteBudget: 0, maxClicksPerDay: 0 } };
    const bulk = (n: number, db: D1Database) =>
      createBulk(
        db,
        a,
        { links: [{ destination: `https://example.com/${n}`, slug: "fixed" }] },
        () => api,
        bulkOptions,
      );
    const one = heldWrites();
    const two = heldWrites();
    const p1 = bulk(1, one.db);
    const p2 = failure(bulk(2, two.db));
    await Promise.all([one.atWrite, two.atWrite]);
    one.release();
    const r1 = await p1;
    two.release();
    const e = await p2;
    expect(r1.items[0]?.links.map((l) => [l.link.slug, l.created])).toEqual([["fixed", true]]);
    expect([e.status, e.code]).toEqual([409, "slug_taken"]);
    // The second request sent its batch one time, and it wrote nothing.
    expect(two.writeBatches()).toBe(1);
    expect(await linkTableCounts(a.id)).toMatchObject({ links: 1, link_totals: 1 });
    const rows = await env.DB.prepare("SELECT slug, destination FROM links WHERE domain_id = ?")
      .bind(a.id)
      .all();
    expect(rows.results).toEqual([{ slug: "fixed", destination: "https://example.com/1" }]);
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("fails the batch when the insert of the main links made fewer rows (the gate)", async () => {
    // The gate itself, without the UNIQUE index: a main link that the batch names but did
    // not make. The slug exists with another destination, so the gate finds no such row.
    await make({ destination: "https://example.com/other", slug: "taken" });
    const now = Date.now();
    const link = {
      slug: "taken",
      destination: "https://example.com/mine",
      title: null,
      status_code: 301 as const,
      query_mode: "pass" as const,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_term: null,
      utm_content: null,
      utm_extra: null,
      note: null,
      source: "api" as const,
      external_key: null,
      created_by: null,
      group_id: null,
      ...NO_RULES,
    };
    await expect(
      env.DB.batch([mainLinksGate(env.DB, a.id, [link], dayOf(now), now)]),
    ).rejects.toThrow(/constraint failed/i);
    // It passes for the rows that the insert made.
    const ok = { ...link, slug: "mine" };
    await env.DB.batch([
      insertMainLinksStatement(env.DB, a.id, [ok], now),
      mainLinksGate(env.DB, a.id, [ok], dayOf(now), now),
    ]);
    expect(await rowCount("links", a.id)).toBe(2);
  });

  it("makes one set of links for the same keys", async () => {
    const input = {
      destination: "https://example.com/s",
      external_key: "same:1",
      channels: ["bluesky", "mastodon"],
    };
    const [one, two] = await race(
      (db) => make(input, noBudget, db),
      (db) => make(input, noBudget, db),
      1,
    );
    expect(ids(two)).toEqual(ids(one));
    expect(one.links.every((l) => l.created)).toBe(true);
    expect(two.links.every((l) => !l.created)).toBe(true);
    expect(await linkTableCounts(a.id)).toMatchObject({ links: 3, destination_groups: 1 });
    expect(await groupErrors()).toEqual([]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("makes each channel one time for different channel lists on a new post", async () => {
    const base = { destination: "https://example.com/n", external_key: "new:1" };
    const [one, two] = await race(
      (db) => make({ ...base, channels: ["bluesky", "mastodon"] }, noBudget, db),
      (db) => make({ ...base, channels: ["bluesky", "newsletter"] }, noBudget, db),
    );
    expect(two.links[0]?.link.id).toBe(one.links[0]?.link.id);
    expect(two.links[1]?.link.id).toBe(one.links[1]?.link.id);
    expect(two.links.map((l) => l.created)).toEqual([false, false, true]);
    const channels = await env.DB.prepare(
      "SELECT channel FROM links WHERE domain_id = ? AND channel IS NOT NULL ORDER BY channel",
    )
      .bind(a.id)
      .all<{ channel: string }>();
    expect(channels.results.map((r) => r.channel)).toEqual(["bluesky", "mastodon", "newsletter"]);
    expect(await rowCount("destination_groups", a.id)).toBe(1);
    expect(await groupErrors()).toEqual([]);
  });

  it("makes one group when a main link without a group gets two requests at the same time", async () => {
    const m = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/m", slug: "m", external_key: "m:1" },
      api,
    );
    // "Add channel" two times.
    const [one, two] = await race(
      (db) => addChannels(db, a, m.link.id, { channels: ["bluesky"] }, admin, noBudget),
      (db) => addChannels(db, a, m.link.id, { channels: ["mastodon"] }, admin, noBudget),
    );
    expect(slugs(one)).toEqual(["m", "m-bs"]);
    expect(slugs(two)).toEqual(["m", "m-ma"]);
    expect(two.links.map((l) => l.created)).toEqual([false, true]);
    // "Add channel" and a publish again with other channels, on another main link.
    const n = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/n", slug: "n", external_key: "n:1" },
      api,
    );
    const [three, four] = await race(
      (db) => addChannels(db, a, n.link.id, { channels: ["newsletter"] }, admin, noBudget),
      (db) =>
        make(
          {
            destination: "https://example.com/n",
            external_key: "n:1",
            channels: ["bluesky", "mastodon"],
          },
          noBudget,
          db,
        ),
    );
    expect(slugs(three)).toEqual(["n", "n-nl"]);
    // The request that lost returns its links after its second round.
    expect(slugs(four)).toEqual(["n", "n-bs", "n-ma"]);
    expect(four.links.map((l) => l.created)).toEqual([false, true, true]);
    for (const [main, size] of [
      [m.link.id, 3],
      [n.link.id, 4],
    ] as const) {
      const group = (await getLink(env.DB, a.id, main))?.link.group_id;
      const inGroup = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM links WHERE domain_id = ? AND group_id = ?",
      )
        .bind(a.id, group)
        .first<number>("n");
      expect(inGroup).toBe(size);
    }
    expect(await rowCount("destination_groups", a.id)).toBe(2);
    expect(await groupErrors()).toEqual([]);
  });

  it("gives a group made after a destination change was read the new destination", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/old", slug: "p", external_key: "p:1" },
      api,
    );
    // The change reads the main link while it has no group. Then a publish again makes the
    // group and a channel link. Then the batch of the change runs.
    const change = heldWrites();
    const pending = changeLink(
      change.db,
      a,
      link.id,
      { destination: "https://example.com/new" },
      api,
    );
    await change.atWrite;
    const publish = await make({
      destination: "https://example.com/old",
      external_key: "p:1",
      channels: ["bluesky"],
    });
    change.release();
    await pending;
    const bs = publish.links[1]?.link as LinkRow;
    expect((await linkBySlug(a.id, "p")).destination).toBe("https://example.com/new");
    expect((await linkBySlug(a.id, "p-bs")).destination).toBe("https://example.com/new");
    expect((await groupRow(bs.group_id as number))?.destination).toBe("https://example.com/new");
    expect(await historyOf(link.id)).toEqual(["https://example.com/old"]);
    expect(await historyOf(bs.id)).toEqual(["https://example.com/old"]);
    expect(await groupErrors()).toEqual([]);
  });

  it("gives a new channel link the destination of a change that ran after the publish read", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/old", slug: "q", external_key: "q:1" },
      api,
    );
    const publish = heldWrites();
    const pending = make(
      { destination: "https://example.com/old", external_key: "q:1", channels: ["bluesky"] },
      noBudget,
      publish.db,
    );
    await publish.atWrite;
    await changeLink(env.DB, a, link.id, { destination: "https://example.com/new" }, api);
    publish.release();
    const result = await pending;
    const bs = result.links[1]?.link as LinkRow;
    expect(bs.destination).toBe("https://example.com/new");
    expect((await groupRow(bs.group_id as number))?.destination).toBe("https://example.com/new");
    expect(await historyOf(link.id)).toEqual(["https://example.com/old"]);
    expect(await historyOf(bs.id)).toEqual([]);
    expect(await groupErrors()).toEqual([]);
  });

  it("makes a new random slug when another request takes it between the read and the write", async () => {
    const held = heldWrites();
    const pending = make(
      { destination: "https://example.com/r", channels: ["bluesky"] },
      { ...noBudget, random: fixedRandom({ slugs: ["race01", "race02"] }) },
      held.db,
    );
    await held.atWrite;
    await createLink(env.DB, a, { destination: "https://example.com/x", slug: "race01" }, api);
    held.release();
    const result = await pending;
    expect(slugs(result)).toEqual(["race02", "race02-bs"]);
    expect(await groupErrors()).toEqual([]);
  });
});

describe("the write budget of channel links (Q79)", () => {
  const today = dayOf(Date.now());

  async function usage() {
    return env.DB.prepare("SELECT * FROM write_usage WHERE day = ?")
      .bind(today)
      .first<{ click_rows: number; import_rows: number; cron_rows: number; api_rows: number }>();
  }

  async function setUsage(clickRows: number) {
    await env.DB.prepare(
      `INSERT INTO write_usage (day, click_rows) VALUES (?, ?)
       ON CONFLICT (day) DO UPDATE SET click_rows = excluded.click_rows`,
    )
      .bind(today, clickRows)
      .run();
  }

  beforeEach(async () => {
    await resetDb();
    a = await domain("a.example");
    const channels = Array.from({ length: 10 }, (_, i) => ({
      key: `c${i}`,
      source: `s${i}`,
      suffix: `x${i}`,
    }));
    await seedChannels(a.id, channels);
  });

  const tags20 = Array.from({ length: 20 }, (_, i) => `tag${i}`);
  const ten = Array.from({ length: 10 }, (_, i) => `c${i}`);

  it("counts the rows of a request with channels in api_rows, never fewer than it wrote", async () => {
    const counted = countingDb();
    await make(
      { destination: "https://example.com/c", slug: "c", tags: tags20, channels: ten },
      { config: { d1WriteBudget: 90_000 } },
      counted.db,
    );
    const rows = (await usage())?.api_rows ?? 0;
    // 11 links with 20 tags each, the index row of the 10 channel links, a group, and the
    // usage row.
    expect(rows).toBe(
      API_ROWS.usage +
        API_ROWS.group +
        11 * (API_ROWS.link + 20 * API_ROWS.tag) +
        10 * API_ROWS.channel,
    );
    expect(rows).toBeGreaterThanOrEqual(counted.written());
    // Add channel copies the tags of the main link: they are counted inside SQL.
    const main = await linkBySlug(a.id, "c");
    await env.DB.prepare("DELETE FROM links WHERE domain_id = ? AND channel = 'c9'")
      .bind(a.id)
      .run();
    const again = countingDb();
    await addChannels(again.db, a, main.id, { channels: ["c9"] }, admin, {
      config: { d1WriteBudget: 90_000 },
    });
    const added = ((await usage())?.api_rows ?? 0) - rows;
    expect(added).toBe(API_ROWS.usage + API_ROWS.link + API_ROWS.channel + 20 * API_ROWS.tag);
    expect(added).toBeGreaterThanOrEqual(again.written());
    // A main link that joins a new group is counted too.
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/j", slug: "j", tags: ["x"] },
      api,
    );
    const before = (await usage())?.api_rows ?? 0;
    const join = countingDb();
    await addChannels(join.db, a, link.id, { channels: ["c0", "c1"] }, admin, {
      config: { d1WriteBudget: 90_000 },
    });
    const joined = ((await usage())?.api_rows ?? 0) - before;
    expect(joined).toBe(
      API_ROWS.usage +
        API_ROWS.group +
        API_ROWS.joinGroup +
        2 * (API_ROWS.link + API_ROWS.channel + API_ROWS.tag),
    );
    expect(joined).toBeGreaterThanOrEqual(join.written());
  });

  it("does not count one link without channels", async () => {
    await make(
      { destination: "https://example.com/one", tags: tags20 },
      { config: { d1WriteBudget: 90_000 } },
    );
    expect((await usage())?.api_rows ?? 0).toBe(0);
  });

  it("may use the reserve, and gets 429 and writes nothing at the full budget", async () => {
    const budget = 90_000;
    const cost =
      API_ROWS.usage +
      API_ROWS.group +
      11 * (API_ROWS.link + 20 * API_ROWS.tag) +
      10 * API_ROWS.channel;
    // Only the reserve is left: the request still works.
    await setUsage(budget - 5_000);
    await make(
      { destination: "https://example.com/r1", slug: "r1", tags: tags20, channels: ten },
      { config: { d1WriteBudget: budget } },
    );
    expect((await usage())?.api_rows).toBe(cost);
    // The next one would pass the full budget.
    await setUsage(budget - cost * 2 + 1);
    const before = await linkTableCounts(a.id);
    let error: unknown;
    try {
      await make(
        { destination: "https://example.com/r2", slug: "r2", tags: tags20, channels: ten },
        { config: { d1WriteBudget: budget } },
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ServiceError);
    const e = error as ServiceError;
    expect([e.status, e.code]).toEqual([429, "budget_reached"]);
    const retry = Number(e.headers?.["Retry-After"]);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(86_400);
    expect(await linkTableCounts(a.id)).toEqual(before);
    expect((await usage())?.api_rows).toBe(cost);
    // The gate inside the batch refuses it too, when the read saw room (another writer used
    // the rows in between).
    await setUsage(budget - cost * 2);
    const held = heldWrites();
    const pending = make(
      { destination: "https://example.com/r3", slug: "r3", tags: tags20, channels: ten },
      { config: { d1WriteBudget: budget } },
      held.db,
    ).catch((err: unknown) => err);
    await held.atWrite;
    await setUsage(budget - cost * 2 + 1);
    held.release();
    expect(await pending).toSatisfy((x: unknown) => x instanceof ServiceError && x.status === 429);
    expect(await linkTableCounts(a.id)).toEqual(before);
    // Without a budget there is no test, and the rows are still counted.
    await make(
      { destination: "https://example.com/r4", slug: "r4", tags: tags20, channels: ten },
      noBudget,
    );
    expect((await usage())?.api_rows).toBe(cost * 2);
  });

  it("stops clicks when the counted rows use the budget, as an import does", async () => {
    const config = { d1WriteBudget: 20_000, maxClicksPerDay: 0 };
    const limits = clickLimits(config);
    await make(
      { destination: "https://example.com/c", slug: "c", tags: tags20, channels: ten },
      { config },
    );
    const link = await linkBySlug(a.id, "c");
    const click = (id: number) =>
      insertClick(
        env.DB,
        {
          domainId: a.id,
          day: today,
          linkId: link.id,
          id,
          ts: Date.now(),
          referrer: null,
          referrerHost: null,
          country: null,
          device: null,
          browser: null,
          os: null,
          isBot: false,
          visitorHash: null,
          variant: null,
        },
        limits,
      ).run();
    expect((await click(1)).meta.changes).toBe(1);
    // The rows of the API writers bring the used rows to the budget minus the reserve.
    await env.DB.prepare("UPDATE write_usage SET api_rows = ? WHERE day = ?")
      .bind(20_000 - 5_000, today)
      .run();
    expect((await click(2)).meta.changes).toBe(0);
  });
});
