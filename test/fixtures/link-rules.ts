import type { CheckedLink, LinkFields } from "../../shared/link-rules";

/**
 * One table of good and bad links. test/node/link-rules.test.ts runs it through
 * shared/link-rules.ts. The import through the admin (Task 12) and the CLI (Task 13) run
 * the same table, so every path checks a link the same way. Made by hand, no real data.
 */

export interface LinkRuleCase {
  name: string;
  input: LinkFields;
  /** The domain's setting. Default false. */
  caseSensitive?: boolean;
  expect: { ok: true; link: Partial<CheckedLink> } | { ok: false; code: string; field: string };
}

const bad = (code: string, field: string) => ({ ok: false, code, field }) as const;

export const LINK_RULE_CASES: LinkRuleCase[] = [
  {
    name: "a plain link",
    input: { slug: "launch", destination: "https://example.com/a" },
    expect: { ok: true, link: { slug: "launch", destination: "https://example.com/a" } },
  },
  {
    name: "a slug in another case, on a domain that is not case-sensitive",
    input: { slug: "Launch-2026_v.1", destination: "https://example.com/" },
    expect: { ok: true, link: { slug: "launch-2026_v.1" } },
  },
  {
    name: "a slug in another case, on a case-sensitive domain",
    input: { slug: "Launch", destination: "https://example.com/" },
    caseSensitive: true,
    expect: { ok: true, link: { slug: "Launch" } },
  },
  {
    name: "a destination in another case, with spaces",
    input: { slug: "norm", destination: "  HTTPS://Example.COM  " },
    expect: { ok: true, link: { destination: "https://example.com/" } },
  },
  {
    name: "an http destination with a query and a fragment",
    input: { slug: "q", destination: "http://example.com/p?a=1&b=2#top" },
    expect: { ok: true, link: { destination: "http://example.com/p?a=1&b=2#top" } },
  },
  {
    name: "a title and a note with spaces around them",
    input: { slug: "t", destination: "https://example.com/", title: "  Hello  ", note: " n " },
    expect: { ok: true, link: { title: "Hello", note: "n" } },
  },
  {
    name: "an empty title",
    input: { slug: "t2", destination: "https://example.com/", title: "   " },
    expect: { ok: true, link: { title: null } },
  },
  {
    name: "a title of 200 characters",
    input: { slug: "t3", destination: "https://example.com/", title: "x".repeat(200) },
    expect: { ok: true, link: { title: "x".repeat(200) } },
  },
  {
    name: "UTM values are made lowercase",
    input: {
      slug: "u",
      destination: "https://example.com/",
      utm: { source: " Newsletter ", medium: "Email", extra: { Ref: "A" } },
    },
    expect: {
      ok: true,
      link: {
        utm: {
          source: "newsletter",
          medium: "email",
          campaign: null,
          term: null,
          content: null,
          extra: { ref: "a" },
        },
      },
    },
  },
  {
    name: "the reserved path admin",
    input: { slug: "admin", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "ADMIN in capitals",
    input: { slug: "ADMIN", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "Login",
    input: { slug: "Login", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "api",
    input: { slug: "aPi", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "yourls-api.php",
    input: { slug: "YOURLS-API.PHP", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "_health",
    input: { slug: "_Health", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "robots.txt",
    input: { slug: "Robots.TXT", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "favicon.ico",
    input: { slug: "favicon.ico", destination: "https://example.com/" },
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "a reserved path on a case-sensitive domain",
    input: { slug: "Admin", destination: "https://example.com/" },
    caseSensitive: true,
    expect: bad("slug_reserved", "slug"),
  },
  {
    name: "an empty slug",
    input: { slug: "", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug with a slash",
    input: { slug: "a/b", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug with a space",
    input: { slug: "bad key", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug that is a dot",
    input: { slug: ".", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug that is two dots",
    input: { slug: "..", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug with ~ at the end",
    input: { slug: "promo~", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug with a letter that is not ASCII",
    input: { slug: "über", destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "a slug of 101 characters",
    input: { slug: "a".repeat(101), destination: "https://example.com/" },
    expect: bad("slug_invalid", "slug"),
  },
  {
    name: "an ftp destination",
    input: { slug: "f", destination: "ftp://example.com/file" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "a mailto destination",
    input: { slug: "m", destination: "mailto:someone@example.com" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "a javascript destination",
    input: { slug: "j", destination: "javascript:alert(1)" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "an app destination",
    input: { slug: "app", destination: "itms-apps://apps.example/app/id1" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "text that is not a URL",
    input: { slug: "n", destination: "not a url" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "a URL without a host",
    input: { slug: "h", destination: "https://" },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "a destination longer than 2,048 characters",
    input: { slug: "long", destination: `https://example.com/${"a".repeat(2048)}` },
    expect: bad("invalid_destination", "destination"),
  },
  {
    name: "a title of 201 characters",
    input: { slug: "t4", destination: "https://example.com/", title: "x".repeat(201) },
    expect: bad("invalid_title", "title"),
  },
  {
    name: "a note of 1,001 characters",
    input: { slug: "n2", destination: "https://example.com/", note: "x".repeat(1001) },
    expect: bad("invalid_note", "note"),
  },
  {
    name: "a UTM value of 201 characters",
    input: { slug: "u2", destination: "https://example.com/", utm: { source: "x".repeat(201) } },
    expect: bad("invalid_utm", "utm.source"),
  },
  {
    name: "a custom parameter with a bad name",
    input: { slug: "u3", destination: "https://example.com/", utm: { extra: { "Bad Key!": "v" } } },
    expect: bad("invalid_utm", "utm.extra"),
  },
  {
    name: "utm_source as a custom parameter",
    input: { slug: "u4", destination: "https://example.com/", utm: { extra: { utm_source: "x" } } },
    expect: bad("invalid_utm", "utm.extra"),
  },
  {
    name: "the slug is checked first",
    input: { slug: "admin", destination: "mailto:x@example.com", title: "x".repeat(300) },
    expect: bad("slug_reserved", "slug"),
  },
];
