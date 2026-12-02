import * as v from "valibot";
import { isSequentialKeyword } from "../../shared/importers/yourls/keywords";
import {
  checkDestination as checkDestinationRule,
  checkUtm,
  LinkRuleError,
} from "../../shared/link-rules";
import {
  firstIssue,
  type LinkCreateInput,
  LinkCreateSchema,
  type LinkPatchInput,
  LinkPatchSchema,
  TAG_MAX,
} from "../../shared/schemas";
import {
  normalizeSlug,
  RANDOM_SLUG_ALPHABET,
  RANDOM_SLUG_LENGTH,
  SLUG_PROBLEM_TEXT,
  slugProblem,
} from "../../shared/slug";
import { UTM_FIELDS, type Utm, type UtmInput } from "../../shared/utm";
import { yourlsReservation } from "../db/import-runs";
import {
  findLinkByExternalKey,
  findLinkById,
  findLinkBySlug,
  insertLink,
  type LinkChanges,
  type ListFilter,
  listLinks,
  listLinksByClicks,
  softDeleteLink,
  tagsForLinks,
  updateLink,
} from "../db/links";
import { isUniqueViolation } from "../db/query";
import type { DomainRow, LinkRow, LinkSource, QueryMode, StatusCode } from "../db/types";

/**
 * One service for links. The admin API, the REST API, and the YOURLS API all use it,
 * so the rules are in one place.
 */

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

export interface Actor {
  userId: number | null;
  source: LinkSource;
}

export interface LinkView {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  title: string | null;
  status_code: StatusCode;
  query_mode: QueryMode;
  utm: Utm;
  tags: string[];
  note: string | null;
  source: LinkSource;
  external_key: string | null;
  created_at: string;
  updated_at: string;
}

/** `https://<hostname>` for a domain, or the local origin in local mode. */
export type BaseUrl = string;

export function utmOf(
  row: Pick<
    LinkRow,
    "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content" | "utm_extra"
  >,
): Utm {
  let extra: Record<string, string> = {};
  if (row.utm_extra) {
    try {
      extra = JSON.parse(row.utm_extra) as Record<string, string>;
    } catch {
      extra = {};
    }
  }
  return {
    source: row.utm_source,
    medium: row.utm_medium,
    campaign: row.utm_campaign,
    term: row.utm_term,
    content: row.utm_content,
    extra,
  };
}

export function toView(row: LinkRow, tags: string[], baseUrl: BaseUrl): LinkView {
  return {
    id: row.id,
    slug: row.slug,
    short_url: `${baseUrl}/${row.slug}`,
    destination: row.destination,
    title: row.title,
    status_code: row.status_code,
    query_mode: row.query_mode,
    utm: utmOf(row),
    tags,
    note: row.note,
    source: row.source,
    external_key: row.external_key,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** A rule error of shared/link-rules.ts as a 400 answer. */
function ruleError(e: unknown): unknown {
  return e instanceof LinkRuleError ? new ServiceError(400, e.code, e.message, e.field) : e;
}

/**
 * Throws ServiceError unless the destination is an absolute http or https URL. The rule is
 * in shared/link-rules.ts, so the importers check a destination the same way.
 */
export function checkDestination(destination: string): string {
  try {
    return checkDestinationRule(destination);
  } catch (e) {
    throw ruleError(e);
  }
}

function normalizeTags(tags: string[] | undefined): string[] | undefined {
  if (tags === undefined) return undefined;
  const out = new Set<string>();
  for (const t of tags) {
    const tag = t.trim().toLowerCase();
    if (tag === "") continue;
    if (tag.length > TAG_MAX || !/^[a-z0-9][a-z0-9 _.-]*$/.test(tag)) {
      throw new ServiceError(
        400,
        "invalid_tag",
        `"${t}" is not a valid tag. Use letters, digits, spaces, "-", "_", and ".".`,
        "tags",
      );
    }
    out.add(tag);
  }
  return [...out];
}

function utmColumns(utm: Utm) {
  return {
    utm_source: utm.source,
    utm_medium: utm.medium,
    utm_campaign: utm.campaign,
    utm_term: utm.term,
    utm_content: utm.content,
    utm_extra: Object.keys(utm.extra).length > 0 ? JSON.stringify(utm.extra) : null,
  };
}

function parseUtm(input: UtmInput | null | undefined): Utm {
  try {
    return checkUtm(input);
  } catch (e) {
    throw ruleError(e);
  }
}

export function randomSlug(): string {
  const out: string[] = [];
  const n = RANDOM_SLUG_ALPHABET.length;
  const limit = 256 - (256 % n); // rejection sampling: no bias
  while (out.length < RANDOM_SLUG_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < RANDOM_SLUG_LENGTH)
        out.push(RANDOM_SLUG_ALPHABET[b % n] as string);
    }
  }
  return out.join("");
}

