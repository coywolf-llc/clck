import { CHANNELS_MAX } from "../../shared/channels";
import { TAGS_MAX } from "../../shared/link-rules";
import { WEBHOOKS_MAX } from "../../shared/webhook-events";
import {
  type AccessCheck,
  accessCheckStatement,
  HEAVY_OPEN_MS,
  roleBeforeGrantSql,
  type SwitchKey,
  switchOnSql,
} from "./oauth-grants";
import type { Param } from "./query";
import type { OAuthResource } from "./types";

/*
 * oauth_usage: the call limit of one user on one domain and one resource (Q167,
 * docs/plan-phase-6.md, "The call limit"). Every grant of that user on that domain and
 * resource shares the row. The approval makes it (`approveGrant()`), and it goes with its user
 * (`ON DELETE CASCADE`) or with its domain (`deleteDomainStatements()`).
 *
 * One counted call is one D1 batch (`accessBatch()`):
 *
 * 1. The limit statement: one UPDATE of `oauth_usage` with RETURNING. Its `WHERE` names the row
 *    through the grant and has every check, so a call that any check refuses writes nothing.
 *    The checks of the row itself come first, so a call at a limit reads the grant and the
 *    usage row and stops (Phase 6 review, C4). A heavy call also sets `heavy_at` (C3).
 * 2. The install counter (`write_usage.oauth_units` and `api_rows`), only when statement 1
 *    wrote this request's random mark: 1 unit, and the rows that the call keeps (`callRows()`:
 *    its own rows, and for a call that can write, the room of the largest write, C2).
 * 3. The reason: the grant with everything that decides the answer (`ACCESS_CHECK_SQL`).
 *
 * After the call, `settleStatements()` adds the units of the rows that the call read and wrote,
 * puts the rows that it really wrote in `api_rows` in place of the room, closes the heavy
 * call, and writes `last_used_at` of the grant and of the app at most one time an hour.
 */

/** The limits of one user on one domain and one resource, and of the install (Q167). */
export interface CallLimits {
  /** Counted calls in one minute. */
  perMinute: number;
  /** Units in one UTC day. */
  perDay: number;
  /** Units of every app call of the install in one UTC day. */
  install: number;
  /** Open heavy calls of the install at one time (Phase 6 review, C3). `0`: no limit. */
  installHeavy: number;
}

/**
 * The numbers of section 3, "The call limit". The Free plan values apply when
 * `D1_WRITE_BUDGET` is not `0`. These are limits of the server, constants in the code.
 */
export const CALL_LIMITS = {
  free: {
    mcp: { perMinute: 10, perDay: 200, install: 1_000, installHeavy: 4 },
    api: { perMinute: 30, perDay: 300, install: 1_000, installHeavy: 4 },
  },
  paid: {
    mcp: { perMinute: 10, perDay: 200, install: 100_000, installHeavy: 0 },
    api: { perMinute: 60, perDay: 2_000, install: 100_000, installHeavy: 0 },
  },
} as const satisfies Record<"free" | "paid", Record<OAuthResource, CallLimits>>;

/** The limits of a resource for an install with this `D1_WRITE_BUDGET` (`0`: the Paid values). */
export function callLimits(d1WriteBudget: number, resource: OAuthResource): CallLimits {
  return CALL_LIMITS[d1WriteBudget === 0 ? "paid" : "free"][resource];
}

/**
 * The rows that the limit batch of one counted call writes: the usage row and the
 * `write_usage` row (measured on the local D1, docs/plan-phase-6.md, "Build notes", Task 2).
 */
export const API_ROWS_PER_CALL = 2;

