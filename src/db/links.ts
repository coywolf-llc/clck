import { dayOf } from "../../shared/day";
import type { HealthFilter, HealthStatus } from "../../shared/health";
import { LINK_PASSWORD_DAY_MAX, TAGS_MAX } from "../../shared/link-rules";
import type { AuthEventType } from "../auth/events";
import type { ClickLimits } from "../budget";
import {
  type EventField,
  linksCreatedStatement,
  linksDeletedStatement,
  linksUpdatedStatement,
} from "../webhooks/events";
import { all, first, type Param, stmt } from "./query";
import type { LinkRow, LinkSource, QueryMode, StatusCode } from "./types";
import { clicksGoOnSql } from "./write-usage";

export interface NewLink {
  slug: string;
  destination: string;
  title: string | null;
  status_code: StatusCode;
  query_mode: QueryMode;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  utm_extra: string | null;
  note: string | null;
  source: LinkSource;
  external_key: string | null;
  created_by: number | null;
  /*
   * The redirect rules (Phase 4). `password_hash` is the hash of `hashPassword()`, never the
   * password. `targeting` is the JSON of shared/targeting.ts.
   */
  expires_at: number | null;
  max_clicks: number | null;
  password_hash: string | null;
  preview: 0 | 1;
  path_passthrough: 0 | 1;
  targeting: string | null;
  /*
   * The Safe Browsing result of the check before the write (src/safety/service.ts, Q115):
   * `ok`, `pending` (the check failed or waits for the checks run), or NULL (no key, or an
   * import). The time of the check, or of `pending`. A flagged link is never written.
   */
  safety_status?: "ok" | "pending" | null;
  safety_checked_at?: number | null;
  /** 1: an app made the link (Q182). The checks run sends no request to it. */
  app_hold?: 1 | null;
}

/** The redirect rules of a new link without rules. */
export const NO_RULES: Pick<
  NewLink,
  "expires_at" | "max_clicks" | "password_hash" | "preview" | "path_passthrough" | "targeting"
> = {
  expires_at: null,
  max_clicks: null,
  password_hash: null,
  preview: 0,
  path_passthrough: 0,
  targeting: null,
};

/**
 * An audit row of a link password (`link_password_set`, `link_password_removed`, and
 * `link_lock_cleared` for "Unlock now"). The target is `<hostname>/<slug>`: never the
 * password, the hash, or a URL with a query.
 */
export interface PasswordAudit {
  type: Extract<AuthEventType, "link_password_set" | "link_password_removed" | "link_lock_cleared">;
  userId: number | null;
  ua: string | null;
  hostname: string;
}

/** The audit target of a link: `<hostname>/<slug>`, at most 200 characters. */
export function linkTarget(hostname: string, slug: string): string {
  return `${hostname}/${slug}`.slice(0, 200);
}

export function findLinkById(
  db: D1Database,
  domainId: number,
  id: number,
): Promise<LinkRow | null> {
  return findLinkByIdStatement(db, domainId, id).first<LinkRow>();
}

/** The read of `findLinkById()` as a statement, for a batch with the other reads of a link. */
export function findLinkByIdStatement(
  db: D1Database,
  domainId: number,
  id: number,
): D1PreparedStatement {
  return stmt(
    db,
    "SELECT * FROM links WHERE domain_id = ? AND id = ? AND deleted_at IS NULL",
    domainId,
    id,
  );
}

/** Any link with this slug on the domain, deleted or not. */
export function findLinkBySlug(
  db: D1Database,
  domainId: number,
  slug: string,
): Promise<LinkRow | null> {
  return first<LinkRow>(db, "SELECT * FROM links WHERE domain_id = ? AND slug = ?", domainId, slug);
}

/** Any link with this external key on the domain, deleted or not. */
export function findLinkByExternalKey(
  db: D1Database,
  domainId: number,
  key: string,
): Promise<LinkRow | null> {
  return first<LinkRow>(
    db,
    "SELECT * FROM links WHERE domain_id = ? AND external_key = ?",
    domainId,
    key,
  );
}

/**
 * The insert of one link, with its group when it has one (a new main link with channel
 * links, whose group row is in the same batch). Returns the row.
 */
export function insertLinkStatement(
  db: D1Database,
  domainId: number,
  link: NewLink,
  now: number,
  groupId: number | null = null,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO links (domain_id, slug, destination, title, status_code, query_mode,
       utm_source, utm_medium, utm_campaign, utm_term, utm_content, utm_extra, note, source,
       external_key, created_by, created_at, updated_at, group_id, expires_at, max_clicks,
       password_hash, preview, path_passthrough, targeting, safety_status, safety_checked_at,
       app_hold)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
    domainId,
    link.slug,
    link.destination,
    link.title,
    link.status_code,
    link.query_mode,
    link.utm_source,
    link.utm_medium,
    link.utm_campaign,
    link.utm_term,
    link.utm_content,
    link.utm_extra,
    link.note,
    link.source,
    link.external_key,
    link.created_by,
    now,
    now,
    groupId,
    link.expires_at,
    link.max_clicks,
    link.password_hash,
    link.preview,
    link.path_passthrough,
    link.targeting,
    link.safety_status ?? null,
    link.safety_checked_at ?? null,
    link.app_hold ?? null,
  );
}

/**
 * The audit row of a link password, written in the batch of the change and only while the
 * link `?2` of the domain `?1` exists and is not deleted. The target comes from the link row.
 */
function passwordAuditStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
  audit: PasswordAudit,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
     SELECT ?3, ?4, ?5, ?6, substr(?7 || '/' || l.slug, 1, 200)
     FROM links l WHERE l.domain_id = ?1 AND l.id = ?2 AND l.deleted_at IS NULL`,
    domainId,
    linkId,
    audit.userId,
    audit.type,
    now,
    audit.ua,
    audit.hostname,
  );
}

/**
 * The audit rows of new links with a password, by slug: one row for each slug, written in the
 * batch that makes the links. For a link and its channel links, the caller names the main
 * link only.
 */
export function passwordAuditBySlugStatement(
  db: D1Database,
  domainId: number,
  slugs: string[],
  audit: PasswordAudit,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
     SELECT ?3, ?4, ?5, ?6, substr(?7 || '/' || l.slug, 1, 200)
     FROM json_each(?2) j
     CROSS JOIN links l
     WHERE l.domain_id = ?1 AND l.slug = j.value`,
    domainId,
    JSON.stringify(slugs),
    audit.userId,
    audit.type,
    now,
    audit.ua,
    audit.hostname,
  );
}

/**
 * Inserts a link, its `link_totals` row, its tags, and the outbox rows of its `links.created`
 * event (one for each webhook with the event, Q84) in one batch (one transaction). Throws a
 * UNIQUE error when the slug or the external key is taken. `outbox` is the number of outbox
 * rows: the caller starts their delivery after the response.
 */