export type SlugCheck =
  | { available: true; slug: string }
  | {
      available: false;
      reason: "taken" | "taken_deleted" | "taken_yourls" | "reserved" | "invalid";
      message: string;
    };

/** The text for a slug that YOURLS gave out before (Q54). */
export const YOURLS_KEYWORD_TEXT =
  "The YOURLS install of this domain gave out this slug before. It cannot be used again.";

/**
 * True when YOURLS could have given out the slug before an import (its number is below the
 * stored `next_id`, Q54). Such a slug that is not a link stays unused, so an old short link
 * never points to a new place. Domains without an import have no numbers.
 */
async function isYourlsKeyword(db: D1Database, domain: DomainRow, slug: string): Promise<boolean> {
  const reservation = await yourlsReservation(db, domain.id);
  if (!reservation) return false;
  return isSequentialKeyword(
    slug,
    reservation.nextId,
    reservation.convert,
    domain.case_sensitive === 1,
  );
}

/** "Available", or the reason a slug cannot be used on this domain. */
export async function checkSlug(
  db: D1Database,
  domain: DomainRow,
  slug: string,
): Promise<SlugCheck> {
  const problem = slugProblem(slug);
  if (problem === "reserved") {
    return { available: false, reason: "reserved", message: SLUG_PROBLEM_TEXT.reserved };
  }
  if (problem) return { available: false, reason: "invalid", message: SLUG_PROBLEM_TEXT[problem] };
  const normalized = normalizeSlug(slug, domain.case_sensitive === 1);
  const existing = await findLinkBySlug(db, domain.id, normalized);
  if (existing) {
    return existing.deleted_at === null
      ? { available: false, reason: "taken", message: "This slug is taken." }
      : {
          available: false,
          reason: "taken_deleted",
          message: "This slug belonged to a deleted link. It cannot be used again.",
        };
  }
  if (await isYourlsKeyword(db, domain, normalized)) {
    return { available: false, reason: "taken_yourls", message: YOURLS_KEYWORD_TEXT };
  }
  return { available: true, slug: normalized };
}

/** Parses and checks unknown input with a valibot schema. */
export function parseInput<T extends v.GenericSchema>(schema: T, input: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, input);
  if (!result.success) {
    const { field, message } = firstIssue(result.issues);
    throw new ServiceError(400, "invalid_request", message, field);
  }
  return result.output;
}

export interface CreateResult {
  link: LinkRow;
  tags: string[];
  /** False when an existing link was returned for the same external key. */
  created: boolean;
}

/**
 * Makes a link. With an external key, the same key returns the existing link and
 * changes nothing. The key of a deleted link is refused (409).
 */
