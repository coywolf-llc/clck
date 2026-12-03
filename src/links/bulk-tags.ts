import { dayOf } from "../../shared/day";
import { BULK_TAGS_MAX, TAGS_MAX } from "../../shared/link-rules";
import { bulkTagRows, bulkTagStatements } from "../db/links";
import { type ApiRows, addApiRows, apiBudgetGate, isBudgetGateError } from "../db/write-usage";
import { newEventId } from "../webhooks/deliver";
import { linksTaggedStatement } from "../webhooks/events";
import { API_ROWS, BULK_LINKS_MAX, budgetReached } from "./create-many";
import { normalizeTags, onlyKnownFields, ServiceError, type WithOutbox } from "./service";

/** The largest body of a bulk tag change: 100 IDs and 10 tags of 40 characters need about 2.2 KB. */
export const BULK_TAGS_BODY_MAX = 4096;

export { BULK_TAGS_MAX };

/** The most links of one `links.updated` event of a bulk tag change (as for `links.created`). */
export const BULK_TAGS_EVENT_LINKS = 25;

/**
 * Written rows of a bulk tag change, an upper bound (measured on the local D1; the test of the
 * count compares it with `meta.rows_written`).
 */
export const TAG_ROWS = {
  /** A `link_tags` row that is added or removed, and its two index rows (the primary key and `link_tags_domain_tag`). */
  tag: API_ROWS.tag,
  /** `updated_at` of a link whose tags change. No index has `updated_at`. */
  link: 1,
} as const;

/** The answer of a bulk tag change. */
export interface BulkTagResult extends WithOutbox {
  /** The links whose tags changed. */
  changed: number[];
  /** The links of the request whose tags were already as asked. */
  unchanged: number[];
  /** The IDs of the request that are deleted, or are not links of the domain. */
  missing: number[];
}

interface TagBody {
  ids: number[];
  add: string[];
  remove: string[];
}

function tagList(value: unknown, field: "add" | "remove"): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((t) => typeof t !== "string")) {
    throw new ServiceError(400, "invalid_tag", "Name each tag as text.", field);
  }
  const tags = normalizeTags(value as string[]) ?? [];
  if (tags.length > BULK_TAGS_MAX) {
    throw new ServiceError(
      400,
      "too_many_tags",
      `A change ${field === "add" ? "adds" : "removes"} at most ${BULK_TAGS_MAX} tags at a time.`,
      field,
    );
  }
  return tags;
}

/**
 * The body of a bulk tag change: `ids` (1 to 100 positive whole numbers, without repeats), and
 * `add` and `remove` (tags by the rule of a link's tags, at least one tag in all, and no tag in
 * both).
 */
function parseBody(body: Record<string, unknown>): TagBody {
  onlyKnownFields(body, ["ids", "add", "remove"]);
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ServiceError(400, "invalid_ids", "Choose at least one link.", "ids");
  }
  if (ids.length > BULK_LINKS_MAX) {
    throw new ServiceError(
      400,
      "too_many_links",
      `A tag change works on at most ${BULK_LINKS_MAX} links at a time.`,
      "ids",
    );
  }
  const out = new Set<number>();
  for (const id of ids) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
      throw new ServiceError(400, "invalid_ids", "Each link is named by its ID.", "ids");
    }
    out.add(id);
  }
  const add = tagList(body.add, "add");
  const remove = tagList(body.remove, "remove");
  if (add.length + remove.length === 0) {
    throw new ServiceError(400, "invalid_tag", "Name a tag to add or to remove.", "add");
  }
  const both = add.find((t) => remove.includes(t));
  if (both !== undefined) {
    throw new ServiceError(
      400,
      "invalid_tag",
      `"${both}" cannot be added and removed in one change.`,
      "remove",
    );
  }
  return { ids: [...out], add, remove };
}

/** The IDs of `ids` in parts of at most `size`, in order. */
function partsOf(ids: number[], size: number): number[][] {
  const parts: number[][] = [];
  for (let i = 0; i < ids.length; i += size) parts.push(ids.slice(i, i + size));
  return parts;
}