export async function insertLink(
  db: D1Database,
  domainId: number,
  link: NewLink,
  tags: string[],
  now: number,
  eventId: number,
  audit: PasswordAudit | null = null,
): Promise<{ link: LinkRow; outbox: number }> {
  const insert = insertLinkStatement(db, domainId, link, now);
  const tagInserts = tags.map((tag) =>
    stmt(
      db,
      `INSERT INTO link_tags (domain_id, link_id, tag)
       SELECT domain_id, id, ? FROM links WHERE domain_id = ? AND slug = ?`,
      tag,
      domainId,
      link.slug,
    ),
  );
  // Every link has a `link_totals` row from the start, so the order "Clicks, all time"
  // (Q52) can walk its index. A row that is there already belongs to no link that exists
  // (the link was just made), so it starts again from 0.
  const totals = stmt(
    db,
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT domain_id, id, imported_click_offset FROM links WHERE domain_id = ? AND slug = ?
     ON CONFLICT (domain_id, link_id) DO UPDATE SET clicks = 0, bots = 0, imported = 0,
       imported_bots = 0, sort_clicks = excluded.sort_clicks`,
    domainId,
    link.slug,
  );
  const outbox = linksCreatedStatement(db, domainId, [{ id: eventId, slugs: [link.slug] }], now);
  const audits = audit ? [passwordAuditBySlugStatement(db, domainId, [link.slug], audit, now)] : [];
  const results = await db.batch<LinkRow>([insert, totals, ...tagInserts, ...audits, outbox]);
  const row = results[0]?.results[0];
  if (!row) throw new Error("The link was not saved.");
  return { link: row, outbox: results[results.length - 1]?.meta.changes ?? 0 };
}

export interface LinkChanges {
  destination?: string;
  title?: string | null;
  status_code?: StatusCode;
  query_mode?: QueryMode;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  utm_extra?: string | null;
  note?: string | null;
  expires_at?: number | null;
  /** A new limit. The count starts at 0 when the link had no limit (Q101). */
  max_clicks?: number | null;
  /** A new hash, or null to remove the password. Either one clears the lock (Q103). */
  password_hash?: string | null;
  preview?: 0 | 1;
  path_passthrough?: 0 | 1;
  targeting?: string | null;
  /**
   * `app_hold` (Q182): 1 when an app changes the destination, null for a save of a person in
   * the admin. With a destination change, the links of the group get it too: their
   * destination moves with the link.
   */
  app_hold?: 1 | null;
  /**
   * With `app_hold: null`: the destination that the person's request read. The hold is cleared
   * only on a row that still has it when the batch runs (Phase 6 review, R3). So a destination
   * that an app wrote after the read keeps its hold.
   */
  hold_seen?: string;
  /**
   * The Safe Browsing result of a change of the destination or of the targeting (Q115). Set
   * whenever one of them changes: without a key it clears the result (NULL), so a result never
   * describes a destination that it was not made for.
   */
  safety?: SafetyWrite;
}

/**
 * The Safe Browsing values that a change of the destination or of the targeting writes. The
 * check covered `destination` and `targeting` as this request writes them:
 *
 * - The link gets `status` while its destination is `destination` when the statement runs,
 *   else `other` (another request changed the destination in between, and this check did not
 *   cover it).
 * - A destination change moves the destination of every link of the group (Q77). A link of the
 *   group whose targeting is `targeting` gets `status`: the check covered all its destinations.
 *   Any other gets `other`, so the checks run checks it first.
 *
 * `other` is `pending` with a key and NULL without one. `checkedAt` is the time of the check,
 * or of `pending`, or NULL without a key. `safety_threat` becomes NULL: a flagged destination
 * is never written.
 *
 * `keepFlags` (Phase 4 review, S3): the check failed. A failed check must never end a flag, or
 * an editor could retry until Google does not answer and the flagged destination redirects
 * for 24 hours. So the batch starts with a gate that fails it, and nothing is written, when a
 * link that the change would give a new result is flagged when the batch runs
 * (`flaggedGateStatement()`). The caller answers `503`.
 */
export interface SafetyWrite {
  status: "ok" | "pending" | null;
  other: "pending" | null;
  checkedAt: number | null;
  destination: string;
  targeting: string | null;
  keepFlags?: boolean;
}

const CHANGE_COLUMNS = [
  "destination",
  "title",
  "status_code",
  "query_mode",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_extra",
  "note",
  "expires_at",
  "max_clicks",
  "password_hash",
  "preview",
  "path_passthrough",
  "targeting",
  "app_hold",
] as const;

/**
 * Columns that change with another column, inside the UPDATE (the values on the right of `=`
 * are those of the row before the change):
 *
 * - A limit on a link that had none starts its count at 0 (Q101). A change of the limit, for
 *   example from 100 to 200, keeps the count.
 * - A new password, and a removed password, clear the lock and the reservations (Q103).
 */
const WITH_COLUMN: Partial<Record<(typeof CHANGE_COLUMNS)[number], string>> = {
  max_clicks: "counted_clicks = CASE WHEN max_clicks IS NULL THEN 0 ELSE counted_clicks END",
  password_hash: `password_fails = 0, password_locked_until = NULL, password_pending = 0,
    password_pending_at = NULL, password_day = NULL, password_day_tries = 0`,
};

/** The columns of a health result, cleared: never checked, first in the next checks run. */
const CLEAR_HEALTH = `health_status = NULL, health_code = NULL, health_hops = NULL,
  health_reason = NULL, health_fails = 0, health_checked_at = NULL`;

/**
 * The IDs of the link `?2` of the domain `?1` and of every link of its group, deleted ones
 * too. No ID when the link is deleted or gone.
 *
 * The statements that use it name their rows by ID (`id IN (...)`, with `+domain_id`), so
 * SQLite finds each row by its primary key. With `domain_id = ?1 AND (id = ?2 OR group_id =
 * (...))` it walked the index on `domain_id` and read every link of the domain (measured:
 * 5,007 rows for one link on a domain with 5,000 links, now 4). `CROSS JOIN` keeps the link
 * as the outer table, and the group is read from the index `links_group_channel`.
 */
const GROUP_OF_LINK = `
  SELECT g.id FROM links g WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
  UNION
  SELECT l.id FROM links g CROSS JOIN links l
  WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
    AND l.domain_id = ?1 AND l.group_id = g.group_id`;

/**
 * The gate of a change whose Safe Browsing check failed (`SafetyWrite.keepFlags`, review S3): it
 * writes nothing while no link that the change gives a new result is flagged. Else it tries to
 * write `clicks_stopped = 2`, which the CHECK of that column (or the key of the day's row)
 * refuses, so D1 rolls back the whole batch. The links are the link `?2`, and with `group` (a
 * destination change, which moves the group, Q77) every link of its group that is not deleted.
 */
export function flaggedGateStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
  day: number,
  group: boolean,
): D1PreparedStatement {
  const ids = group ? GROUP_OF_LINK : "SELECT ?2";
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?3, 2
     WHERE EXISTS (SELECT 1 FROM links
                   WHERE +domain_id = ?1 AND id IN (${ids})
                     AND deleted_at IS NULL AND safety_status = 'flagged')`,
    domainId,
    linkId,
    day,
  );
}

