import { dayOf } from "../../shared/day";
import { readConfig } from "../config";
import { meterRows } from "../db/meter";
import { WRITE_CALL_ROOM } from "../db/oauth-usage";
import { changeApiRows, reserveApiRows } from "../db/write-usage";
import type { AppEnv } from "../env";
import { budgetReached } from "./create-many";

/**
 * The write budget of a write with an API token (Phase 6 review, C2: `POST`, `PATCH`, and
 * `DELETE` of the REST API, and `shorturl` of the YOURLS API). Before, such a write was not
 * counted, so a script in a loop could push the account past the D1 limit of the day, where no
 * query runs and every redirect fails.
 *
 * 1. Before the write, one statement keeps the room of the largest write (`WRITE_CALL_ROOM`)
 *    and the rows of the two statements here in today's `write_usage.api_rows`, only while they
 *    fit in the full `D1_WRITE_BUDGET`. When they do not fit, the answer is `429
 *    budget_reached` with `Retry-After` at 00:00 UTC, and nothing is written. The room is kept
 *    in the same statement as the check, so requests at the same time cannot pass together.
 * 2. The write runs on a metered binding (src/db/meter.ts).
 * 3. After it, one statement puts the rows that it really wrote in place of the room. A write
 *    that counts its own rows (channel links, bulk create) is not counted again. When this
 *    statement fails, it runs one more time after the response, and then the room stays
 *    counted: more, never less.
 *
 * With `D1_WRITE_BUDGET=0` (the Workers Paid plan values) there is no budget: nothing is kept,
 * and no write is refused. The rows that the write wrote are still counted, after the response
 * (`ctx.waitUntil()`), so a change back to the Free plan values sees the rows of the day. An
 * OAuth token has the same rule inside its limit statement (src/db/oauth-usage.ts).
 */

/**
 * The rows around the write that its meter does not see: the two statements of
 * `withWriteRoom()` itself (one `write_usage` row each), and `last_used_at` of the API token,
 * which the check of the token writes at most one time an hour. So the count is exact for the
 * first write of an hour, and 1 row high for the others: more, never less.
 */
export const WRITE_ROOM_OWN_ROWS = 3;

export async function withWriteRoom<T>(
  env: AppEnv,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  now: number,
  run: (db: D1Database) => Promise<T>,
): Promise<T> {
  const budget = readConfig(env).d1WriteBudget;
  const db = env.DB;
  const day = dayOf(now);
  if (budget === 0) {
    const paid = meterRows(db);
    try {
      return await run(paid.db);
    } finally {
      // The rows of the write and the row of this statement. A failure is dropped: without a
      // budget, no limit reads the number.
      const rows = paid.rowsUncounted();
      if (rows > 0) {
        ctx.waitUntil(
          changeApiRows(db, day, rows + 1)
            .run()
            .catch(() => {}),
        );
      }
    }
  }
  if (!(await reserveApiRows(db, day, budget, WRITE_CALL_ROOM + WRITE_ROOM_OWN_ROWS))) {
    throw budgetReached(now);
  }
  const meter = meterRows(db);
  try {
    return await run(meter.db);
  } finally {
    const change = meter.rowsUncounted() - WRITE_CALL_ROOM;
    if (change !== 0) {
      try {
        await changeApiRows(db, day, change).run();
      } catch {
        // One more time after the response. Nothing is logged.
        ctx.waitUntil(
          changeApiRows(db, day, change)
            .run()
            .catch(() => {}),
        );
      }
    }
  }
}