/**
 * "Edit tags" of the bulk bar of the admin's links list: adds and removes tags
 * on up to 100 links of one domain. Only the links that the request names: a channel link
 * keeps its own tags, as with a change of one link. Two waits for D1: one read, then one
 * batch, which is written as a whole or not at all:
 *
 * - the budget gate and the count of the rows (`api_rows`), as for bulk delete,
 * - the `links.updated` events (`changed: ["tags"]`), in parts of at most 25 links, only for
 *   the links whose tags change,
 * - the removed tags, the added tags, and `updated_at` of the links whose tags change.
 *
 * A tag change never touches `app_hold`: it is not a person's save of the link, and the person
 * did not see its destination, so the hold of a link that an app made stays (section 9). No
 * health or Safe Browsing column changes either.
 *
 * IDs that are not live links of the domain are skipped and named in `missing`, and links that
 * already have the asked tags in `unchanged`. A link that would have more than 20 tags fails
 * the whole request (`400 too_many_tags`), and nothing is written. The insert checks the 20 in
 * SQL again: a link that got tags from another request after the read gets none of the added
 * tags (it is still in `changed`).
 *
 * The count of the rows is an upper bound also when another request changes the tags between
 * the read and the batch: the delete names only the links that had a removed tag at the read,
 * the insert only the links that lacked an added tag, and each is counted with every tag of its
 * list.
 */
export async function changeTags(
  db: D1Database,
  domain: { id: number },
  body: Record<string, unknown>,
  options: { config: { d1WriteBudget: number }; now?: () => number },
): Promise<BulkTagResult> {
  const { ids, add, remove } = parseBody(body);
  const now = (options.now ?? Date.now)();
  const rows = await bulkTagRows(db, domain.id, ids);
  const live = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !live.has(id));
  const changed: number[] = [];
  const unchanged: number[] = [];
  const addIds: number[] = [];
  const removeIds: number[] = [];
  const over: string[] = [];
  for (const row of rows) {
    const has = new Set(row.tags);
    const adds = add.filter((t) => !has.has(t)).length;
    const removes = remove.filter((t) => has.has(t)).length;
    if (adds + removes === 0) {
      unchanged.push(row.id);
      continue;
    }
    if (has.size - removes + adds > TAGS_MAX) over.push(`/${row.slug}`);
    changed.push(row.id);
    if (adds > 0) addIds.push(row.id);
    if (removes > 0) removeIds.push(row.id);
  }
  if (over.length > 0) {
    const named =
      over.slice(0, 3).join(", ") + (over.length > 3 ? ` and ${over.length - 3} more` : "");
    throw new ServiceError(
      400,
      "too_many_tags",
      `A link can have at most ${TAGS_MAX} tags. This change gives more to ${named}.`,
      "add",
    );
  }
  if (changed.length === 0) return { changed, unchanged, missing, outbox: 0 };
  const parts = partsOf(changed, BULK_TAGS_EVENT_LINKS);
  const count: ApiRows = {
    rows:
      API_ROWS.usage +
      changed.length * TAG_ROWS.link +
      (addIds.length * add.length + removeIds.length * remove.length) * TAG_ROWS.tag,
    copies: [],
    domainId: domain.id,
    outbox: API_ROWS.outbox * parts.length,
    event: "links.updated",
  };
  const day = dayOf(now);
  const firstEvent = newEventId();
  const statements: D1PreparedStatement[] = [
    apiBudgetGate(db, day, { kind: "full", budget: options.config.d1WriteBudget }, count),
    addApiRows(db, day, count),
    ...parts.map((part, i) => linksTaggedStatement(db, domain.id, firstEvent + i, part, now)),
    ...bulkTagStatements(db, domain.id, { changed, addIds, removeIds }, { add, remove }, now),
  ];
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (error) {
    if (isBudgetGateError(error)) throw budgetReached(now);
    throw error;
  }
  const eventsAt = 2;
  const outbox = results
    .slice(eventsAt, eventsAt + parts.length)
    .reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  return { changed, unchanged, missing, outbox };
}
