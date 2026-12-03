import { dayOf } from "../../shared/day";
import {
  type BulkDeleteRow,
  bulkDeleteRows,
  type DeletedLink,
  softDeleteLinksStatements,
} from "../db/links";
import { stmt } from "../db/query";
import { type ApiRows, addApiRows, apiBudgetGate, isBudgetGateError } from "../db/write-usage";
import { newEventId } from "../webhooks/deliver";
import { linksDeletedManyStatement } from "../webhooks/events";
import { API_ROWS, BULK_LINKS_MAX, budgetReached } from "./create-many";
import { onlyKnownFields, ServiceError, type WithOutbox } from "./service";

/** The largest body of a bulk delete: 100 IDs need about 1.7 KB. */
export const BULK_DELETE_BODY_MAX = 4096;

/** The most links of one `links.deleted` event of a bulk delete (as for `links.created`). */
export const BULK_DELETE_EVENT_LINKS = 25;

/**
 * Written rows of a bulk delete, an upper bound (measured on the local D1; the test of the
 * count compares it with `meta.rows_written`).
 */
export const DELETE_ROWS = {
  /** A deleted link: its row. No index has `deleted_at` or `updated_at`. */
  link: 1,
  /** The `auth_events` row and its index row. */
  audit: 2,
} as const;

/** The answer of a bulk delete. */
export interface BulkDeleteResult extends WithOutbox {
  /** The links that the request deleted, channel links included. */
  deleted: DeletedLink[];
  /** The IDs of the request that were already deleted, or are not links of the domain. */
  missing: number[];
}

/**
 * The IDs of a bulk delete: 1 to 100 positive whole numbers, without repeats. And `confirm`:
 * the number of links that the person typed (the server checks it, as every typed
 * confirmation of a destructive change).
 */
function parseBody(body: Record<string, unknown>): { ids: number[]; confirm: number } {
  onlyKnownFields(body, ["ids", "confirm"]);
  const confirm = body.confirm;
  if (typeof confirm !== "number" || !Number.isSafeInteger(confirm) || confirm < 1) {
    throw new ServiceError(
      400,
      "invalid_confirm",
      "Type the number of links to delete.",
      "confirm",
    );
  }
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ServiceError(400, "invalid_ids", "Choose at least one link.", "ids");
  }
  if (ids.length > BULK_LINKS_MAX) {
    throw new ServiceError(
      400,
      "too_many_links",
      `A delete works on at most ${BULK_LINKS_MAX} links at a time.`,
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
  return { ids: [...out], confirm };
}

/**
 * The links that the delete names itself: a channel link whose main link is in the request
 * too goes with its main link, as in a delete of one link.
 */
function rootsOf(rows: BulkDeleteRow[]): BulkDeleteRow[] {
  const mainGroups = new Set(
    rows.filter((r) => r.channel === null && r.group_id !== null).map((r) => r.group_id),
  );
  return rows.filter((r) => r.channel === null || !mainGroups.has(r.group_id));
}

/**
 * The parts of the `links.deleted` events: each has at most `BULK_DELETE_EVENT_LINKS` links,
 * and a main link and its channel links are never split (a group larger than that is a part
 * of its own).
 */
function eventParts(roots: BulkDeleteRow[]): number[][] {
  const parts: number[][] = [];
  let part: number[] = [];
  let size = 0;
  for (const root of roots) {
    const n = 1 + root.channel_links;
    if (part.length > 0 && size + n > BULK_DELETE_EVENT_LINKS) {
      parts.push(part);
      part = [];
      size = 0;
    }
    part.push(root.id);
    size += n;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

/**
 * "Delete" of the bulk bar of the admin's links list: soft-deletes up to 100 links of one
 * domain, channel links counted, as many deletes of one link would. Two waits for D1: one read,
 * then one batch, which is written as a whole or not at all:
 *
 * - the budget gate and the count of the rows (`api_rows`), as for bulk create,
 * - the audit row (`links_bulk_deleted`, with the number of links and the hostname, never a slug),
 * - the `links.deleted` events, in parts of at most 25 links,
 * - the deletes.
 *
 * IDs that are not live links of the domain are skipped and named in `missing`: a list on
 * screen can be stale. A link that an app holds (`app_hold`) is deleted like any other; a
 * delete does not change the hold.
 */
export async function removeLinks(
  db: D1Database,
  domain: { id: number },
  body: Record<string, unknown>,
  actor: { userId: number; ua: string | null },
  options: { config: { d1WriteBudget: number }; now?: () => number },
): Promise<BulkDeleteResult> {
  const { ids, confirm } = parseBody(body);
  const now = (options.now ?? Date.now)();
  const rows = await bulkDeleteRows(db, domain.id, ids);
  const live = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !live.has(id));
  const roots = rootsOf(rows);
  if (roots.length === 0) return { deleted: [], missing, outbox: 0 };
  const total = roots.reduce((n, r) => n + 1 + r.channel_links, 0);
  if (total > BULK_LINKS_MAX) {
    throw new ServiceError(
      400,
      "too_many_links",
      `A delete works on at most ${BULK_LINKS_MAX} links at a time, channel links counted. These are ${total}.`,
      "ids",
    );
  }
  // The number that the person typed is the number that this delete deletes. A list on screen
  // can be old: a channel link added since, or a link deleted in another tab.
  if (confirm !== total) {
    throw new ServiceError(
      409,
      "confirm_mismatch",
      `The selection now deletes ${total} ${total === 1 ? "link" : "links"}, channel links counted, not ${confirm}. Check the list, then try again.`,
      "confirm",
    );
  }
  const parts = eventParts(roots);
  const count: ApiRows = {
    rows: API_ROWS.usage + DELETE_ROWS.audit + total * DELETE_ROWS.link,
    copies: [],
    domainId: domain.id,
    outbox: API_ROWS.outbox * parts.length,
    event: "links.deleted",
  };
  const day = dayOf(now);
  const firstEvent = newEventId();
  const rootIds = roots.map((r) => r.id);
  const statements: D1PreparedStatement[] = [
    apiBudgetGate(db, day, { kind: "full", budget: options.config.d1WriteBudget }, count),
    addApiRows(db, day, count),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?2, 'links_bulk_deleted', ?3, ?4,
              substr(?5 || ' links on ' || d.hostname, 1, 200)
       FROM domains d WHERE d.id = ?1`,
      domain.id,
      actor.userId,
      now,
      actor.ua,
      String(total),
    ),
    ...parts.map((part, i) => linksDeletedManyStatement(db, domain.id, firstEvent + i, part, now)),
    ...softDeleteLinksStatements(db, domain.id, rootIds, now),
  ];
  let results: D1Result<DeletedLink>[];
  try {
    results = await db.batch<DeletedLink>(statements);
  } catch (error) {
    if (isBudgetGateError(error)) throw budgetReached(now);
    throw error;
  }
  const eventsAt = 3;
  const outbox = results
    .slice(eventsAt, eventsAt + parts.length)
    .reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  const [channels, links] = results.slice(eventsAt + parts.length);
  const deleted = [...(links?.results ?? []), ...(channels?.results ?? [])];
  return { deleted, missing, outbox };
}
