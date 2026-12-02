import { describe, expect, it } from "vitest";
import {
  BIO_INTRO_MAX,
  BIO_ITEMS_MAX,
  BIO_LABEL_MAX,
  BIO_TITLE_MAX,
  type BioPage,
  checkBioPage,
} from "../../shared/bio";

function ok(input: unknown): BioPage {
  const r = checkBioPage(input);
  if (!r.ok) throw new Error(`${r.field}: ${r.message}`);
  return r.page;
}

function fails(input: unknown): string {
  const r = checkBioPage(input);
  expect(r.ok, JSON.stringify(input).slice(0, 200)).toBe(false);
  if (r.ok) return "";
  expect(r.code).toBe("invalid_bio");
  expect(r.message.length).toBeGreaterThan(0);
  return r.field;
}

const page = (extra: Record<string, unknown> = {}) => ({ title: "My links", ...extra });

describe("the rules of a link-in-bio page (Q122)", () => {
  it("keeps a valid page in a fixed form, with the place of each item", () => {
    expect(
      ok({
        title: "  My links ",
        intro: " Line one\r\nline two ",
        published: true,
        items: [
          { label: " Launch ", link_id: 12 },
          { label: "Shop", url: " HTTPS://Shop.Example.com/?a=1 " },
        ],
      }),
    ).toEqual({
      title: "My links",
      intro: "Line one\nline two",
      published: true,
      items: [
        { position: 0, label: "Launch", link_id: 12, url: null },
        { position: 1, label: "Shop", link_id: null, url: "https://shop.example.com/?a=1" },
      ],
    });
    expect(ok(page())).toEqual({ title: "My links", intro: null, published: false, items: [] });
    expect(ok(page({ intro: "   ", published: false })).intro).toBeNull();
  });

  it("checks the title, the text, and the labels", () => {
    expect(ok(page({ title: "t".repeat(BIO_TITLE_MAX) })).title).toHaveLength(BIO_TITLE_MAX);
    expect(fails(page({ title: "t".repeat(BIO_TITLE_MAX + 1) }))).toBe("title");
    expect(fails(page({ title: "  " }))).toBe("title");
    expect(fails({})).toBe("title");
    expect(fails(page({ title: "Two\nlines" }))).toBe("title");
    expect(fails(page({ title: 42 }))).toBe("title");
    expect(ok(page({ intro: "i".repeat(BIO_INTRO_MAX) })).intro).toHaveLength(BIO_INTRO_MAX);
    expect(fails(page({ intro: "i".repeat(BIO_INTRO_MAX + 1) }))).toBe("intro");
    expect(fails(page({ intro: "bell\u0007" }))).toBe("intro");
    expect(fails(page({ intro: 5 }))).toBe("intro");
    const item = (label: unknown) => page({ items: [{ label, url: "https://example.com/" }] });
    expect(ok(item("l".repeat(BIO_LABEL_MAX))).items[0]?.label).toHaveLength(BIO_LABEL_MAX);
    expect(fails(item("l".repeat(BIO_LABEL_MAX + 1)))).toBe("items.0.label");
    expect(fails(item(""))).toBe("items.0.label");
    expect(fails(item("tab\there"))).toBe("items.0.label");
    expect(fails(page({ published: "yes" }))).toBe("published");
  });

  it("an item is a short link or a URL, never both and never neither", () => {
    expect(fails(page({ items: [{ label: "x", link_id: 3, url: "https://example.com/" }] }))).toBe(
      "items.0",
    );
    expect(fails(page({ items: [{ label: "x" }] }))).toBe("items.0");
    expect(fails(page({ items: [{ label: "x", link_id: null, url: "" }] }))).toBe("items.0");
    for (const id of [0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1]) {
      expect(fails(page({ items: [{ label: "x", link_id: id }] })), String(id)).toBe(
        "items.0.link_id",
      );
    }
  });

  it("a URL item is http or https", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "ftp://example.com/",
      "mailto:a@example.com",
      "not a url",
      7,
    ]) {
      expect(fails(page({ items: [{ label: "x", url }] })), String(url)).toBe("items.0.url");
    }
    expect(ok(page({ items: [{ label: "x", url: "http://example.com" }] })).items[0]).toMatchObject(
      {
        url: "http://example.com/",
      },
    );
  });

  it("has at most 50 items", () => {
    const items = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ label: `L${i}`, url: `https://example.com/${i}` }));
    expect(ok(page({ items: items(BIO_ITEMS_MAX) })).items).toHaveLength(BIO_ITEMS_MAX);
    expect(fails(page({ items: items(BIO_ITEMS_MAX + 1) }))).toBe("items");
    // The second problem item is named by its place.
    expect(fails(page({ items: [...items(2), { label: "bad", url: "nope" }] }))).toBe(
      "items.2.url",
    );
  });

  it("refuses fields that are not known, and a value that is not an object", () => {
    expect(fails(page({ theme: "dark" }))).toBe("theme");
    expect(fails(page({ items: [{ label: "x", url: "https://e.com/", image: "a.png" }] }))).toBe(
      "items.0.image",
    );
    expect(fails(page({ items: "x" }))).toBe("items");
    expect(fails(page({ items: ["x"] }))).toBe("items.0");
    expect(fails(null)).toBe("");
    expect(fails([])).toBe("");
  });
});
