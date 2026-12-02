import * as v from "valibot";
import { CHANNELS_MAX } from "./channels.ts";
import { DESTINATION_MAX, NOTE_MAX, TITLE_MAX } from "./link-rules.ts";

/** Request schemas shared by the Worker and the admin interface. */

/** The lengths are link rules (shared/link-rules.ts). */
export { DESTINATION_MAX, NOTE_MAX, TITLE_MAX };
export const TAG_MAX = 40;
export const TAGS_MAX = 20;
export const EXTERNAL_KEY_MAX = 200;

const nullableText = (max: number) =>
  v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(max))));

const utmValue = v.optional(v.nullable(v.string()));

export const UtmSchema = v.object({
  source: utmValue,
  medium: utmValue,
  campaign: utmValue,
  term: utmValue,
  content: utmValue,
  extra: v.optional(v.nullable(v.record(v.string(), v.string()))),
});

export const StatusCodeSchema = v.picklist([301, 302, 307, 308]);

/**
 * Channel keys of a request for links (Q73). A key that is given two times counts one time,
 * so the list is checked after the repeats are dropped (`channelKeys()` in
 * src/links/create-many.ts). Each key is checked against the domain's channels only when its
 * link must be made (Q76).
 */
export const ChannelKeysSchema = v.pipe(
  v.array(v.pipe(v.string(), v.trim(), v.maxLength(100))),
  v.maxLength(100),
);
export const QueryModeSchema = v.picklist(["pass", "drop"]);

export const LinkCreateSchema = v.object({
  destination: v.pipe(
    v.string(),
    v.trim(),
    v.nonEmpty("Type a destination URL."),
    v.maxLength(DESTINATION_MAX),
  ),
  slug: v.optional(v.nullable(v.pipe(v.string(), v.trim()))),
  title: nullableText(TITLE_MAX),
  tags: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.trim(), v.maxLength(TAG_MAX))), v.maxLength(TAGS_MAX)),
  ),
  utm: v.optional(v.nullable(UtmSchema)),
  status_code: v.optional(StatusCodeSchema),
  query_mode: v.optional(QueryModeSchema),
  note: nullableText(NOTE_MAX),
  external_key: v.optional(
    v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(EXTERNAL_KEY_MAX))),
  ),
  /** A UTM template of the domain (Q75). Its values are copied into the new links. */
  template: v.optional(v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(1)))),
  /** Channel keys: one more link for each channel (Q73). */
  channels: v.optional(v.nullable(ChannelKeysSchema)),
  /*
   * The redirect rules of a link (Phase 4). The values are checked by shared/link-rules.ts
   * and shared/targeting.ts, so the messages are the same on every path.
   */
  /** An ISO time with a time zone, at least 1 minute ahead, or null for none. */
  expires_at: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(64)))),
  /** 1 to 1,000,000,000 clicks, or null for none. */
  max_clicks: v.optional(v.nullable(v.number())),
  /**
   * Write only: hashed, never stored as text and never returned. `null` removes it. Any type
   * passes here, so that a message of the schema never repeats the value
   * (`checkPasswordField()` in src/links/service.ts checks it).
   */
  password: v.optional(v.unknown()),
  preview: v.optional(v.boolean()),
  path_passthrough: v.optional(v.boolean()),
  /** Rules and the A/B split (shared/targeting.ts), or null for none. */
  targeting: v.optional(v.unknown()),
});

/**
 * A change to a link. The slug and the external key cannot change. A template and channels
 * are applied when a link is made only.
 */
export const LinkPatchSchema = v.partial(
  v.omit(LinkCreateSchema, ["slug", "external_key", "template", "channels"]),
);

/**
 * "Add channel" in the admin: channel links for a main link that exists. A strict object,
 * as every schema of the Phase 3 admin routes: a field that the route does not know is
 * refused with `400 unknown_field` (`parseInput()`), so a value in the wrong place never
 * saves something else.
 */
export const AddChannelsSchema = v.strictObject({
  channels: v.pipe(ChannelKeysSchema, v.minLength(1, "Choose at least one channel.")),
});