/** True when a link that a change with a failed check would give a new result is flagged. */
export async function changeHitsFlag(
  db: D1Database,
  domainId: number,
  linkId: number,
  group: boolean,
): Promise<boolean> {
  const ids = group ? GROUP_OF_LINK : "SELECT ?2";
  const row = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM links
     WHERE +domain_id = ?1 AND id IN (${ids}) AND deleted_at IS NULL AND safety_status = 'flagged'`,
    domainId,
    linkId,
  );
  return (row?.n ?? 0) > 0;
}

/**
 * Updates a link, its tags (when `tags` is given), and the destination history (when the
 * destination changes), in one batch. Every statement checks that the link is not deleted,
 * so nothing is written for a link that was deleted after it was read. Only the ID of the
 * link that was read is used: no statement binds another value of that row.
 *
 * A destination change runs the same statements for every link, in a group or not
 * (docs/plan-phase-3.md, "Groups", Q77). The group of the link is read inside each
 * statement, by sub-select from the link row, so a group that another request made after
 * the read is seen:
 *
 * 1. One history row for the link and for each other link of its group that is not
 *    deleted and whose destination changes, with the destination before the change.
 * 2. The new destination on the link and on every link of its group, deleted ones too, so
 *    every link of a group always has the group's destination (Q72).
 * 3. The new destination on the group row. No row for a link without a group.
 * 4. The other fields on the one link.
 *
 * The `links.updated` outbox statement (Q84) runs first, so it reads the link before the
 * change: one event for every link of the group when the destination moves (`event.others`
 * names the other fields that change). Returns the link after the change, or null, and the
 * number of outbox rows.
 */
export async function updateLinkWithEvent(
  db: D1Database,
  domainId: number,
  link: Pick<LinkRow, "id">,
  changes: LinkChanges,
  tags: string[] | undefined,
  changedBy: number | null,
  source: LinkSource,
  now: number,
  event: { id: number; others: EventField[] } | null,
  audit: PasswordAudit | null = null,
): Promise<{ link: LinkRow | null; outbox: number }> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const col of CHANGE_COLUMNS) {
    if (col === "destination") continue;
    if (col === "app_hold" && changes.app_hold === null) {
      // A clear: only while the row has the destination that the person saw. After a
      // destination change of this batch, the group statement before this one decided.
      sets.push("app_hold = CASE WHEN destination = ? THEN NULL ELSE app_hold END");
      params.push(changes.hold_seen ?? null);
      continue;
    }
    if (changes[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(changes[col] ?? null);
      const also = WITH_COLUMN[col];
      if (also) sets.push(also);
    }
  }
  if (changes.safety) {
    // The result of the check, while the link has the destination that was checked.
    sets.push(
      "safety_status = CASE WHEN destination = ? THEN ? ELSE ? END",
      "safety_checked_at = ?",
      "safety_threat = NULL",
    );
    params.push(
      changes.safety.destination,
      changes.safety.status,
      changes.safety.other,
      changes.safety.checkedAt,
    );
  }
  sets.push("updated_at = ?");
  params.push(now);
  const statements: D1PreparedStatement[] = [];
  if (changes.safety?.keepFlags) {
    const group = changes.destination !== undefined;
    statements.push(flaggedGateStatement(db, domainId, link.id, dayOf(now), group));
  }
  const eventIndex = statements.length;
  if (event) {
    statements.push(
      linksUpdatedStatement(
        db,
        domainId,
        event.id,
        link.id,
        changes.destination ?? null,
        event.others,
        now,
      ),
    );
  }
  if (changes.destination !== undefined) {
    // Runs before the UPDATE and records the destination that each row has now, so two
    // changes at the same time do not both record the same old destination.
    statements.push(
      stmt(
        db,
        `INSERT INTO destination_history (domain_id, link_id, destination, changed_by, source, changed_at)
         SELECT domain_id, id, destination, ?4, ?5, ?6 FROM links
         WHERE +domain_id = ?1 AND deleted_at IS NULL AND destination <> ?3
           AND id IN (${GROUP_OF_LINK})`,
        domainId,
        link.id,
        changes.destination,
        changedBy,
        source,
        now,
      ),
      // A new destination has no health result yet (docs/plan-phase-4.md, "Link health"): the
      // columns are cleared and the link is first in the next checks run. A check of the old
      // destination that is still running finds another destination and writes nothing.
      // Safe Browsing (Q115): the result of this check for the links whose destinations it
      // covered, and `pending` (or NULL without a key) for the others (`SafetyWrite`).
      stmt(
        db,
        `UPDATE links SET destination = ?3, updated_at = ?4, ${CLEAR_HEALTH},
           safety_status = CASE WHEN targeting IS ?5 THEN ?6 ELSE ?7 END,
           safety_checked_at = ?8, safety_threat = NULL,
           app_hold = CASE ?9 WHEN 'hold' THEN 1
                               WHEN 'clear' THEN CASE WHEN destination = ?10 THEN NULL ELSE app_hold END
                               ELSE app_hold END
         WHERE +domain_id = ?1 AND destination <> ?3
           AND id IN (${GROUP_OF_LINK})`,
        domainId,
        link.id,
        changes.destination,
        now,
        changes.safety?.targeting ?? null,
        changes.safety?.status ?? null,
        changes.safety?.other ?? null,
        changes.safety?.checkedAt ?? null,
        changes.app_hold === 1 ? "hold" : changes.app_hold === null ? "clear" : "keep",
        // The destination that the person saw (the values on the right of `=` are those of
        // the row before this statement).
        changes.hold_seen ?? null,
      ),
      stmt(
        db,
        `UPDATE destination_groups SET destination = ?3, updated_at = ?4
         WHERE domain_id = ?1 AND destination <> ?3
           AND id = (SELECT g.group_id FROM links g
                     WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL)`,
        domainId,
        link.id,
        changes.destination,
        now,
      ),
    );
  }
  // The audit row of a password change, before the change, only while the link exists.
  if (audit) statements.push(passwordAuditStatement(db, domainId, link.id, audit, now));
  const updateIndex = statements.length;
  statements.push(
    stmt(
      db,
      `UPDATE links SET ${sets.join(", ")}
       WHERE domain_id = ? AND id = ? AND deleted_at IS NULL RETURNING *`,
      ...params,
      domainId,
      link.id,
    ),
  );
  if (tags !== undefined) {
    // `+domain_id` keeps SQLite on the primary key (`link_id`, `tag`). With the index on
    // (`domain_id`, `tag`) the delete read every tag of the domain (`tagsForLinks()`).
    statements.push(
      stmt(
        db,
        `DELETE FROM link_tags WHERE +domain_id = ? AND link_id = ?
           AND EXISTS (SELECT 1 FROM links WHERE domain_id = ? AND id = ? AND deleted_at IS NULL)`,
        domainId,
        link.id,
        domainId,
        link.id,
      ),
    );
    for (const tag of tags) {
      statements.push(
        stmt(
          db,
          `INSERT INTO link_tags (domain_id, link_id, tag)
           SELECT domain_id, id, ? FROM links
           WHERE domain_id = ? AND id = ? AND deleted_at IS NULL`,
          tag,
          domainId,
          link.id,
        ),
      );
    }
  }
  const results = await db.batch<LinkRow>(statements);
  return {
    link: results[updateIndex]?.results[0] ?? null,
    outbox: event ? (results[eventIndex]?.meta.changes ?? 0) : 0,
  };
}

/** `updateLinkWithEvent()` without an event. Returns the link after the change, or null. */
export async function updateLink(
  db: D1Database,
  domainId: number,
  link: Pick<LinkRow, "id">,
  changes: LinkChanges,
  tags: string[] | undefined,
  changedBy: number | null,
  source: LinkSource,
  now: number,
): Promise<LinkRow | null> {
  const result = await updateLinkWithEvent(
    db,
    domainId,
    link,
    changes,
    tags,
    changedBy,
    source,
    now,
    null,
  );
  return result.link;
}

/** A link that a delete changed. */
export type DeletedLink = Pick<LinkRow, "id" | "slug" | "channel">;

/**
 * Soft delete (Q98). Deleting a main link also deletes its channel links, in one batch:
 *
 * 1. The channel links of the link's group, only when the link is a main link that is not
 *    deleted. The sub-select reads the main link, which this statement never changes, so
 *    the answer does not depend on the order in which SQLite visits the rows.
 * 2. The link itself.
 *
 * The `links.deleted` outbox statement (Q84) runs first, so it reads the links before the
 * delete: one event that names every link that this batch deletes.
 *
 * Deleting a channel link deletes only that link. Returns the deleted links, the link
 * first (an empty list when there is no such link on the domain), and the number of outbox
 * rows.
 */
export async function softDeleteLink(
  db: D1Database,
  domainId: number,
  id: number,
  now: number,
  eventId: number,
): Promise<{ links: DeletedLink[]; outbox: number }> {
  const [outbox, channels, link] = await db.batch<DeletedLink>([
    linksDeletedStatement(db, domainId, eventId, id, now),
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE domain_id = ?1 AND deleted_at IS NULL AND channel IS NOT NULL
         AND group_id = (SELECT g.group_id FROM links g
                         WHERE g.domain_id = ?1 AND g.id = ?2 AND g.channel IS NULL
                           AND g.deleted_at IS NULL)
       RETURNING id, slug, channel`,
      domainId,
      id,
      now,
    ),
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE domain_id = ?1 AND id = ?2 AND deleted_at IS NULL
       RETURNING id, slug, channel`,
      domainId,
      id,
      now,
    ),
  ]);
  const self = link?.results ?? [];
  if (self.length === 0) return { links: [], outbox: 0 };
  const others = [...(channels?.results ?? [])].sort((x, y) =>
    (x.channel ?? "").localeCompare(y.channel ?? ""),
  );
  return { links: [...self, ...others], outbox: outbox?.meta.changes ?? 0 };
}

/** A link that a bulk delete may delete: its main link's live channel links are counted. */
export interface BulkDeleteRow {
  id: number;
  slug: string;
  channel: string | null;
  group_id: number | null;
  /** For a main link with a group: its channel links that are not deleted. Else 0. */
  channel_links: number;
}

/**
 * The bulk delete of the admin, read (one statement): the links among `ids` that exist on the
 * domain and are not deleted, with the number of live channel links of each main link. The
 * IDs go in as one JSON list (D1 allows 100 bound parameters). Each ID is a search of the
 * primary key: `+domain_id` keeps SQLite off the domain index, and the domain is still checked.
 */
export function bulkDeleteRows(
  db: D1Database,
  domainId: number,
  ids: number[],
): Promise<BulkDeleteRow[]> {
  return all<BulkDeleteRow>(
    db,
    `SELECT l.id, l.slug, l.channel, l.group_id,
       CASE WHEN l.channel IS NULL AND l.group_id IS NOT NULL
         THEN (SELECT COUNT(*) FROM links x
               WHERE x.domain_id = ?1 AND x.group_id = l.group_id AND x.channel IS NOT NULL
                 AND x.deleted_at IS NULL)
         ELSE 0 END AS channel_links
     FROM json_each(?2) j CROSS JOIN links l
     WHERE l.id = j.value AND +l.domain_id = ?1 AND l.deleted_at IS NULL`,
    domainId,
    JSON.stringify(ids),
  );
}

/**
 * The links of a bulk delete, as SQL conditions on `links` with the domain `?1` and the JSON
 * list of IDs `?2`. The deletes (`softDeleteLinksStatements()`) and their count gate
 * (`bulkDeleteCountGate()`) use the same text, so the count is always the count of the deletes.
 * Each statement writes the domain condition of `links` itself, in front of the text (the test
 * of the domain scope reads each statement).
 *
 * - `CHANNELS_OF_MAINS`, after `domain_id = ?1`: the live channel links of the group of each
 *   live main link among the IDs, as one delete deletes them. The group is read from the
 *   index `links_group_channel`.
 * - `LINKS_OF_IDS`, after `+domain_id = ?1`: the live links among the IDs. The `+` makes SQLite
 *   search the primary key for each ID. Without it, SQLite walked the index of the domain,
 *   every link of it, for each bulk delete.
 */
const CHANNELS_OF_MAINS = `deleted_at IS NULL AND channel IS NOT NULL
  AND group_id IN (SELECT g.group_id FROM json_each(?2) j CROSS JOIN links g
                   WHERE g.id = j.value AND +g.domain_id = ?1 AND g.channel IS NULL
                     AND g.group_id IS NOT NULL AND g.deleted_at IS NULL)`;
const LINKS_OF_IDS = "id IN (SELECT value FROM json_each(?2)) AND deleted_at IS NULL";

/**
 * The bulk delete of the admin, write: the statements of `softDeleteLink()` for many links,
 * for the caller's batch. First the live channel links of each live main link among `ids`
 * (as one delete deletes them), then the links of `ids`. A channel link that is in `ids` and
 * whose main link is too is deleted by the first statement only. Both return `id`, `slug`,
 * and `channel` of each link that they delete.
 */
export function softDeleteLinksStatements(
  db: D1Database,
  domainId: number,
  ids: number[],
  now: number,
): D1PreparedStatement[] {
  const list = JSON.stringify(ids);
  return [
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE domain_id = ?1 AND ${CHANNELS_OF_MAINS}
       RETURNING id, slug, channel`,
      domainId,
      list,
      now,
    ),
    stmt(
      db,
      `UPDATE links SET deleted_at = ?3, updated_at = ?3
       WHERE +domain_id = ?1 AND ${LINKS_OF_IDS}
       RETURNING id, slug, channel`,
      domainId,
      list,
      now,
    ),
  ];
}

