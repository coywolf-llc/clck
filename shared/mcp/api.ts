/**
 * What the MCP tools need from the outside (docs/plan-phase-5.md, section 3, "MCP script"):
 * a client of the REST API of one domain, and a call limit. The tools get both injected, so
 * this folder has no runtime API. scripts/mcp.mjs gives a client over `fetch` to
 * `https://<domain>/api/v1` and a limit kept in a state file. The hosted endpoint
 * (src/mcp/, Phase 6) gives a client that calls the services of the Worker for its caller,
 * and a limit that is the counted check of the OAuth token.
 */

/**
 * A request of a tool. There is no `DELETE`: no tool deletes a link (Q144). `path` is the
 * part after `/api/v1`, made by the tool from checked values only.
 */
export interface ApiRequest {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Readonly<Record<string, string>>;
  body?: Readonly<Record<string, unknown>>;
}

/** The answer of the REST API: its status and its JSON body (null when it had none). */
export interface ApiAnswer {
  status: number;
  body: unknown;
}

/**
 * The tool call that made a request: its name, and its arguments as they passed the tool's
 * input schema. A client that runs the services itself (the hosted endpoint) picks the service
 * by `tool`, takes an ID from `args`, and every other value from the request: the query and the
 * body are built by the tool (tools.ts), so the limits of a list and the three fields of an
 * update hold for every client. The script's client sends the request and ignores this.
 */
export interface ToolCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** One request to the REST API of the domain, with the token of the client. */
export interface ApiClient {
  /** `call` is always given by the tools; a caller of its own (a test) may leave it out. */
  request(request: ApiRequest, signal: AbortSignal, call?: ToolCall): Promise<ApiAnswer>;
}

/**
 * A request that got no answer that can be used. The client throws it; the tool result is an
 * error with the code and the message. The message is a fixed text of the client.
 */
export class ApiFailure extends Error {
  readonly code: "timeout" | "redirect" | "too_large" | "network" | "not_json";
  constructor(code: ApiFailure["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The answer of the call limit. A refused call sends no request. The script uses `call_limit`
 * and `state_error`. The hosted endpoint also uses `install_limit`, `budget_reached`, and
 * `try_again` (each with the seconds to wait), and `forbidden` (the role of the user does not
 * allow the tool now).
 */
export type LimitAnswer =
  | { ok: true }
  | { ok: false; code: "call_limit"; message: string; retryAfterSeconds: number }
  | {
      ok: false;
      code: "install_limit" | "budget_reached" | "try_again";
      message: string;
      retryAfterSeconds: number;
    }
  | { ok: false; code: "state_error" | "forbidden"; message: string };

/** Counts one tool call, or refuses it. It is called only for a call that sends a request. */
export interface CallLimiter {
  take(): Promise<LimitAnswer>;
}

/** The limits of a call limiter (Q150). */
export interface CallLimits {
  perMinute: number;
  perDay: number;
}

export const DEFAULT_LIMITS: CallLimits = { perMinute: 10, perDay: 200 };
export const LIMIT_RANGES = {
  perMinute: { min: 1, max: 60 },
  perDay: { min: 1, max: 5000 },
} as const;

/**
 * The count of the call limit: the UTC day, the calls of that day, and the times of the calls
 * of the last minute. No token, no URL, no link data.
 */
export interface CallCount {
  v: 1;
  day: string;
  count: number;
  recent: number[];
}

const MINUTE = 60_000;

/** A count that is read from storage, or null when its form is not this one. */
export function parseCallCount(value: unknown): CallCount | null {
  if (typeof value !== "object" || value === null) return null;
  const c = value as Record<string, unknown>;
  if (c.v !== 1 || typeof c.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.day)) return null;
  if (!Number.isSafeInteger(c.count) || (c.count as number) < 0) return null;
  if (!Array.isArray(c.recent) || c.recent.length > 1000) return null;
  if (!c.recent.every((t) => Number.isSafeInteger(t) && t >= 0)) return null;
  if (Object.keys(c).length !== 4) return null;
  return { v: 1, day: c.day, count: c.count as number, recent: c.recent as number[] };
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A refusal of `takeCall`. `store` is the count to store, when the clock went back. */
export type CallRefusal = Extract<LimitAnswer, { code: "call_limit" }> & { store?: CallCount };

/**
 * Takes one call from a count: the new count, or the refusal with the seconds until the next
 * call can run.
 *
 * A clock that went back: a stored time in the future counts as `now`, so the calls still
 * count for one full minute and never longer. A refusal then has the count with those times
 * in `store`, and the caller stores it: without that, the times would count as `now` again at
 * every call, until the old time is reached. A stored day that is later than today keeps its
 * count and its day, so the day limit does not get looser.
 */
export function takeCall(
  count: CallCount | null,
  now: number,
  limits: CallLimits,
): { ok: true; count: CallCount } | CallRefusal {
  const today = dayOf(now);
  // Days in the form YYYY-MM-DD compare as texts.
  const counted = count !== null && count.day >= today;
  const day = counted ? count.day : today;
  const used = counted ? count.count : 0;
  const stored = count?.recent ?? [];
  const recent = stored
    .map((t) => Math.min(t, now))
    .filter((t) => t > now - MINUTE)
    .sort((a, b) => a - b);
  const store: { store?: CallCount } = stored.some((t) => t > now)
    ? { store: { v: 1, day, count: used, recent } }
    : {};
  if (used >= limits.perDay) {
    const next = Date.parse(`${today}T00:00:00Z`) + 24 * 60 * MINUTE;
    const seconds = Math.max(1, Math.ceil((next - now) / 1000));
    return {
      ok: false,
      code: "call_limit",
      message: `The MCP script allows ${limits.perDay} calls a day (UTC), and they are used. The next call can run after 00:00 UTC, in ${seconds} seconds. This is a courtesy limit of the script.`,
      retryAfterSeconds: seconds,
      ...store,
    };
  }
  if (recent.length >= limits.perMinute) {
    const oldest = recent[recent.length - limits.perMinute] ?? now;
    const seconds = Math.max(1, Math.ceil((oldest + MINUTE - now) / 1000));
    return {
      ok: false,
      code: "call_limit",
      message: `The MCP script allows ${limits.perMinute} calls a minute, and they are used. The next call can run in ${seconds} seconds. This is a courtesy limit of the script.`,
      retryAfterSeconds: seconds,
      ...store,
    };
  }
  return { ok: true, count: { v: 1, day, count: used + 1, recent: [...recent, now] } };
}
