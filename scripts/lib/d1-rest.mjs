// D1 `query` calls with the setup token, for the command-line importer (docs/plan-phase-2.md,
// Task 13, Q41).
//
// - The token comes from CLOUDFLARE_API_TOKEN in the owner's shell. It is never stored,
//   printed, or put in an error: every text that comes back from Cloudflare has the token
//   removed before it is used.
// - Every call has a timeout. Nothing is retried, so a write is never sent twice.
// - `fetch` can be replaced, so tests never call the real API.
// - The object that `createD1Rest()` returns has the parts of the D1 binding that
//   src/importers/write.ts uses: `prepare(sql).bind(...)` with `first()`, `all()`, and
//   `run()`, and `batch()`. So the CLI runs the same code as the Worker. Only the way a
//   statement reaches D1 differs.
//
// Two facts that the import statements need are not written in the documentation of the
// `query` endpoint: that a batch runs as one transaction (the Worker's `batch()` does), and
// that a number in `params` is bound as a number (the reference lists `params` as strings).
// The CLI does not take them on trust: `checkParamTypes()` and `checkBatchRollback()` test
// both on the owner's database before the first read and the first write.

import { CF_API } from "./cf-api.mjs";

export const D1_TIMEOUT_MS = 30_000;
/**
 * The Cloudflare API allows 1,200 requests in 5 minutes for a user. One request every
 * 260 ms stays under it (about 1,150), so a long import is not stopped by that limit.
 */
export const D1_MIN_INTERVAL_MS = 260;

const ACCOUNT_ID = /^[a-f0-9]{32}$/;
const DATABASE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const INVALID_TOKEN_CODES = new Set([1000, 1001]);
const PERMISSION_CODES = new Set([10000, 9109]);

/**
 * A failed D1 call. `kind`: `timeout` and `network` (the call may or may not have run),
 * `invalid_token`, `permission`, `rate_limited`, `query` (D1 refused a statement; a batch is
 * then rolled back), or `unknown`.
 */
export class D1RestError extends Error {
  constructor(kind, status, message, code = null) {
    super(message);
    this.name = "D1RestError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

/** A value that D1 can bind: a finite number, a string, or null. */
function param(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  throw new TypeError("A D1 parameter is a number, a string, or null.");
}

/** A D1 result in the shape of the binding's `D1Result`. */
function toResult(r) {
  return {
    success: true,
    results: Array.isArray(r?.results) ? r.results : [],
    meta: typeof r?.meta === "object" && r.meta !== null ? r.meta : {},
  };
}

/**
 * A D1 database over the `query` endpoint of the Cloudflare API, with the parts of the
 * binding that the import uses.
 */
export function createD1Rest(
  token,
  {
    accountId,
    databaseId,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = D1_TIMEOUT_MS,
    minIntervalMs = D1_MIN_INTERVAL_MS,
    clock = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error("A Cloudflare API token is needed.");
  }
  if (!ACCOUNT_ID.test(accountId ?? "")) throw new Error("The account ID is not valid.");
  if (!DATABASE_ID.test(databaseId ?? "")) throw new Error("The database ID is not valid.");
  const url = `${CF_API}/accounts/${accountId}/d1/database/${databaseId}/query`;

  /** A text from Cloudflare, without the token, and short. */
  const clean = (text) =>
    String(text ?? "")
      .split(token)
      .join("[token]")
      .slice(0, 500);

  let last = 0;
  async function pace() {
    const wait = last + minIntervalMs - clock();
    if (wait > 0) await sleep(wait);
    last = clock();
  }

  async function post(body) {
    await pace();
    let res;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new D1RestError("timeout", 504, "Cloudflare did not answer in time.");
      }
      throw new D1RestError("network", 502, "Could not reach the Cloudflare API.");
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.ok && data?.success === true && Array.isArray(data.result)) {
      const failed = data.result.find((r) => r?.success === false);
      if (failed) {
        throw new D1RestError(
          "query",
          res.status,
          clean(failed.error ?? "D1 refused a statement."),
        );
      }
      return data.result;
    }
    const envelope =
      typeof data === "object" && data !== null && Array.isArray(data.errors) ? data : null;
    if (res.status === 429) {
      throw new D1RestError(
        "rate_limited",
        429,
        "The Cloudflare API limits how many requests a token sends. Wait 5 minutes.",
      );
    }
    if (!envelope) {
      throw new D1RestError(
        "unknown",
        res.status,
        `Cloudflare answered with status ${res.status}.`,
      );
    }
    const first = envelope.errors[0];
    const code = typeof first?.code === "number" ? first.code : null;
    const message = clean(
      (typeof first?.message === "string" && first.message.trim()) ||
        `Cloudflare answered with status ${res.status}.`,
    );
    if (code !== null && INVALID_TOKEN_CODES.has(code)) {
      throw new D1RestError(
        "invalid_token",
        res.status,
        "Cloudflare does not accept the token.",
        code,
      );
    }
    if (code !== null && PERMISSION_CODES.has(code)) {
      throw new D1RestError("permission", res.status, message, code);
    }
    // D1 answers 400 for a statement that it refused (a constraint, a syntax error).
    if (res.status === 400) throw new D1RestError("query", res.status, message, code);
    throw new D1RestError("unknown", res.status, message, code);
  }

