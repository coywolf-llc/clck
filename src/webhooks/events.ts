import { formatDay } from "../../shared/day";
import { parseTargeting, type Targeting } from "../../shared/targeting";
import {
  CLICK_THRESHOLDS,
  type DeliveryEvent,
  EVENT_LINKS_MAX,
  EVENT_TEXT_MAX,
} from "../../shared/webhook-events";
import { stmt } from "../db/query";
import type { LinkRow } from "../db/types";
import { TEST_HOLD_AT } from "../db/webhook-deliveries";
import { hasEventSql } from "../db/webhooks";

/**
 * Webhook events (docs/plan-phase-3.md, section 3, "Webhooks", Q81, Q84):
 *
 * 1. The outbox statements. Each change writes the rows of its event in the same batch as the
 *    change, so an event exists exactly when its change was saved. A statement writes one row
 *    for each webhook of the domain that is on and has the event: with no such webhook it
 *    writes and reads nothing. The subject names the links by ID (found inside SQL, so the
 *    IDs of new links are known), the changed field names, and the destination before a
 *    change. Never an IP address, a user agent, a referrer, a country, or a private note.
 * 2. The body of a request, made when it is sent, from the link rows as they are then. Only
 *    this file builds a body. It takes link fields from a fixed list, and it never gets the
 *    request that made the change, so it cannot read a header.
 */

const INSERT = `INSERT INTO webhook_deliveries (domain_id, webhook_id, id, event_type, subject,
       status, attempts, next_attempt_at, created_at)`;

/** The largest event ID. A request with many events counts up from a random first ID. */
const EVENT_ID_TOP = 2 ** 53 - 1 - 10_000;

/** A random first event ID from 1 to `EVENT_ID_TOP`, from 8 random bytes. */
export function eventIdFrom(bytes: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < 7; i++) n = n * 256 + (bytes[i] ?? 0);
  return (n % EVENT_ID_TOP) + 1;
}

/** A `links.created` event: its ID and the slugs of its links, in order. */
export interface CreatedEvent {
  id: number;
  slugs: string[];
}

/** A new link of a request and the size of its link text in a body (`linkTextSize()`). */
export interface NewLinkText {
  slug: string;
  size: number;
}

/**
 * The `links.created` events of a request: at most `EVENT_LINKS_MAX` links and at most
 * `EVENT_TEXT_MAX` bytes of link text in one event (a link larger than that is an event of
 * its own). The IDs count up from `firstId`, so the events of one request are sent in order.
 */
export function createdEvents(links: NewLinkText[], firstId: number): CreatedEvent[] {
  const events: CreatedEvent[] = [];
  let current: CreatedEvent | null = null;
  let size = 0;
  for (const link of links) {
    if (
      !current ||
      current.slugs.length >= EVENT_LINKS_MAX ||
      (current.slugs.length > 0 && size + link.size > EVENT_TEXT_MAX)
    ) {
      current = { id: firstId + events.length, slugs: [] };
      events.push(current);
      size = 0;
    }
    current.slugs.push(link.slug);
    size += link.size;
  }
  return events;
}

const encoder = new TextEncoder();

/**
 * The size in bytes of a link in a body, from the values that are known when the event is
 * made. Values that are not known yet (the ID, the times) count with their largest size.
 * `extraTags` counts tags that the link gets inside SQL (copied from its main link).
 */
export function linkTextSize(
  link: Partial<LinkRow> & { slug: string },
  tags: readonly string[],
  hostname: string,
  extraTags = 0,
): number {
  const sample: EventLink = eventLink(
    {
      id: 2 ** 53 - 1,
      domain_id: 0,
      destination: "",
      title: null,
      status_code: 301,
      query_mode: "pass",
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_term: null,
      utm_content: null,
      utm_extra: null,
      source: "admin",
      external_key: null,
      group_id: 2 ** 53 - 1,
      channel: null,
      created_at: 0,
      updated_at: 0,
      deleted_at: 0,
      expires_at: null,
      max_clicks: null,
      password_hash: null,
      preview: 0,
      path_passthrough: 0,
      targeting: null,
      ...link,
    } as LinkRow,
    [...tags],
    hostname,
  );
  return encoder.encode(JSON.stringify(sample)).length + extraTags * 44;
}

/** One statement for every `links.created` event of a request (one row for each webhook). */
export function linksCreatedStatement(
  db: D1Database,
  domainId: number,
  events: CreatedEvent[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, json_extract(e.value, '$.id'), 'links.created',
       json_object('ids', json((SELECT json_group_array(l.id)
                                FROM json_each(json_extract(e.value, '$.slugs')) j
                                CROSS JOIN links l
                                WHERE l.domain_id = ?1 AND l.slug = j.value))),
       'pending', 0, ?3, ?3
     FROM json_each(?2) e
     CROSS JOIN webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'links.created'")}`,
    domainId,
    JSON.stringify(events),
    now,
  );
}

