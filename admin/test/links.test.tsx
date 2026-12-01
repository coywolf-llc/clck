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
});
