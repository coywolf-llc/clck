import type { BioPage } from "../../shared/bio";
import { BIO_ITEMS_MAX } from "../../shared/bio";
import { all, stmt } from "./query";
import type { Reader } from "./replica";

/*
 * The link-in-bio page of a domain (docs/plan-phase-4.md, section 3, "Link-in-bio page", Q122).
 *
 * `bio_items.link_id` has a foreign key to `links (id)`, which cannot name the domain. So every
 * statement here checks the domain of a link itself: the insert of an item takes the link
 * from `links` with `domain_id` of the page, and every read joins `links` on the domain of the
 * page (finding 18 of the review). An item can never name or show a link of another domain.
 */

/**
 * Written rows of a save, an upper bound (measured on the local D1). The gate of the write
 * budget counts them before the batch runs, so the count must never be low.
 */
export const BIO_ROWS = {
  /** A `bio_items` row and its row in the index `bio_items_domain`, for a delete or an insert. */
  item: 2,
  /** The `bio_pages` row (its key is the row ID). */
  page: 1,
  /** The `auth_events` row and its index row. */
  audit: 2,
  /** The `write_usage` row of the count. */
  usage: 1,
} as const;

/**
 * The rows that a save of a page with `items` items counts: every item that may be there now is
 * deleted (at most `BIO_ITEMS_MAX`, so no read is needed), each new item is inserted, and the
 * page, the audit row, and the usage row are written. 204 for a page of 50 items.
 */
export function bioSaveRows(items: number): number {
  return (
    BIO_ROWS.item * BIO_ITEMS_MAX +
    BIO_ROWS.item * items +
    BIO_ROWS.page +
    BIO_ROWS.audit +
    BIO_ROWS.usage
  );
}

/** The rows that a delete of a page counts: its items, the page, the audit row, and the usage row. */
export const BIO_DELETE_ROWS =
  BIO_ROWS.item * BIO_ITEMS_MAX + BIO_ROWS.page + BIO_ROWS.audit + BIO_ROWS.usage;

/** One row of the public read: the page, and one item with the slug of its link, or null. */
export interface BioPublicRow {
  title: string;
  intro: string | null;
  label: string | null;
  url: string | null;
  /** The slug of the item's link when that link redirects now, else null. */
  slug: string | null;
}

/**
 * The one read of the public page (Q123), at the root of a domain (`GET /`): a published page,
 * its items in order, and the slug of each short link that still redirects at `now`. A page
 * with no items is one row with a null label.
 *
 * The domain is named by the hostname of the request, so the statement goes in one
 * `db.batch()` with the read of the domain (`rootOfHost()` in src/routes/root.ts). The domain
 * of the page is the domain with this hostname and the root mode `bio`: for every other root
 * mode, for an unknown host, and for a domain without a published page, the statement reads no
 * page and returns no row.
 *
 * The join on `links` is on the domain of the page, so a `bio_items` row that names a link of
 * another domain gets no slug and is left out. A link that is deleted, expired, at its click
 * limit, or flagged by Safe Browsing gets no slug either. `+l.domain_id` keeps SQLite on the
 * row ID of the link (one row read for each short link), never on the index of the domain.
 */
export function bioRootStatement(db: Reader, hostname: string, now: number): D1PreparedStatement {
  return stmt(
    db,
    `SELECT p.title, p.intro, i.label, i.url, l.slug
     FROM bio_pages p
     LEFT JOIN bio_items i ON i.domain_id = p.domain_id
     LEFT JOIN links l ON +l.domain_id = p.domain_id AND l.id = i.link_id
       AND l.deleted_at IS NULL
       AND (l.expires_at IS NULL OR l.expires_at > ?2)
       AND (l.max_clicks IS NULL OR l.counted_clicks < l.max_clicks)
       AND (l.safety_status IS NULL OR l.safety_status <> 'flagged')
     WHERE p.domain_id = (SELECT d.id FROM domains d WHERE d.hostname = ?1 AND d.root_mode = 'bio')
       AND p.published = 1
     ORDER BY i.position`,
    hostname,
    now,
  );
}