export async function createLink(
  db: D1Database,
  domain: DomainRow,
  rawInput: unknown,
  actor: Actor,
): Promise<CreateResult> {
  const input: LinkCreateInput = parseInput(LinkCreateSchema, rawInput);

  if (input.external_key) {
    const existing = await existingForKey(db, domain.id, input.external_key);
    if (existing) return existing;
  }

  const destination = checkDestination(input.destination);
  const utm = parseUtm(input.utm);
  const tags = normalizeTags(input.tags) ?? [];
  const base = {
    destination,
    title: input.title || null,
    status_code: input.status_code ?? domain.default_status,
    query_mode: input.query_mode ?? "pass",
    ...utmColumns(utm),
    note: input.note || null,
    source: actor.source,
    external_key: input.external_key ?? null,
    created_by: actor.userId,
  };

  const wanted = input.slug ? input.slug : null;
  if (wanted !== null) {
    const check = await checkSlug(db, domain, wanted);
    if (!check.available) {
      const status =
        check.reason === "taken" ||
        check.reason === "taken_deleted" ||
        check.reason === "taken_yourls"
          ? 409
          : 400;
      throw new ServiceError(status, `slug_${check.reason}`, check.message, "slug");
    }
  }

  // A random slug that YOURLS gave out before (Q54) is not used: another one is tried.
  const reservation = wanted === null ? await yourlsReservation(db, domain.id) : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug =
      wanted !== null ? normalizeSlug(wanted, domain.case_sensitive === 1) : randomSlug();
    if (
      reservation &&
      isSequentialKeyword(
        slug,
        reservation.nextId,
        reservation.convert,
        domain.case_sensitive === 1,
      )
    ) {
      continue;
    }
    try {
      const link = await insertLink(db, domain.id, { ...base, slug }, tags, Date.now());
      return { link, tags, created: true };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Another request used the same external key at the same time.
      if (input.external_key) {
        const existing = await existingForKey(db, domain.id, input.external_key);
        if (existing) return existing;
      }
      if (wanted !== null) throw new ServiceError(409, "slug_taken", "This slug is taken.", "slug");
      // A random slug was taken: try another one.
    }
  }
  throw new ServiceError(503, "no_free_slug", "No free random slug was found. Try again.");
}

