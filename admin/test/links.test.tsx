import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { goTo, ME, mockApi } from "./helpers";

const LINK = {
  id: 7,
  slug: "spring",
  short_url: "https://links.example.com/spring",
  destination: "https://example.com/spring-sale",
  title: "Spring sale",
  status_code: 301,
  query_mode: "pass",
  utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
  tags: ["promo"],
  note: null,
  source: "admin",
  external_key: null,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
};

describe("links list", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("searches the active domain", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "GET /domains/1/links?q=spr": () => ({ body: { links: [LINK], nextCursor: null } }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    fireEvent.input(screen.getByLabelText("Search links"), { target: { value: "spr" } });
    await waitFor(() => expect(calls.some((c) => c.path === "/domains/1/links?q=spr")).toBe(true));
  });

  it("asks before it deletes a link", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [LINK], nextCursor: null } }),
      "DELETE /domains/1/links/7": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete /spring" }));
    expect(await screen.findByRole("heading", { name: "Delete /spring?" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete link" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/domains/1/links/7")).toBe(
        true,
      ),
    );
    await waitFor(() => expect(screen.queryByRole("link", { name: "/spring" })).toBeNull());
  });

  it("shows no change controls in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /links?scope=all": () => ({
        body: { links: [{ ...LINK, domain: "links.example.com" }], nextCursor: null },
      }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "/spring" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New link" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Edit/ })).toBeNull();
    expect(screen.getByText(/This view shows links of every domain/)).toBeTruthy();
  });
});

