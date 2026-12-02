import { checkDestination, LinkRuleError } from "./link-rules.ts";

/**
 * The rules of a link-in-bio page and its items (docs/plan-phase-4.md, section 3,
 * "Link-in-bio page", Q122). One page for each domain: a title, a short text, and up to 50
 * items. An item is a label and a short link of the same domain (`link_id`), or a label and a
 * URL, never both. Text only: no image, no theme, no HTML, no Markdown. The Worker escapes
 * every value when it makes the page.
 *
 * The admin editor and the Worker use this one file. The Worker also checks that a short
 * link belongs to the domain and is not deleted, inside the statement that inserts the item
 * (the database part is not here). No runtime APIs other than `URL`, so Node.js loads it too.
 */

export const BIO_TITLE_MAX = 80;
export const BIO_INTRO_MAX = 300;
export const BIO_LABEL_MAX = 80;
export const BIO_ITEMS_MAX = 50;

/** One item as it is stored: `position` is its place in the list, from 0. */
export type BioItem =
  | { position: number; label: string; link_id: number; url: null }
  | { position: number; label: string; link_id: null; url: string };

export interface BioPage {
  title: string;
  /** Null when there is no text. */
  intro: string | null;
  published: boolean;
  items: BioItem[];
}

export type BioCheck =
  | { ok: true; page: BioPage }
  | { ok: false; code: "invalid_bio"; field: string; message: string };

/** Control characters and line separators. A line break is allowed in the text of the page only. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

function bad(field: string, message: string): never {
  throw new LinkRuleError("invalid_bio", message, field);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra !== undefined) {
    const name = extra.slice(0, 40);
    bad(field ? `${field}.${name}` : name, `The field ${name} is not known here.`);
  }
}

/** A required line of text: trimmed, 1 to `max` characters, no control characters. */
function line(value: unknown, max: number, field: string, name: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") bad(field, `Type the ${name}.`);
  if (text.length > max) bad(field, `The ${name} can have at most ${max} characters.`);
  if (CONTROL.test(text)) bad(field, `The ${name} cannot have line breaks or control characters.`);
  return text;
}

function checkItem(value: unknown, i: number): BioItem {
  const field = `items.${i}`;
  if (!isRecord(value)) bad(field, `Item ${i + 1} must be an object.`);
  onlyKeys(value, ["label", "link_id", "url"], field);
  const label = line(value.label, BIO_LABEL_MAX, `${field}.label`, `label of item ${i + 1}`);
  const hasLink = value.link_id !== undefined && value.link_id !== null;
  const hasUrl = value.url !== undefined && value.url !== null && value.url !== "";
  if (hasLink === hasUrl) {
    bad(field, `Item ${i + 1} needs a short link or a URL, not both.`);
  }
  if (hasLink) {
    const id = value.link_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
      bad(`${field}.link_id`, `Item ${i + 1}: choose a short link of this domain.`);
    }
    return { position: i, label, link_id: id, url: null };
  }
  if (typeof value.url !== "string") bad(`${field}.url`, `Item ${i + 1}: type a URL.`);
  let url: string;
  try {
    url = checkDestination(value.url.trim());
  } catch (e) {
    if (e instanceof LinkRuleError)
      bad(`${field}.url`, `Item ${i + 1}: ${e.message.replace(/destination/g, "URL")}`);
    throw e;
  }
  return { position: i, label, link_id: null, url };
}

/**
 * Checks a page from a request: `{ title, intro, published, items: [{ label, link_id }
 * or { label, url }] }`. Returns the page as it is stored, or the first problem with its
 * place (`items.3.url`).
 */
export function checkBioPage(input: unknown): BioCheck {
  try {
    if (!isRecord(input)) bad("", "The page must be an object.");
    onlyKeys(input, ["title", "intro", "published", "items"], "");
    const title = line(input.title, BIO_TITLE_MAX, "title", "title");
    let intro: string | null = null;
    if (input.intro !== undefined && input.intro !== null) {
      if (typeof input.intro !== "string") bad("intro", "The text must be text.");
      const text = input.intro.replace(/\r\n?/g, "\n").trim();
      if (text.length > BIO_INTRO_MAX) {
        bad("intro", `The text can have at most ${BIO_INTRO_MAX} characters.`);
      }
      if (CONTROL.test(text.replace(/\n/g, ""))) {
        bad("intro", "The text cannot have control characters.");
      }
      intro = text === "" ? null : text;
    }
    if (input.published !== undefined && typeof input.published !== "boolean") {
      bad("published", "published is true or false.");
    }
    const items = input.items ?? [];
    if (!Array.isArray(items)) bad("items", "items must be a list.");
    if (items.length > BIO_ITEMS_MAX) {
      bad("items", `A page can have at most ${BIO_ITEMS_MAX} items.`);
    }
    return {
      ok: true,
      page: {
        title,
        intro,
        published: input.published === true,
        items: items.map((item: unknown, i: number) => checkItem(item, i)),
      },
    };
  } catch (e) {
    if (e instanceof LinkRuleError) {
      return { ok: false, code: "invalid_bio", field: e.field, message: e.message };
    }
    throw e;
  }
}
