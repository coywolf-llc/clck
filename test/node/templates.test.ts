import { describe, expect, it } from "vitest";
import {
  CHANNELS_MAX,
  checkChannel,
  isChannelKey,
  SUGGESTED_CHANNELS,
} from "../../shared/channels";
import { SLUG_MAX_LENGTH } from "../../shared/slug";
import {
  applyChannel,
  applyTemplate,
  checkTemplate,
  SLUG_PLACEHOLDER,
  TEMPLATE_NAME_MAX,
} from "../../shared/templates";
import { normalizeUtm, UTM_VALUE_MAX, type Utm } from "../../shared/utm";

const template: Utm = {
  source: "emdash",
  medium: "social",
  campaign: "{slug}",
  term: null,
  content: "{slug}-footer",
  extra: { utm_id: "{slug}", promo: "spring" },
};

describe("shared/channels.ts", () => {
  it("checks the key, the name, source and medium, the suffix, and the position", () => {
    const good = { key: "bluesky", name: " Bluesky ", source: " BlueSky ", suffix: "bs" };
    expect(checkChannel(good)).toEqual({
      ok: true,
      channel: {
        key: "bluesky",
        name: "Bluesky",
        source: "bluesky",
        medium: null,
        suffix: "bs",
        position: 0,
      },
    });
    expect(checkChannel({ ...good, medium: "Social", position: 3 })).toMatchObject({
      ok: true,
      channel: { medium: "social", position: 3 },
    });
    const bad: [Partial<typeof good> & Record<string, unknown>, string, string][] = [
      [{ key: "" }, "key", "invalid_channel_key"],
      [{ key: "Bluesky" }, "key", "invalid_channel_key"],
      [{ key: "-bluesky" }, "key", "invalid_channel_key"],
      [{ key: "bluesky-" }, "key", "invalid_channel_key"],
      [{ key: "blue sky" }, "key", "invalid_channel_key"],
      [{ key: "blue_sky" }, "key", "invalid_channel_key"],
      [{ key: "a".repeat(31) }, "key", "invalid_channel_key"],
      [{ name: "  " }, "name", "invalid_channel_name"],
      [{ name: "n".repeat(81) }, "name", "invalid_channel_name"],
      [{ source: " " }, "source", "invalid_channel_source"],
      [{ source: "s".repeat(UTM_VALUE_MAX + 1) }, "source", "invalid_channel_source"],
      [{ medium: "m".repeat(UTM_VALUE_MAX + 1) }, "medium", "invalid_channel_medium"],
      [{ suffix: "" }, "suffix", "invalid_channel_suffix"],
      [{ suffix: "BS" }, "suffix", "invalid_channel_suffix"],
      [{ suffix: "b-s" }, "suffix", "invalid_channel_suffix"],
      [{ suffix: "a".repeat(11) }, "suffix", "invalid_channel_suffix"],
      [{ position: -1 }, "position", "invalid_channel_position"],
      [{ position: 1.5 }, "position", "invalid_channel_position"],
    ];
    for (const [change, field, code] of bad) {
      const result = checkChannel({ ...good, ...change } as typeof good);
      expect(result, JSON.stringify(change)).toMatchObject({ ok: false, field, code });
    }
    expect(isChannelKey("a")).toBe(true);
    expect(isChannelKey("a".repeat(30))).toBe(true);
    expect(isChannelKey("print-qr")).toBe(true);
  });

  it("has the six suggested channels of Create.dc.html, and they pass the rules", () => {
    expect(SUGGESTED_CHANNELS.map((c) => [c.name, c.source, c.medium, c.suffix])).toEqual([
      ["Bluesky", "bluesky", "social", "bs"],
      ["Mastodon", "mastodon", "social", "ma"],
      ["Newsletter", "newsletter", "email", "nl"],
      ["LinkedIn", "linkedin", "social", "li"],
      ["Threads", "threads", "social", "th"],
      ["Print / QR", "print", "qr", "qr"],
    ]);
    for (const c of SUGGESTED_CHANNELS) {
      expect(checkChannel(c)).toEqual({ ok: true, channel: { ...c, position: 0 } });
    }
    expect(new Set(SUGGESTED_CHANNELS.map((c) => c.key)).size).toBe(6);
    expect(new Set(SUGGESTED_CHANNELS.map((c) => c.suffix)).size).toBe(6);
  });
});