/** A fetch mock whose answers wait until the test releases them, by path. */
function deferredApi(routes: Record<string, unknown>) {
  const waiting = new Map<string, (() => void)[]>();
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input), "https://links.example.com");
      const path = url.pathname.replace(/^\/admin\/api/, "") + url.search;
      calls.push(path);
      if (path in routes && path !== "/me") {
        await new Promise<void>((resolve, reject) => {
          waiting.set(path, [...(waiting.get(path) ?? []), resolve]);
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      return new Response(JSON.stringify(routes[path] ?? {}), {
        status: path in routes ? 200 : 404,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return {
    calls,
    count: (path: string) => calls.filter((c) => c === path).length,
    release: (path: string) => {
      for (const resolve of waiting.get(path) ?? []) resolve();
      waiting.delete(path);
    },
  };
}

describe("links list: Show more links", () => {
  const second = { ...LINK, id: 8, slug: "summer", short_url: "https://links.example.com/summer" };
  const other = { ...LINK, id: 9, slug: "winter", short_url: "https://two.example.net/winter" };
  const routes = {
    "/me": ME,
    "/domains/1/links": { links: [LINK], nextCursor: "c1" },
    "/domains/1/links?cursor=c1": { links: [second], nextCursor: null },
    "/domains/2/links": { links: [other], nextCursor: null },
  };

  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("loads a page one time for a double click, and turns the button off while it loads", async () => {
    const api = deferredApi(routes);
    render(<App />);
    await waitFor(() => expect(api.count("/domains/1/links")).toBe(1));
    api.release("/domains/1/links");
    const more = await screen.findByRole("button", { name: "Show more links" });
    fireEvent.click(more);
    const busy = await screen.findByRole("button", { name: "Loading more links…" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(busy);
    fireEvent.click(busy);
    expect(api.count("/domains/1/links?cursor=c1")).toBe(1);
    api.release("/domains/1/links?cursor=c1");
    expect(await screen.findByRole("link", { name: "/summer" })).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "/summer" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /more links/ })).toBeNull();
  });

  it("does not add a late page of the old domain after the domain changed", async () => {
    const api = deferredApi(routes);
    render(<App />);
    await waitFor(() => expect(api.count("/domains/1/links")).toBe(1));
    api.release("/domains/1/links");
    fireEvent.click(await screen.findByRole("button", { name: "Show more links" }));
    await waitFor(() => expect(api.count("/domains/1/links?cursor=c1")).toBe(1));
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "2" } });
    await waitFor(() => expect(api.count("/domains/2/links")).toBe(1));
    api.release("/domains/2/links");
    expect(await screen.findByRole("link", { name: "/winter" })).toBeTruthy();
    // The page of domain 1 arrives now. It must not be shown.
    api.release("/domains/1/links?cursor=c1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("link", { name: "/summer" })).toBeNull();
    expect(screen.queryByRole("link", { name: "/spring" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "/winter" })).toHaveLength(1);
  });
});

describe("new link", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links/new");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows Available, Taken, or Reserved for the slug", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/slug-check?slug=free": () => ({ body: { available: true, slug: "free" } }),
      "GET /domains/1/slug-check?slug=spring": () => ({
        body: { available: false, reason: "taken", message: "This slug is taken." },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Custom"));
    const slug = await screen.findByLabelText("Custom slug");
    fireEvent.input(slug, { target: { value: "free" } });
    expect(await screen.findByText("Available")).toBeTruthy();
    fireEvent.input(slug, { target: { value: "spring" } });
    expect(await screen.findByText("This slug is taken.")).toBeTruthy();
    for (const reserved of ["admin", "Admin"]) {
      fireEvent.input(slug, { target: { value: reserved } });
      expect(await screen.findByText("This is a reserved path.")).toBeTruthy();
    }
  });

  it("tells the user that UTM values are made lowercase", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/utm-values?field=source": () => ({ body: { values: ["newsletter"] } }),
      "POST /domains/1/links": () => ({ status: 201, body: { link: LINK } }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Long URL"), {
      target: { value: "https://example.com/a" },
    });
    fireEvent.click(screen.getByLabelText("Manual"));
    fireEvent.input(await screen.findByLabelText("utm_source"), { target: { value: "Bluesky" } });
    expect(
      await screen.findByText("utm_source “Bluesky” will be saved as “bluesky”."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST" && c.path === "/domains/1/links");
      expect((post?.body as { utm: { source: string } } | undefined)?.utm.source).toBe("bluesky");
    });
  });

  it("needs a destination", async () => {
    const { calls } = mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Create link" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("does not show Available from a late answer for an older slug", async () => {
    const api = deferredApi({
      "/me": ME,
      "/domains/1/slug-check?slug=free": { available: true, slug: "free" },
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Custom"));
    const slug = await screen.findByLabelText("Custom slug");
    fireEvent.input(slug, { target: { value: "free" } });
    await waitFor(() => expect(api.count("/domains/1/slug-check?slug=free")).toBe(1));
    // The slug is not valid now. The answer for "free" arrives after this.
    fireEvent.input(slug, { target: { value: "free/" } });
    const status = document.getElementById("slug-status") as HTMLElement;
    await waitFor(() => expect(status.querySelector(".status-bad")).toBeTruthy());
    api.release("/domains/1/slug-check?slug=free");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Available")).toBeNull();
    expect(status.querySelector(".status-bad")).toBeTruthy();
  });
});

describe("edit link", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/links/7");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("removes every UTM value when the UTM mode is None", async () => {
    const withUtm = {
      ...LINK,
      utm: { ...LINK.utm, source: "news", campaign: "spring", extra: { promo: "x" } },
    };
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links/7": () => ({ body: { link: withUtm } }),
      "GET /domains/1/utm-values": () => ({ body: { values: [] } }),
      "PATCH /domains/1/links/7": () => ({ body: { link: LINK } }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    expect(((await screen.findByLabelText("utm_source")) as HTMLInputElement).value).toBe("news");
    fireEvent.click(screen.getByLabelText("None"));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toMatchObject({
        utm: { source: null, medium: null, campaign: null, term: null, content: null, extra: {} },
      });
      expect(patch?.body).not.toHaveProperty("slug");
      expect(patch?.body).not.toHaveProperty("external_key");
    });
  });
});

describe("skip link", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("has its own class, so that it shows when it has focus", async () => {
    goTo("/admin/links");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    const skip = await screen.findByRole("link", { name: "Skip to main content" });
    expect(skip.className).toBe("skip-link");
    expect(skip.getAttribute("href")).toBe("#page-title");
  });
});
