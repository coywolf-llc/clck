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
  unknownField,
} from "../../shared/schemas";
import {
  normalizeSlug,
  RANDOM_SLUG_ALPHABET,
  RANDOM_SLUG_LENGTH,
  SLUG_PROBLEM_TEXT,
  slugProblem,
} from "../../shared/slug";
import { applyTemplate } from "../../shared/templates";
import { UTM_FIELDS, type Utm, UtmError, type UtmInput } from "../../shared/utm";
import { yourlsReservation } from "../db/import-runs";
import {
  type ChannelListMode,
  type DeletedLink,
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
  updateLinkWithEvent,
} from "../db/links";
import { isUniqueViolation } from "../db/query";
import { findTemplate, templateUtm } from "../db/templates";
import type { DomainRow, LinkRow, LinkSource, QueryMode, StatusCode } from "../db/types";
import { newEventId } from "../webhooks/deliver";
import type { EventField } from "../webhooks/events";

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
    /** Headers of the answer, for example `Retry-After` of a 429. */
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

/** The problem of one item of a bulk request (Q78). `index` is its place in the request. */
export interface ItemError {
  index: number;
  status: number;
  field: string | null;
  code: string;
  message: string;
}

/**
 * The answer of a bulk request with failed items: all or nothing, so nothing was written,
 * and `items` lists the problem of each failed item.
 */