/**
 * The fields of a link change that an event names. `note` is private: it is never named.
 * `password` names a new or removed link password (Phase 4): the body has `has_password`, and
 * never the password, the hash, or the lock.
 */
export const EVENT_FIELDS = [
  "title",
  "status_code",
  "query_mode",
  "utm",
  "tags",
  "expires_at",
  "max_clicks",
  "password",
  "preview",
  "path_passthrough",
  "targeting",
] as const;
export type EventField = (typeof EVENT_FIELDS)[number];

/**
 * The `links.updated` event of a change. It runs first in the batch of the change, so it reads
 * the link before the change, with the same state as the change (one transaction):
 *
 * - When the destination changes (`destination` is set and not the link's destination now):
 *   the link and every other link of its group that is not deleted (one event for the group,
 *   Q77), `changed` with `destination` first, and `previous_destination`.
 * - Else the link alone, with the other changed fields (`others`).
 * - No row when nothing that an event names changes, or the link is deleted or gone.
 *
 * The links of the event are named by ID (`l.id IN (...)`, with `+l.domain_id`), so SQLite
 * finds each one by its primary key and the group by the index `links_group_channel`. With
 * `l.domain_id = ?1 AND (l.id = ?2 OR l.group_id = (...))` it read every link of the domain.
 * `linksDeletedStatement()` has the same form.
 */
export function linksUpdatedStatement(
  db: D1Database,
  domainId: number,
  eventId: number,
  linkId: number,
  destination: string | null,
  others: readonly EventField[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ?3, 'links.updated', s.subject, 'pending', 0, ?7, ?7
     FROM (
       SELECT CASE WHEN ?4 IS NOT NULL AND m.destination <> ?4 THEN json_object(
                'ids', json((SELECT json_group_array(id) FROM (
                  SELECT l.id FROM links l
                  WHERE +l.domain_id = ?1 AND l.deleted_at IS NULL
                    AND l.id IN (SELECT ?2 UNION
                                 SELECT x.id FROM links g CROSS JOIN links x
                                 WHERE g.domain_id = ?1 AND g.id = ?2
                                   AND x.domain_id = ?1 AND x.group_id = g.group_id)
                  ORDER BY l.channel IS NOT NULL, l.channel, l.id))),
                'changed', json(?5),
                'previous_destination', m.destination)
              ELSE json_object('ids', json_array(m.id), 'changed', json(?6)) END AS subject,
              (?4 IS NOT NULL AND m.destination <> ?4) AS moves
       FROM links m WHERE m.domain_id = ?1 AND m.id = ?2 AND m.deleted_at IS NULL) s
     CROSS JOIN webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'links.updated'")}
       AND (s.moves OR json_array_length(?6) > 0)`,
    domainId,
    linkId,
    eventId,
    destination,
    JSON.stringify(["destination", ...others]),
    JSON.stringify(others),
    now,
  );
}

/**
 * The `links.deleted` event of a delete (Q98). It runs first in the batch of the delete, so it
 * reads the links before the delete, with the same state as the delete statements (one
 * transaction) and with their conditions: the link, when it is not deleted, and when it is a
 * main link, its channel links that are not deleted. One event names them all, the main link
 * first, then its channel links by key. No row when the batch deletes nothing.
 */
export function linksDeletedStatement(
  db: D1Database,
  domainId: number,
  eventId: number,
  linkId: number,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ?3, 'links.deleted',
       json_object('ids', json((SELECT json_group_array(id) FROM (
         SELECT l.id FROM links l
         WHERE +l.domain_id = ?1 AND l.deleted_at IS NULL
           AND l.id IN (SELECT ?2 UNION
                        SELECT x.id FROM links g CROSS JOIN links x
                        WHERE g.domain_id = ?1 AND g.id = ?2 AND g.channel IS NULL
                          AND g.deleted_at IS NULL
                          AND x.domain_id = ?1 AND x.group_id = g.group_id
                          AND x.channel IS NOT NULL)
         ORDER BY l.channel IS NOT NULL, l.channel, l.id)))),
       'pending', 0, ?4, ?4
     FROM webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'links.deleted'")}
       AND EXISTS (SELECT 1 FROM links x
                   WHERE x.domain_id = ?1 AND x.id = ?2 AND x.deleted_at IS NULL)`,
    domainId,
    linkId,
    eventId,
    now,
  );
}

