/** UTM field rules (spec section 12): values are lowercase; custom parameters are allowed. */

export const UTM_FIELDS = ["source", "medium", "campaign", "term", "content"] as const;
export type UtmField = (typeof UTM_FIELDS)[number];

export const UTM_VALUE_MAX = 200;
export const UTM_EXTRA_MAX = 10;
const CUSTOM_KEY = /^[a-z0-9][a-z0-9_.-]{0,49}$/;

export interface Utm {
  source: string | null;
  medium: string | null;
  campaign: string | null;
  term: string | null;
  content: string | null;
  extra: Record<string, string>;
}

export type UtmInput = Partial<Record<UtmField, string | null>> & {
  extra?: Record<string, string> | null;
};

export class UtmError extends Error {
  // A plain field, not a parameter property: Node.js loads this file with type stripping (Q57).
  readonly field: string;
  constructor(message: string, field: string) {
    super(message);
    this.field = field;
  }
}

/** Trim and lowercase. An empty value is null. */
export function normalizeUtmValue(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const v = value.trim().toLowerCase();
  return v === "" ? null : v;
}

/** Normalizes UTM input. Throws UtmError on a value that is not allowed. */
export function normalizeUtm(input: UtmInput | null | undefined): Utm {
  const out: Utm = {
    source: null,
    medium: null,
    campaign: null,
    term: null,
    content: null,
    extra: {},
  };
  if (!input) return out;
  for (const f of UTM_FIELDS) {
    const v = normalizeUtmValue(input[f]);
    if (v !== null && v.length > UTM_VALUE_MAX) {
      throw new UtmError(`utm_${f} can have at most ${UTM_VALUE_MAX} characters.`, `utm.${f}`);
    }
    out[f] = v;
  }
  const extra = input.extra ?? {};
  const keys = Object.keys(extra);
  if (keys.length > UTM_EXTRA_MAX) {
    throw new UtmError(`At most ${UTM_EXTRA_MAX} custom parameters are allowed.`, "utm.extra");
  }
  for (const rawKey of keys) {
    const key = rawKey.trim().toLowerCase();
    const value = normalizeUtmValue(extra[rawKey]);
    if (key === "" && value === null) continue;
    if (!CUSTOM_KEY.test(key)) {
      throw new UtmError(
        `"${rawKey}" is not a valid parameter name. Use lowercase letters, digits, "_", "-", and ".".`,
        "utm.extra",
      );
    }
    if (UTM_FIELDS.some((f) => key === `utm_${f}`)) {
      throw new UtmError(`Use the ${key} field, not a custom parameter.`, "utm.extra");
    }
    if (value === null) {
      throw new UtmError(`The custom parameter ${key} needs a value.`, "utm.extra");
    }
    if (value.length > UTM_VALUE_MAX) {
      throw new UtmError(`${key} can have at most ${UTM_VALUE_MAX} characters.`, "utm.extra");
    }
    out.extra[key] = value;
  }
  return out;
}

/** The query parameters that the link's UTM values add to the destination. */
export function utmParams(utm: Utm): [string, string][] {
  const params: [string, string][] = [];
  for (const f of UTM_FIELDS) {
    const v = utm[f];
    if (v) params.push([`utm_${f}`, v]);
  }
  for (const [k, v] of Object.entries(utm.extra)) params.push([k, v]);
  return params;
}
