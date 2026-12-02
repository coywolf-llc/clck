import type { OutboundRuntime } from "../../../src/outbound/fetch";

/**
 * A fake for the requests that Phase 4 sends to other hosts (src/outbound/fetch.ts). No test
 * sends a request to the network: the runtime of the checks run, and of the routes, gets this
 * `fetch`, which records each request and answers with what the test gives.
 */

/** One request that the code sent. */
export interface OutboundCall {
  url: string;
  method: string;
  /** Header names in lowercase. */
  headers: Record<string, string>;
  /** True when the request had a body. */
  hasBody: boolean;
  redirect: RequestInit["redirect"];
  signal: AbortSignal | null;
}

/**
 * An answer of the fake:
 * - a `Response`;
 * - `timeout` or `network`: the error that `fetch()` throws then;
 * - `limit`: the error of an invocation with no requests left ("Too many subrequests.");
 * - `wait`: no answer until the time limit of the request ends it (a slow host);
 * - `never`: no answer at all, also not at the time limit (the run is stopped there, as when
 *   Cloudflare ends an invocation).
 */
export type FakeAnswer = Response | "timeout" | "network" | "limit" | "wait" | "never";

export interface FakeServices {
  calls: OutboundCall[];
  runtime: OutboundRuntime;
}

export function fakeServices(
  reply: (call: OutboundCall, index: number) => FakeAnswer | Promise<FakeAnswer> = () =>
    new Response("ok"),
): FakeServices {
  const calls: OutboundCall[] = [];
  const runtime: OutboundRuntime = {
    fetch: async (url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const call: OutboundCall = {
        url,
        method: init.method ?? "GET",
        headers,
        hasBody: init.body !== undefined && init.body !== null,
        redirect: init.redirect,
        signal: init.signal ?? null,
      };
      calls.push(call);
      const answer = await reply(call, calls.length - 1);
      if (answer === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
      if (answer === "network") throw new TypeError("Network connection lost.");
      if (answer === "limit") throw new Error("Too many subrequests.");
      if (answer === "never") return new Promise<Response>(() => {});
      if (answer === "wait") {
        return new Promise<Response>((_, reject) => {
          const signal = call.signal;
          if (!signal) return;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return answer;
    },
  };
  return { calls, runtime };
}

/** A runtime whose `fetch` fails the test: the code must send no request. */
export function noRequests(): OutboundRuntime {
  return {
    fetch: async (url) => {
      throw new Error(`No request may be sent here, but one went to ${url}`);
    },
  };
}

/**
 * A body that records whether it was read. `pulled` is true when the code asked for a chunk,
 * `cancelled` when it cancelled the stream.
 */
export function trackedBody(text = "<html>secret page</html>") {
  const state = { pulled: false, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulled = true;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
      // No chunk is asked for before a read.
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** A redirect answer with a `Location` header (and any other headers). */
export function redirectTo(location: string, status = 302, more: Record<string, string> = {}) {
  return new Response(null, { status, headers: { Location: location, ...more } });
}