  function statement(sql, params) {
    const one = async () => {
      const result = await post({ sql, params });
      if (result.length !== 1) {
        throw new D1RestError("unknown", 502, "Cloudflare returned an unexpected answer.");
      }
      return toResult(result[0]);
    };
    return {
      sql,
      params,
      bind: (...values) => statement(sql, values.map(param)),
      all: one,
      run: one,
      async first(column) {
        const row = (await one()).results[0] ?? null;
        if (column === undefined || row === null) return row;
        return row[column] ?? null;
      },
    };
  }

  return {
    prepare: (sql) => statement(sql, []),
    /** One request with every statement. D1 runs them in order, as one transaction. */
    async batch(statements) {
      if (statements.length === 0) return [];
      const result = await post({
        batch: statements.map((s) => ({ sql: s.sql, params: s.params })),
      });
      if (result.length !== statements.length) {
        throw new D1RestError("unknown", 502, "Cloudflare returned an unexpected answer.");
      }
      return result.map(toResult);
    },
  };
}

/**
 * True when D1 binds a number as a number, and null as NULL. The import statements compare
 * bound numbers with numbers (the budget gate, the counters of a run). A number bound as text
 * would make those comparisons wrong. Read-only.
 */
export async function checkParamTypes(db) {
  const row = await db
    .prepare("SELECT typeof(?1) AS n, typeof(?2) AS z, typeof(?3) AS t")
    .bind(7, null, "x")
    .first();
  return (row?.n === "integer" || row?.n === "real") && row?.z === "null" && row?.t === "text";
}

const CHECK_KEY = "import_batch_check";

/**
 * True when D1 rolls back a batch whose second statement fails: the first statement writes a
 * settings row of the install, the second breaks the CHECK of `write_usage.clicks_stopped`.
 * When the batch is one transaction, nothing stays. When it is not, the row is deleted again
 * and the answer is false: the import then writes nothing, because its budget gate needs a
 * batch that is one transaction. A failure of the call itself is thrown.
 */
export async function checkBatchRollback(db, marker) {
  let refused = false;
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO settings (domain_id, key, value) VALUES (0, '${CHECK_KEY}', ?1)
           ON CONFLICT (domain_id, key) DO UPDATE SET value = excluded.value`,
        )
        .bind(marker),
      db.prepare("INSERT INTO write_usage (day, clicks_stopped) VALUES (-1, 2)"),
    ]);
  } catch (error) {
    // The local D1 of wrangler throws its own error type for a refused statement.
    const statementRefused =
      error instanceof D1RestError
        ? error.kind === "query"
        : /CHECK constraint failed/i.test(String(error?.message));
    if (!statementRefused) throw error;
    refused = true;
  }
  const row = await db
    .prepare(`SELECT value FROM settings WHERE domain_id = 0 AND key = '${CHECK_KEY}'`)
    .first();
  if (refused && row === null) return true;
  await db.prepare(`DELETE FROM settings WHERE domain_id = 0 AND key = '${CHECK_KEY}'`).run();
  if (!refused) await db.prepare("DELETE FROM write_usage WHERE day = -1").run();
  return false;
}
