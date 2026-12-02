import {
  type AccessCheck,
  accessCheckStatement,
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
 *    through the grant and has every check as a subquery, so a call that any check refuses
 *    writes nothing.
 * 2. and 3. `last_used_at` of the grant and of the app, at most one time an hour, only when
 *    statement 1 wrote this request's random mark.
 * 4. The install counter (`write_usage.oauth_units` and `api_rows`), only when statement 1
 *    wrote the mark: 1 unit, and the rows of the call (`API_ROWS_PER_CALL`, and 1 for each
 *    `last_used_at` that statements 2 and 3 wrote now).
 * 5. The reason: the grant with everything that decides the answer (`ACCESS_CHECK_SQL`).
 */

/** The limits of one user on one domain and one resource, and of the install (Q167). */
export interface CallLimits {
  /** Counted calls in one minute. */
  perMinute: number;
  /** Units in one UTC day. */
  perDay: number;
  /** Units of every app call of the install in one UTC day. */
  install: number;
}

/**
 * The numbers of section 3, "The call limit". The Free plan values apply when
 * `D1_WRITE_BUDGET` is not `0`. These are limits of the server, constants in the code.
 */
export const CALL_LIMITS = {
  free: {
    mcp: { perMinute: 10, perDay: 200, install: 1_000 },
    api: { perMinute: 30, perDay: 300, install: 1_000 },
  },
  paid: {
    mcp: { perMinute: 10, perDay: 200, install: 100_000 },
    api: { perMinute: 60, perDay: 2_000, install: 100_000 },
  },
} as const satisfies Record<"free" | "paid", Record<OAuthResource, CallLimits>>;

/** The limits of a resource for an install with this `D1_WRITE_BUDGET` (`0`: the Paid values). */
export function callLimits(d1WriteBudget: number, resource: OAuthResource): CallLimits {
  return CALL_LIMITS[d1WriteBudget === 0 ? "paid" : "free"][resource];
}

/**
 * The rows that one counted call adds to `write_usage.api_rows`: the usage row and the
 * `write_usage` row (measured on the local D1, docs/plan-phase-6.md, "Build notes", Task 2).
 * The first call of an hour adds 1 for `last_used_at` of the grant and 1 for the app's.
 */
export const API_ROWS_PER_CALL = 2;

/** One unit for each 1,000 rows that a call read after the first 1,000 (Q167). */
export function afterCountUnits(rowsRead: number): number {
  if (!Number.isFinite(rowsRead) || rowsRead <= 1_000) return 0;
  return Math.floor((rowsRead - 1_000) / 1_000);
}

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
 * `D1_WRITE_BUDGET`, `?15` rows of a call.
 */
const LIMIT_SQL = `UPDATE oauth_usage
  SET minute_calls = CASE WHEN minute_start = ?7 THEN minute_calls + 1 ELSE 1 END,
      minute_start = ?7,
      day_units = CASE WHEN usage_day = ?8 THEN day_units + 1 ELSE 1 END,
      usage_day = ?8,
      call_mark = ?9
  WHERE domain_id = ?1 AND resource = ?4
    AND user_id = (
      SELECT g.user_id FROM oauth_grants g
        JOIN oauth_clients c ON c.id = g.client_id
        JOIN users u ON u.id = g.user_id
      WHERE g.domain_id = ?1 AND g.access_handle_hash = ?2 AND g.resource = ?4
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
    AND (minute_start <> ?7 OR minute_calls < ?11)
    AND (usage_day <> ?8 OR day_units < ?12)
    AND COALESCE((SELECT x.oauth_units FROM write_usage x WHERE x.day = ?8), 0) < ?13
    AND (?14 = 0
         OR COALESCE((SELECT y.click_rows + y.import_rows + y.cron_rows + y.api_rows
                      FROM write_usage y WHERE y.day = ?8), 0) + ?15 <= ?14)
  RETURNING user_id, minute_calls, day_units`;

/** SQL: the usage row of this request's mark (statements 2 to 4). `?1` domain, `?2` handle hash, `?3` resource, `?4` mark. */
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
    API_ROWS_PER_CALL,
  ];
  const marked: Param[] = [call.domainId, call.handleHash, call.resource, call.mark];
  const hourAgo = call.now - 60 * 60 * 1000;
  return [
    db.prepare(LIMIT_SQL).bind(...limit),
    db
      .prepare(
        `UPDATE oauth_grants SET last_used_at = ?5
         WHERE domain_id = ?1 AND access_handle_hash = ?2
           AND (last_used_at IS NULL OR last_used_at < ?6) AND ${MARKED}`,
      )
      .bind(...marked, call.now, hourAgo),
    db
      .prepare(
        `UPDATE oauth_clients SET last_used_at = ?5
         WHERE id = (SELECT t.client_id FROM oauth_grants t
                     WHERE t.domain_id = ?1 AND t.access_handle_hash = ?2)
           AND (last_used_at IS NULL OR last_used_at < ?6) AND ${MARKED}`,
      )
      .bind(...marked, call.now, hourAgo),
    // The rows of the touches are counted when they were written now (a call at the same
    // millisecond may count them two times: more, never less).
    db
      .prepare(
        `INSERT INTO write_usage (day, oauth_units, api_rows)
         SELECT ?5, 1,
           ?6 + (SELECT COUNT(*) FROM oauth_grants t
                 WHERE t.domain_id = ?1 AND t.access_handle_hash = ?2 AND t.last_used_at = ?7)
              + (SELECT COUNT(*) FROM oauth_clients c
                 WHERE c.id = (SELECT t.client_id FROM oauth_grants t
                               WHERE t.domain_id = ?1 AND t.access_handle_hash = ?2)
                   AND c.last_used_at = ?7)
         WHERE ${MARKED}
         ON CONFLICT (day) DO UPDATE
           SET oauth_units = oauth_units + 1, api_rows = api_rows + excluded.api_rows`,
      )
      .bind(...marked, call.day, API_ROWS_PER_CALL, call.now),
    accessCheckStatement(db, {
      handleHash: call.handleHash,
      tokenHash: call.tokenHash,
      now: call.now,
      day: call.day,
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
  const check = (results[4]?.results[0] as AccessCheck | undefined) ?? null;
  let rowsRead = 0;
  let rowsWritten = 0;
  for (const r of results) {
    rowsRead += r.meta.rows_read ?? 0;
    rowsWritten += r.meta.rows_written ?? 0;
  }
  return { counted, check, rowsRead, rowsWritten };
}

/**
 * The after-count of a call that read more than 1,000 rows (Q167): `units` more on the usage
 * row of today and on `write_usage.oauth_units`, with the rows of the two statements in
 * `api_rows`. One more batch. A call can pass a limit only by this count (R129).
 */
export function afterCountStatements(
  db: D1Database,
  a: { domainId: number; userId: number; resource: OAuthResource; day: number; units: number },
): D1PreparedStatement[] {
  const units = Math.max(0, Math.trunc(a.units));
  return [
    db
      .prepare(
        `UPDATE oauth_usage SET day_units = day_units + ?5
         WHERE domain_id = ?1 AND user_id = ?2 AND resource = ?3 AND usage_day = ?4`,
      )
      .bind(a.domainId, a.userId, a.resource, a.day, units),
    db
      .prepare(
        `INSERT INTO write_usage (day, oauth_units, api_rows) VALUES (?1, ?2, ?3)
         ON CONFLICT (day) DO UPDATE
           SET oauth_units = oauth_units + excluded.oauth_units,
               api_rows = api_rows + excluded.api_rows`,
      )
      .bind(a.day, units, API_ROWS_PER_CALL),
  ];
}
