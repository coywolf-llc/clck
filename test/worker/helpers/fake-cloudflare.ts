import { vi } from "vitest";

export interface FakeCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  auth: string | null;
  hasSignal: boolean;
}

export type FakeReply =
  | { status?: number; result?: unknown; resultInfo?: unknown; errors?: unknown[] }
  | { raw: Response }
  | "timeout";

/** A reply that is not a Cloudflare JSON envelope, for example a block page. */
export const raw = (body: string, status: number): FakeReply => ({
  raw: new Response(body, { status }),
});

export type FakeRoute = (call: FakeCall) => FakeReply;

const BASE = "https://api.cloudflare.com/client/v4";

/** Ok envelope. */
export const ok = (result: unknown, resultInfo?: unknown): FakeReply => ({
  status: 200,
  result,
  ...(resultInfo ? { resultInfo } : {}),
});

/** A Cloudflare permission error (403, code 10000). */
export const denied = (): FakeReply => ({
  status: 403,
  errors: [{ code: 10000, message: "Authentication error" }],
});

export const notFound = (): FakeReply => ({
  status: 404,
  errors: [{ code: 10007, message: "Not found" }],
});

/**
 * Replaces the global fetch with a fake Cloudflare API. Routes are "METHOD /path" (no
 * query). A call to any other host, or to a path without a route, fails the test.
 */
export function fakeCloudflare(routes: Record<string, FakeRoute>) {
  const calls: FakeCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!url.href.startsWith(BASE)) throw new Error(`Unexpected fetch: ${url.href}`);
    const path = url.pathname.replace("/client/v4", "");
    const headers = new Headers(init.headers);
    const call: FakeCall = {
      method: (init.method ?? "GET").toUpperCase(),
      path,
      query: url.searchParams,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get("Authorization"),
      hasSignal: init.signal instanceof AbortSignal,
    };
    calls.push(call);
    const route = routes[`${call.method} ${path}`];
    if (!route) {
      return Response.json(
        { success: false, errors: [{ code: 7003, message: `No fake for ${call.method} ${path}` }] },
        { status: 400 },
      );
    }
    const reply = route(call);
    if (reply === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    if ("raw" in reply) return reply.raw;
    const status = reply.status ?? 200;
    const success = status < 400;
    return Response.json(
      {
        success,
        errors: reply.errors ?? [],
        messages: [],
        result: reply.result ?? null,
        ...(reply.resultInfo ? { result_info: reply.resultInfo } : {}),
      },
      { status },
    );
  });
  return { calls, spy };
}