/**
 * The constraint that the count gate of a bulk delete fails at: it tries to write `NULL` to
 * `write_usage.clicks_stopped`, which is `NOT NULL`. The budget gate writes `2` and fails at the
 * CHECK of the column (`isBudgetGateError()`), so the two failures are never the same error. No
 * other statement writes `NULL` to that column.
 */
const COUNT_GATE_FAILED = /NOT NULL constraint failed: write_usage\.clicks_stopped/i;

/** True when a D1 error is the count gate of a bulk delete: nothing of the batch was written. */
export function isBulkDeleteCountError(error: unknown): boolean {
  return error instanceof Error && COUNT_GATE_FAILED.test(error.message);
}

/**
 * The count gate of a bulk delete: the first statement of its batch, before the budget gate.
 * It writes nothing while the deletes of the batch (`softDeleteLinksStatements()` with the same
 * `ids`) delete exactly `expected` links: the number that the person typed, and that the batch
 * counts in the audit row and in the write budget. Else it fails the batch, and nothing is
 * written (`isBulkDeleteCountError()`). The links are counted when the batch runs, so a channel
 * link that was added after the read, or a link that was deleted after it, fails the batch
 * (spec section 12, "Delete": `409 confirm_mismatch`). `UNION` counts a link one time, also a
 * channel link that is in `ids` together with its main link (the caller passes only the roots,
 * so this is a guard).
 */
export function bulkDeleteCountGate(
  db: D1Database,
  domainId: number,
  ids: number[],
  day: number,
  expected: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped)
     SELECT ?3, NULL
     WHERE (SELECT COUNT(*) FROM (
              SELECT id FROM links WHERE domain_id = ?1 AND ${CHANNELS_OF_MAINS}
              UNION
              SELECT id FROM links WHERE +domain_id = ?1 AND ${LINKS_OF_IDS})) <> ?4`,
    domainId,
    JSON.stringify(ids),
    day,
    expected,
  );
}

/** A link of a bulk tag change, with its tags. */
export interface BulkTagRow {
  id: number;
  slug: string;
  tags: string[];
}

/**
 * The bulk tag change of the admin, read (one statement): the links among `ids` that exist on
 * the domain and are not deleted, with their tags. Each ID is a search of the primary key of
 * `links` (`+l.domain_id`), and the tags of each link a search of the primary key of
 * `link_tags` (`link_id`, `tag`).
 */
export async function bulkTagRows(
  db: D1Database,
  domainId: number,
  ids: number[],
): Promise<BulkTagRow[]> {
  const rows = await all<{ id: number; slug: string; tags: string }>(
    db,
    `SELECT l.id, l.slug,
       (SELECT json_group_array(t.tag) FROM link_tags t
        WHERE t.link_id = l.id AND +t.domain_id = ?1) AS tags
     FROM json_each(?2) j CROSS JOIN links l
     WHERE l.id = j.value AND +l.domain_id = ?1 AND l.deleted_at IS NULL`,
    domainId,
    JSON.stringify(ids),
  );
  return rows.map((r) => ({ id: r.id, slug: r.slug, tags: JSON.parse(r.tags) as string[] }));
}

/**
 * The bulk tag change of the admin, write: the statements for the caller's batch, each for
 * the links of its list that are still live on the domain. First the removed tags of
 * `removeIds` (the links that had one at the read), then the added tags that a link of
 * `addIds` does not have, only while the link then has at most 20 tags (a tag that another
 * request added after the read counts too), then `updated_at` of `changed`. No statement
 * touches `app_hold` or another column of the link.
 */
export function bulkTagStatements(
  db: D1Database,
  domainId: number,
  ids: { changed: number[]; addIds: number[]; removeIds: number[] },
  tags: { add: string[]; remove: string[] },
  now: number,
): D1PreparedStatement[] {
  // The live links of the request, each by the primary key of `links`.
  const liveLinks = `SELECT l.id FROM json_each(?2) j CROSS JOIN links l
                     WHERE l.id = j.value AND +l.domain_id = ?1 AND l.deleted_at IS NULL`;
  const out: D1PreparedStatement[] = [];
  if (tags.remove.length > 0 && ids.removeIds.length > 0) {
    out.push(
      stmt(
        db,
        // `+domain_id` keeps SQLite on the primary key (`link_id`, `tag`).
        `DELETE FROM link_tags
         WHERE link_id IN (${liveLinks}) AND +domain_id = ?1
           AND tag IN (SELECT value FROM json_each(?3))`,
        domainId,
        JSON.stringify(ids.removeIds),
        JSON.stringify(tags.remove),
      ),
    );
  }
  if (tags.add.length > 0 && ids.addIds.length > 0) {
    out.push(
      stmt(
        db,
        // SQLite reads the whole SELECT before it inserts (it reads `link_tags`), so the count
        // of each link is the count before this statement.
        `INSERT INTO link_tags (domain_id, link_id, tag)
         SELECT ?1, l.id, u.value
         FROM json_each(?2) j CROSS JOIN links l CROSS JOIN json_each(?3) u
         WHERE l.id = j.value AND +l.domain_id = ?1 AND l.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM link_tags z
                           WHERE z.link_id = l.id AND z.tag = u.value AND +z.domain_id = ?1)
           AND (SELECT COUNT(*) FROM link_tags x WHERE x.link_id = l.id AND +x.domain_id = ?1)
               + (SELECT COUNT(*) FROM json_each(?3) v
                  WHERE NOT EXISTS (SELECT 1 FROM link_tags y
                                    WHERE y.link_id = l.id AND y.tag = v.value
                                      AND +y.domain_id = ?1)) <= ${TAGS_MAX}`,
        domainId,
        JSON.stringify(ids.addIds),
        JSON.stringify(tags.add),
      ),
    );
  }
  out.push(
    stmt(
      db,
      `UPDATE links SET updated_at = ?3
       WHERE id IN (SELECT value FROM json_each(?2)) AND +domain_id = ?1 AND deleted_at IS NULL`,
      domainId,
      JSON.stringify(ids.changed),
      now,
    ),
  );
  return out;
}

/**
 * The counter of a limited link (Phase 4, Q100, Q101): adds 1 to `counted_clicks`. It runs in
 * the batch of the click write (src/clicks/record.ts), in `ctx.waitUntil()`, never before the
 * redirect, and only for a click that is not a bot click. It writes only while the link has a
 * limit that is not reached and is not deleted, and while today's clicks are not stopped: the
 * stop test of the click insert, with the same numbers (`clicksGoOnSql()`). So it never writes
 * on a day when clicks are stopped, and on such a day the link does not redirect (Q127). Its
 * row is paid for by the weight of the click (`clickWeight()` in src/budget.ts, Q110).
 * Measured on the local D1: 1 row written, and 0 when clicks are stopped or the link has no
 * limit. `updated_at` does not change: a click is not a change of the link.
 */
export function countClickStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
  day: number,
  limits: ClickLimits,
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE links SET counted_clicks = counted_clicks + 1
     WHERE domain_id = ?1 AND id = ?2 AND max_clicks IS NOT NULL
       AND counted_clicks < max_clicks AND deleted_at IS NULL
       AND ${clicksGoOnSql({ day: 3, maxClicks: 4, budget: 5, reserve: 6, off: 7 })}`,
    domainId,
    linkId,
    day,
    limits.maxClicks,
    limits.budget,
    limits.reserve,
    limits.off ? 1 : 0,
  );
}

/*
 * The lock of a link password (docs/plan-phase-4.md, "Link password", Q103, and the Phase 4
 * review: S1, S2, D2). No value of a visitor is read or stored: only counters and times.
 *
 * - **One lock row for every link with the same password** (review S2). The links of a group
 *   (a main link and its channel links) share one hash, because the request that made them
 *   hashed the password one time. With a lock on each link, a group of 20 links gave 20 times
 *   the guesses. So the counters of a link live on its lock row (`lockRowSql()`): the oldest
 *   link that is not deleted among the link and the links of its group with the same hash. For
 *   a link without a group, and for a link of a group with its own password, that is the link
 *   itself. For a group, it is the main link, which the request made first. The redirect reads
 *   none of this: only a `POST` of the form does.
 * - `password_pending` counts the checks that started in the 60 seconds after
 *   `password_pending_at`. A reservation older than that does not count, so a check that
 *   Cloudflare ends after its reservation (the CPU limit) is never a wrong password, and it
 *   frees its place after 60 seconds at most. A correct password gives its place back at once
 *   (review D2): so many visitors with the password can come in one minute.
 * - `password_fails` counts the finished wrong checks in a row. The fifth sets
 *   `password_locked_until` to 15 minutes later. A lock that has ended starts the count again
 *   at 0, at the next reservation.
 * - `password_day_tries` counts the checks of the UTC day `password_day` that did not end with
 *   the right password: wrong ones, and ones that Cloudflare ended (review S1). At
 *   `PASSWORD_DAY_MAX`, no check starts until 00:00 UTC. A correct password gives its place back.
 * - A check may start while the lock row is not locked, the wrong checks plus the reservations
 *   of the window are fewer than 5, and the checks of the day are fewer than 100. So at most 5
 *   checks of one password start in a window, fewer after wrong passwords, and at most 100
 *   that are not correct in a day.
 * - The rows of a check: the reservation and its usage row, and one row for the result (a wrong
 *   check, or the place that a correct password gives back). The 3 rows of `ATTEMPT_ROWS` in
 *   src/auth/link-password.ts, also for a group: only the lock row is written.
 */

