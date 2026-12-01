import type { AdminPermissionId } from "../../shared/cloudflare";

/**
 * A small client for the Cloudflare API (api.cloudflare.com/client/v4).
 *
 * Rules:
 * - It runs only when the owner set the CF_API_TOKEN secret, and only for owner actions.
 * - The token is sent in the Authorization header and nowhere else. It is never logged,
 *   never put in an error message, and never returned to the browser.
 * - Every call has a timeout. Nothing is retried, so a write is never sent twice.
 * - `fetch` can be replaced, so tests never call the real API.
 */

export const CF_API = "https://api.cloudflare.com/client/v4";
export const CF_TIMEOUT_MS = 10_000;

export type CfFetch = (input: string, init: RequestInit) => Promise<Response>;

export type CfErrorKind =
  | "permission"
  | "invalid_token"
  | "not_found"
  | "timeout"
  | "network"
  | "api"
  | "unknown";

/** An error from the Cloudflare API, safe to show to the owner. */
export class CfError extends Error {
  constructor(
    readonly kind: CfErrorKind,
    readonly status: number,
    message: string,
    readonly code: number | null = null,
    readonly permission: AdminPermissionId | null = null,
  ) {
    super(message);
  }
}

export interface CfCallOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** The admin token permission that this call needs, for a clear error when it is missing. */
  permission?: AdminPermissionId;
}

export interface CfResult<T> {
  result: T;
  resultInfo?: { page?: number; total_pages?: number; count?: number; total_count?: number };
}

interface Envelope {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: unknown;
  result_info?: CfResult<unknown>["resultInfo"];
}

// Cloudflare error codes: 1000 and 1001 = invalid token; 10000 = authentication error
// (the token lacks the permission); 9109 = not allowed to access the resource. Only these
// codes, in a JSON envelope, mean "permission". A bare 401 or 403 does not.
const INVALID_TOKEN_CODES = new Set([1000, 1001]);
const PERMISSION_CODES = new Set([10000, 9109]);

function clip(text: string): string {
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

export class CfClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: CfFetch = (input, init) => fetch(input, init),
    private readonly timeoutMs = CF_TIMEOUT_MS,
  ) {}

  async call<T>(method: string, path: string, options: CfCallOptions = {}): Promise<CfResult<T>> {
    const url = new URL(`${CF_API}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(this.timeoutMs) };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url.href, init);
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new CfError("timeout", 504, "Cloudflare did not answer in time. Try again.");
      }
      throw new CfError("network", 502, "Could not reach the Cloudflare API. Try again.");
    }
    let data: Envelope | null = null;
    try {
      data = (await res.json()) as Envelope;
    } catch {
      data = null;
    }
    if (res.ok && data && data.success === true) {
      return {
        result: data.result as T,
        ...(data.result_info ? { resultInfo: data.result_info } : {}),
      };
    }
    throw toError(res.status, data, options.permission ?? null);
  }

  get<T>(path: string, options?: CfCallOptions) {
    return this.call<T>("GET", path, options);
  }
  post<T>(path: string, options?: CfCallOptions) {
    return this.call<T>("POST", path, options);
  }
  put<T>(path: string, options?: CfCallOptions) {
    return this.call<T>("PUT", path, options);
  }
  patch<T>(path: string, options?: CfCallOptions) {
    return this.call<T>("PATCH", path, options);
  }
  delete<T>(path: string, options?: CfCallOptions) {
    return this.call<T>("DELETE", path, options);
  }

  /** Every page of a list endpoint that uses `page` and `per_page`, up to `maxPages`. */
  async listAll<T>(path: string, options: CfCallOptions = {}, perPage = 50, maxPages = 20) {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { result, resultInfo } = await this.get<T[]>(path, {
        ...options,
        query: { ...options.query, page, per_page: perPage },
      });
      out.push(...(result ?? []));
      const total = resultInfo?.total_pages ?? 1;
      if (page >= total || (result ?? []).length < perPage) break;
    }
    return out;
  }
}

function toError(
  status: number,
  data: Envelope | null,
  permission: AdminPermissionId | null,
): CfError {
  // Only a JSON envelope from the Cloudflare API says what went wrong. A block page, an
  // empty body, or other text (401, 403, 429, 5xx from a proxy or the edge) says nothing
  // about the token's permissions, so it is "unknown". Callers treat unknown as unsafe.
  const envelope =
    typeof data === "object" && data !== null && Array.isArray(data.errors) ? data : null;
  if (!envelope) {
    return new CfError("unknown", status, `Cloudflare answered with status ${status}.`);
  }
  const first = envelope.errors?.[0];
  const code = typeof first?.code === "number" ? first.code : null;
  const message = typeof first?.message === "string" ? first.message.trim() : "";
  const text = clip(message || `Cloudflare answered with status ${status}.`);
  if (code !== null && INVALID_TOKEN_CODES.has(code)) {
    return new CfError(
      "invalid_token",
      status,
      "Cloudflare does not accept the token. Check CF_API_TOKEN.",
      code,
    );
  }
  if (code !== null && PERMISSION_CODES.has(code)) {
    return new CfError("permission", status, text, code, permission);
  }
  if (status === 404) return new CfError("not_found", status, text, code, permission);
  if (status === 401 || status === 403 || status === 429 || status >= 500) {
    return new CfError("unknown", status, text, code);
  }
  return new CfError("api", status, text, code, permission);
}