/** One row of the admin read: the page, and one item with its link as it is now. */
export interface BioAdminRow {
  title: string;
  intro: string | null;
  published: 0 | 1;
  updated_at: number;
  position: number | null;
  label: string | null;
  link_id: number | null;
  url: string | null;
  /** Null when the item has no link, or its link is not a link of this domain. */
  slug: string | null;
  deleted_at: number | null;
  expires_at: number | null;
  max_clicks: number | null;
  counted_clicks: number | null;
  safety_status: string | null;
}

/** The page of a domain with every item, for the editor. No row when the domain has no page. */
export function bioAdminRead(db: D1Database, domainId: number): Promise<BioAdminRow[]> {
  return all<BioAdminRow>(
    db,
    `SELECT p.title, p.intro, p.published, p.updated_at, i.position, i.label, i.link_id, i.url,
       l.slug, l.deleted_at, l.expires_at, l.max_clicks, l.counted_clicks, l.safety_status
     FROM bio_pages p
     LEFT JOIN bio_items i ON i.domain_id = p.domain_id
     LEFT JOIN links l ON +l.domain_id = p.domain_id AND l.id = i.link_id
     WHERE p.domain_id = ?1
     ORDER BY i.position`,
    domainId,
  );
}

/** The `published` value of the page of a domain, or null when the domain has no page. */
export async function bioPublished(db: D1Database, domainId: number): Promise<boolean | null> {
  const rows = await all<{ published: number }>(
    db,
    "SELECT published FROM bio_pages WHERE domain_id = ?",
    domainId,
  );
  const row = rows[0];
  return row === undefined ? null : row.published === 1;
}

/**
 * The IDs among `ids` that are links of the domain and not deleted. Each link is read by its
 * row ID (`+domain_id`), never by the index of the domain, so this reads at most one row for
 * each ID.
 */
export async function bioLinkIds(
  db: D1Database,
  domainId: number,
  ids: readonly number[],
): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await all<{ id: number }>(
    db,
    `SELECT id FROM links
     WHERE +domain_id = ?1 AND id IN (SELECT value FROM json_each(?2)) AND deleted_at IS NULL`,
    domainId,
    JSON.stringify([...new Set(ids)]),
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * The URLs of the URL items that a domain's page has now (at most `BIO_ITEMS_MAX` rows, read
 * with the index `bio_items_domain`), each with the time of its Safe Browsing check, or null
 * when it was stored without a check (no key was set then). A save checks the URLs that are
 * not among them, and those without a time (Phase 4 review, K5).
 */
export async function bioStoredUrls(
  db: D1Database,
  domainId: number,
): Promise<Map<string, number | null>> {
  const rows = await all<{ url: string; checked_at: number | null }>(
    db,
    `SELECT url, MAX(safety_checked_at) AS checked_at FROM bio_items
     WHERE domain_id = ? AND url IS NOT NULL GROUP BY url`,
    domainId,
  );
  return new Map(rows.map((r) => [r.url, r.checked_at]));
}

/**
 * A statement that fails the batch when `failWhen` (SQL, with `?2` and on as its parameters) is
 * true: it then tries to write `clicks_stopped = 2`, which the CHECK of that column refuses, so
 * D1 rolls back the batch. The same trick as the gate of the write budget (`apiBudgetGate()`).
 */
function gate(
  db: D1Database,
  day: number,
  failWhen: string,
  ...params: (number | string)[]
): D1PreparedStatement {
  return stmt(
    db,
    `INSERT INTO write_usage (day, clicks_stopped) SELECT ?1, 2 WHERE ${failWhen}`,
    day,
    ...params,
  );
}

/** Who saves a page, and when. The audit row has the hostname as its target. */
export interface BioActor {
  userId: number;
  ua: string | null;
  now: number;
  hostname: string;
}

/**
 * The statements of a save, after the gate of the write budget and its usage row (the caller
 * puts those first). In this order:
 *
 * 1. A gate: an unpublished page while the root of the domain is `bio` fails the batch. The
 *    route refuses it before, and this holds when the root changes at the same moment.
 * 2. The audit row, before the page changes: `bio_published` when the page becomes published,
 *    `bio_unpublished` when it stops being published, and `bio_saved` for every other save.
 * 3. The page row.
 * 4. The delete of every item of the page.
 * 5. One insert of all new items, from a JSON list. A short-link item takes its link from
 *    `links` of this domain that is not deleted, so a link of another domain makes no row. A
 *    URL item gets the time of its Safe Browsing check from `checkedAt` (by URL), or NULL.
 * 6. A gate: the page must have exactly as many items as the save has. An item whose link
 *    made no row fails the batch, so nothing is written.
 */