/** The reservations and finished wrong checks that may add up before a check is refused. */
export const PASSWORD_MAX_TRIES = 5;
/** How long a reservation counts. */
export const PASSWORD_WINDOW_MS = 60_000;
/** How long the form of a link stays locked after the fifth wrong password in a row. */
export const PASSWORD_LOCK_MS = 15 * 60_000;
/**
 * The checks of one password in a UTC day that may end without the right password (review
 * S1): a wrong password, or a check that Cloudflare ended. Then the form refuses checks until
 * 00:00 UTC. A killed check never becomes a wrong one, so without this cap one link could start
 * 7,200 checks a day.
 */
export const PASSWORD_DAY_MAX = LINK_PASSWORD_DAY_MAX;

/**
 * SQL: the ID of the lock row of link `?1`.`?2` (see above), or NULL when the link is deleted,
 * gone, or has no password. With `hash` (a parameter name such as `?3`), only while the link
 * still has that hash, so the result of a check of an old password never counts against a new
 * one. The group is read from the index `links_group_channel`: never every link of the domain.
 */
function lockRowSql(hash: string | null = null): string {
  const same = hash === null ? "" : ` AND g.password_hash = ${hash}`;
  return `(SELECT MIN(k.id) FROM (
      SELECT g.id FROM links g
      WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
        AND g.password_hash IS NOT NULL${same}
      UNION ALL
      SELECT l.id FROM links g CROSS JOIN links l
      WHERE g.domain_id = ?1 AND g.id = ?2 AND g.deleted_at IS NULL
        AND g.password_hash IS NOT NULL${same}
        AND l.domain_id = ?1 AND l.group_id = g.group_id
        AND l.deleted_at IS NULL AND l.password_hash = g.password_hash) k)`;
}

/**
 * SQL: the lock row may get a reservation. `?3` is the time, `?4` the start of the window (the
 * time minus `PASSWORD_WINDOW_MS`), `?5` is `PASSWORD_MAX_TRIES`, `?6` the UTC day, and `?7`
 * `PASSWORD_DAY_MAX`. The statements of a reservation have the same test, and nothing between
 * them changes the lock row, so all of them write or none does.
 */
const RESERVABLE = `(password_locked_until IS NULL OR password_locked_until <= ?3)
       AND (CASE WHEN password_locked_until IS NOT NULL THEN 0 ELSE password_fails END)
         + (CASE WHEN password_pending_at > ?4 THEN password_pending ELSE 0 END) < ?5
       AND (password_day IS NOT ?6 OR password_day_tries < ?7)`;

/** The row of a reservation: the wrong checks in a row before it, and the hash to check. */
export interface PasswordReservation {
  password_fails: number;
  password_hash: string;
}

/** The lock state of a lock row after a refused reservation, for `Retry-After`. */
export interface PasswordLockState {
  password_locked_until: number | null;
  password_pending_at: number | null;
  password_day: number | null;
  password_day_tries: number;
}

/**
 * The statements of a reservation, after the budget gate (`attemptBudgetGate()`) in the same
 * batch:
 *
 * 1. The usage row: adds `rows` to today's `api_rows` and `attempt_rows`, only when the lock
 *    row may get a reservation. So a refused reservation writes no row at all.
 * 2. The reservation on the lock row: adds 1 to `password_pending` (from 1 again in a new
 *    window) and to the checks of the day (from 1 again on a new day), clears a lock that has
 *    ended and its count, and returns `password_fails` and the hash. No row when the link is
 *    deleted, has no password, or its lock row is locked or has no place left.
 * 3. The lock state of the lock row, for the `Retry-After` of a refused reservation.
 *
 * Measured on the local D1: 2 rows written for a reservation and its usage row, and 0 for a
 * refused one, also for a link of a group of 5.
 */
export function passwordReservationStatements(
  db: D1Database,
  domainId: number,
  linkId: number,
  day: number,
  now: number,
  rows: number,
): D1PreparedStatement[] {
  const params = [
    domainId,
    linkId,
    now,
    now - PASSWORD_WINDOW_MS,
    PASSWORD_MAX_TRIES,
    day,
    PASSWORD_DAY_MAX,
  ] as const;
  const lockRow = lockRowSql();
  return [
    stmt(
      db,
      `INSERT INTO write_usage (day, api_rows, attempt_rows)
       SELECT ?6, ?8, ?8
       WHERE EXISTS (SELECT 1 FROM links WHERE domain_id = ?1 AND id = ${lockRow} AND ${RESERVABLE})
       ON CONFLICT (day) DO UPDATE SET api_rows = api_rows + excluded.api_rows,
         attempt_rows = attempt_rows + excluded.attempt_rows`,
      ...params,
      rows,
    ),
    stmt(
      db,
      `UPDATE links SET
         password_fails = CASE WHEN password_locked_until IS NOT NULL THEN 0 ELSE password_fails END,
         password_locked_until = NULL,
         password_pending = CASE WHEN password_pending_at > ?4 THEN password_pending + 1 ELSE 1 END,
         password_pending_at = CASE WHEN password_pending_at > ?4 THEN password_pending_at ELSE ?3 END,
         password_day_tries = CASE WHEN password_day = ?6 THEN password_day_tries + 1 ELSE 1 END,
         password_day = ?6
       WHERE domain_id = ?1 AND id = ${lockRow} AND ${RESERVABLE}
       RETURNING password_fails, password_hash`,
      ...params,
    ),
    stmt(
      db,
      `SELECT password_locked_until, password_pending_at, password_day, password_day_tries
       FROM links WHERE domain_id = ?1 AND id = ${lockRow}`,
      domainId,
      linkId,
    ),
  ];
}

/**
 * A finished wrong check: adds 1 to `password_fails` of the lock row. The fifth in a row locks
 * the form until `lockUntil`. Only while the link still has the hash that was checked. The
 * check keeps its place in the window and in the day. 1 row written.
 */
export function passwordWrongStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
  hash: string,
  lockUntil: number,
): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE links SET
       password_fails = password_fails + 1,
       password_locked_until = CASE WHEN password_fails + 1 >= ?4 THEN ?5
                                    ELSE password_locked_until END
     WHERE domain_id = ?1 AND id = ${lockRowSql("?3")}`,
    domainId,
    linkId,
    hash,
    PASSWORD_MAX_TRIES,
    lockUntil,
  );
}

/**
 * A correct check (review D2), one statement on the lock row: `password_fails` goes back to 0,
 * and the check gives its place back: 1 less in `password_pending`, while the window of the
 * reservation is the window of the row (it started at or before `now`, in the last 60 seconds),
 * and 1 less in the checks of the day `day`. Never below 0. A lock that a check in parallel set
 * stays until its end. Only while the link still has the hash that was checked. 1 row written,
 * or none when nothing changes.
 */
export function passwordCorrectStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
  hash: string,
  now: number,
  day: number,
): D1PreparedStatement {
  const inWindow = "password_pending_at > ?4 AND password_pending_at <= ?5";
  return stmt(
    db,
    `UPDATE links SET
       password_fails = 0,
       password_pending = CASE WHEN ${inWindow} AND password_pending > 0
                               THEN password_pending - 1 ELSE password_pending END,
       password_day_tries = CASE WHEN password_day = ?6 AND password_day_tries > 0
                                 THEN password_day_tries - 1 ELSE password_day_tries END
     WHERE domain_id = ?1 AND id = ${lockRowSql("?3")}
       AND (password_fails > 0
         OR (${inWindow} AND password_pending > 0)
         OR (password_day = ?6 AND password_day_tries > 0))`,
    domainId,
    linkId,
    hash,
    now - PASSWORD_WINDOW_MS,
    now,
    day,
  );
}

/** The counters of a lock row, for the admin (`passwordLockView()` in src/links/service.ts). */
export type PasswordLockRow = Pick<
  LinkRow,
  | "password_hash"
  | "password_fails"
  | "password_locked_until"
  | "password_day"
  | "password_day_tries"
>;

/**
 * The counters of the lock row of a link with a password, for the admin: a channel link shows
 * the lock of its group. Null when the link is deleted, gone, or has no password.
 */
export function passwordLockOf(
  db: D1Database,
  domainId: number,
  linkId: number,
): Promise<PasswordLockRow | null> {
  return passwordLockStatement(db, domainId, linkId).first<PasswordLockRow>();
}

/**
 * The read of `passwordLockOf()` as a statement, for a batch with the read of the link. It
 * needs only the ID of the link: for a link without a password it finds no lock row.
 */
export function passwordLockStatement(
  db: D1Database,
  domainId: number,
  linkId: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT password_hash, password_fails, password_locked_until, password_day,
       password_day_tries
     FROM links WHERE domain_id = ?1 AND id = ${lockRowSql()}`,
    domainId,
    linkId,
  );
}

/**
 * "Unlock now" (an editor): clears the lock, the count of wrong checks, the reservations, and
 * the checks of the day, on the link and on its lock row (so on every link of a group with the
 * same password). The `link_lock_cleared` audit row is written first, in the same batch, and
 * only while the link exists. Returns the link after the change, or null when it is deleted,
 * gone, or has no password.
 */
