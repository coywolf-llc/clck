import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { RESERVED_SEGMENTS } from "../../shared/reserved";
import { RANDOM_SLUG_ALPHABET } from "../../shared/slug";
import { findDomainById } from "../../src/db/domains";
import { updateLink } from "../../src/db/links";
import type { DomainRow } from "../../src/db/types";
import {
  changeLink,
  checkSlug,
  createLink,
  getLink,
  removeLink,
  ServiceError,
  searchLinks,
} from "../../src/links/service";
import { resetDb, seedDomain, seedLink, setLinkTotals, sortClicksErrors } from "./helpers/db";

const admin = { userId: null, source: "admin" as const };
const api = { userId: null, source: "api" as const };
let a: DomainRow;
let b: DomainRow;
let sensitive: DomainRow;

async function domain(hostname: string, caseSensitive: 0 | 1 = 0): Promise<DomainRow> {
  const id = await seedDomain({ hostname, case_sensitive: caseSensitive });
  return (await findDomainById(env.DB, id)) as DomainRow;
}

async function expectError(p: Promise<unknown>, status: number, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy(
    (e: unknown) => e instanceof ServiceError && e.status === status && e.code === code,
  );
}

describe("links service", () => {
  beforeEach(async () => {
    await resetDb();
    a = await domain("a.example");
    b = await domain("b.example");
    sensitive = await domain("c.example", 1);
  });

  it("refuses reserved paths as slugs, in any case (spec section 17)", async () => {
    for (const r of RESERVED_SEGMENTS) {
      for (const slug of [r, r.toUpperCase()]) {
        await expectError(
          createLink(env.DB, a, { destination: "https://example.com/", slug }, admin),
          400,
          "slug_reserved",
        );
      }
    }
  });

  it("refuses slugs that break the rules", async () => {
    for (const slug of ["a b", "a/b", "abc~", "..", "ü", "x".repeat(101)]) {
      await expectError(
        createLink(env.DB, a, { destination: "https://example.com/", slug }, admin),
        400,
        "slug_invalid",
      );
    }
  });

  it("makes a random slug when none is given", async () => {
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/" }, admin);
    expect(link.slug).toHaveLength(6);
    for (const ch of link.slug) expect(RANDOM_SLUG_ALPHABET).toContain(ch);
  });

  it("takes a slug on its own domain only", async () => {
    await createLink(env.DB, a, { destination: "https://example.com/", slug: "abc" }, admin);
    await expectError(
      createLink(env.DB, a, { destination: "https://example.com/2", slug: "abc" }, admin),
      409,
      "slug_taken",
    );
    const other = await createLink(
      env.DB,
      b,
      { destination: "https://example.com/3", slug: "abc" },
      admin,
    );
    expect(other.link.domain_id).toBe(b.id);
  });

  it("compares slugs without case on a domain that is not case-sensitive", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/", slug: "Abc" },
      admin,
    );
    expect(link.slug).toBe("abc");
    await expectError(
      createLink(env.DB, a, { destination: "https://example.com/", slug: "ABC" }, admin),
      409,
      "slug_taken",
    );
  });

  it("keeps case on a case-sensitive domain", async () => {
    await createLink(
      env.DB,
      sensitive,
      { destination: "https://example.com/", slug: "Abc" },
      admin,
    );
    const second = await createLink(
      env.DB,
      sensitive,
      { destination: "https://example.com/", slug: "abc" },
      admin,
    );
    expect(second.link.slug).toBe("abc");
  });

  it("keeps the slug of a deleted link taken", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/", slug: "old" },
      admin,
    );
    await removeLink(env.DB, a.id, link.id);
    expect(await checkSlug(env.DB, a, "old")).toMatchObject({
      available: false,
      reason: "taken_deleted",
    });
    expect(await checkSlug(env.DB, a, "new")).toMatchObject({ available: true });
    expect(await checkSlug(env.DB, a, "API")).toMatchObject({
      available: false,
      reason: "reserved",
    });
  });

  it("accepts only http and https destinations", async () => {
    for (const destination of [
      "javascript:alert(1)",
      "ftp://example.com/",
      "example.com",
      "data:text/html,x",
    ]) {
      await expectError(createLink(env.DB, a, { destination }, admin), 400, "invalid_destination");
    }
  });

  it("makes UTM values lowercase and checks custom parameters", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      {
        destination: "https://example.com/",
        utm: { source: " Newsletter ", medium: "Email", campaign: "", extra: { Ref: "Spring" } },
      },
      admin,
    );
    expect([link.utm_source, link.utm_medium, link.utm_campaign]).toEqual([
      "newsletter",
      "email",
      null,
    ]);
    expect(JSON.parse(link.utm_extra ?? "{}")).toEqual({ ref: "spring" });
    await expectError(
      createLink(
        env.DB,
        a,
        { destination: "https://example.com/", utm: { extra: { utm_source: "x" } } },
        admin,
      ),
      400,
      "invalid_utm",
    );
    await expectError(
      createLink(
        env.DB,
        a,
        { destination: "https://example.com/", utm: { extra: { "bad key": "x" } } },
        admin,
      ),
      400,
      "invalid_utm",
    );
  });

  it("uses the domain's default status code", async () => {
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/" }, admin);
    expect(link.status_code).toBe(301);
  });

  it("refuses a user name in a new destination, and keeps a stored one working (review K2)", async () => {
    const withUser = "https://user:pass@example.com/";
    await expectError(
      createLink(env.DB, a, { destination: withUser }, admin),
      400,
      "invalid_destination",
    );
    // A link from before the rule: its other values change, also when the form sends the
    // destination again. A new destination with a user name is refused.
    const id = await seedLink(a.id, "old", withUser);
    const changed = await changeLink(
      env.DB,
      a,
      id,
      { destination: withUser, title: "Kept" },
      admin,
    );
    expect(changed.link).toMatchObject({ destination: withUser, title: "Kept" });
    await expectError(
      changeLink(env.DB, a, id, { destination: "https://other@example.com/" }, admin),
      400,
      "invalid_destination",
    );
  });

  it("writes one history row for a destination change, and none for other changes", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/one", tags: ["x"] },
      admin,
    );
    await changeLink(env.DB, a, link.id, { title: "New title" }, admin);
    let history = await env.DB.prepare("SELECT * FROM destination_history WHERE link_id = ?")
      .bind(link.id)
      .all();
    expect(history.results).toHaveLength(0);
    const changed = await changeLink(
      env.DB,
      a,
      link.id,
      { destination: "https://example.com/two" },
      api,
    );
    expect(changed.link.destination).toBe("https://example.com/two");
    expect(changed.tags).toEqual(["x"]);
    history = await env.DB.prepare("SELECT * FROM destination_history WHERE link_id = ?")
      .bind(link.id)
      .all();
    expect(history.results).toHaveLength(1);
    expect(history.results[0]).toMatchObject({
      destination: "https://example.com/one",
      source: "api",
      domain_id: a.id,
    });
  });

  it("replaces tags when tags are given", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/", tags: ["One", "two", "one"] },
      admin,
    );
    expect((await getLink(env.DB, a.id, link.id))?.tags).toEqual(["one", "two"]);
    await changeLink(env.DB, a, link.id, { tags: ["three"] }, admin);
    expect((await getLink(env.DB, a.id, link.id))?.tags).toEqual(["three"]);
  });

  it("does not read, change, or delete a link of another domain", async () => {
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/" }, admin);
    expect(await getLink(env.DB, b.id, link.id)).toBeNull();
    await expectError(changeLink(env.DB, b, link.id, { title: "x" }, admin), 404, "not_found");
    await expectError(removeLink(env.DB, b.id, link.id), 404, "not_found");
    expect(await getLink(env.DB, a.id, link.id)).not.toBeNull();
  });

  it("returns the same link for the same external key", async () => {
    const input = { destination: "https://example.com/post", external_key: "emdash:site:42" };
    const first = await createLink(env.DB, a, input, api);
    const again = await createLink(
      env.DB,
      a,
      { ...input, destination: "https://example.com/other" },
      api,
    );
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.link.id).toBe(first.link.id);
    expect(again.link.destination).toBe("https://example.com/post");
    const onB = await createLink(env.DB, b, input, api);
    expect(onB.created).toBe(true);
  });

  it("refuses the external key of a deleted link", async () => {
    const input = { destination: "https://example.com/post", external_key: "emdash:site:43" };
    const { link } = await createLink(env.DB, a, input, api);
    await removeLink(env.DB, a.id, link.id);
    await expectError(createLink(env.DB, a, input, api), 409, "external_key_deleted");
  });

  it("searches and pages through links of one domain, each one time", async () => {
    for (let i = 0; i < 7; i++) {
      await createLink(
        env.DB,
        a,
        {
          destination: `https://example.com/${i}`,
          slug: `page-${i}`,
          title: i % 2 ? "Spring sale" : "Other",
        },
        admin,
      );
    }
    await createLink(
      env.DB,
      b,
      { destination: "https://example.com/b", slug: "page-b", title: "Spring sale" },
      admin,
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchLinks(env.DB, a.id, { limit: 3, cursor });
      seen.push(...page.links.map((l) => l.link.slug));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    expect(seen).not.toContain("page-b");
    const spring = await searchLinks(env.DB, a.id, { q: "spring" });
    expect(spring.links.map((l) => l.link.slug).sort()).toEqual(["page-1", "page-3", "page-5"]);
    const pct = await searchLinks(env.DB, a.id, { q: "%" });
    expect(pct.links).toHaveLength(0);
  });

  it("filters by tag and source", async () => {
    await createLink(
      env.DB,
      a,
      { destination: "https://example.com/1", slug: "t1", tags: ["promo"] },
      admin,
    );
    await createLink(env.DB, a, { destination: "https://example.com/2", slug: "t2" }, api);
    expect(
      (await searchLinks(env.DB, a.id, { tag: "Promo" })).links.map((l) => l.link.slug),
    ).toEqual(["t1"]);
    expect(
      (await searchLinks(env.DB, a.id, { source: "api" })).links.map((l) => l.link.slug),
    ).toEqual(["t2"]);
  });

  it("makes the link_totals row of a new link in the same batch (Q52)", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/n", slug: "new", tags: ["x"] },
      admin,
    );
    // A random slug, an external key, and each source that makes links.
    await createLink(env.DB, a, { destination: "https://example.com/r" }, api);
    await createLink(env.DB, b, { destination: "https://example.com/k", external_key: "k:1" }, api);
    expect(
      await env.DB.prepare(
        "SELECT clicks, bots, imported, imported_bots, sort_clicks FROM link_totals WHERE domain_id = ? AND link_id = ?",
      )
        .bind(a.id, link.id)
        .first(),
    ).toEqual({ clicks: 0, bots: 0, imported: 0, imported_bots: 0, sort_clicks: 0 });
    expect(await sortClicksErrors()).toEqual([]);

    // A link whose slug is taken makes no row: the batch is one transaction.
    await expectError(
      createLink(env.DB, a, { destination: "https://example.com/n", slug: "NEW" }, admin),
      409,
      "slug_taken",
    );
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM link_totals").first<number>("n");
    expect(count).toBe(3);
  });

  it("sorts by all-time clicks, pages from the cursor, and keeps the filters (Q52)", async () => {
    const made: Record<string, number> = {};
    for (const [slug, clicks, extra] of [
      ["low", 1, { tags: ["promo"] }],
      ["mid", 5, { utm: { campaign: "spring" } }],
      ["top", 9, { tags: ["promo"] }],
      ["tie-1", 5, {}],
      ["gone", 50, {}],
      ["zero", 0, {}],
    ] as const) {
      const { link } = await createLink(
        env.DB,
        a,
        { destination: `https://example.com/${slug}`, slug, ...extra },
        slug === "zero" ? api : admin,
      );
      made[slug] = link.id;
      await setLinkTotals(a.id, link.id, { clicks, bots: 2 }).run();
    }
    await removeLink(env.DB, a.id, made.gone as number);
    // Another domain's link with more clicks is never in the list.
    const { link: other } = await createLink(
      env.DB,
      b,
      { destination: "https://example.com/b", slug: "big" },
      admin,
    );
    await setLinkTotals(b.id, other.id, { clicks: 99 }).run();

    const slugs = async (q: Parameters<typeof searchLinks>[2]) =>
      (await searchLinks(env.DB, a.id, { sort: "clicks", ...q })).links.map((l) => l.link.slug);
    // Ties: the newest link (the higher ID) first.
    expect(await slugs({})).toEqual(["top", "tie-1", "mid", "low", "zero"]);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchLinks(env.DB, a.id, { sort: "clicks", limit: 2, cursor });
      seen.push(...page.links.map((l) => l.link.slug));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["top", "tie-1", "mid", "low", "zero"]);
    expect(await slugs({ tag: "promo" })).toEqual(["top", "low"]);
    expect(await slugs({ campaign: "spring" })).toEqual(["mid"]);
    expect(await slugs({ source: "api" })).toEqual(["zero"]);
    expect(await slugs({ q: "i" })).toEqual(["tie-1", "mid"]);
    expect(await sortClicksErrors()).toEqual([]);
  });

  it("changes only the UTM fields that a patch has", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      {
        destination: "https://example.com/u",
        utm: { source: "news", medium: "email", extra: { promo: "x" } },
      },
      admin,
    );
    const utm = async (patch: unknown) => {
      const changed = await changeLink(env.DB, a, link.id, patch, api);
      return {
        source: changed.link.utm_source,
        medium: changed.link.utm_medium,
        campaign: changed.link.utm_campaign,
        extra: changed.link.utm_extra,
      };
    };
    expect(await utm({ utm: { campaign: "Spring" } })).toEqual({
      source: "news",
      medium: "email",
      campaign: "spring",
      extra: '{"promo":"x"}',
    });
    // null and "" remove a field. The other fields stay.
    expect(await utm({ utm: { medium: null, campaign: "" } })).toEqual({
      source: "news",
      medium: null,
      campaign: null,
      extra: '{"promo":"x"}',
    });
    // extra replaces all custom parameters.
    expect(await utm({ utm: { extra: { ref: "a" } } })).toMatchObject({
      source: "news",
      extra: '{"ref":"a"}',
    });
    expect(await utm({ utm: { extra: {} } })).toMatchObject({ source: "news", extra: null });
    // A patch without utm changes no UTM value.
    expect(await utm({ title: "T" })).toMatchObject({ source: "news" });
    expect(await utm({ utm: null })).toEqual({
      source: null,
      medium: null,
      campaign: null,
      extra: null,
    });
  });

  it("refuses a patch with slug or external_key", async () => {
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/" }, admin);
    await expectError(
      changeLink(env.DB, a, link.id, { slug: "renamed" }, api),
      400,
      "field_not_changeable",
    );
    await expectError(
      changeLink(env.DB, a, link.id, { title: "T", external_key: "k" }, api),
      400,
      "field_not_changeable",
    );
    const after = await getLink(env.DB, a.id, link.id);
    expect(after?.link).toMatchObject({ slug: link.slug, title: null, external_key: null });
  });

  it("writes no history and no tags for a link that was deleted after it was read", async () => {
    const { link } = await createLink(
      env.DB,
      a,
      { destination: "https://example.com/one", tags: ["x"] },
      admin,
    );
    await removeLink(env.DB, a.id, link.id);
    // The row as it was read before the delete.
    const result = await updateLink(
      env.DB,
      a.id,
      link,
      { destination: "https://example.com/two" },
      ["y", "z"],
      null,
      "api",
      Date.now(),
    );
    expect(result).toBeNull();
    const history = await env.DB.prepare("SELECT * FROM destination_history WHERE link_id = ?")
      .bind(link.id)
      .all();
    expect(history.results).toHaveLength(0);
    const tags = await env.DB.prepare("SELECT tag FROM link_tags WHERE link_id = ?")
      .bind(link.id)
      .all<{ tag: string }>();
    expect(tags.results.map((t) => t.tag)).toEqual(["x"]);
  });

  it("records each old destination one time when two changes run at the same time", async () => {
    const { link } = await createLink(env.DB, a, { destination: "https://example.com/0" }, admin);
    await Promise.all([
      changeLink(env.DB, a, link.id, { destination: "https://example.com/1" }, api),
      changeLink(env.DB, a, link.id, { destination: "https://example.com/2" }, api),
    ]);
    const history = await env.DB.prepare(
      "SELECT destination FROM destination_history WHERE link_id = ? ORDER BY id",
    )
      .bind(link.id)
      .all<{ destination: string }>();
    const final = (await getLink(env.DB, a.id, link.id))?.link.destination;
    const old = history.results.map((h) => h.destination);
    expect(old).toHaveLength(2);
    expect(old[0]).toBe("https://example.com/0");
    expect(new Set([...old, final])).toEqual(
      new Set(["https://example.com/0", "https://example.com/1", "https://example.com/2"]),
    );
  });

  it("makes one link for two requests with the same external key at the same time", async () => {
    const input = { destination: "https://example.com/r", external_key: "race:1" };
    const [one, two] = await Promise.all([
      createLink(env.DB, a, input, api),
      createLink(env.DB, a, input, api),
    ]);
    expect(one.link.id).toBe(two.link.id);
    expect([one.created, two.created].sort()).toEqual([false, true]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM links WHERE domain_id = ?")
      .bind(a.id)
      .first<number>("n");
    expect(n).toBe(1);
  });
});
