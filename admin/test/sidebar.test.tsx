import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../../shared/version";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { setUpdateOffer } from "../src/pwa/update-state";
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

describe("the version line of the sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/links");
  });
  afterEach(() => {
    cleanup();
    setUpdateOffer(null);
    vi.unstubAllGlobals();
  });

  const newer = {
    check: true,
    latest: "99.1.0",
    newer: true,
    checkedAt: "2026-12-01T06:47:00.000Z",
    okAt: "2026-12-01T06:47:00.000Z",
    code: "ok",
  };

  it("shows the version of the page under Sign out, in the menu, for every user", async () => {
    for (const me of [ME, memberMe({ 1: "viewer" })]) {
      mockApi(routes({ ...me, version: VERSION }));
      render(<App />);
      const line = await screen.findByText(`CLCK ${VERSION}`);
      expect(panel().contains(line)).toBe(true);
      const signOut = screen.getByRole("button", { name: "Sign out" });
      expect(signOut.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // No live region: the line is read only when a person moves to it.
      expect(line.closest('[role="status"], [aria-live]')).toBeNull();
      expect(screen.queryByText(/is available|is ready/)).toBeNull();
      cleanup();
    }
  });

  it("tells the owner about a newer release, with its notes and the update steps", async () => {
    mockApi(routes({ ...ME, version: VERSION, update: newer }));
    render(<App />);
    const text = await screen.findByText(/Version 99\.1\.0 is available\./);
    expect(panel().contains(text)).toBe(true);
    const notes = screen.getByRole("link", { name: "Release notes" });
    expect(notes.getAttribute("href")).toBe(
      "https://github.com/coywolf-llc/clck/releases/tag/v99.1.0",
    );
    expect(notes.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByRole("link", { name: "How to update" }).getAttribute("href")).toBe(
      "https://github.com/coywolf-llc/clck/blob/v99.1.0/docs/setup.md#update",
    );
  });

  it(`links "Update on GitHub" to the owner's fork in place of the update steps`, async () => {
    for (const [repo, href] of [
      ["my-name/clck", "https://github.com/my-name/clck"],
      ["https://evil.example/x", null],
    ] as const) {
      mockApi(routes({ ...ME, version: VERSION, update: { ...newer, repo } }));
      render(<App />);
      await screen.findByText(/Version 99\.1\.0 is available\./);
      const link = screen.queryByRole("link", { name: "Update on GitHub" });
      expect(link?.getAttribute("href") ?? null, repo).toBe(href);
      if (link) expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      // One way to update: the fork, or else the steps of docs/setup.md.
      expect(screen.queryByRole("link", { name: "How to update" }) === null, repo).toBe(
        href !== null,
      );
      cleanup();
    }
  });

  it("shows only Update while a newer build is ready: /me can name the release that now runs", async () => {
    mockApi(routes({ ...ME, version: VERSION, update: newer }));
    render(<App />);
    await screen.findByText(/Version 99\.1\.0 is available\./);
    act(() => setUpdateOffer({ version: "99.1.0", apply: vi.fn() }));
    expect(await screen.findByText("Version 99.1.0 is ready.")).toBeTruthy();
    expect(screen.queryByText(/is available/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Release notes" })).toBeNull();
  });

  it("shows no notice to a member, for a failed check, or while the check is off", async () => {
    const cases = [
      { ...memberMe({ 1: "editor" }), version: VERSION, update: newer },
      { ...ME, version: VERSION, update: { ...newer, newer: false, code: "rate" } },
      { ...ME, version: VERSION, update: { ...newer, check: false } },
    ];
    for (const me of cases) {
      mockApi(routes(me));
      render(<App />);
      await screen.findByText(`CLCK ${VERSION}`);
      expect(screen.queryByText(/is available/)).toBeNull();
      expect(screen.queryByRole("link", { name: "Release notes" })).toBeNull();
      cleanup();
    }
  });

  it("offers the same Update as the bar when the Worker serves a newer build", async () => {
    mockApi(routes({ ...ME, version: VERSION }));
    render(<App />);
    await screen.findByText(`CLCK ${VERSION}`);
    const apply = vi.fn();
    act(() => setUpdateOffer({ version: "9.9.9", apply }));
    const text = await screen.findByText("Version 9.9.9 is ready.");
    expect(panel().contains(text)).toBe(true);
    const buttons = screen.getAllByRole("button", { name: "Update" });
    const inPanel = buttons.filter((b) => panel().contains(b));
    expect(inPanel).toHaveLength(1);
    fireEvent.click(inPanel[0] as HTMLElement);
    expect(apply).toHaveBeenCalledTimes(1);
    // A deploy with no new number, or a shell that does not name one.
    for (const version of [VERSION, null]) {
      act(() => setUpdateOffer({ version, apply }));
      expect(await screen.findByText("A new version is ready.")).toBeTruthy();
    }
    act(() => setUpdateOffer(null));
    await waitFor(() => expect(screen.queryByText("A new version is ready.")).toBeNull());
  });
});