describe("shared/templates.ts", () => {
  it("checks the name, the UTM values, {slug}, and the channel list", () => {
    expect(
      checkTemplate({
        name: " Article launch ",
        utm: { source: "EmDash", campaign: "{SLUG}", extra: { Promo: "X-{slug}" } },
        channels: ["bluesky", "mastodon", "bluesky"],
      }),
    ).toEqual({
      ok: true,
      template: {
        name: "Article launch",
        utm: {
          source: "emdash",
          medium: null,
          campaign: SLUG_PLACEHOLDER,
          term: null,
          content: null,
          extra: { promo: "x-{slug}" },
        },
        channels: ["bluesky", "mastodon"],
      },
    });
    expect(checkTemplate({ name: "Only a name" })).toMatchObject({
      ok: true,
      template: { channels: [] },
    });
    const bad: [Parameters<typeof checkTemplate>[0], string, string][] = [
      [{ name: " " }, "name", "invalid_template_name"],
      [{ name: "n".repeat(TEMPLATE_NAME_MAX + 1) }, "name", "invalid_template_name"],
      [{ name: "t", utm: { source: "s".repeat(201) } }, "utm.source", "invalid_utm"],
      [{ name: "t", utm: { campaign: "{title}" } }, "utm.campaign", "invalid_utm"],
      [{ name: "t", utm: { term: "a{slug" } }, "utm.term", "invalid_utm"],
      [{ name: "t", utm: { content: "}" } }, "utm.content", "invalid_utm"],
      [{ name: "t", utm: { extra: { ref: "{id}" } } }, "utm.extra", "invalid_utm"],
      [{ name: "t", utm: { extra: { utm_source: "x" } } }, "utm.extra", "invalid_utm"],
      [{ name: "t", channels: ["Bluesky"] }, "channels", "invalid_template_channels"],
      [
        { name: "t", channels: Array.from({ length: CHANNELS_MAX + 1 }, (_, i) => `c${i}`) },
        "channels",
        "invalid_template_channels",
      ],
    ];
    for (const [fields, field, code] of bad) {
      expect(checkTemplate(fields), JSON.stringify(fields)).toMatchObject({
        ok: false,
        field,
        code,
      });
    }
  });

  it("refuses a value that does not fit with the longest slug, so a template always gives valid values", () => {
    const room = UTM_VALUE_MAX - SLUG_MAX_LENGTH;
    const fits = `${"a".repeat(room)}${SLUG_PLACEHOLDER}`;
    expect(checkTemplate({ name: "t", utm: { campaign: fits } }).ok).toBe(true);
    expect(checkTemplate({ name: "t", utm: { campaign: `a${fits}` } })).toMatchObject({
      ok: false,
      field: "utm.campaign",
    });
    const longest = "S".repeat(SLUG_MAX_LENGTH);
    const applied = applyTemplate(normalizeUtm({ campaign: fits }), null, longest);
    expect(applied.campaign).toHaveLength(UTM_VALUE_MAX);
  });

  it("applyTemplate: {slug} becomes the slug in lowercase, and utm wins field by field", () => {
    expect(applyTemplate(template, null, "EmDash-Review")).toEqual({
      source: "emdash",
      medium: "social",
      campaign: "emdash-review",
      term: null,
      content: "emdash-review-footer",
      extra: { utm_id: "emdash-review", promo: "spring" },
    });
    expect(
      applyTemplate(
        template,
        { source: "Partner", medium: "", term: "Links", extra: { promo: "Fall", ref: "a" } },
        "post",
      ),
    ).toEqual({
      source: "partner",
      medium: "social",
      campaign: "post",
      term: "links",
      content: "post-footer",
      extra: { utm_id: "post", promo: "fall", ref: "a" },
    });
    // No template: the values of utm, as the UTM rules give them.
    expect(applyTemplate(null, { campaign: "{slug}" }, "post")).toEqual(
      normalizeUtm({ campaign: "{slug}" }),
    );
    expect(() => applyTemplate(null, { source: "s".repeat(201) }, "post")).toThrow();
  });

  it("applyChannel: the channel sets source and medium, and wins over the template and utm", () => {
    const utm = applyTemplate(template, { source: "partner", medium: "web" }, "post");
    const bluesky = SUGGESTED_CHANNELS[0] as (typeof SUGGESTED_CHANNELS)[number];
    expect(applyChannel(utm, bluesky)).toEqual({ ...utm, source: "bluesky", medium: "social" });
    // A channel without a medium keeps the medium.
    expect(applyChannel(utm, { source: "print", medium: null })).toEqual({
      ...utm,
      source: "print",
      medium: "web",
    });
    // The input does not change.
    expect(utm.source).toBe("partner");
  });
});
