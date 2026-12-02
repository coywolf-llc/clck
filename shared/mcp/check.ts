/**
 * The argument checker of the MCP tools (docs/plan-phase-5.md, section 3, "Tools", Q144).
 *
 * It knows the small part of JSON Schema that the tool schemas use: `type`, `enum`, the
 * lengths, `pattern`, `minimum` and `maximum`, `items`, `properties`, `required`,
 * `additionalProperties`, `minProperties`, and the formats `date`, `date-time`, and `uri`.
 * A schema with any other keyword is a mistake of this code: `assertKnownKeywords()` throws,
 * and a test runs it on every tool schema. The REST API checks the values again, with the
 * rules of every client.
 *
 * No runtime API: the Node script and, later, the Worker load this file.
 */

export type JsonSchema = { readonly [key: string]: unknown };

/** The keywords that the checker reads, and the ones that only describe. */
const CHECKED = new Set([
  "type",
  "enum",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "items",
  "minItems",
  "maxItems",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "format",
]);
const DESCRIBING = new Set(["description", "title"]);
const FORMATS = new Set(["date", "date-time", "uri"]);

/** Throws when a schema has a keyword that the checker does not know. */
export function assertKnownKeywords(schema: JsonSchema, path = "#"): void {
  for (const [key, value] of Object.entries(schema)) {
    if (!CHECKED.has(key) && !DESCRIBING.has(key)) {
      throw new Error(`${path}: the checker does not know the keyword ${key}`);
    }
    if (key === "format" && !FORMATS.has(String(value))) {
      throw new Error(`${path}: the checker does not know the format ${String(value)}`);
    }
  }
  const props = schema.properties as Record<string, JsonSchema> | undefined;
  for (const [name, sub] of Object.entries(props ?? {})) {
    assertKnownKeywords(sub, `${path}/properties/${name}`);
  }
  if (isObject(schema.items)) assertKnownKeywords(schema.items as JsonSchema, `${path}/items`);
  if (isObject(schema.additionalProperties)) {
    assertKnownKeywords(schema.additionalProperties as JsonSchema, `${path}/additionalProperties`);
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(type: string, value: unknown): boolean {
  const actual = typeOf(value);
  if (type === "number") return actual === "number" || actual === "integer";
  if (type === "integer") return actual === "integer" && Number.isSafeInteger(value);
  return actual === type;
}

/** A name of the caller in a message: short, and only letters, digits, `_`, `-`, and `.`. */
function shown(name: string): string {
  const clean = name.replace(/[^\w.-]/g, "?");
  return clean.length > 40 ? `${clean.slice(0, 40)}...` : clean;
}

const patterns = new Map<string, RegExp>();
function pattern(source: string): RegExp {
  let re = patterns.get(source);
  if (!re) {
    re = new RegExp(source, "u");
    patterns.set(source, re);
  }
  return re;
}

/** The characters of a text as JSON Schema counts them: code points. */
function length(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;

function formatProblem(format: string, text: string): string | null {
  if (format === "date") {
    const day = DATE.test(text) ? new Date(`${text}T00:00:00Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== text) {
      return "must be a day in the form YYYY-MM-DD";
    }
    return null;
  }
  if (format === "date-time") {
    if (!DATE_TIME.test(text) || Number.isNaN(Date.parse(text))) {
      return "must be an ISO time with a time zone, for example 2026-12-31T23:00:00Z";
    }
    return null;
  }
  if (format === "uri") {
    try {
      new URL(text);
      return null;
    } catch {
      return "must be an absolute URL";
    }
  }
  return null;
}

function list(values: readonly unknown[]): string {
  return values.map((v) => JSON.stringify(v)).join(", ");
}

/**
 * The first problem of a value, as a short text with its place, or null when the value fits
 * the schema. The text names the place and the rule. It never repeats a value, and a key
 * that the schema does not know is shown cut and with letters, digits, `_`, `-`, and `.` only.
 */
export function checkValue(schema: JsonSchema, value: unknown, path = "arguments"): string | null {
  const types = schema.type === undefined ? null : ([] as string[]).concat(schema.type as string);
  if (types && !types.some((t) => typeMatches(t, value))) {
    return `${path} must be ${types.join(" or ")}.`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) {
    return `${path} must be one of ${list(schema.enum)}.`;
  }
  if (typeof value === "string") {
    const n = schema.minLength !== undefined || schema.maxLength !== undefined ? length(value) : 0;
    if (typeof schema.minLength === "number" && n < schema.minLength) {
      return `${path} must have at least ${schema.minLength} characters.`;
    }
    if (typeof schema.maxLength === "number" && n > schema.maxLength) {
      return `${path} can have at most ${schema.maxLength} characters.`;
    }
    if (typeof schema.pattern === "string" && !pattern(schema.pattern).test(value)) {
      return `${path} has characters or a form that are not allowed.`;
    }
    if (typeof schema.format === "string") {
      const problem = formatProblem(schema.format, value);
      if (problem) return `${path} ${problem}.`;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path} must be at least ${schema.minimum}.`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path} must be at most ${schema.maximum}.`;
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path} must have at least ${schema.minItems} items.`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path} can have at most ${schema.maxItems} items.`;
    }
    if (isObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const problem = checkValue(schema.items as JsonSchema, value[i], `${path}[${i}]`);
        if (problem) return problem;
      }
    }
  }
  if (isObject(value)) {
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      return `${path} needs at least ${schema.minProperties} fields.`;
    }
    for (const name of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(value, name)) return `${path}.${name} is required.`;
    }
    for (const key of keys) {
      const sub = Object.hasOwn(props, key) ? props[key] : undefined;
      if (sub) {
        const problem = checkValue(sub, value[key], `${path}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${path} has a field that this tool does not take: ${shown(key)}.`;
      } else if (isObject(schema.additionalProperties)) {
        const problem = checkValue(
          schema.additionalProperties as JsonSchema,
          value[key],
          `${path}.${shown(key)}`,
        );
        if (problem) return problem;
      }
    }
  }
  return null;
}

/**
 * The first value of an answer whose type is not the type of its schema, as its place, or null
 * when every value has its type (Phase 5 review, round B, open question 2). Only `type` is
 * checked, never an enum, a length, or a format, so a new value of the API still passes. Only
 * the keys that the schema names are walked (and the items of a list), so the walk is as deep as
 * the schema. A place is the keys and the item numbers, which come from the schema and the
 * answer's lists only.
 */
export function typeProblem(schema: JsonSchema, value: unknown, path = "result"): string | null {
  const place = wrongPlace(schema, value);
  if (place === null) return null;
  // The place is built only for a value that is wrong: the walk of an answer makes no text.
  let out = path;
  for (let i = place.length - 1; i >= 0; i--) {
    const part = place[i];
    out += typeof part === "number" ? `[${part}]` : `.${part}`;
  }
  return out;
}

/** True when a value has one of the types of its schema, or the schema names no type. */
function hasType(schema: JsonSchema, value: unknown): boolean {
  const type = schema.type;
  if (type === undefined) return true;
  if (typeof type === "string") return typeMatches(type, value);
  return (type as string[]).some((t) => typeMatches(t, value));
}

/** The place of the first value of the wrong type, from the inside out, or null. */
function wrongPlace(schema: JsonSchema, value: unknown): (string | number)[] | null {
  if (!hasType(schema, value)) return [];
  if (Array.isArray(value) && isObject(schema.items)) {
    const items = schema.items as JsonSchema;
    for (let i = 0; i < value.length; i++) {
      const place = wrongPlace(items, value[i]);
      if (place) {
        place.push(i);
        return place;
      }
    }
  } else if (isObject(value) && isObject(schema.properties)) {
    const props = schema.properties as Record<string, JsonSchema>;
    for (const key of Object.keys(props)) {
      const sub = props[key];
      if (!sub || !Object.hasOwn(value, key)) continue;
      const place = wrongPlace(sub, value[key]);
      if (place) {
        place.push(key);
        return place;
      }
    }
  }
  return null;
}