export async function clearPasswordLock(
  db: D1Database,
  domainId: number,
  linkId: number,
  audit: PasswordAudit,
  now: number,
): Promise<LinkRow | null> {
  const [, changed] = await db.batch<LinkRow>([
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?3, ?4, ?5, ?6, substr(?7 || '/' || l.slug, 1, 200)
       FROM links l
       WHERE l.domain_id = ?1 AND l.id = ?2 AND l.deleted_at IS NULL
         AND l.password_hash IS NOT NULL`,
      domainId,
      linkId,
      audit.userId,
      audit.type,
      now,
      audit.ua,
      audit.hostname,
    ),
    stmt(
      db,
      `UPDATE links SET password_fails = 0, password_locked_until = NULL,
         password_pending = 0, password_pending_at = NULL,
         password_day = NULL, password_day_tries = 0
       WHERE domain_id = ?1 AND id IN (?2, ${lockRowSql()})
         AND deleted_at IS NULL AND password_hash IS NOT NULL
       RETURNING *`,
      domainId,
      linkId,
    ),
  ]);
  return changed?.results.find((r) => r.id === linkId) ?? null;
}

/**
 * The tags of links, by link ID. The IDs are one JSON parameter, so a page of 100 links stays
 * under the 100 bound parameters that D1 allows for one statement. `+t.domain_id` keeps
 * SQLite on the primary key of `link_tags` (`link_id`, `tag`): with the index on
 * (`domain_id`, `tag`) it read every tag of the domain (measured: 10,000 rows for 50 links).
 */
export async function tagsForLinks(
  db: D1Database,
  domainId: number,
  linkIds: number[],
): Promise<Map<number, string[]>> {
  if (linkIds.length === 0) return new Map<number, string[]>();
  const result = await tagsForLinksStatement(db, domainId, linkIds).all<TagRow>();
  return tagsOfRows(result.results);
}

/** A row of a tags read: one tag of one link. */
export interface TagRow {
  link_id: number;
  tag: string;
}

/** The read of `tagsForLinks()` as a statement, for a batch. The rows are in tag order. */
export function tagsForLinksStatement(
  db: D1Database,
  domainId: number,
  linkIds: number[],
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT t.link_id, t.tag FROM json_each(?2) j
     CROSS JOIN link_tags t
     WHERE +t.domain_id = ?1 AND t.link_id = j.value
     ORDER BY t.tag`,
    domainId,
    JSON.stringify(linkIds),
  );
}

/** The tags of each link from the rows of a tags read, in the order of the rows. */
export function tagsOfRows(rows: readonly TagRow[]): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const r of rows) {
    const list = map.get(r.link_id) ?? [];
    list.push(r.tag);
    map.set(r.link_id, list);
  }
  return map;
}

/** The most links that one jump read of the command palette returns (Q89). */
export const JUMP_LIMIT = 8;

export type JumpLink = Pick<LinkRow, "id" | "slug" | "title" | "destination" | "channel">;

/**
 * The command palette (Q89): the links of a domain whose slug starts with `prefix`, in slug
 * order, at most `JUMP_LIMIT`. It is a range on the index `links_domain_slug`, so it reads
 * one row for each link that it returns (and each deleted link in the range), never the
 * whole domain. `prefix` has only slug characters (ASCII, `canStartSlug`), and `slug` has
 * the BINARY collation, so the range ends at the prefix with its last character one higher.
 */
export function jumpLinks(db: D1Database, domainId: number, prefix: string): Promise<JumpLink[]> {
  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return all<JumpLink>(
    db,
    `SELECT id, slug, title, destination, channel FROM links
     WHERE domain_id = ? AND slug >= ? AND slug < ? AND deleted_at IS NULL
     ORDER BY slug LIMIT ?`,
    domainId,
    prefix,
    end,
    JUMP_LIMIT,
  );
}

/**
 * Which links of groups a list shows: `all`, only main links and links without a group
 * (`fold`, the channel links are folded under their main link), or only channel links
 * (`only`).
 */
export type ChannelListMode = "all" | "fold" | "only";

export interface ListFilter {
  q?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  campaign?: string | undefined;
  /** The links of one group. */
  group?: number | undefined;
  /** The channel links of one channel key. */
  channel?: string | undefined;
  /** Default `all`. */
  channels?: ChannelListMode | undefined;
  /** Links that redirect, or that no longer redirect because of their expiry or limit. */
  state?: LinkState | undefined;
  /** Links with this health status, or never checked (`unchecked`). */
  health?: HealthFilter | undefined;
  /** Links with this Safe Browsing status: `flagged` or `pending`. */
  safety?: SafetyFilter | undefined;
  /** The time for `state`. Default `Date.now()`. */
  now?: number | undefined;
  /** Rows older than this position (created_at, id). For the order "newest". */
  before?: { createdAt: number; id: number } | undefined;
  /** Rows after this position (all-time clicks, id). For the order "clicks". */
  afterClicks?: { clicks: number; id: number } | undefined;
  limit: number;
}

/** The values of the `safety` filter (Safe Browsing, Q116). */
export const SAFETY_FILTERS = ["flagged", "pending"] as const;
export type SafetyFilter = (typeof SAFETY_FILTERS)[number];

/**
 * The `state` filter (Phase 4): `active` links redirect, `expired` links are past their
 * expiry, and `limit_reached` links have used their click limit. A deleted link is in no
 * state: lists never show it.
 */
export const LINK_STATES = ["active", "expired", "limit_reached"] as const;
export type LinkState = (typeof LINK_STATES)[number];

/** Escapes LIKE wildcards. Used with ESCAPE '\'. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The conditions of a filter (search, source, campaign, tag, group, channel) on `links`,
 * without the position.
 */
