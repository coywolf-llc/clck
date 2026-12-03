import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { goTo, ME, memberMe, mockApi } from "./helpers";

function routes(me: unknown = ME) {
  return {
    "GET /me": () => ({ body: me }),
    "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    "GET /domains": () => ({ body: { domains: [] } }),
  };
}

function panel(): HTMLElement {
  return document.getElementById("main-menu") as HTMLElement;
}

describe("sidebar at phone width (Q61)", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("has a Menu disclosure button that controls the panel, closed at first", async () => {
    mockApi(routes());
    render(<App />);
    const menu = await screen.findByRole("button", { name: "Menu" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(menu.getAttribute("aria-controls")).toBe("main-menu");
    expect(panel().hasAttribute("data-open")).toBe(false);
    // The panel holds the domain switcher, the navigation, and Sign out.
    expect(panel().contains(screen.getByLabelText("Domain"))).toBe(true);
    expect(panel().contains(screen.getByRole("link", { name: "Links" }))).toBe(true);
    expect(panel().contains(screen.getByRole("button", { name: "Sign out" }))).toBe(true);
    // The brand and the button stay outside the panel.
    expect(panel().contains(menu)).toBe(false);

    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(panel().hasAttribute("data-open")).toBe(true);
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(panel().hasAttribute("data-open")).toBe(false);
  });

  it("closes on Escape and moves focus to the button", async () => {
    mockApi(routes());
    render(<App />);
    const menu = await screen.findByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    const account = screen.getByRole("link", { name: "Account" });
    account.focus();
    fireEvent.keyDown(account, { key: "Escape" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(panel().hasAttribute("data-open")).toBe(false);
    expect(document.activeElement).toBe(menu);
  });

  it("does nothing on Escape when the panel is closed", async () => {
    mockApi(routes());
    render(<App />);
    await screen.findByRole("button", { name: "Menu" });
    const select = screen.getByLabelText("Domain");
    select.focus();
    fireEvent.keyDown(select, { key: "Escape" });
    expect(document.activeElement).toBe(select);
  });

  it("closes when the route changes", async () => {
    mockApi(routes());
    render(<App />);
    const menu = await screen.findByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("link", { name: "Account" }));
    await waitFor(() => expect(location.pathname).toBe("/admin/account"));
    await waitFor(() => expect(menu.getAttribute("aria-expanded")).toBe("false"));
    expect(panel().hasAttribute("data-open")).toBe(false);
  });

  it("keeps the skip link before the sidebar, pointing to the page title", async () => {
    mockApi(routes());
    render(<App />);
    const menu = await screen.findByRole("button", { name: "Menu" });
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip.getAttribute("href")).toBe("#page-title");
    expect(skip.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await screen.findByRole("heading", { level: 1, name: "Links" })).toBeTruthy();
    expect(document.getElementById("page-title")?.tagName).toBe("H1");
  });
});

describe("navigation", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows Domains and API to the owner only (Q65)", async () => {
    goTo("/admin/links");
    mockApi(routes());
    render(<App />);
    expect(await screen.findByRole("link", { name: "Domains and API" })).toBeTruthy();
    // The sidebar has no second link to the domains and no email: "Domains and API" and the
    // Account screen show them.
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(screen.queryByRole("link", { name: "Add or manage domains" })).toBeNull();
    expect(nav.textContent).not.toContain("owner@example.com");
    cleanup();

    goTo("/admin/domains");
    mockApi(routes(memberMe({ 1: "editor", 2: "editor" })));
    render(<App />);
    expect(await screen.findByRole("link", { name: "Links" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Domains and API" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add or manage domains" })).toBeNull();
    // Import is for the owner only too (Task 12).
    expect(screen.queryByRole("link", { name: "Import" })).toBeNull();
    expect(screen.getByRole("link", { name: "Account" })).toBeTruthy();
    // The screen itself is not there for a user who is not the owner.
    expect(screen.queryByRole("heading", { name: "Domains and API" })).toBeNull();
  });

  it("shows UTM templates to every member, viewers included (Q96)", async () => {
    for (const me of [ME, memberMe({ 1: "editor" }), memberMe({ 1: "viewer" })]) {
      goTo("/admin/links");
      mockApi(routes(me));
      render(<App />);
      const link = await screen.findByRole("link", { name: "UTM templates" });
      expect(link.getAttribute("href")).toBe("/admin/templates");
      // The new screens of Phase 3 that have no screen of their own are not in the menu.
      for (const name of ["Campaigns", "QR codes", "Integrations"]) {
        expect(screen.queryByRole("link", { name })).toBeNull();
      }
      cleanup();
    }
  });

  it("shows the link-in-bio page to every member, viewers included (Q126)", async () => {
    for (const me of [ME, memberMe({ 1: "editor" }), memberMe({ 1: "viewer" })]) {
      goTo("/admin/bio");
      mockApi({
        ...routes(me),
        "GET /domains/1/bio": () => ({ body: { page: null, is_root: false } }),
      });
      render(<App />);
      const link = await screen.findByRole("link", { name: "Link-in-bio page" });
      expect(link.getAttribute("href")).toBe("/admin/bio");
      expect(link.getAttribute("aria-current")).toBe("page");
      expect(
        await screen.findByRole("heading", { level: 1, name: "Link-in-bio page" }),
      ).toBeTruthy();
      // The mockup's "Link-in-bio pages" (plural) is one page for each domain here.
      expect(screen.queryByRole("link", { name: "Link-in-bio pages" })).toBeNull();
      cleanup();
    }
  });

  it("has no links to screens that do not exist yet", async () => {
    goTo("/admin/links");
    mockApi(routes());
    render(<App />);
    await screen.findByRole("link", { name: "Links" });
    const hrefs = [...panel().querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/admin/links",
      "/admin/templates",
      "/admin/bio",
      "/admin/domains",
      "/admin/users",
      "/admin/import",
      "/admin/cloudflare",
      "/admin/apps",
      "/admin/account",
    ]);
  });

  it("shows Apps to every member, viewers included (Phase 6, Task 13)", async () => {
    for (const me of [ME, memberMe({ 1: "editor" }), memberMe({ 1: "viewer" })]) {
      goTo("/admin/apps");
      mockApi({
        ...routes(me),
        "GET /domains/1/oauth/grants?mine=1": () => ({ body: { grants: [], oauth: true } }),
        "GET /domains/2/oauth/grants?mine=1": () => ({ body: { grants: [], oauth: true } }),
        "GET /domains/1/oauth/grants": () => ({ body: { grants: [], oauth: true } }),
        "GET /oauth/apps": () => ({ body: { apps: [], max: 50 } }),
        "GET /oauth/settings": () => ({ body: { oauth: false, domains: [] } }),
      });
      render(<App />);
      const link = await screen.findByRole("link", { name: "Apps" });
      expect(link.getAttribute("href")).toBe("/admin/apps");
      expect(link.getAttribute("aria-current")).toBe("page");
      expect(await screen.findByRole("heading", { level: 1, name: "Apps" })).toBeTruthy();
      cleanup();
    }
  });
});
