import { isReservedSlug } from "./reserved.ts";

/** Slug rules (spec section 6). */
export const SLUG_MAX_LENGTH = 100;
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** Characters for random slugs: lowercase letters and digits without look-alikes (0 o 1 l i). */
export const RANDOM_SLUG_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export const RANDOM_SLUG_LENGTH = 6;

export type SlugProblem = "empty" | "too_long" | "characters" | "dots" | "reserved";

/** The reason a slug is not valid, or null when it is valid. */
export function slugProblem(slug: string): SlugProblem | null {
  if (slug.length === 0) return "empty";
  if (slug.length > SLUG_MAX_LENGTH) return "too_long";
  if (!SLUG_PATTERN.test(slug)) return "characters";
  if (slug === "." || slug === "..") return "dots";
  if (isReservedSlug(slug)) return "reserved";
  return null;
}

/**
 * True when a slug can start with `text`: 1 to 100 slug characters. The command palette
 * (Q89) reads nothing for other text, because no slug starts with it.
 */
export function canStartSlug(text: string): boolean {
  return SLUG_PATTERN.test(text);
}

/** The slug as it is stored: lowercase on a domain that is not case-sensitive. */
export function normalizeSlug(slug: string, caseSensitive: boolean): string {
  return caseSensitive ? slug : slug.toLowerCase();
}

export const SLUG_PROBLEM_TEXT: Record<SlugProblem, string> = {
  empty: "Type a slug.",
  too_long: `A slug can have at most ${SLUG_MAX_LENGTH} characters.`,
  characters: "A slug can have only letters, digits, hyphens (-), underscores (_), and dots (.).",
  dots: "A slug cannot be . or ..",
  reserved: "This is a reserved path.",
};