/**
 * The most rows that the statements of one call with `links:write` write, when the call does
 * not count and gate its rows by itself (a request with channel links and bulk create do,
 * `apiBudgetGate()`). The largest such write is a `PATCH` of the main link of a full group that
 * moves the destination, replaces 20 tags by 20 other tags, and sets a password, on a domain
 * with every webhook (Phase 6 review, C2; measured in test/worker/oauth-writes.test.ts):
 *
 * - each link of the group (the main link and `CHANNELS_MAX` channel links): its row, the rows
 *   of the two partial indexes on `links` that a destination move can clear (a broken and a
 *   flagged link), and a `destination_history` row with its index row: 5 rows;
 * - the group row: 1;
 * - the other values of the link itself, with the same two index rows: 3;
 * - a tag that goes: 1 row, and a tag that comes: 3 rows (the row, its primary key, and its
 *   index);
 * - the event of each webhook: 3 rows (`OUTBOX_ROWS`);
 * - the audit row of a password, with its index row: 2.
 *
 * A call with `links:write` keeps this room in today's `write_usage.api_rows` from its limit
 * statement until its count after the call, so the write budget holds also for calls that run
 * at the same time. A test fails when a write of the REST API or of the MCP endpoint needs
 * more.
 */
export const WRITE_CALL_ROOM =
  (CHANNELS_MAX + 1) * 5 + 1 + 3 + TAGS_MAX * (1 + 3) + WEBHOOKS_MAX * 3 + 2;

/** The rows that one written row costs in units (C2): 1 unit for each 25 rows. */
export const ROWS_WRITTEN_PER_UNIT = 25;

/** The rows that one read row costs in units (Q167): 1 unit for each 1,000 rows. */
export const ROWS_READ_PER_UNIT = 1_000;

/** The seconds that a call waits when a heavy call is open (C3). */
export const HEAVY_RETRY_SECONDS = 5;

/**
 * The units of one call (Q167, Phase 6 review C2 and C8): 1 for each 1,000 rows that its own
 * statements read, and 1 for each 25 rows that they wrote, each rounded up, and at least 1.
 * The limit statement counts the first unit; the count after the call adds the others.
 */
export function callUnits(rowsRead: number, rowsWritten: number): number {
  const read = Number.isFinite(rowsRead) && rowsRead > 0 ? rowsRead : 0;
  const written = Number.isFinite(rowsWritten) && rowsWritten > 0 ? rowsWritten : 0;
  return Math.max(
    1,
    Math.ceil(read / ROWS_READ_PER_UNIT) + Math.ceil(written / ROWS_WRITTEN_PER_UNIT),
  );
}

/**
 * The rows of today's write budget that a counted call keeps when it starts: the rows of its
 * limit batch, and for a call that can write, the room of the largest write.
 */
export function callRows(call: { scope: string }): number {
  return API_ROWS_PER_CALL + (call.scope === "links:write" ? WRITE_CALL_ROOM : 0);
}

/**
 * The rows that must be free in today's write budget for a counted call to start: the rows that
 * it keeps (`callRows()`), and the rows of its count after the call (`SETTLE_ROWS`).
 */
export function callBudgetRows(call: { scope: string }): number {
  return callRows(call) + SETTLE_ROWS;
}

/**
 * The most rows that the count after a call writes: the usage row, the `write_usage` row, and
 * `last_used_at` of the grant and of the app.
 */
export const SETTLE_ROWS = 4;

export { HEAVY_OPEN_MS };

/** The start of the minute of `now`, for `minute_start`. */
export const minuteOf = (now: number) => now - (now % 60_000);

/** One counted call (statement 1 of the batch). */
export interface CountedCall {
  /** The domain of the host. */
  domainId: number;
  /** The hash of the access handle, and of the whole token (src/oauth/tokens.ts). */
  handleHash: string;
  tokenHash: string;
  resource: OAuthResource;
  /** The scope that the call needs. */
  scope: string;
  /** For a write tool of the MCP endpoint, its switch; else null. */
  writeSwitch: Extract<SwitchKey, "mcp_create" | "mcp_update"> | null;
  /** A list with a search or a filter, or a stats call (C3). */
  heavy?: boolean;
  now: number;
  day: number;
  limits: CallLimits;
  /** `D1_WRITE_BUDGET`; `0` means no budget. */
  d1WriteBudget: number;
  /** A random value of this request (statement 2 runs only when statement 1 wrote it). */
  mark: string;
}

