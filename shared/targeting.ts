import { checkDestination, LinkRuleError } from "./link-rules.ts";
import type { Device } from "./user-agent.ts";

/**
 * Targeting rules and the A/B split of a link (docs/plan-phase-4.md, section 2, Q108). This
 * file is the only writer and reader of the shape of `links.targeting`:
 *
 * ```json
 * {
 *   "rules": [ { "id": "r1", "countries": ["DE", "AT"], "devices": ["mobile"], "destination": "https://example.com/de" } ],
 *   "split": [ { "id": "a", "weight": 50, "destination": null }, { "id": "b", "weight": 50, "destination": "https://example.com/b" } ]
 * }
 * ```
 *
 * - At most 10 rules and 4 variants, and at most 16 KB of JSON. A rule needs at least one
 *   country or one device. Inside a rule, a list of countries and a list of devices must both
 *   match. A country is two characters as Cloudflare sends them (`A-Z`, `0-9`), at most 50 in
 *   a rule. A device is `desktop`, `mobile`, or `tablet` (shared/user-agent.ts).
 * - An ID is 1 to 8 characters of `a-z` and `0-9`, used one time in the link (rules and
 *   variants together). It never changes, because clicks store it (`r:<id>`, `s:<id>`).
 * - A weight is a whole number from 1 to 100. The weights of a split are shares of their sum.
 *   A split has 2 to 4 variants. A `destination` of `null` is the link's own destination.
 *   Every other destination passes `checkDestination()`.
 *
 * The first rule that matches wins, then the split, then the link's own destination
 * (`pickTarget()`). The redirect (src/links/resolve.ts) runs the same steps with `matchRule()`
 * and `pickVariant()`, so it makes the A/B bucket of a visitor only when the split decides. No
 * runtime APIs other than `URL` and `TextEncoder`, so the Worker, the admin, and Node.js load
 * this file.
 */

export const TARGETING_RULES_MAX = 10;
export const TARGETING_VARIANTS_MAX = 4;
export const TARGETING_VARIANTS_MIN = 2;
export const TARGETING_COUNTRIES_MAX = 50;
/** The most bytes of `links.targeting` (the JSON as it is stored). */
export const TARGETING_BYTES_MAX = 16 * 1024;
export const TARGETING_WEIGHT_MAX = 100;
/** The A/B bucket of a visitor is a whole number from 0 to `SPLIT_BUCKETS - 1`. */
export const SPLIT_BUCKETS = 10_000;

export const TARGET_DEVICES: readonly Device[] = ["desktop", "mobile", "tablet"];

const ID = /^[a-z0-9]{1,8}$/;
const COUNTRY = /^[A-Z0-9]{2}$/;

export interface TargetRule {
  id: string;
  /** Uppercase, each one time. Empty when the rule names devices only. */
  countries: string[];
  /** Each one time, in the order of `TARGET_DEVICES`. Empty when the rule names countries only. */
  devices: Device[];
  destination: string;
}

export interface SplitVariant {
  id: string;
  weight: number;
  /** Null: the link's own destination. */
  destination: string | null;
}

export interface Targeting {
  rules: TargetRule[];
  split: SplitVariant[];
}

export type TargetingCheck =
  | {
      ok: true;
      /** Null when the link has no rule and no split. */
      targeting: Targeting | null;
      /** The JSON that is stored in `links.targeting`, or null. */
      json: string | null;
    }
  | { ok: false; code: "invalid_targeting"; field: string; message: string };

const encoder = new TextEncoder();

/** A rule error at a place of the targeting value. */
function bad(field: string, message: string): never {
  throw new LinkRuleError("invalid_targeting", message, field);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra !== undefined)
    bad(`${field}.${extra.slice(0, 40)}`, `${field} has no field ${extra.slice(0, 40)}.`);
}

function checkId(value: unknown, field: string, seen: Set<string>): string {
  if (typeof value !== "string" || !ID.test(value)) {
    bad(field, "An ID has 1 to 8 lowercase letters (a-z) and digits.");
  }
  if (seen.has(value))
    bad(field, `The ID ${value} is used two times. Each rule and variant needs its own ID.`);
  seen.add(value);
  return value;
}