/**
 * The `links.deleted` event of a part of a bulk delete of the admin: as
 * `linksDeletedStatement()`, for the links of `rootIds` that are not deleted, and the live
 * channel links of each main link among them. One event names them all, the main links first.
 * The caller makes the parts so that a main link and its channel links are in one event. It
 * runs before the deletes in their batch, so it reads the links before the delete. No row when
 * no link of the part is live.
 */
export function linksDeletedManyStatement(
  db: D1Database,
  domainId: number,
  eventId: number,
  rootIds: number[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ?3, 'links.deleted',
       json_object('ids', json((SELECT json_group_array(id) FROM (
         SELECT l.id FROM links l
         WHERE +l.domain_id = ?1 AND l.deleted_at IS NULL
           AND l.id IN (SELECT value FROM json_each(?2) UNION
                        SELECT x.id FROM json_each(?2) j CROSS JOIN links g CROSS JOIN links x
                        WHERE g.id = j.value AND +g.domain_id = ?1 AND g.channel IS NULL
                          AND g.group_id IS NOT NULL AND g.deleted_at IS NULL
                          AND x.domain_id = ?1 AND x.group_id = g.group_id
                          AND x.channel IS NOT NULL)
         ORDER BY l.channel IS NOT NULL, l.channel, l.id)))),
       'pending', 0, ?4, ?4
     FROM webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'links.deleted'")}
       AND EXISTS (SELECT 1 FROM json_each(?2) j CROSS JOIN links x
                   WHERE x.id = j.value AND +x.domain_id = ?1 AND x.deleted_at IS NULL)`,
    domainId,
    JSON.stringify(rootIds),
    eventId,
    now,
  );
}

/**
 * The `links.updated` event of a part of a bulk tag change of the admin: the links of `ids`
 * that are live when the batch runs, with `changed: ["tags"]`. The caller names only links
 * whose tags change, at most 25 in a part. It runs before the tag statements in their batch.
 * No row when no link of the part is live.
 */
export function linksTaggedStatement(
  db: D1Database,
  domainId: number,
  eventId: number,
  ids: number[],
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ?3, 'links.updated',
       json_object('ids', json((SELECT json_group_array(id) FROM (
         SELECT l.id FROM json_each(?2) j CROSS JOIN links l
         WHERE l.id = j.value AND +l.domain_id = ?1 AND l.deleted_at IS NULL
         ORDER BY j.key))),
         'changed', json_array('tags')),
       'pending', 0, ?4, ?4
     FROM webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'links.updated'")}
       AND EXISTS (SELECT 1 FROM json_each(?2) j CROSS JOIN links x
                   WHERE x.id = j.value AND +x.domain_id = ?1 AND x.deleted_at IS NULL)`,
    domainId,
    JSON.stringify(ids),
    eventId,
    now,
  );
}

/**
 * The `webhook.test` event of one webhook that is on ("Send test event"). Its
 * `next_attempt_at` is `TEST_HOLD_AT`, so it is never due: only the claim of the request that
 * made it takes it, and the round of another request cannot send it first.
 */
