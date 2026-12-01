import { vi } from "vitest";

export type Handler = (body: unknown, init: RequestInit) => { status?: number; body?: unknown };

/** Replaces fetch with a table of admin API routes: "METHOD /path" or "METHOD /path?query". */
export function mockApi(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "https://links.example.com");
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/admin\/api/, "") + url.search;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const handler =
      routes[`${method} ${path}`] ??
      routes[`${method} ${url.pathname.replace(/^\/admin\/api/, "")}`];
    if (!handler) {
      return new Response(
        JSON.stringify({ error: { code: "not_found", message: `No mock for ${method} ${path}` } }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    const out = handler(body, init);
    const status = out.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(out.body ?? {}), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

export function goTo(path: string): void {
  window.history.replaceState({}, "", path);
}

export const ME = {
  user: { id: 1, email: "owner@example.com", role: "owner" },
  primaryDomain: "links.example.com",
  localMode: false,
  domains: [
    {
      id: 1,
      hostname: "links.example.com",
      isPrimary: true,
      caseSensitive: false,
      rootMode: "not_found",
      rootUrl: null,
      rootStatus: 302,
      notFoundMode: "page",
      defaultStatus: 301,
    },
    {
      id: 2,
      hostname: "two.example.net",
      isPrimary: false,
      caseSensitive: false,
      rootMode: "not_found",
      rootUrl: null,
      rootStatus: 302,
      notFoundMode: "page",
      defaultStatus: 301,
    },
  ],
  methods: { passkeys: 1, totp: false, password: false, recoveryCodes: 10 },
  session: { fresh: true, createdAt: new Date().toISOString() },
};