function checkTargetDestination(value: unknown, field: string): string {
  if (typeof value !== "string") bad(field, "Type a destination URL.");
  try {
    return checkDestination(value.trim());
  } catch (e) {
    if (e instanceof LinkRuleError) bad(field, e.message);
    throw e;
  }
}

function checkRule(value: unknown, i: number, seen: Set<string>): TargetRule {
  const field = `targeting.rules.${i}`;
  if (!isRecord(value)) bad(field, `Rule ${i + 1} must be an object.`);
  onlyKeys(value, ["id", "countries", "devices", "destination"], field);
  const id = checkId(value.id, `${field}.id`, seen);
  const countries: string[] = [];
  if (value.countries !== undefined && value.countries !== null) {
    if (!Array.isArray(value.countries)) {
      bad(`${field}.countries`, `Rule ${i + 1}: countries must be a list of country codes.`);
    }
    if (value.countries.length > TARGETING_COUNTRIES_MAX) {
      bad(
        `${field}.countries`,
        `Rule ${i + 1} can have at most ${TARGETING_COUNTRIES_MAX} countries.`,
      );
    }
    value.countries.forEach((c: unknown, j: number) => {
      const code = typeof c === "string" ? c.trim().toUpperCase() : "";
      if (!COUNTRY.test(code)) {
        bad(
          `${field}.countries.${j}`,
          `Rule ${i + 1}: a country is a two-letter code, for example DE.`,
        );
      }
      if (!countries.includes(code)) countries.push(code);
    });
  }
  const devices: Device[] = [];
  if (value.devices !== undefined && value.devices !== null) {
    if (!Array.isArray(value.devices)) {
      bad(`${field}.devices`, `Rule ${i + 1}: devices must be a list.`);
    }
    if (value.devices.length > TARGET_DEVICES.length) {
      bad(`${field}.devices`, `Rule ${i + 1}: a device is desktop, mobile, or tablet.`);
    }
    value.devices.forEach((d: unknown, j: number) => {
      if (typeof d !== "string" || !(TARGET_DEVICES as readonly string[]).includes(d)) {
        bad(`${field}.devices.${j}`, `Rule ${i + 1}: a device is desktop, mobile, or tablet.`);
      }
    });
    for (const d of TARGET_DEVICES) if ((value.devices as unknown[]).includes(d)) devices.push(d);
  }
  if (countries.length === 0 && devices.length === 0) {
    bad(field, `Rule ${i + 1} needs at least one country or one device.`);
  }
  const destination = checkTargetDestination(value.destination, `${field}.destination`);
  return { id, countries, devices, destination };
}

function checkVariant(value: unknown, i: number, seen: Set<string>): SplitVariant {
  const field = `targeting.split.${i}`;
  if (!isRecord(value)) bad(field, `Variant ${i + 1} must be an object.`);
  onlyKeys(value, ["id", "weight", "destination"], field);
  const id = checkId(value.id, `${field}.id`, seen);
  const weight = value.weight;
  if (
    typeof weight !== "number" ||
    !Number.isInteger(weight) ||
    weight < 1 ||
    weight > TARGETING_WEIGHT_MAX
  ) {
    bad(`${field}.weight`, `Variant ${i + 1}: the weight is a whole number from 1 to 100.`);
  }
  const destination =
    value.destination === null || value.destination === undefined
      ? null
      : checkTargetDestination(value.destination, `${field}.destination`);
  return { id, weight, destination };
}

/**
 * Checks a targeting value from a request: `null` (or a value with no rule and no split)
 * removes the targeting. Returns the targeting as it is stored, or the first problem with its
 * place (`targeting.rules.2.countries.0`).
 */