export function testEventStatement(
  db: D1Database,
  domainId: number,
  webhookId: number,
  eventId: number,
  now: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ?3, 'webhook.test', '{}', 'pending', 0, ${TEST_HOLD_AT}, ?4
     FROM webhooks w WHERE w.domain_id = ?1 AND w.id = ?2 AND w.active = 1`,
    domainId,
    webhookId,
    eventId,
    now,
  );
}

/**
 * The delivery ID of a click threshold: a negative number made from the link ID and the
 * place of the threshold in `CLICK_THRESHOLDS`, so it is never equal to a random event ID, and
 * the same link and threshold always get the same ID. In SQL, for the columns `link` and `n`.
 */
const thresholdIdSql = (link: string, n: string) => `-(${link} * 8 + ${n})`;

/** The delivery ID of a click threshold, as `thresholdIdSql()` makes it. */
export function thresholdDeliveryId(linkId: number, thresholdIndex: number): number {
  return -(linkId * 8 + thresholdIndex);
}

/**
 * The `link.click_threshold` events of one domain-day of the rollup (docs/plan-phase-3.md,
 * section 3, "Delivery", step 10, Q81, R46). It runs in the rollup batch of the domain-day,
 * after the `daily_link_stats` and `link_totals` statements and with their `guard` (SQL with
 * `?1` the domain and `?2` the day), so it runs only when the day is rolled up now.
 *
 * - The links of the day come from one range of the day's raw clicks. The clicks of the day
 *   come from the `daily_link_stats` row that the same batch wrote, so they are the number that
 *   went into `link_totals.sort_clicks`: without bots, and never a raw click read again.
 * - A link passed a threshold when `sort_clicks - clicks of the day < threshold <= sort_clicks`.
 *   `sort_clicks` has the YOURLS offset and the imported clicks, as the links list does. An
 *   import does not go through the rollup, so it makes no event. A deleted link gets none.
 * - One row for each link, threshold, and webhook of the domain that is on and has the event,
 *   at most `limit` rows (the highest thresholds first). The subject has numbers only:
 *   `{ link_id, threshold, clicks, day }`.
 * - The delivery ID comes from the link and the threshold, so a link that passes a threshold
 *   again (after its imported clicks were removed) makes no second row while the first exists.
 */
export function clickThresholdStatement(
  db: D1Database,
  domainId: number,
  day: number,
  now: number,
  guard: string,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `${INSERT}
     SELECT w.domain_id, w.id, ${thresholdIdSql("x.link_id", "x.n")}, 'link.click_threshold',
       json_object('link_id', x.link_id, 'threshold', x.threshold, 'clicks', x.clicks,
                   'day', CAST(?2 AS INTEGER)),
       'pending', 0, ?3, ?3
     ${thresholdCandidatesSql(guard)}
     ORDER BY x.threshold DESC, x.link_id, w.id
     LIMIT CAST(?5 AS INTEGER)
     ON CONFLICT DO NOTHING`,
    domainId,
    day,
    now,
    JSON.stringify(CLICK_THRESHOLDS),
    Math.max(0, Math.trunc(limit)),
  );
}

/**
 * SQL: `FROM` and `WHERE` of the click-threshold events of a domain-day that have no row yet:
 * a link `x` that passed a threshold on the day, and a webhook `w` of the domain that is on
 * and has the event. `?1` the domain, `?2` the day, `?4` the thresholds as a JSON list.
 */
function thresholdCandidatesSql(guard: string): string {
  return `FROM (
       SELECT d.link_id, t.key AS n, t.value AS threshold, lt.sort_clicks AS clicks
       FROM (SELECT DISTINCT c.link_id FROM clicks c
             WHERE c.domain_id = ?1 AND c.day = ?2 AND ${guard}) d
       CROSS JOIN daily_link_stats s
       CROSS JOIN link_totals lt
       CROSS JOIN links l
       CROSS JOIN json_each(?4) t
       WHERE s.domain_id = ?1 AND s.link_id = d.link_id AND s.day = ?2
         AND lt.domain_id = ?1 AND lt.link_id = d.link_id
         AND l.domain_id = ?1 AND l.id = d.link_id AND l.deleted_at IS NULL
         AND lt.sort_clicks - s.clicks < t.value AND t.value <= lt.sort_clicks
     ) x
     CROSS JOIN webhooks w
     WHERE w.domain_id = ?1 AND w.active = 1 AND ${hasEventSql("w", "'link.click_threshold'")}
       AND NOT EXISTS (SELECT 1 FROM webhook_deliveries e
                       WHERE e.domain_id = ?1 AND e.webhook_id = w.id
                         AND e.id = ${thresholdIdSql("x.link_id", "x.n")})`;
}

/**
 * Reads whether `clickThresholdStatement()` cut the events of a domain-day at `limit` rows:
 * `cut` is 1 when an event is left that got no row. It runs right after that statement, in
 * the same batch, with the same values. A day that made exactly `limit` events is not cut.
 *
 * The events that are left are looked for (one more read of the day's links) only when the
 * statement wrote `limit` rows or more for the day. Those rows are counted first, from the
 * index of each webhook's deliveries: they have the time `now` and the day in their subject.
 */
export function thresholdsCutStatement(
  db: D1Database,
  domainId: number,
  day: number,
  now: number,
  guard: string,
  limit: number,
): D1PreparedStatement {
  return stmt(
    db,
    `SELECT CASE WHEN (
         SELECT COUNT(*) FROM webhooks h
         CROSS JOIN webhook_deliveries n
         WHERE h.domain_id = ?1 AND n.domain_id = ?1 AND n.webhook_id = h.id
           AND n.created_at = ?3 AND n.event_type = 'link.click_threshold'
           AND json_extract(n.subject, '$.day') = CAST(?2 AS INTEGER)
       ) >= CAST(?5 AS INTEGER)
       THEN EXISTS (SELECT 1 ${thresholdCandidatesSql(guard)})
       ELSE 0 END AS cut`,
    domainId,
    day,
    now,
    JSON.stringify(CLICK_THRESHOLDS),
    Math.max(0, Math.trunc(limit)),
  );
}

/* The body. */

export interface EventUtm {
  source: string | null;
  medium: string | null;
  campaign: string | null;
  term: string | null;
  content: string | null;
  extra: Record<string, string>;
}

/**
 * A link in a body: only these fields. Never `note` (it is private), never `created_by`, never
 * an email address, and no value of a click. Never the link password, its hash, or its lock:
 * only `has_password`.
 */
export interface EventLink {
  id: number;
  slug: string;
  short_url: string;
  destination: string;
  title: string | null;
  status_code: number;
  query_mode: string;
  utm: EventUtm;
  tags: string[];
  source: string;
  external_key: string | null;
  group_id: number | null;
  channel: string | null;
  created_at: string;
  updated_at: string;
  deleted_at?: string;
  /* The redirect rules (Phase 4). */
  expires_at: string | null;
  max_clicks: number | null;
  has_password: boolean;
  preview: boolean;
  path_passthrough: boolean;
  targeting: Targeting | null;
}

function extraOf(text: string | null): Record<string, string> {
  if (!text) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A link of a body, from the fixed list of fields. */
export function eventLink(row: LinkRow, tags: string[], hostname: string): EventLink {
  const link: EventLink = {
    id: row.id,
    slug: row.slug,
    short_url: `https://${hostname}/${row.slug}`,
    destination: row.destination,
    title: row.title,
    status_code: row.status_code,
    query_mode: row.query_mode,
    utm: {
      source: row.utm_source,
      medium: row.utm_medium,
      campaign: row.utm_campaign,
      term: row.utm_term,
      content: row.utm_content,
      extra: extraOf(row.utm_extra),
    },
    tags,
    source: row.source,
    external_key: row.external_key,
    group_id: row.group_id,
    channel: row.channel,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    expires_at: row.expires_at === null ? null : iso(row.expires_at),
    max_clicks: row.max_clicks,
    has_password: row.password_hash !== null,
    preview: row.preview === 1,
    path_passthrough: row.path_passthrough === 1,
    targeting: parseTargeting(row.targeting),
  };
  if (row.deleted_at !== null) link.deleted_at = iso(row.deleted_at);
  return link;
}