export class ItemsError extends ServiceError {
  constructor(
    status: number,
    code: string,
    message: string,
    readonly items: ItemError[],
  ) {
    super(status, code, message);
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
  /** The group of a main link and its channel links (Q72), or null. */
  group_id: number | null;
  /** The channel key of a channel link, or null. */
  channel: string | null;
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
    group_id: row.group_id,
    channel: row.channel,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** A rule error of shared/link-rules.ts as a 400 answer. */
export function ruleError(e: unknown): unknown {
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

export function normalizeTags(tags: string[] | undefined): string[] | undefined {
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

export function utmColumns(utm: Utm) {
  return {
    utm_source: utm.source,
    utm_medium: utm.medium,
    utm_campaign: utm.campaign,
    utm_term: utm.term,
    utm_content: utm.content,
    utm_extra: Object.keys(utm.extra).length > 0 ? JSON.stringify(utm.extra) : null,
  };
}

export function parseUtm(input: UtmInput | null | undefined): Utm {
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

/** The answer for a field that a route does not know: `400 unknown_field`. */
export function unknownFieldError(field: string): ServiceError {
  return new ServiceError(
    400,
    "unknown_field",
    `The field ${field.slice(0, 100)} is not known here. Nothing was saved.`,
    field.slice(0, 100),
  );
}

/**
 * Refuses a body with a key that is not in `known` (`400 unknown_field`). For the routes
 * that read their fields without a schema.
 */
export function onlyKnownFields(body: Record<string, unknown>, known: readonly string[]): void {
  const unknown = Object.keys(body).find((k) => !known.includes(k));
  if (unknown !== undefined) throw unknownFieldError(unknown);
}

/**
 * Parses and checks unknown input with a valibot schema. A field that a strict schema does
 * not know is `400 unknown_field`.
 */
export function parseInput<T extends v.GenericSchema>(schema: T, input: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, input);
  if (!result.success) {
    const unknown = unknownField(result.issues);
    if (unknown !== null) throw unknownFieldError(unknown);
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
 * A result with the number of webhook outbox rows that the write made (Q84). The route
 * starts their delivery after the response (`deliverAfterResponse()`).
 */
export interface WithOutbox {
  outbox: number;
}

/**
 * Makes a link. With an external key, the same key returns the existing link and
 * changes nothing. The key of a deleted link is refused (409), and so is the key of a
 * channel link (409, Q76). This is the single-link path of Phase 1: a request with channels
 * goes through `createLinks()` in src/links/create-many.ts.
 */
export async function createLink(
  db: D1Database,
  domain: DomainRow,
  rawInput: unknown,
  actor: Actor,
): Promise<CreateResult & WithOutbox> {
  return createParsedLink(db, domain, parseInput(LinkCreateSchema, rawInput), actor);
}

/** The 400 answer for a template that the domain does not have (Q76). */
export function unknownTemplate(): ServiceError {
  return new ServiceError(
    400,
    "unknown_template",
    "There is no such UTM template on this domain.",
    "template",
  );
}

/**
 * `createLink()` with input that passed the schema. A template (Q75) is read only when the
 * link must be made: a request whose key has a link returns it, also when the template was
 * deleted since.
 */
export async function createParsedLink(
  db: D1Database,
  domain: DomainRow,
  input: LinkCreateInput,
  actor: Actor,
): Promise<CreateResult & WithOutbox> {
  if (input.external_key) {
    const existing = await existingForKey(db, domain.id, input.external_key);
    if (existing) return { ...existing, outbox: 0 };
  }

  const destination = checkDestination(input.destination);
  parseUtm(input.utm);
  const tags = normalizeTags(input.tags) ?? [];
  let template: Utm | null = null;
  if (input.template) {
    const row = await findTemplate(db, domain.id, input.template);
    if (!row) throw unknownTemplate();
    template = templateUtm(row);
  }
  const base = {
    destination,
    title: input.title || null,
    status_code: input.status_code ?? domain.default_status,
    query_mode: input.query_mode ?? "pass",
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
    // `{slug}` in a template value becomes this slug (Q75). `utm` wins over the template.
    const utm = applyUtm(template, input.utm, slug);
    try {
      const { link, outbox } = await insertLink(
        db,
        domain.id,
        { ...base, ...utmColumns(utm), slug },
        tags,
        Date.now(),
        newEventId(),
      );
      return { link, tags, created: true, outbox };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Another request used the same external key at the same time.
      if (input.external_key) {
        const existing = await existingForKey(db, domain.id, input.external_key);
        if (existing) return { ...existing, outbox: 0 };
      }
      if (wanted !== null) throw new ServiceError(409, "slug_taken", "This slug is taken.", "slug");
      // A random slug was taken: try another one.
    }
  }
  throw new ServiceError(503, "no_free_slug", "No free random slug was found. Try again.");
}

/**
 * The UTM values of a new main link: the template's values with `{slug}` filled in, and
 * the request's `utm`, which wins field by field (Q75). 400 when the result breaks a UTM
 * rule (for example too many custom parameters).
 */
export function applyUtm(
  template: Utm | null,
  utm: UtmInput | null | undefined,
  slug: string,
): Utm {
  try {
    return applyTemplate(template, utm, slug);
  } catch (e) {
    if (e instanceof UtmError) throw new ServiceError(400, "invalid_utm", e.message, e.field);
    throw e;
  }
}

/** The 409 answer for a main key that belongs to a channel link (Q76). */
export function keyIsChannelLink(): ServiceError {
  return new ServiceError(
    409,
    "external_key_is_channel_link",
    "This external key belongs to a channel link. A channel link cannot be a main link.",
    "external_key",
  );
}

/** The 409 answer for the external key of a deleted link. */
export function keyDeleted(): ServiceError {
  return new ServiceError(
    409,
    "external_key_deleted",
    "A deleted link has this external key. It cannot be used again.",
    "external_key",
  );
}

async function existingForKey(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<CreateResult | null> {
  const existing = await findLinkByExternalKey(db, domainId, key);
  if (!existing) return null;
  if (existing.deleted_at !== null) throw keyDeleted();
  if (existing.channel !== null) throw keyIsChannelLink();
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

/**
 * The slug and the external key of a link never change. A template and channels are used
 * only when a link is made.
 */
const FIXED_KEYS = ["slug", "external_key", "template", "channels"] as const;

const FIXED_TEXT: Record<(typeof FIXED_KEYS)[number], string> = {
  slug: "The slug of a link cannot change. Delete the link and make a new one.",
  external_key: "The external_key of a link cannot change. Delete the link and make a new one.",
  template: "A template is used only when a link is made. Change the UTM values instead.",
  channels: "Channel links are made with the link, or with Add channel.",
};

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
 * destination_history row. A patch with `slug`, `external_key`, `template`, or `channels`
 * is refused. A destination change of a link in a group moves the whole group: every link
 * of the group gets the new destination and one history row, in one batch (Q77). The
 * group is found inside the batch (`updateLink()`), never from the row read here.
 */
export async function changeLink(
  db: D1Database,
  domain: DomainRow,
  id: number,
  rawPatch: unknown,
  actor: Actor,
): Promise<{ link: LinkRow; tags: string[] } & WithOutbox> {
  for (const key of FIXED_KEYS) {
    if (typeof rawPatch === "object" && rawPatch !== null && key in rawPatch) {
      throw new ServiceError(400, "field_not_changeable", FIXED_TEXT[key], key);
    }
  }
  const patch: LinkPatchInput = parseInput(LinkPatchSchema, rawPatch);
  const before = await findLinkById(db, domain.id, id);
  if (!before) throw new ServiceError(404, "not_found", "There is no such link on this domain.");

  const changes: LinkChanges = {};
  // The admin form sends the destination with every save. The destination that the link
  // has is no change: no history row, no group statement, and no `destination` in the event.
  if (patch.destination !== undefined) {
    const destination = checkDestination(patch.destination);
    if (destination !== before.destination) changes.destination = destination;
  }
  if (patch.title !== undefined) changes.title = patch.title || null;
  if (patch.note !== undefined) changes.note = patch.note || null;
  if (patch.status_code !== undefined) changes.status_code = patch.status_code;
  if (patch.query_mode !== undefined) changes.query_mode = patch.query_mode;
  if (patch.utm !== undefined) {
    Object.assign(changes, utmColumns(mergeUtm(utmOf(before), patch.utm)));
  }
  const tags = normalizeTags(patch.tags);
  const beforeTags =
    tags === undefined ? [] : ((await tagsForLinks(db, domain.id, [id])).get(id) ?? []);

  const { link, outbox } = await updateLinkWithEvent(
    db,
    domain.id,
    { id: before.id },
    changes,
    tags,
    actor.userId,
    actor.source,
    Date.now(),
    { id: newEventId(), others: changedFields(before, changes, beforeTags, tags) },
  );
  if (!link) throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  const finalTags = tags ?? (await tagsForLinks(db, domain.id, [id])).get(id) ?? [];
  return { link, tags: finalTags, outbox };
}

/**
 * The fields of a change that a `links.updated` event names, other than the destination
 * (the outbox statement checks the destination inside SQL): the fields whose new value is
 * not the value that was read. `note` is private, so a change of the note alone makes no
 * event.
 */
function changedFields(
  before: LinkRow,
  changes: LinkChanges,
  beforeTags: string[],
  tags: string[] | undefined,
): EventField[] {
  const out: EventField[] = [];
  if (changes.title !== undefined && changes.title !== before.title) out.push("title");
  if (changes.status_code !== undefined && changes.status_code !== before.status_code) {
    out.push("status_code");
  }
  if (changes.query_mode !== undefined && changes.query_mode !== before.query_mode) {
    out.push("query_mode");
  }
  const utmKeys = [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_extra",
  ] as const;
  if (utmKeys.some((k) => changes[k] !== undefined && changes[k] !== before[k])) out.push("utm");
  if (tags !== undefined) {
    const a = [...new Set(beforeTags)].sort().join("\n");
    const b = [...new Set(tags)].sort().join("\n");
    if (a !== b) out.push("tags");
  }
  return out;
}

/**
 * Deletes a link (soft delete). Deleting a main link also deletes its channel links in the
 * same batch (Q98), with one `links.deleted` event that names them all. Returns the deleted
 * links, the link first, and the number of outbox rows.
 */
export async function removeLink(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<{ links: DeletedLink[] } & WithOutbox> {
  const deleted = await softDeleteLink(db, domainId, id, Date.now(), newEventId());
  if (deleted.links.length === 0) {
    throw new ServiceError(404, "not_found", "There is no such link on this domain.");
  }
  return deleted;
}

/** The order of a links list: newest first, or most all-time clicks first (Q52). */
export const LINK_SORTS = ["newest", "clicks"] as const;
export type LinkSort = (typeof LINK_SORTS)[number];

export interface ListQuery {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  /** A group ID (text from a query string). */
  group?: string | undefined;
  /** A channel key. */
  channel?: string | undefined;
  /** Default `all`. */
  channels?: ChannelListMode | undefined;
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

/** The `group` filter: a group ID, or 400. */
function groupFilter(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new ServiceError(400, "invalid_group", "The group is a group ID.", "group");
  }
  return Number(text);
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
    group: groupFilter(query.group),
    channel: query.channel?.trim() || undefined,
    channels: query.channels,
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