export function checkTargeting(input: unknown): TargetingCheck {
  try {
    if (input === null || input === undefined) return { ok: true, targeting: null, json: null };
    if (!isRecord(input)) bad("targeting", "targeting must be an object with rules and split.");
    onlyKeys(input, ["rules", "split"], "targeting");
    const rules = input.rules ?? [];
    const split = input.split ?? [];
    if (!Array.isArray(rules)) bad("targeting.rules", "rules must be a list.");
    if (!Array.isArray(split)) bad("targeting.split", "split must be a list.");
    if (rules.length > TARGETING_RULES_MAX) {
      bad("targeting.rules", `A link can have at most ${TARGETING_RULES_MAX} targeting rules.`);
    }
    if (split.length > TARGETING_VARIANTS_MAX) {
      bad("targeting.split", `A split can have at most ${TARGETING_VARIANTS_MAX} variants.`);
    }
    if (split.length === 1) {
      bad("targeting.split", `A split needs at least ${TARGETING_VARIANTS_MIN} variants, or none.`);
    }
    const seen = new Set<string>();
    const targeting: Targeting = {
      rules: rules.map((r: unknown, i: number) => checkRule(r, i, seen)),
      split: split.map((v: unknown, i: number) => checkVariant(v, i, seen)),
    };
    if (targeting.rules.length === 0 && targeting.split.length === 0) {
      return { ok: true, targeting: null, json: null };
    }
    const json = JSON.stringify(targeting);
    if (encoder.encode(json).length > TARGETING_BYTES_MAX) {
      bad(
        "targeting",
        `The targeting rules can have at most ${TARGETING_BYTES_MAX / 1024} KB. Use fewer or shorter destinations.`,
      );
    }
    return { ok: true, targeting, json };
  } catch (e) {
    if (e instanceof LinkRuleError) {
      return { ok: false, code: "invalid_targeting", field: e.field, message: e.message };
    }
    throw e;
  }
}

/**
 * The targeting of a stored link, or null for NULL or a value that cannot be read. The
 * stored value passed `checkTargeting()`, so only the shape is read here.
 */
export function parseTargeting(json: string | null): Targeting | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    if (!isRecord(value)) return null;
    const rules = Array.isArray(value.rules) ? (value.rules as TargetRule[]) : [];
    const split = Array.isArray(value.split) ? (value.split as SplitVariant[]) : [];
    return rules.length === 0 && split.length === 0 ? null : { rules, split };
  } catch {
    return null;
  }
}

/** A value, or a function that gives it only when it is needed. */
type Lazy<T> = T | (() => T);

const lazyValue = <T>(v: Lazy<T>): T => (typeof v === "function" ? (v as () => T)() : v);

/** What a request brings to the choice of a destination. */
export interface TargetInput {
  /** `request.cf.country`. A request without a country matches no rule with countries. */
  country: string | null;
  /** The device from the user agent. Read only when a rule names a device. */
  device: Lazy<Device | null>;
  /** The A/B bucket of the visitor, 0 to 9,999. Read only when a split decides. */
  bucket: Lazy<number>;
}

/** The choice of `pickTarget()`. */
export interface TargetChoice {
  /** The destination of a rule or a variant, or null for the link's own destination. */
  destination: string | null;
  /** `r:<id>` for a rule, `s:<id>` for a variant, or null. Stored with the click. */
  variant: string | null;
}

/**
 * The first rule whose countries and devices both match, or null. A rule without countries
 * matches every country, and a rule without devices every device. The device is read only
 * when a rule that names devices is reached.
 */
export function matchRule(
  targeting: Targeting,
  country: string | null,
  device: Lazy<Device | null>,
): TargetRule | null {
  let read = false;
  let dev: Device | null = null;
  for (const rule of targeting.rules) {
    if (rule.countries.length > 0 && (country === null || !rule.countries.includes(country))) {
      continue;
    }
    if (rule.devices.length > 0) {
      if (!read) {
        dev = lazyValue(device);
        read = true;
      }
      if (dev === null || !rule.devices.includes(dev)) continue;
    }
    return rule;
  }
  return null;
}

/**
 * The variant of a bucket. The variants take ranges of the buckets by their weights, as
 * shares of the sum of the weights: with 50 and 50, buckets 0 to 4,999 get the first and
 * 5,000 to 9,999 the second. Whole numbers only. A bucket out of range is moved into it.
 */
export function pickVariant(split: readonly SplitVariant[], bucket: number): SplitVariant | null {
  if (split.length === 0) return null;
  const b = Math.min(SPLIT_BUCKETS - 1, Math.max(0, Math.floor(Number(bucket) || 0)));
  const sum = split.reduce((n, v) => n + v.weight, 0);
  if (sum <= 0) return split[0] ?? null;
  let upTo = 0;
  for (const v of split) {
    upTo += v.weight;
    // `b / SPLIT_BUCKETS < upTo / sum`, without fractions.
    if (b * sum < upTo * SPLIT_BUCKETS) return v;
  }
  return split[split.length - 1] ?? null;
}