/** What statement 1 returns when it counted the call. */
export interface CountedRow {
  user_id: number;
  minute_calls: number;
  day_units: number;
}

/**
 * The limit statement. Parameters: `?1` domain, `?2` handle hash, `?3` token hash, `?4`
 * resource, `?5` scope, `?6` now, `?7` minute start, `?8` day, `?9` mark, `?10` write switch
 * (`''` for none), `?11` calls a minute, `?12` units a day, `?13` install units a day, `?14`
 * `D1_WRITE_BUDGET`, `?15` the rows that must be free (`callBudgetRows()`), `?16` 1 for a heavy
 * call, `?17` the time after which a heavy call is open, `?18` open heavy calls of the install
 * (`0`: no limit).
 *
 * The open heavy calls (C3): `oauth_usage.heavy_at` of the user's rows on the domain for the
 * user, and for the install the count `write_usage.heavy_open` with the time of its newest
 * call (`write_usage.heavy_at`). When that time is more than 60 seconds old, every call of the
 * count is closed or dead, and statement 2 starts the count again.
 *
 * The first subquery only names the user of the handle, so the usage row is found with two
 * rows read. SQLite then tests the terms with no subquery (the minute and the day of the row),
 * and then the subqueries in their order here: the cheap ones first, and the whole check of the
 * grant last. A call that a limit refuses stops before it.
 */
const LIMIT_SQL = `UPDATE oauth_usage
  SET minute_calls = CASE WHEN minute_start = ?7 THEN minute_calls + 1 ELSE 1 END,
      minute_start = ?7,
      day_units = CASE WHEN usage_day = ?8 THEN day_units + 1 ELSE 1 END,
      usage_day = ?8,
      call_mark = ?9,
      heavy_at = CASE WHEN ?16 = 1 THEN ?6 ELSE heavy_at END
  WHERE domain_id = ?1 AND resource = ?4
    AND user_id = (SELECT n.user_id FROM oauth_grants n
                   WHERE n.domain_id = ?1 AND n.access_handle_hash = ?2)
    AND (minute_start <> ?7 OR minute_calls < ?11)
    AND (usage_day <> ?8 OR day_units < ?12)
    AND (?16 = 0
         OR NOT EXISTS (SELECT 1 FROM oauth_usage h
                        WHERE h.domain_id = ?1 AND h.user_id = oauth_usage.user_id
                          AND h.heavy_at > ?17))
    AND COALESCE((SELECT x.oauth_units FROM write_usage x WHERE x.day = ?8), 0) < ?13
    AND (?14 = 0
         OR COALESCE((SELECT y.click_rows + y.import_rows + y.cron_rows + y.api_rows
                      FROM write_usage y WHERE y.day = ?8), 0) + ?15 <= ?14)
    AND (?16 = 0 OR ?18 = 0
         OR COALESCE((SELECT CASE WHEN z.heavy_at > ?17 THEN z.heavy_open ELSE 0 END
                      FROM write_usage z WHERE z.day = ?8), 0) < ?18)
    AND EXISTS (
      SELECT 1 FROM oauth_grants g
        JOIN oauth_clients c ON c.id = g.client_id
        JOIN users u ON u.id = g.user_id
      WHERE g.domain_id = ?1 AND g.access_handle_hash = ?2 AND g.resource = ?4
        AND g.user_id = oauth_usage.user_id
        AND g.expires_at > ?6
        AND ((g.access_hash = ?3 AND g.access_expires_at > ?6)
          OR (g.prev_access_hash = ?3 AND g.prev_access_expires_at > ?6))
        AND instr(' ' || g.scopes || ' ', ' ' || ?5 || ' ') > 0
        AND c.disabled_at IS NULL
        AND (u.role = 'owner'
             OR (c.members = 1
                 AND EXISTS (SELECT 1 FROM user_domains ud
                             WHERE ud.user_id = g.user_id AND ud.domain_id = ?1
                               AND ${roleBeforeGrantSql("ud", "g.created_at")}
                               AND (?5 <> 'links:write' OR ud.role = 'editor')))))
    AND ${switchOnSql("0", "oauth")}
    AND (?4 <> 'mcp' OR ${switchOnSql("?1", "mcp")})
    AND (?10 = '' OR EXISTS (SELECT 1 FROM settings k
                             WHERE k.domain_id = ?1 AND k.key = ?10 AND k.value = 'on'))
  RETURNING user_id, minute_calls, day_units`;