export function bioSaveStatements(
  db: D1Database,
  domainId: number,
  page: BioPage,
  actor: BioActor,
  day: number,
  checkedAt: ReadonlyMap<string, number> = new Map(),
): D1PreparedStatement[] {
  const published = page.published ? 1 : 0;
  const items = JSON.stringify(
    page.items.map((i) => ({
      label: i.label,
      link_id: i.link_id,
      url: i.url,
      checked_at: i.url === null ? null : (checkedAt.get(i.url) ?? null),
    })),
  );
  return [
    gate(
      db,
      day,
      "?3 = 0 AND EXISTS (SELECT 1 FROM domains WHERE id = ?2 AND root_mode = 'bio')",
      domainId,
      published,
    ),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?1,
         CASE
           WHEN ?5 = 1 AND COALESCE((SELECT published FROM bio_pages WHERE domain_id = ?6), 0) = 0
             THEN 'bio_published'
           WHEN ?5 = 0 AND COALESCE((SELECT published FROM bio_pages WHERE domain_id = ?6), 0) = 1
             THEN 'bio_unpublished'
           ELSE 'bio_saved'
         END, ?2, ?3, ?4`,
      actor.userId,
      actor.now,
      actor.ua,
      actor.hostname.slice(0, 200),
      published,
      domainId,
    ),
    stmt(
      db,
      `INSERT INTO bio_pages (domain_id, title, intro, published, updated_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT (domain_id) DO UPDATE SET title = excluded.title, intro = excluded.intro,
         published = excluded.published, updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      domainId,
      page.title,
      page.intro,
      published,
      actor.userId,
      actor.now,
    ),
    stmt(db, "DELETE FROM bio_items WHERE domain_id = ?", domainId),
    stmt(
      db,
      `INSERT INTO bio_items (domain_id, position, label, link_id, url, safety_checked_at)
       SELECT ?1, CAST(j.key AS INTEGER), json_extract(j.value, '$.label'), l.id,
         json_extract(j.value, '$.url'), json_extract(j.value, '$.checked_at')
       FROM json_each(?2) j
       LEFT JOIN links l ON +l.domain_id = ?1
         AND l.id = json_extract(j.value, '$.link_id')
         AND l.deleted_at IS NULL
       WHERE (json_extract(j.value, '$.link_id') IS NULL
              AND json_extract(j.value, '$.url') IS NOT NULL)
          OR (json_extract(j.value, '$.url') IS NULL AND l.id IS NOT NULL)
       ORDER BY CAST(j.key AS INTEGER)`,
      domainId,
      items,
    ),
    gate(
      db,
      day,
      "(SELECT COUNT(*) FROM bio_items WHERE domain_id = ?2) <> ?3",
      domainId,
      page.items.length,
    ),
  ];
}

/**
 * The statements of a delete, after the gate of the write budget and its usage row:
 *
 * 1. A gate: the batch fails while the root of the domain is `bio`.
 * 2. The audit row, before the delete: `bio_unpublished` for a published page, else
 *    `bio_deleted`. No row when the domain has no page.
 * 3. The delete of the items, then of the page.
 */
export function bioDeleteStatements(
  db: D1Database,
  domainId: number,
  actor: BioActor,
  day: number,
): D1PreparedStatement[] {
  return [
    gate(db, day, "EXISTS (SELECT 1 FROM domains WHERE id = ?2 AND root_mode = 'bio')", domainId),
    stmt(
      db,
      `INSERT INTO auth_events (user_id, type, created_at, ua_summary, target)
       SELECT ?1, CASE WHEN p.published = 1 THEN 'bio_unpublished' ELSE 'bio_deleted' END,
         ?2, ?3, ?4
       FROM bio_pages p WHERE p.domain_id = ?5`,
      actor.userId,
      actor.now,
      actor.ua,
      actor.hostname.slice(0, 200),
      domainId,
    ),
    stmt(db, "DELETE FROM bio_items WHERE domain_id = ?", domainId),
    stmt(db, "DELETE FROM bio_pages WHERE domain_id = ?", domainId),
  ];
}