function filterWhere(f: ListFilter): { where: string[]; params: Param[] } {
  const where: string[] = [];
  const params: Param[] = [];
  if (f.q) {
    const p = likePattern(f.q);
    where.push(
      `(slug LIKE ? ESCAPE '\\' OR destination LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
        OR utm_campaign LIKE ? ESCAPE '\\' OR utm_source LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    );
    params.push(p, p, p, p, p, p);
  }
  if (f.source) {
    where.push("source = ?");
    params.push(f.source);
  }
  if (f.campaign) {
    where.push("utm_campaign = ?");
    params.push(f.campaign);
  }
  if (f.group !== undefined) {
    where.push("group_id = ?");
    params.push(f.group);
  }
  // `channel > ''` names the channel links as the partial index `links_channel` does
  // (migrations/0011), so SQLite can read them from it. A channel key is never empty.
  if (f.channel) {
    where.push("channel = ? AND channel > ''");
    params.push(f.channel);
  }
  if (f.channels === "fold") where.push("channel IS NULL");
  if (f.channels === "only") where.push("channel > ''");
  if (f.tag) {
    // One search of the primary key of `link_tags` (`link_id`, `tag`) for each link that the
    // list reaches. `id IN (SELECT link_id … WHERE tag = ?)` with the domain of the outer
    // link is a correlated list: SQLite builds it again for each link, from the index on
    // (`domain_id`, `tag`), so it read every row of the tag once for each link: 6.4 million
    // rows for one page on a domain with 5,000 links and 2,500 links with the tag. The `+`
    // keeps SQLite off that index.
    where.push(
      `EXISTS (SELECT 1 FROM link_tags lt
               WHERE lt.link_id = links.id AND lt.tag = ? AND +lt.domain_id = links.domain_id)`,
    );
    params.push(f.tag);
  }
  const now = f.now ?? Date.now();
  if (f.state === "active") {
    where.push(
      "(expires_at IS NULL OR expires_at > ?) AND (max_clicks IS NULL OR counted_clicks < max_clicks)",
    );
    params.push(now);
  } else if (f.state === "expired") {
    where.push("expires_at <= ?");
    params.push(now);
  } else if (f.state === "limit_reached") {
    where.push("counted_clicks >= max_clicks");
  }
  // `broken` is written as text, not bound, so that SQLite can read the partial index
  // `links_health_broken` (migrations/0012): only the broken links of the domain.
  if (f.health === "broken") where.push("health_status = 'broken'");
  else if (f.health === "unchecked") where.push("health_status IS NULL");
  else if (f.health) {
    where.push("health_status = ?");
    params.push(f.health);
  }
  // As text too: `flagged` reads the partial index `links_safety_flagged` (migrations/0012).
  if (f.safety === "flagged") where.push("safety_status = 'flagged'");
  else if (f.safety === "pending") where.push("safety_status = 'pending'");
  return { where, params };
}

/**
 * Links of one domain, newest first. Returns `limit + 1` rows so the caller can tell if more
 * exist.
 *
 * With a group filter the order is written `+created_at DESC, +id DESC`: SQLite then reads
 * the few links of the group from the index `links_group_channel` and sorts them. Without
 * the `+` it walked `links_domain_created` and read every link of the domain to find them
 * (measured: 5,003 rows for a group of 3 on a domain with 5,000 links, now 3).
 *
 * The channel filters use the partial index `links_channel` (migrations/0011), which has a
 * row for each channel link only (Phase 3 review, carried over to Phase 4):
 *
 * - `channel` (the links of one channel key): a range of the index, already in the order of
 *   the list. SQLite picks it by itself.
 * - `channels=only` (every channel link): the index is named (`INDEXED BY`), so SQLite reads
 *   the channel links of the domain and sorts them. On its own it walked
 *   `links_domain_created` and read every link of the domain to find a few channel links
 *   (measured: 5,006 rows for 4 channel links on a domain with 5,000 links).
 */
export function listLinks(db: D1Database, domainId: number, f: ListFilter): Promise<LinkRow[]> {
  const { where, params } = filterWhere(f);
  // The position is a row value, as in the order by clicks (`listLinksByClicks()`): SQLite
  // seeks to it in `links_domain_created` (or `links_channel`), so a page reads about its own
  // rows. Written as `created_at < ? OR (created_at = ? AND id < ?)`, SQLite walked the index
  // from the newest link on every page: page N read about N pages of rows, and paging through
  // 5,000 links read about 250,000 rows (Phase 6 review, C9; on `main` since Phase 1).
  if (f.before) {
    where.push("(created_at, id) < (?, ?)");
    params.push(f.before.createdAt, f.before.id);
  }
  const order = f.group === undefined ? "created_at DESC, id DESC" : "+created_at DESC, +id DESC";
  const onlyChannels = f.channels === "only" && f.group === undefined && !f.channel;
  // The broken links of a domain are few: SQLite reads them from the partial index and sorts
  // them. On its own it walked `links_domain_created` and read every link of the domain.
  const index =
    f.health === "broken"
      ? "INDEXED BY links_health_broken"
      : f.safety === "flagged"
        ? "INDEXED BY links_safety_flagged"
        : onlyChannels
          ? "INDEXED BY links_channel"
          : "";
  return all<LinkRow>(
    db,
    `SELECT * FROM links ${index} WHERE domain_id = ? AND deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY ${order} LIMIT ?`,
    domainId,
    ...params,
    f.limit + 1,
  );
}

/**
 * Inserts the `link_totals` row of links that have none, for links made at or after
 * `since`, at most `limit` links. Every link gets its row with the link (see
 * `insertLink`). Only a Worker from before `link_totals_sort` (migration 0004) makes a
 * link without one: during an update, the old Worker still runs between the migration and
 * the deploy. Such a link is missing from the order "Clicks, all time" until this runs.
 *
 * For each domain it walks `links_domain_created` from the newest link down to `since`.
 * A new row starts at the YOURLS offset of the link: a link with no row has no rolled-up
 * clicks, because the rollup makes the row. Each insert writes 2 rows (the row and its
 * index row).
 */
export function insertMissingLinkTotals(
  db: D1Database,
  since: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO link_totals (domain_id, link_id, sort_clicks)
     SELECT l.domain_id, l.id, l.imported_click_offset
     FROM domains d
     JOIN links l ON l.domain_id = d.id AND l.created_at >= ?1
     WHERE NOT EXISTS (SELECT 1 FROM link_totals t
                       WHERE t.domain_id = l.domain_id AND t.link_id = l.id)
     LIMIT ?2
     ON CONFLICT (domain_id, link_id) DO NOTHING`,
    since,
    limit,
  );
}

/**
 * `link_totals.sort_clicks` is the all-time clicks of a link for the order "Clicks, all
 * time" (Q52): the YOURLS offset and the live and imported clicks up to the last rollup.
 * Clicks of the days that are not rolled up yet (today) are not in the order.
 */
export type LinkRowWithClicks = LinkRow & { sort_clicks: number };

/**
 * Links of one domain, most all-time clicks first (Q52, changed by the owner: with an
 * index). Every link has a `link_totals` row, and the query walks the index
 * `link_totals_sort (domain_id, sort_clicks DESC, link_id DESC)` from the cursor, so a page
 * reads about `limit` index rows and `limit` links, not every link of the domain. `CROSS
 * JOIN` keeps `link_totals` as the outer table, so SQLite never sorts in a temporary B-tree.
 * Deleted links and the filters are checked on each link that the walk reaches. Returns
 * `limit + 1` rows.
 */
export function listLinksByClicks(
  db: D1Database,
  domainId: number,
  f: ListFilter,
): Promise<LinkRowWithClicks[]> {
  const { where, params } = filterWhere(f);
  if (f.afterClicks) {
    // A row value, so the index search starts at the cursor.
    where.push("(t.sort_clicks, t.link_id) < (?, ?)");
    params.push(f.afterClicks.clicks, f.afterClicks.id);
  }
  // The filters name the columns of `links` without a table name. `link_totals` has none
  // of these names except `domain_id`, which is always written with its table here.
  return all<LinkRowWithClicks>(
    db,
    `SELECT links.*, t.sort_clicks
     FROM link_totals t
     CROSS JOIN links ON links.domain_id = t.domain_id AND links.id = t.link_id
     WHERE t.domain_id = ? AND links.deleted_at IS NULL
     ${where.map((w) => `AND ${w}`).join("\n")}
     ORDER BY t.sort_clicks DESC, t.link_id DESC LIMIT ?`,
    domainId,
    ...params,
    f.limit + 1,
  );
}

/** Values used before for one UTM field on a domain, most used first (for suggestions). */
export async function utmValues(
  db: D1Database,
  domainId: number,
  field: "source" | "medium" | "campaign" | "term" | "content",
): Promise<string[]> {
  const column = `utm_${field}`;
  const rows = await all<{ v: string }>(
    db,
    `SELECT ${column} AS v FROM links
     WHERE domain_id = ? AND deleted_at IS NULL AND ${column} IS NOT NULL
     GROUP BY ${column} ORDER BY COUNT(*) DESC, ${column} LIMIT 50`,
    domainId,
  );
  return rows.map((r) => r.v);
}

export type LinkWithHost = LinkRow & { hostname: string };

/**
 * The read-only "All domains" list: links of the user's domains, newest first.
 *
 * No index has the order of this list over every domain, so one statement over `links` read
 * and sorted every link of every domain for each page (Phase 6 review, C9). The newest
 * `limit + 1` links of the list are among the newest `limit + 1` links of each domain. So the
 * statement takes each domain (`CROSS JOIN` keeps the domains as the outer loop), reads that
 * many links of it from `links_domain_created`, from the position on (a row value, as in
 * `listLinks()`), and sorts only those. A page reads about `limit` links for each domain. The
 * `+` keeps SQLite off the index of the domain for the outer `links`, so it reads the links
 * that the subquery named, by their IDs. With a search, a domain is walked until it has
 * `limit + 1` matches, as in `listLinks()`.
 */
export function listAllDomainLinks(
  db: D1Database,
  f: {
    /** A user who is not the owner: only the domains with a membership (Q44). Null: all. */
    memberOf: number | null;
    q?: string | undefined;
    before?: { createdAt: number; id: number } | undefined;
    limit: number;
  },
): Promise<LinkWithHost[]> {
  const domains: string[] = [];
  const inner: string[] = [];
  const params: Param[] = [];
  if (f.memberOf !== null) {
    domains.push("AND d.id IN (SELECT ud.domain_id FROM user_domains ud WHERE ud.user_id = ?)");
    params.push(f.memberOf);
  }
  if (f.q) {
    const p = likePattern(f.q);
    inner.push(
      "(x.slug LIKE ? ESCAPE '\\' OR x.destination LIKE ? ESCAPE '\\' OR x.title LIKE ? ESCAPE '\\')",
    );
    params.push(p, p, p);
  }
  if (f.before) {
    inner.push("(x.created_at, x.id) < (?, ?)");
    params.push(f.before.createdAt, f.before.id);
  }
  params.push(f.limit + 1, f.limit + 1);
  return all<LinkWithHost>(
    db,
    `SELECT l.*, d.hostname FROM domains d CROSS JOIN links l
     WHERE +l.domain_id = d.id
     ${domains.join("\n")}
       AND l.id IN (SELECT x.id FROM links x
                    WHERE x.domain_id = d.id AND x.deleted_at IS NULL
                    ${inner.map((w) => `AND ${w}`).join("\n")}
                    ORDER BY x.created_at DESC, x.id DESC LIMIT ?)
     ORDER BY l.created_at DESC, l.id DESC LIMIT ?`,
    ...params,
  );
}

/*
 * Link health (docs/plan-phase-4.md, section 3, "Link health", Q111, Q113).
 */

/** The broken links of a domain, for the "broken destinations" filter: an index read. */
export async function countBrokenLinks(db: D1Database, domainId: number): Promise<number> {
  const row = await first<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM links INDEXED BY links_health_broken
     WHERE domain_id = ?1 AND health_status = 'broken' AND deleted_at IS NULL`,
    domainId,
  );
  return row?.n ?? 0;
}

/** A link that the health step of the checks run may check. */
export interface HealthLink {
  domain_id: number;
  id: number;
  destination: string;
  health_status: string | null;
  health_fails: number;
}

/**
 * The links of the health step, for the whole install: not deleted, not expired, and not held
 * for a person (`app_hold`, Q182: a link that an app made, or whose destination an app
 * changed, gets no request until a person saves it in the admin). Never
 * checked (or queued by "Check on the next run") first, then the links with the status
 * `failing`, then the oldest `health_checked_at`. There is no index for this order, so the
 * statement reads every link of the install and sorts (measured: about 2 rows for each link).
 * An index on `health_checked_at` would add a written row to every new link and every check.
 */
export function healthListStatement(
  db: D1Database,
  now: number,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT l.domain_id, l.id, l.destination, l.health_status, l.health_fails FROM links l
     WHERE l.domain_id IN (SELECT d.id FROM domains d)
       AND l.deleted_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > ?1)
       AND l.app_hold IS NULL
     ORDER BY l.health_checked_at IS NOT NULL, l.health_status IS NOT 'failing',
       l.health_checked_at, l.id
     LIMIT ?2`,
    now,
    limit,
  );
}

