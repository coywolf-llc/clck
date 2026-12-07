import { clearSharedPayload } from "../share-payload";

/** Calls the admin API. Same origin, session cookie, JSON in and out. */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** For `429`: when to try again (ISO 8601), from the answer. */
    readonly retryAt: string | null = null,
    /**
     * The place of the problem when the answer names one, for example `max_clicks` or
     * `targeting.rules.2.countries`, so a form can show the message at its field.
     */
    readonly field: string | null = null,
    /** For `unsafe_destination` (Safe Browsing): the threat type that Google lists. */
    readonly threat: string | null = null,
    /**
     * For a refused authorization request of an app (Phase 6, the approval screen): the address
     * of the app that the server checked, with the error, for "Go back to the app". Only a
     * request whose redirect address passed the server's checks has one.
     */
    readonly redirectTo: string | null = null,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

/** The most requests of one change that the server does in steps (`apiSteps()`). */
export const STEPS_MAX = 50;

/**
 * Sends the same request again while the server answers `202 { done: false }`: a removal of a
 * user, a role, or a domain ends its app grants in counted steps (Phase 6), at most 100 grants
 * in one request. Returns the last answer. After `STEPS_MAX` requests it stops with an error,
 * and the same action goes on from where it stopped.
 */
export async function apiSteps<T>(
  path: string,
  options: RequestOptions,
  /** Called after each `202` with the grants that are left, so a screen can show the progress. */
  onStep?: (grantsLeft: number) => void,
): Promise<T> {
  for (let step = 0; step < STEPS_MAX; step++) {
    const answer = await apiFetch<T>(path, options);
    const step202 = answer as { done?: unknown; grantsLeft?: unknown } | undefined;
    if (step202?.done !== false) return answer;
    if (onStep && typeof step202.grantsLeft === "number") onStep(step202.grantsLeft);
  }
  throw new ApiError(
    409,
    "steps_left",
    "Part of the change is done, and app approvals are left to end. Do it again to go on.",
  );
}

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  // A change can change a report (a new link, a new destination, a removed domain).
  if (method !== "GET") clearReportCache();
  // A link that an app shared waits for no other person who signs in on this browser.
  if (path === "/auth/sign-out") clearSharedPayload();
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  };
  if (method !== "GET") {
    init.headers = { Accept: "application/json", "Content-Type": "application/json" };
    init.body = JSON.stringify(options.body ?? {});
  }
  if (options.signal) init.signal = options.signal;
  const res = await fetch(`/admin/api${path}`, init);
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const redirectTo = (data as { redirect_to?: unknown } | null)?.redirect_to;
    const error = (
      data as {
        error?: {
          code?: string;
          message?: string;
          retryAt?: unknown;
          field?: unknown;
          threat?: unknown;
        };
      } | null
    )?.error;
    // A 429 gives the time to try again in the body (the import) or in `Retry-After`, in
    // seconds (the write budget of links with channels, Q79).
    const after = Number(res.headers.get("Retry-After"));
    const retryAt =
      typeof error?.retryAt === "string"
        ? error.retryAt
        : Number.isFinite(after) && after > 0
          ? new Date(Date.now() + after * 1000).toISOString()
          : null;
    throw new ApiError(
      res.status,
      error?.code ?? "error",
      error?.message ?? "Something went wrong. Try again.",
      retryAt,
      typeof error?.field === "string" ? error.field : null,
      typeof error?.threat === "string" ? error.threat : null,
      typeof redirectTo === "string" ? redirectTo : null,
    );
  }
  return data as T;
}

/**
 * Reports (docs/plan-phase-2.md, section 3): the server sends them with `no-store`, and the
 * admin keeps each result in the memory of the tab for 60 seconds at most. So a change of
 * screen and back reads nothing from D1. A reload of the page, or any change made in the
 * admin, reads again. Nothing is written to browser storage.
 */
export const REPORT_CACHE_MS = 60_000;
const REPORT_CACHE_MAX = 40;
const reportCache = new Map<string, { at: number; value: unknown }>();
/** Goes up at each clear, so an answer that was on its way during a change is not kept. */
let cacheGeneration = 0;

export function clearReportCache(): void {
  cacheGeneration++;
  reportCache.clear();
  listCache.clear();
}

/**
 * The last answer of each links list (its path: the domain and the filters), kept in memory
 * so that a list that was shown before shows again at once while it reads again. Every
 * change through the API (any request that is not a GET, sign-out included) clears it.
 */
const LIST_CACHE_MS = 5 * 60_000;
const LIST_CACHE_MAX = 30;
const listCache = new Map<string, { at: number; value: unknown }>();

/** The last answer of a list, when it is younger than five minutes. */
export function peekList<T>(path: string): T | null {
  const hit = listCache.get(path);
  if (!hit) return null;
  if (Date.now() - hit.at >= LIST_CACHE_MS) {
    listCache.delete(path);
    return null;
  }
  return hit.value as T;
}

/** Forgets the answer of a list, for example after its read failed. */
export function forgetList(path: string): void {
  listCache.delete(path);
}

/** The number that a change through the API increases; see `rememberList()`. */
export function cacheGenerationNow(): number {
  return cacheGeneration;
}

/**
 * Keeps the answer of a list. `generation` is `cacheGenerationNow()` from before the request:
 * an answer that a change may have made stale is not kept.
 */
export function rememberList(path: string, value: unknown, generation: number): void {
  if (generation !== cacheGeneration) return;
  listCache.delete(path);
  if (listCache.size >= LIST_CACHE_MAX) {
    const oldest = listCache.keys().next().value;
    if (oldest !== undefined) listCache.delete(oldest);
  }
  listCache.set(path, { at: Date.now(), value });
}

/** A GET of a report, from the 60-second memory when it is there. Errors are not kept. */
export async function apiReport<T>(
  path: string,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const now = Date.now();
  for (const [key, entry] of reportCache) {
    if (now - entry.at >= REPORT_CACHE_MS) reportCache.delete(key);
  }
  const hit = reportCache.get(path);
  if (hit) return hit.value as T;
  const generation = cacheGeneration;
  const value = await apiFetch<T>(path, options);
  if (generation !== cacheGeneration) return value;
  if (reportCache.size >= REPORT_CACHE_MAX) {
    const oldest = reportCache.keys().next().value;
    if (oldest !== undefined) reportCache.delete(oldest);
  }
  reportCache.set(path, { at: Date.now(), value });
  return value;
}

/** The message to show for any error. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof DOMException && error.name === "NotAllowedError") {
    return "The passkey request was cancelled or timed out.";
  }
  return "Something went wrong. Check your connection and try again.";
}
