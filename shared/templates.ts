import { CHANNELS_MAX, type Channel, isChannelKey } from "./channels.ts";
import { SLUG_MAX_LENGTH } from "./slug.ts";
import {
  normalizeUtm,
  UTM_FIELDS,
  UTM_VALUE_MAX,
  type Utm,
  UtmError,
  type UtmInput,
} from "./utm.ts";

/**
 * The rules for a UTM template, and how a template and a channel give the UTM values of a
 * link (docs/plan-phase-3.md, Q75):
 *
 * - The values of a template are copied into a link when the link is made. A later change
 *   of the template changes no link.
 * - Values in the request's `utm` win over the template, field by field. A custom parameter
 *   of `utm` wins over the template's parameter with the same name.
 * - `{slug}` in a template value becomes the slug of the main link, in lowercase. It is the
 *   only text in braces that a template value can have.
 * - A channel sets `utm_source`, and `utm_medium` when it has one. It wins over the
 *   template and over `utm`.
 *
 * The Worker and the admin form ("Links to create") use these functions, so the form
 * shows what the server makes. No runtime APIs and no parameter properties, so Node.js can
 * load it with type stripping (Q57).
 */

export const TEMPLATE_NAME_MAX = 80;
/** The most templates of one domain. The code checks it. */
export const TEMPLATES_MAX = 50;
/** The text in a template value that becomes the slug of the main link. */
export const SLUG_PLACEHOLDER = "{slug}";

/** A template as a form or a request gives it. */
export interface TemplateFields {
  name: string;
  utm?: UtmInput | null | undefined;
  channels?: readonly string[] | null | undefined;
}

/** A template that passed every rule, with its values as they are stored. */
export interface CheckedTemplate {
  name: string;
  /** Lowercase. A value can hold `{slug}`. */
  utm: Utm;
  /** Channel keys, each one time, in the given order. */
  channels: string[];
}

export type TemplateCheck =
  | { ok: true; template: CheckedTemplate }
  | { ok: false; code: string; field: string; message: string };

export const TEMPLATE_TEXT = {
  name: `Type a name of at most ${TEMPLATE_NAME_MAX} characters.`,
  braces: `Only ${SLUG_PLACEHOLDER} can be in braces.`,
  slugLength: `With the slug filled in, a value can have at most ${UTM_VALUE_MAX} characters. Each ${SLUG_PLACEHOLDER} counts as ${SLUG_MAX_LENGTH}, the longest slug.`,
  channels: `Choose at most ${CHANNELS_MAX} channels.`,
  channelKey: "A channel key is not valid.",
} as const;

/** The problem of one template value, or null. The value is already lowercase. */
function valueProblem(value: string): string | null {
  const parts = value.split(SLUG_PLACEHOLDER);
  if (parts.some((p) => p.includes("{") || p.includes("}"))) return TEMPLATE_TEXT.braces;
  const slugs = parts.length - 1;
  if (value.length + slugs * (SLUG_MAX_LENGTH - SLUG_PLACEHOLDER.length) > UTM_VALUE_MAX) {
    return TEMPLATE_TEXT.slugLength;
  }
  return null;
}

/**
 * Every rule for one template, in a fixed order: name, UTM values, channels. The first
 * rule that fails is the answer. The UTM values follow the UTM rules (shared/utm.ts), and
 * a value with `{slug}` must fit in 200 characters with the longest slug, so a template
 * that passes always gives valid values. The channel list keeps each key one time. That
 * the channels exist is checked by the Worker.
 */
export function checkTemplate(fields: TemplateFields): TemplateCheck {
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (name === "" || name.length > TEMPLATE_NAME_MAX) {
    return { ok: false, code: "invalid_template_name", field: "name", message: TEMPLATE_TEXT.name };
  }
  let utm: Utm;
  try {
    utm = normalizeUtm(fields.utm);
  } catch (e) {
    if (e instanceof UtmError) {
      return { ok: false, code: "invalid_utm", field: e.field, message: e.message };
    }
    throw e;
  }
  for (const f of UTM_FIELDS) {
    const value = utm[f];
    const problem = value === null ? null : valueProblem(value);
    if (problem) return { ok: false, code: "invalid_utm", field: `utm.${f}`, message: problem };
  }
  for (const value of Object.values(utm.extra)) {
    const problem = valueProblem(value);
    if (problem) return { ok: false, code: "invalid_utm", field: "utm.extra", message: problem };
  }
  const channels: string[] = [];
  for (const key of fields.channels ?? []) {
    if (typeof key !== "string" || !isChannelKey(key)) {
      return {
        ok: false,
        code: "invalid_template_channels",
        field: "channels",
        message: TEMPLATE_TEXT.channelKey,
      };
    }
    if (!channels.includes(key)) channels.push(key);
  }
  if (channels.length > CHANNELS_MAX) {
    return {
      ok: false,
      code: "invalid_template_channels",
      field: "channels",
      message: TEMPLATE_TEXT.channels,
    };
  }
  return { ok: true, template: { name, utm, channels } };
}

const EMPTY: Utm = {
  source: null,
  medium: null,
  campaign: null,
  term: null,
  content: null,
  extra: {},
};

function fill(value: string | null, slug: string): string | null {
  return value === null ? null : value.split(SLUG_PLACEHOLDER).join(slug);
}

/**
 * The UTM values of a new link: the template's values with `{slug}` filled in, then the
 * values of `utm`, which win field by field. An empty or missing field of `utm` keeps the
 * template's value. `slug` is the slug of the main link, also for a channel link.
 * Throws UtmError when `utm` breaks a UTM rule, or when the result has too many custom
 * parameters.
 */
export function applyTemplate(
  template: Utm | null | undefined,
  utm: UtmInput | null | undefined,
  slug: string,
): Utm {
  const lower = slug.toLowerCase();
  const out: Utm = { ...EMPTY, extra: {} };
  if (template) {
    for (const f of UTM_FIELDS) out[f] = fill(template[f], lower);
    for (const [k, v] of Object.entries(template.extra)) out.extra[k] = fill(v, lower) ?? "";
  }
  const given = normalizeUtm(utm);
  for (const f of UTM_FIELDS) {
    const v = given[f];
    if (v !== null) out[f] = v;
  }
  for (const [k, v] of Object.entries(given.extra)) out.extra[k] = v;
  return normalizeUtm(out);
}

/**
 * The UTM values of a channel link: the channel's source, and its medium when it has one,
 * win over the values of the main link. A channel without a medium keeps the medium.
 */
export function applyChannel(utm: Utm, channel: Pick<Channel, "source" | "medium">): Utm {
  return {
    ...utm,
    extra: { ...utm.extra },
    source: channel.source,
    medium: channel.medium ?? utm.medium,
  };
}
