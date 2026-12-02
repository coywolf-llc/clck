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
});

/** A change to a link. The slug and the external key cannot change. */
export const LinkPatchSchema = v.partial(v.omit(LinkCreateSchema, ["slug", "external_key"]));

export type LinkCreateInput = v.InferOutput<typeof LinkCreateSchema>;
export type LinkPatchInput = v.InferOutput<typeof LinkPatchSchema>;

/**
 * A channel of a domain (Q71). The values are checked by `checkChannel()` in
 * shared/channels.ts: these schemas only check the types, and keep long texts out.
 */
const shortText = v.pipe(v.string(), v.maxLength(500));

export const ChannelCreateSchema = v.object({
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
export const TemplateCreateSchema = v.object({
  name: shortText,
  utm: v.optional(v.nullable(UtmSchema)),
  channels: v.optional(v.nullable(v.pipe(v.array(v.string()), v.maxLength(CHANNELS_MAX)))),
});

/** A change to a template. Only the fields in the request change. */
export const TemplatePatchSchema = v.partial(TemplateCreateSchema);

export type ChannelCreateInput = v.InferOutput<typeof ChannelCreateSchema>;
export type ChannelPatchInput = v.InferOutput<typeof ChannelPatchSchema>;
export type TemplateCreateInput = v.InferOutput<typeof TemplateCreateSchema>;
export type TemplatePatchInput = v.InferOutput<typeof TemplatePatchSchema>;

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