export type LinkCreateInput = v.InferOutput<typeof LinkCreateSchema>;
export type LinkPatchInput = v.InferOutput<typeof LinkPatchSchema>;

/**
 * A channel of a domain (Q71). The values are checked by `checkChannel()` in
 * shared/channels.ts: these schemas only check the types, and keep long texts out.
 */
const shortText = v.pipe(v.string(), v.maxLength(500));

export const ChannelCreateSchema = v.strictObject({
  key: shortText,
  name: shortText,
  source: shortText,
  medium: v.optional(v.nullable(shortText)),
  suffix: shortText,
  position: v.optional(v.nullable(v.number())),
});

/** A change to a channel. The key cannot change. */
export const ChannelPatchSchema = v.partial(v.omit(ChannelCreateSchema, ["key"]));

/**
 * A UTM template of a domain. The values are checked by `checkTemplate()` in
 * shared/templates.ts. `channels` lists channel keys. Only keys of channels that exist are
 * kept.
 */
export const TemplateCreateSchema = v.strictObject({
  name: shortText,
  utm: v.optional(v.nullable(v.strictObject(UtmSchema.entries))),
  channels: v.optional(v.nullable(v.pipe(v.array(v.string()), v.maxLength(CHANNELS_MAX)))),
});

/** A change to a template. Only the fields in the request change. */
export const TemplatePatchSchema = v.partial(TemplateCreateSchema);

export type ChannelCreateInput = v.InferOutput<typeof ChannelCreateSchema>;
export type ChannelPatchInput = v.InferOutput<typeof ChannelPatchSchema>;
export type TemplateCreateInput = v.InferOutput<typeof TemplateCreateSchema>;
export type TemplatePatchInput = v.InferOutput<typeof TemplatePatchSchema>;

/**
 * The field that a strict schema does not know, with its path ("utm.utm_campaign"), or null
 * when no problem of the result is an unknown field.
 */
export function unknownField(issues: readonly v.BaseIssue<unknown>[]): string | null {
  const issue = issues.find((i) => i.type === "strict_object" && i.expected === "never");
  if (!issue) return null;
  return issue.path?.map((p) => String(p.key)).join(".") ?? "";
}

/** A short message for the first problem in a valibot result. */
export function firstIssue(issues: [v.BaseIssue<unknown>, ...v.BaseIssue<unknown>[]]): {
  field: string;
  message: string;
} {
  const issue = issues[0];
  const field =
    issue.path
      ?.map((p) => String(p.key))
      .filter(Boolean)
      .join(".") ?? "";
  return { field, message: field ? `${field}: ${issue.message}` : issue.message };
}

/*
 * The Fathom settings of a domain (docs/plan-phase-4.md, section 3, "Fathom", Q118, Q121). The
 * Worker checks them when they are saved, and again before each call to the Fathom API; the
 * admin form uses the same rules.
 */

/**
 * A Fathom site ID: 1 to 32 ASCII letters and digits (the IDs in Fathom's docs, such as
 * `CDBUGS`, fit). Nothing else is accepted, so an ID can never change the path or the query of
 * a request (review finding 17). The client still encodes it.
 */
export const FATHOM_SITE_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;

/** True when `value` is a Fathom site ID that may be stored and sent. */
export function isFathomSiteId(value: unknown): value is string {
  return typeof value === "string" && FATHOM_SITE_ID_PATTERN.test(value);
}

/** The most characters of a Fathom event name (the conversion event of a domain, Q118). */
export const FATHOM_EVENT_MAX = 100;

/**
 * Why an event name (already trimmed) cannot be stored, or null when it can: 1 to 100
 * characters, and no control character.
 */
export function fathomEventProblem(value: string): string | null {
  if (value === "") return "Type the name of the event.";
  if ([...value].length > FATHOM_EVENT_MAX) {
    return `The event name can have at most ${FATHOM_EVENT_MAX} characters.`;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return "The event name has a control character.";
  return null;
}