async function existingForKey(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<CreateResult | null> {
  const existing = await findLinkByExternalKey(db, domainId, key);
  if (!existing) return null;
  if (existing.deleted_at !== null) {
    throw new ServiceError(
      409,
      "external_key_deleted",
      "A deleted link has this external key. It cannot be used again.",
      "external_key",
    );
  }
  const tags = (await tagsForLinks(db, domainId, [existing.id])).get(existing.id) ?? [];
  return { link: existing, tags, created: false };
}

export async function getLink(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<{ link: LinkRow; tags: string[] } | null> {
  const link = await findLinkById(db, domainId, id);
  if (!link) return null;
  const tags = (await tagsForLinks(db, domainId, [id])).get(id) ?? [];
  return { link, tags };
}

/** The slug and the external key of a link never change. */
const FIXED_KEYS = ["slug", "external_key"] as const;

/**
 * The UTM values after a partial change: only the fields in `patch` change. A field set
 * to null or "" is removed. `extra`, when present, replaces the custom parameters.
 */
function mergeUtm(before: Utm, patch: UtmInput | null): Utm {
  if (patch === null) return parseUtm(null);
  const merged: UtmInput = { ...before };
  for (const f of UTM_FIELDS) {
    if (patch[f] !== undefined) merged[f] = patch[f];
  }
  if (patch.extra !== undefined) merged.extra = patch.extra;
  return parseUtm(merged);
}

/**
 * Changes a link. Only the fields in the patch change. A destination change writes one
 * destination_history row. A patch with `slug` or `external_key` is refused.
 */
export async function changeLink(
  db: D1Database,
  domain: DomainRow,
  id: number,
  rawPatch: unknown,
  actor: Actor,
): Promise<{ link: LinkRow; tags: string[] }> {
  for (const key of FIXED_KEYS) {
    if (typeof rawPatch === "object" && rawPatch !== null && key in rawPatch) {
      throw new ServiceError(
        400,
        "field_not_changeable",
        `The ${key} of a link cannot change. Delete the link and make a new one.`,
        key,
      );
    }
  }
  const patch: LinkPatchInput = parseInput(LinkPatchSchema, rawPatch);
  const before = await findLinkById(db, domain.id, id);
  if (!before) throw new ServiceError(404, "not_found", "There is no such link on this domain.");

  const changes: LinkChanges = {};
  if (patch.destination !== undefined) changes.destination = checkDestination(patch.destination);
  if (patch.title !== undefined) changes.title = patch.title || null;
  if (patch.note !== undefined) changes.note = patch.note || null;
  if (patch.status_code !== undefined) changes.status_code = patch.status_code;
  if (patch.query_mode !== undefined) changes.query_mode = patch.query_mode;
  if (patch.utm !== undefined) {
    Object.assign(changes, utmColumns(mergeUtm(utmOf(before), patch.utm)));
  }
  const tags = normalizeTags(patch.tags);

  const link = await updateLink(
    db,
    domain.id,
    before,
    changes,
    tags,
    actor.userId,
    actor.source,
    Date.now(),
  );
  if (!link) throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  const finalTags = tags ?? (await tagsForLinks(db, domain.id, [id])).get(id) ?? [];
  return { link, tags: finalTags };
}

export async function removeLink(db: D1Database, domainId: number, id: number): Promise<void> {
  if (!(await softDeleteLink(db, domainId, id, Date.now()))) {
    throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  }
}

/** The order of a links list: newest first, or most all-time clicks first (Q52). */
export const LINK_SORTS = ["newest", "clicks"] as const;
export type LinkSort = (typeof LINK_SORTS)[number];

export interface ListQuery {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  /** Default "newest". */
  sort?: LinkSort | undefined;
  /** The largest page. Default 100. */
  maxLimit?: number | undefined;
}

export function encodeCursor(row: LinkRow): string {
  return btoa(`${row.created_at}:${row.id}`).replace(/=+$/, "");
}

function cursorText(cursor: string): string {
  try {
    return atob(cursor);
  } catch {
    return "";
  }
}

function invalidCursor(): ServiceError {
  return new ServiceError(400, "invalid_cursor", "The cursor is not valid.", "cursor");
}

/** The position of a list cursor. Throws ServiceError (400) when the cursor is not valid. */
export function decodeCursor(cursor: string): { createdAt: number; id: number } {
  const m = /^(\d+):(\d+)$/.exec(cursorText(cursor));
  if (!m) throw invalidCursor();
  return { createdAt: Number(m[1]), id: Number(m[2]) };
}

/** The cursor of the order "clicks": `c:<all-time clicks>:<id>`. */
function encodeClicksCursor(clicks: number, id: number): string {
  return btoa(`c:${clicks}:${id}`).replace(/=+$/, "");
}

function decodeClicksCursor(cursor: string): { clicks: number; id: number } {
  const m = /^c:(\d{1,15}):(\d{1,15})$/.exec(cursorText(cursor));
  if (!m) throw invalidCursor();
  return { clicks: Number(m[1]), id: Number(m[2]) };
}

export async function searchLinks(
  db: D1Database,
  domainId: number,
  query: ListQuery,
): Promise<{ links: { link: LinkRow; tags: string[] }[]; nextCursor: string | null }> {
  const max = query.maxLimit ?? 100;
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50) || 50, 1), max);
  const byClicks = query.sort === "clicks";
  const filter: ListFilter = {
    q: query.q?.trim() || undefined,
    tag: query.tag?.trim().toLowerCase() || undefined,
    source: query.source?.trim() || undefined,
    campaign: query.campaign?.trim().toLowerCase() || undefined,
    before: query.cursor && !byClicks ? decodeCursor(query.cursor) : undefined,
    afterClicks: query.cursor && byClicks ? decodeClicksCursor(query.cursor) : undefined,
    limit,
  };
  let rows: LinkRow[];
  let next: ((last: LinkRow) => string) | null;
  if (byClicks) {
    const sorted = await listLinksByClicks(db, domainId, filter);
    const clicksOf = new Map(sorted.map((r) => [r.id, r.sort_clicks]));
    rows = sorted;
    next = (last) => encodeClicksCursor(clicksOf.get(last.id) ?? 0, last.id);
  } else {
    rows = await listLinks(db, domainId, filter);
    next = encodeCursor;
  }
  const page = rows.slice(0, limit);
  const tags = await tagsForLinks(
    db,
    domainId,
    page.map((r) => r.id),
  );
  const last = page[page.length - 1];
  return {
    links: page.map((link) => ({ link, tags: tags.get(link.id) ?? [] })),
    nextCursor: rows.length > limit && last ? next(last) : null,
  };
}
