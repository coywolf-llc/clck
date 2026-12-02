import type { UtmField, UtmInput } from "../../shared/utm";

/**
 * One table of requests with a template and channels, and the links that the server makes
 * for them (docs/plan-phase-3.md, Task 7). test/worker/channel-links.test.ts sends each
 * request to `POST /links` (createLinks) and reads the links back. admin/test/link-form.test.tsx
 * runs the same requests through the preview of the new-link form ("Links to create"). So
 * the form shows what the server makes. Made by hand, no real data.
 */

export interface CaseChannel {
  key: string;
  name: string;
  source: string;
  medium: string | null;
  suffix: string;
}

/** The channels of the domain in every case. */
export const CASE_CHANNELS: CaseChannel[] = [
  { key: "bluesky", name: "Bluesky", source: "bluesky", medium: "social", suffix: "bs" },
  { key: "newsletter", name: "Newsletter", source: "newsletter", medium: "email", suffix: "nl" },
  { key: "print", name: "Print / QR", source: "print", medium: null, suffix: "qr" },
];

export interface ChannelLinkCase {
  name: string;
  /** The domain's setting. Default false. */
  caseSensitive?: boolean;
  /** A template of the domain, with its values as they are stored (lowercase). */
  template?: { utm: Partial<Record<UtmField, string>>; extra?: Record<string, string> };
  input: {
    destination: string;
    slug: string;
    query_mode?: "pass" | "drop";
    utm?: UtmInput;
    channels: string[];
  };
  /**
   * The links that the server makes, the main link first: the slug, and the final URL for a
   * visitor without a query string.
   */
  expect: { slug: string; final: string }[];
}

export const CHANNEL_LINK_CASES: ChannelLinkCase[] = [
  {
    name: "typed values, a channel with a medium and one without",
    input: {
      destination: "https://example.com/post",
      slug: "post",
      utm: { campaign: "spring" },
      channels: ["bluesky", "print"],
    },
    expect: [
      { slug: "post", final: "https://example.com/post?utm_campaign=spring" },
      {
        slug: "post-bs",
        final: "https://example.com/post?utm_source=bluesky&utm_medium=social&utm_campaign=spring",
      },
      { slug: "post-qr", final: "https://example.com/post?utm_source=print&utm_campaign=spring" },
    ],
  },
  {
    name: "a template with {slug}: typed values win, and the channel wins for source and medium",
    template: {
      utm: { source: "tmpl", medium: "tmplmed", campaign: "{slug}", content: "from-template" },
      extra: { ref: "{slug}-x" },
    },
    input: {
      destination: "https://example.com/p",
      slug: "Big-Post",
      utm: { content: "Mine", extra: { ref: "own" } },
      channels: ["bluesky", "print"],
    },
    expect: [
      {
        slug: "big-post",
        final:
          "https://example.com/p?utm_source=tmpl&utm_medium=tmplmed&utm_campaign=big-post&utm_content=mine&ref=own",
      },
      {
        slug: "big-post-bs",
        final:
          "https://example.com/p?utm_source=bluesky&utm_medium=social&utm_campaign=big-post&utm_content=mine&ref=own",
      },
      {
        slug: "big-post-qr",
        final:
          "https://example.com/p?utm_source=print&utm_medium=tmplmed&utm_campaign=big-post&utm_content=mine&ref=own",
      },
    ],
  },
  {
    name: "a case-sensitive domain keeps the case of the slug, and {slug} is lowercase",
    caseSensitive: true,
    template: { utm: { campaign: "{slug}" }, extra: { id: "{slug}" } },
    input: { destination: "https://example.com/c", slug: "Big-Post", channels: ["newsletter"] },
    expect: [
      { slug: "Big-Post", final: "https://example.com/c?utm_campaign=big-post&id=big-post" },
      {
        slug: "Big-Post-nl",
        final:
          "https://example.com/c?utm_source=newsletter&utm_medium=email&utm_campaign=big-post&id=big-post",
      },
    ],
  },
  {
    name: "the destination's own pairs stay, and a UTM value of the link replaces its pair",
    input: {
      destination: "https://example.com/p?utm_source=old&a=1#top",
      slug: "own",
      query_mode: "drop",
      channels: ["newsletter"],
    },
    expect: [
      { slug: "own", final: "https://example.com/p?utm_source=old&a=1#top" },
      {
        slug: "own-nl",
        final: "https://example.com/p?a=1&utm_source=newsletter&utm_medium=email#top",
      },
    ],
  },
  {
    name: "a destination in another case, with spaces around it",
    input: { destination: "  HTTPS://Example.COM/Path  ", slug: "trim", channels: ["bluesky"] },
    expect: [
      { slug: "trim", final: "https://example.com/Path" },
      {
        slug: "trim-bs",
        final: "https://example.com/Path?utm_source=bluesky&utm_medium=social",
      },
    ],
  },
  {
    name: "a template and no channels in the request: one link (Q75)",
    template: { utm: { source: "news", medium: "email", campaign: "{slug}" } },
    input: { destination: "https://example.com/s", slug: "Solo", channels: [] },
    expect: [
      {
        slug: "solo",
        final: "https://example.com/s?utm_source=news&utm_medium=email&utm_campaign=solo",
      },
    ],
  },
  {
    name: "values with spaces and an ampersand are encoded",
    input: {
      destination: "https://example.com/e",
      slug: "enc",
      utm: { campaign: "Spring Sale & More" },
      channels: ["print"],
    },
    expect: [
      { slug: "enc", final: "https://example.com/e?utm_campaign=spring%20sale%20%26%20more" },
      {
        slug: "enc-qr",
        final: "https://example.com/e?utm_source=print&utm_campaign=spring%20sale%20%26%20more",
      },
    ],
  },
];