/** SQL: the usage row of this request's mark (statement 2). `?1` domain, `?2` handle hash, `?3` resource, `?4` mark. */
const MARKED = `EXISTS (SELECT 1 FROM oauth_usage o
                WHERE o.domain_id = ?1 AND o.resource = ?3 AND o.call_mark = ?4
                  AND o.user_id = (SELECT t.user_id FROM oauth_grants t
                                   WHERE t.domain_id = ?1 AND t.access_handle_hash = ?2))`;

/** The statements of one counted call, in their order. */
export function accessBatch(db: D1Database, call: CountedCall): D1PreparedStatement[] {
  const limit: Param[] = [
    call.domainId,
    call.handleHash,
    call.tokenHash,
    call.resource,
    call.scope,
    call.now,
    minuteOf(call.now),
    call.day,
    call.mark,
    call.writeSwitch ?? "",
    call.limits.perMinute,
    call.limits.perDay,
    call.limits.install,
    call.d1WriteBudget,
    callBudgetRows(call),
    call.heavy ? 1 : 0,
    call.now - HEAVY_OPEN_MS,
    call.limits.installHeavy,
  ];
  const marked: Param[] = [call.domainId, call.handleHash, call.resource, call.mark];
  return [
    db.prepare(LIMIT_SQL).bind(...limit),
    db
      .prepare(
        `INSERT INTO write_usage (day, oauth_units, api_rows, heavy_open, heavy_at)
         SELECT ?5, 1, ?6, ?7, CASE WHEN ?7 = 1 THEN ?8 ELSE 0 END
         WHERE ${MARKED}
         ON CONFLICT (day) DO UPDATE
           SET oauth_units = oauth_units + 1, api_rows = api_rows + excluded.api_rows,
               heavy_open = CASE WHEN ?7 = 0 THEN heavy_open
                                 WHEN heavy_at > ?9 THEN heavy_open + 1 ELSE 1 END,
               heavy_at = CASE WHEN ?7 = 1 THEN ?8 ELSE heavy_at END`,
      )
      .bind(
        ...marked,
        call.day,
        callRows(call),
        call.heavy ? 1 : 0,
        call.now,
        call.now - HEAVY_OPEN_MS,
      ),
    accessCheckStatement(db, {
      handleHash: call.handleHash,
      tokenHash: call.tokenHash,
      now: call.now,
      day: call.day,
      heavy: call.heavy,
    }),
  ];
}

/** The answer of `countCall()`. */
export interface CallCount {
  /** The counted row, or null when a check refused the call (and nothing was written). */
  counted: CountedRow | null;
  /** The grant of the handle with everything that decides the answer, or null (unknown). */
  check: AccessCheck | null;
  /** The rows that the batch read and wrote, from D1. */
  rowsRead: number;
  rowsWritten: number;
}

/** Runs the batch of one counted call. One D1 call. */
export async function countCall(db: D1Database, call: CountedCall): Promise<CallCount> {
  const results = await db.batch(accessBatch(db, call));
  const counted = (results[0]?.results[0] as CountedRow | undefined) ?? null;
  const check = (results[2]?.results[0] as AccessCheck | undefined) ?? null;
  let rowsRead = 0;
  let rowsWritten = 0;
  for (const r of results) {
    rowsRead += r.meta.rows_read ?? 0;
    rowsWritten += r.meta.rows_written ?? 0;
  }
  return { counted, check, rowsRead, rowsWritten };
}