/** What a body needs from the read of a round. */
export interface BodyContext {
  /** The hostname of the delivery's domain. */
  hostname: string;
  link(id: number): LinkRow | undefined;
  tags(id: number): string[];
}

/** The delivery that a body is for. */
export interface BodyDelivery {
  event_type: string;
  subject: string;
  created_at: number;
}

function parseSubject(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const ids = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((v): v is number => Number.isSafeInteger(v)) : [];

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** The `data` of an event. */
function eventData(type: string, subject: Record<string, unknown>, ctx: BodyContext): object {
  const links = () =>
    ids(subject.ids).flatMap((id) => {
      const row = ctx.link(id);
      return row ? [eventLink(row, ctx.tags(id), ctx.hostname)] : [];
    });
  switch (type as DeliveryEvent) {
    case "links.created":
    case "links.deleted":
      return { links: links() };
    case "links.updated": {
      const data: Record<string, unknown> = { links: links(), changed: strings(subject.changed) };
      if (typeof subject.previous_destination === "string") {
        data.previous_destination = subject.previous_destination;
      }
      return data;
    }
    case "link.click_threshold": {
      // Numbers only: the link, the threshold, its all-time clicks, and the day.
      const id = Number(subject.link_id);
      const row = Number.isSafeInteger(id) ? ctx.link(id) : undefined;
      const day = Number(subject.day);
      return {
        link: row
          ? { id: row.id, slug: row.slug, short_url: `https://${ctx.hostname}/${row.slug}` }
          : null,
        threshold: Number(subject.threshold) || 0,
        clicks: Number(subject.clicks) || 0,
        day: Number.isSafeInteger(day) ? formatDay(day) : null,
      };
    }
    default:
      return {};
  }
}

/**
 * The body of a request, made again for each attempt from the link rows as they are then.
 * `timestamp` is the time of the event, and it does not change between attempts.
 */
export function renderBody(d: BodyDelivery, ctx: BodyContext): string {
  return JSON.stringify({
    type: d.event_type,
    timestamp: iso(d.created_at),
    domain: ctx.hostname,
    data: eventData(d.event_type, parseSubject(d.subject), ctx),
  });
}

/** The link IDs that a body of this delivery reads. */
export function subjectLinkIds(d: BodyDelivery): number[] {
  const subject = parseSubject(d.subject);
  if (d.event_type === "link.click_threshold") {
    const id = Number(subject.link_id);
    return Number.isSafeInteger(id) ? [id] : [];
  }
  return ids(subject.ids);
}