/** The choice of a rule: its destination, and `r:<id>`. */
export function ruleChoice(rule: TargetRule): TargetChoice {
  return { destination: rule.destination, variant: `r:${rule.id}` };
}

/** The choice of a variant of the split: its destination (null: the link's own), and `s:<id>`. */
export function variantChoice(variant: SplitVariant): TargetChoice {
  return { destination: variant.destination, variant: `s:${variant.id}` };
}

/** The choice of no rule and no variant: the link's own destination. */
export const NO_TARGET: TargetChoice = Object.freeze({ destination: null, variant: null });

/**
 * The destination of a request: the first rule that matches the country and the device,
 * else the variant of the visitor's bucket when the link has a split, else the link's own
 * destination (`destination: null`, `variant: null`).
 */
export function pickTarget(targeting: Targeting | null, input: TargetInput): TargetChoice {
  if (!targeting) return NO_TARGET;
  const rule = matchRule(targeting, input.country, input.device);
  if (rule) return ruleChoice(rule);
  const variant = pickVariant(
    targeting.split,
    targeting.split.length > 0 ? lazyValue(input.bucket) : 0,
  );
  return variant ? variantChoice(variant) : NO_TARGET;
}

/**
 * Every destination of the rules and the variants of a link, each one time, in their order.
 * A variant with the link's own destination (`null`) adds none. Safe Browsing (Task 9) checks
 * these with the link's own destination: a redirect can send a visitor to any of them.
 */
export function targetDestinations(targeting: Targeting | null): string[] {
  if (!targeting) return [];
  const out: string[] = [];
  for (const d of [...targeting.rules, ...targeting.split].map((t) => t.destination)) {
    if (d !== null && !out.includes(d)) out.push(d);
  }
  return out;
}

/** A variant text of a click (`r:<id>` or `s:<id>`), read back. Null for any other text. */
export function parseVariant(text: unknown): { kind: "rule" | "split"; id: string } | null {
  if (typeof text !== "string") return null;
  const m = /^([rs]):([a-z0-9]{1,8})$/.exec(text);
  if (!m) return null;
  return { kind: m[1] === "r" ? "rule" : "split", id: m[2] as string };
}

/** What the reports show for a variant text of a click in the targeting of the link now. */
export interface VariantInfo {
  /**
   * A short name: `Rule de: DE, AT; mobile` for a rule, `Variant b: 50%` for a variant of the
   * split (its share of the sum of the weights, rounded).
   */
  name: string;
  /** The destination of the rule or the variant, or null for the link's own destination. */
  destination: string | null;
}

/**
 * The name and destination of a variant text (`r:<id>` or `s:<id>`) in the link's targeting as
 * it is now. Null when the link no longer has that rule or variant: then the ID alone names it.
 */
export function variantInfo(targeting: Targeting | null, text: string): VariantInfo | null {
  const v = parseVariant(text);
  if (!v || !targeting) return null;
  if (v.kind === "rule") {
    const rule = targeting.rules.find((r) => r.id === v.id);
    if (!rule) return null;
    const parts = [rule.countries.join(", "), rule.devices.join(", ")].filter((p) => p !== "");
    return { name: `Rule ${rule.id}: ${parts.join("; ")}`, destination: rule.destination };
  }
  const variant = targeting.split.find((s) => s.id === v.id);
  if (!variant) return null;
  const sum = targeting.split.reduce((n, s) => n + s.weight, 0);
  const share = sum > 0 ? Math.round((variant.weight * 100) / sum) : 0;
  return { name: `Variant ${variant.id}: ${share}%`, destination: variant.destination };
}

/**
 * The variant texts of a link's targeting as it is now, in order: the rules, then the variants
 * of the split.
 */
export function variantTexts(targeting: Targeting | null): string[] {
  if (!targeting) return [];
  return [
    ...targeting.rules.map((r) => ruleChoice(r).variant as string),
    ...targeting.split.map((v) => variantChoice(v).variant as string),
  ];
}