/** The values of one health result. Only a status, numbers, and a fixed code. */
export interface HealthResultRow {
  domainId: number;
  id: number;
  /** The destination that was checked. */
  destination: string;
  /** `health_fails` as the step read it, before the check. */
  failsBefore: number;
  status: HealthStatus;
  code: number | null;
  hops: number;
  reason: string | null;
  fails: number;
  checkedAt: number;
}

/**
 * Stores one health result. The `UPDATE` names the destination that was checked and the count
 * of failed checks that the step read, so a result never lands on a destination that changed
 * during the check (the change cleared the columns), and a count that changed is not counted
 * again (review finding 10). It then writes no row. 1 row written, 2 when the link is or
 * becomes `broken` (the partial index).
 */
export function healthResultStatement(db: D1Database, r: HealthResultRow): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE links SET health_status = ?5, health_code = ?6, health_hops = ?7,
       health_reason = ?8, health_fails = ?9, health_checked_at = ?10
     WHERE domain_id = ?1 AND id = ?2 AND destination = ?3 AND health_fails = ?4
       AND deleted_at IS NULL`,
    r.domainId,
    r.id,
    r.destination,
    r.failsBefore,
    r.status,
    r.code,
    r.hops,
    r.reason,
    r.fails,
    r.checkedAt,
  );
}

/**
 * "Check on the next run" (Q113): the link is first in the next checks run. It sends no
 * request. 1 row written. Null when the link is not on the domain or is deleted, or when its
 * destination is not `destination`, the one that the person's page showed (Phase 6 review, R2):
 * an app can change the destination after the page was loaded, and a person must never clear
 * the hold of a destination that they did not see. Then nothing is written.
 *
 * - `health`: `health_checked_at` becomes NULL, and `app_hold` too (Q182): a person asked for
 *   the check of the destination that an app chose.
 * - `safety`: `safety_checked_at` becomes NULL and the status stays, so the link is in front of
 *   the Safe Browsing list. A `pending` link keeps its time: it is first in that list already,
 *   and the 24 hours of the "not checked yet" page count from that time (Q116).
 */
export async function queueLinkCheck(
  db: D1Database,
  domainId: number,
  id: number,
  steps: { health: boolean; safety: boolean },
  destination: string,
): Promise<{ id: number } | null> {
  return first<{ id: number }>(
    db,
    `UPDATE links SET
       health_checked_at = CASE WHEN ?3 = 1 THEN NULL ELSE health_checked_at END,
       app_hold = CASE WHEN ?3 = 1 THEN NULL ELSE app_hold END,
       safety_checked_at = CASE WHEN ?4 = 1 AND safety_status IS NOT 'pending' THEN NULL
                                ELSE safety_checked_at END
     WHERE domain_id = ?1 AND id = ?2 AND deleted_at IS NULL AND destination = ?5
     RETURNING id`,
    domainId,
    id,
    steps.health ? 1 : 0,
    steps.safety ? 1 : 0,
    destination,
  );
}

/*
 * Safe Browsing (docs/plan-phase-4.md, section 3, "Safe Browsing", Q115, Q116).
 */

/** The flagged links of a domain, and those whose flag Google's answer still covers at `now`. */
export interface FlaggedCount {
  /** Flagged links of the domain that are not deleted. */
  flagged: number;
  /** Those with `safety_valid_until` after `now`: a warning may be shown for them. */
  valid: number;
}

/**
 * The flagged links of a domain, for the "Flagged" filter and its warning: a read of those
 * links only, through the index `links_safety_flagged`.
 */
export async function countFlaggedLinks(
  db: D1Database,
  domainId: number,
  now: number = Date.now(),
): Promise<FlaggedCount> {
  const row = await first<{ n: number; valid: number }>(
    db,
    `SELECT COUNT(*) AS n, COALESCE(SUM(safety_valid_until > ?2), 0) AS valid
     FROM links INDEXED BY links_safety_flagged
     WHERE domain_id = ?1 AND safety_status = 'flagged' AND deleted_at IS NULL`,
    domainId,
    now,
  );
  return { flagged: row?.n ?? 0, valid: row?.valid ?? 0 };
}

/** The flagged links of the install, for `checks_status`: an index read of those links only. */
export function flaggedTotalStatement(db: D1Database): D1PreparedStatement {
  return stmt(
    db,
    `SELECT COUNT(*) AS n FROM links INDEXED BY links_safety_flagged
     WHERE domain_id IN (SELECT d.id FROM domains d) AND safety_status = 'flagged'
       AND deleted_at IS NULL`,
  );
}

/** A link that the Safe Browsing step of the checks run may check. */
export interface SafetyLink {
  domain_id: number;
  id: number;
  destination: string;
  targeting: string | null;
  safety_status: string | null;
  safety_checked_at: number | null;
}

/**
 * The links of the Safe Browsing step, for the whole install: not deleted and not expired, in
 * two lists. Each list keeps its own order (a `UNION ALL` of two sub-selects, each with its
 * `ORDER BY` and `LIMIT`); the step tells them apart by `safety_status`.
 *
 * 1. The `flagged` links, the oldest check first, at most `safetyFlaggedPage(limit)`. A warning
 *    may be shown only while Google's answer is valid, so flagged links are checked again in
 *    each run. They are read with the index `links_safety_flagged`.
 * 2. The other links, at most `limit`: `pending` first (the oldest first), then the links
 *    without a check time (never checked, or queued by "Check on the next run"), then the
 *    oldest `safety_checked_at`. No index for this order: the statement reads every link of the
 *    install and sorts (about 2 rows for each link, as the health list). An index would add a
 *    written row to every new link and every check.
 *
 * The lists are apart so that many flagged links can never fill the read: the other links are
 * always in it (Phase 4 review, K1).
 */
export function safetyListStatement(
  db: D1Database,
  now: number,
  limit: number,
): D1PreparedStatement {
  // The domain filter is written out in both parts: the scope test reads the source.
  return stmt(
    db,
    `SELECT * FROM (
       SELECT f.domain_id, f.id, f.destination, f.targeting, f.safety_status,
         f.safety_checked_at
       FROM links f
       WHERE f.domain_id IN (SELECT d.id FROM domains d) AND f.safety_status = 'flagged'
         AND f.deleted_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > ?1)
       ORDER BY f.safety_checked_at IS NOT NULL, f.safety_checked_at, f.id
       LIMIT ?3)
     UNION ALL
     SELECT * FROM (
       SELECT l.domain_id, l.id, l.destination, l.targeting, l.safety_status,
         l.safety_checked_at
       FROM links l
       WHERE l.domain_id IN (SELECT d.id FROM domains d) AND l.safety_status IS NOT 'flagged'
         AND l.deleted_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > ?1)
       ORDER BY l.safety_status IS NOT 'pending',
         l.safety_checked_at IS NOT NULL, l.safety_checked_at, l.id
       LIMIT ?2)`,
    now,
    limit,
    safetyFlaggedPage(limit),
  );
}

/**
 * The most flagged links that one read of `safetyListStatement()` returns, besides `limit`
 * other links: half of `limit`. Flagged links use at most half of the hashes of a run, and a
 * link needs one hash at least, so more flagged links could not be checked (Phase 4 review, K1).
 */
export function safetyFlaggedPage(limit: number): number {
  return Math.max(1, Math.floor(limit / 2));
}

/** The values of one Safe Browsing result. Only a status, a threat name, and a time. */
export interface SafetyResultRow {
  domainId: number;
  id: number;
  /** The destination and the targeting that were checked. */
  destination: string;
  targeting: string | null;
  status: "ok" | "flagged";
  threat: string | null;
  checkedAt: number;
  /** For `flagged`: until when the match may be shown as a warning. Else null. */
  validUntil: number | null;
}

/**
 * Stores one result of the checks run. The `UPDATE` names the destination and the targeting
 * that were checked, so a result never lands on a link whose destinations changed during the
 * check (review finding 10): it then writes no row. 1 row written, 2 when the link enters or
 * leaves `links_safety_flagged` (the partial index).
 */
export function safetyResultStatement(db: D1Database, r: SafetyResultRow): D1PreparedStatement {
  return stmt(
    db,
    `UPDATE links SET safety_status = ?5, safety_threat = ?6, safety_checked_at = ?7,
       safety_valid_until = ?8
     WHERE domain_id = ?1 AND id = ?2 AND destination = ?3 AND targeting IS ?4
       AND deleted_at IS NULL`,
    r.domainId,
    r.id,
    r.destination,
    r.targeting,
    r.status,
    r.threat,
    r.checkedAt,
    r.status === "flagged" ? r.validUntil : null,
  );
}