/** What the count after a counted call writes (`settleStatements()`). */
export interface Settle {
  domainId: number;
  userId: number;
  resource: OAuthResource;
  /** The day of the limit statement. */
  day: number;
  /** The units of the call after the first one (`callUnits() - 1`). */
  units: number;
  /**
   * The change of today's `api_rows`: the rows that the call wrote and no statement counted,
   * minus the room that the limit statement kept (`WRITE_CALL_ROOM`). It can be below 0.
   */
  rows: number;
  /** The `heavy_at` that the limit statement set, to close the heavy call; else null. */
  heavyAt: number | null;
  /** The time of this count: a heavy call that is older than `HEAVY_OPEN_MS` is closed already. */
  now: number;
  /** The grant, and the app, whose `last_used_at` is more than an hour old; else null. */
  touchGrant: number | null;
  touchClient: number | null;
}

/**
 * The count after a counted call, in one more batch, or no statement when there is nothing to
 * write (a call that read at most 1,000 rows and wrote none, was not heavy, and has a fresh
 * `last_used_at`):
 *
 * 1. The usage row: the units after the first one (Q167, R129: a call can pass a limit only by
 *    this count), and `heavy_at` back to NULL when it is still this call's.
 * 2. `write_usage`: the same units for the install, the rows, and one open heavy call less.
 *    The rows are what the call wrote and no statement counted, the rows of this batch, minus
 *    the room of the limit statement. `api_rows` never goes below 0.
 * 3. and 4. `last_used_at` of the grant and of the app, at most one time an hour.
 */
export function settleStatements(db: D1Database, s: Settle): D1PreparedStatement[] {
  const units = Math.max(0, Math.trunc(s.units));
  const usage = units > 0 || s.heavyAt !== null;
  const touches = (s.touchGrant === null ? 0 : 1) + (s.touchClient === null ? 0 : 1);
  const base = Math.trunc(s.rows);
  if (!usage && touches === 0 && base === 0) return [];
  // The rows of this batch: the usage row, the `write_usage` row, and the touches.
  const own = (usage ? 1 : 0) + 1 + touches;
  // The count of the install goes down only for a call that it still holds: after 60 seconds
  // with no new heavy call the count started again at 0 (see `LIMIT_SQL`).
  const closed = s.heavyAt !== null && s.now - s.heavyAt < HEAVY_OPEN_MS ? 1 : 0;
  const rows = base + own;
  const out: D1PreparedStatement[] = [];
  if (usage) {
    out.push(
      db
        .prepare(
          `UPDATE oauth_usage
           SET day_units = CASE WHEN usage_day = ?4 THEN day_units + ?5 ELSE day_units END,
               heavy_at = CASE WHEN heavy_at = ?6 THEN NULL ELSE heavy_at END
           WHERE domain_id = ?1 AND user_id = ?2 AND resource = ?3`,
        )
        .bind(s.domainId, s.userId, s.resource, s.day, units, s.heavyAt),
    );
  }
  out.push(
    db
      .prepare(
        `INSERT INTO write_usage (day, oauth_units, api_rows) VALUES (?1, ?2, MAX(0, ?3))
         ON CONFLICT (day) DO UPDATE
           SET oauth_units = oauth_units + excluded.oauth_units,
               api_rows = MAX(0, api_rows + ?3),
               heavy_open = MAX(0, heavy_open - ?4)`,
      )
      .bind(s.day, units, rows, closed),
  );
  const hourAgo = s.now - 60 * 60 * 1000;
  if (s.touchGrant !== null) {
    out.push(
      db
        .prepare(
          `UPDATE oauth_grants SET last_used_at = ?3
           WHERE domain_id = ?1 AND id = ?2 AND (last_used_at IS NULL OR last_used_at < ?4)`,
        )
        .bind(s.domainId, s.touchGrant, s.now, hourAgo),
    );
  }
  if (s.touchClient !== null) {
    out.push(
      db
        .prepare(
          `UPDATE oauth_clients SET last_used_at = ?2
           WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at < ?3)`,
        )
        .bind(s.touchClient, s.now, hourAgo),
    );
  }
  return out;
}
