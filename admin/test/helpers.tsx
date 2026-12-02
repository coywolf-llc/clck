import { vi } from "vitest";

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** The answer of a route. A promise holds the answer back until the test lets it go. */
export type Handler = (body: unknown, init: RequestInit) => Answer | Promise<Answer>;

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
    const out = await handler(body, init);
    const status = out.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(out.body ?? {}), {
      status,
      headers: { "Content-Type": "application/json", ...out.headers },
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
      role: "owner",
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
      role: "owner",
    },
  ],
  methods: { passkeys: 1, totp: false, password: false, recoveryCodes: 10 },
  session: { fresh: true, createdAt: new Date().toISOString() },
};

/**
 * `/me` of a user who is not the owner (Q44): `users.role` is `viewer`, and each domain has the
 * user's role. A domain that is not in `roles` is not in the list.
 */
export function memberMe(roles: Record<number, "editor" | "viewer">) {
  return {
    ...ME,
    user: { id: 5, email: "member@example.com", role: "viewer" },
    domains: ME.domains
      .filter((d) => roles[d.id] !== undefined)
      .map((d) => ({ ...d, role: roles[d.id] })),
  };
}

/**
 * The text that a screen reader can read on its own: every live region of the page (a role
 * with an implied `aria-live`, `aria-live` itself, and `<output>`), with the values of the
 * fields inside it. A one-time secret or token must never be in it.
 */
export function liveRegionText(): string {
  const regions = document.querySelectorAll(
    '[role="status"], [role="alert"], [role="log"], [aria-live], output',
  );
  return [...regions]
    .map((region) => {
      const values = [...region.querySelectorAll("input, textarea")].map(
        (f) => (f as HTMLInputElement).value,
      );
      return [region.textContent ?? "", ...values].join("\n");
    })
    .join("\n");
}
