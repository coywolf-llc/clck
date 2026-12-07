import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESERVED_PATHS } from "../../shared/reserved";
import { App } from "../src/app";
import { resetSingleKeyShortcuts, singleKeyShortcutsOn } from "../src/shortcuts";
import { goTo, liveRegionText, ME, memberMe, mockApi } from "./helpers";

const TOKENS = {
  tokens: [
    {
      id: 5,
      name: "EmDash",
      prefix: "clck_AbCdE",
      scopes: ["links:write", "stats:read"],
      expiresAt: null,
      lastUsedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

describe("Domains and API", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/domains");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("needs a URL for a root redirect", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
    });
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Redirect to a URL"));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    expect(screen.getByLabelText("Redirect URL").getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("offers the link-in-bio page as the root only when the domain has a published page", async () => {
    let published = false;
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /domains/1/bio": () => ({
        body: {
          page: { title: "Links", intro: null, published, updated_at: "x", items: [] },
          is_root: false,
        },
      }),
      "PATCH /domains/1": (body) => ({
        body: { domain: { ...ME.domains[0], ...(body as object) } },
      }),
    });
    render(<App />);
    const bio = (await screen.findByLabelText("Link-in-bio page")) as HTMLInputElement;
    // Off, with its note, until the page is published (Q122).
    await waitFor(() => expect(bio.disabled).toBe(true));
    const note = document.getElementById(bio.getAttribute("aria-describedby") ?? "");
    await waitFor(() =>
      expect(note?.textContent).toMatch(
        /Link-in-bio page is off until links\.example\.com has a published page/,
      ),
    );
    expect(
      within(note as HTMLElement)
        .getByRole("link")
        .getAttribute("href"),
    ).toBe("/admin/bio");
    cleanup();

    published = true;
    render(<App />);
    const on = (await screen.findByLabelText("Link-in-bio page")) as HTMLInputElement;
    await waitFor(() => expect(on.disabled).toBe(false));
    fireEvent.click(on);
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ rootMode: "bio" });
  });

  it("shows the answer of the server when the page is no longer published", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /domains/1/bio": () => ({
        body: {
          page: { title: "Links", intro: null, published: true, updated_at: "x", items: [] },
          is_root: false,
        },
      }),
      "PATCH /domains/1": () => ({
        status: 409,
        body: {
          error: {
            code: "bio_not_published",
            message: "Publish the link-in-bio page of this domain first. Then it can be the root.",
            field: "rootMode",
          },
        },
      }),
    });
    render(<App />);
    const bio = (await screen.findByLabelText("Link-in-bio page")) as HTMLInputElement;
    await waitFor(() => expect(bio.disabled).toBe(false));
    fireEvent.click(bio);
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    const link = screen.getByRole("link", { name: /Publish the link-in-bio page/ });
    expect(link.getAttribute("href")).toBe("#root-bio");
  });

  it("follows the domain switcher in the sidebar", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /domains/2/tokens": () => ({ body: { tokens: [] } }),
    });
    render(<App />);
    expect(await screen.findByText("Root of the domain (links.example.com/)")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "2" } });
    expect(await screen.findByText("Root of the domain (two.example.net/)")).toBeTruthy();
    // "All domains" keeps the domain that is shown.
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "all" } });
    expect(await screen.findByText("Root of the domain (two.example.net/)")).toBeTruthy();
  });

  it("lists the same reserved paths as shared/reserved.ts", async () => {
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
    });
    render(<App />);
    const note = await screen.findByText(/Reserved on every domain/);
    for (const p of RESERVED_PATHS) expect(note.textContent).toContain(p);
  });

  it("asks to sign in again when the session is too old to make a token (P1)", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "POST /domains/1/tokens": () => ({
        status: 403,
        body: {
          error: {
            code: "reauth_required",
            message: "For your security, sign in again to make this change.",
          },
        },
      }),
      "POST /auth/sign-out": () => ({ status: 204 }),
    });
    render(<App />);
    const form = await screen.findByRole("form", { name: "Create token" });
    expect(
      within(form).getByText(/Making a token needs a sign-in in the last 15 minutes/),
    ).toBeTruthy();
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "EmDash" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    const again = await screen.findByRole("button", { name: "Sign in again" });
    expect(screen.getByText("For your security, sign in again to make this change.")).toBeTruthy();
    fireEvent.click(again);
    await waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.path === "/auth/sign-out")).toBe(true),
    );
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(window.location.search).toBe("?next=/admin/domains");
  });

  it("shows a new token one time, with a copy button", async () => {
    let made = false;
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: made ? TOKENS : { tokens: [] } }),
      "POST /domains/1/tokens": () => {
        made = true;
        return {
          status: 201,
          body: {
            token: "clck_AbCdE0123456789012345678901234567890xyz",
            id: 5,
            prefix: "clck_AbCdE",
          },
        };
      },
    });
    render(<App />);
    // The token form, not the webhook form of the same screen.
    const form = await screen.findByRole("form", { name: "Create token" });
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "EmDash" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    // The token is in a plain labelled field. No live region has it: a screen reader says
    // only that the token is shown (follow-up item 4).
    const field = (await screen.findByLabelText("New API token")) as HTMLInputElement;
    expect(field.value).toBe("clck_AbCdE0123456789012345678901234567890xyz");
    expect(field.readOnly).toBe(true);
    expect(await screen.findByText("The new API token is shown below. Copy it now.")).toBeTruthy();
    expect(liveRegionText()).toContain("The new API token is shown below.");
    expect(liveRegionText()).not.toContain("clck_AbCdE0123456789012345678901234567890xyz");
    expect(liveRegionText()).not.toContain("0123456789012345678901234567890xyz");
    expect(screen.getByRole("button", { name: "Copy token" })).toBeTruthy();
    expect(screen.getByText("Copy the token now. You cannot see it again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByLabelText("New API token")).toBeNull());
    expect(document.body.innerHTML).not.toContain("0123456789012345678901234567890xyz");
    expect(screen.getByText("clck_AbCdE…")).toBeTruthy();
  });

  it("asks before it revokes a token", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: TOKENS }),
      "DELETE /domains/1/tokens/5": () => ({ status: 204 }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke EmDash" }));
    expect(await screen.findByRole("heading", { name: "Revoke the token EmDash?" })).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Revoke token" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/domains/1/tokens/5")).toBe(
        true,
      ),
    );
  });

  it("moves the focus to the heading of the card after the last token is revoked", async () => {
    let tokens = TOKENS.tokens;
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens } }),
      "DELETE /domains/1/tokens/5": () => {
        tokens = [];
        return { status: 204 };
      },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke EmDash" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke token" }));
    expect(await screen.findByText("No tokens yet.")).toBeTruthy();
    // The Revoke button is gone with its row: the focus is not left on the page body.
    await waitFor(() => expect(document.activeElement?.id).toBe("tokens-title"));
    expect(document.activeElement?.textContent).toBe("API tokens for links.example.com");
  });

  it("moves the focus to the table of tokens while another token is left", async () => {
    const other = { ...TOKENS.tokens[0], id: 6, name: "Zapier" };
    let tokens = [...TOKENS.tokens, other];
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/1/tokens": () => ({ body: { tokens } }),
      "DELETE /domains/1/tokens/5": () => {
        tokens = [other];
        return { status: 204 };
      },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Revoke EmDash" }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke token" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Revoke EmDash" })).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("token-list"));
  });
});

describe("Domains and API: Fathom site (Task 12, Q121)", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/domains");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const domains = (fathom: Record<string, unknown> = {}) => ({
    body: {
      domains: [
        { id: 1, hostname: "links.example.com", members: 1, fathomSiteId: null, ...fathom },
        { id: 2, hostname: "two.example.net", members: 1, fathomSiteId: null },
      ],
    },
  });

  it("shows the command for the token when it is not set, and still takes a typed site ID", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, fathom: false } }),
      "GET /domains": () => domains(),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "PATCH /domains/1": () => ({ body: { domain: {} } }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom for links.example.com" });
    expect(within(card).getByText("npm run cf -- secrets set FATHOM_API_TOKEN")).toBeTruthy();
    expect(within(card).getByText("Not connected")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Connect a Fathom site" }));
    // No list is read without a token.
    expect(calls.some((c) => c.path.startsWith("/fathom"))).toBe(false);
    const input = within(card).getByLabelText("Fathom site ID");
    fireEvent.input(input, { target: { value: "a/b" } });
    fireEvent.click(within(card).getByRole("button", { name: "Save Fathom site" }));
    expect(await within(card).findByText("There is a problem")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    fireEvent.input(input, { target: { value: "CDBUGS" } });
    fireEvent.click(within(card).getByRole("button", { name: "Save Fathom site" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
        fathomSiteId: "CDBUGS",
        fathomEvent: null,
      }),
    );
  });

  it("moves the focus back to the card after a save and after Cancel, and keeps its buttons in the Tab order (review F4)", async () => {
    let release: () => void = () => {};
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, fathom: true } }),
      "GET /domains": () => domains(),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /fathom/sites": () => ({ body: { sites: [], more: false } }),
      "GET /fathom/sites/CDBUGS/events": () => ({ body: { events: [], more: false } }),
      "PATCH /domains/1": async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { body: { domain: {} } };
      },
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom for links.example.com" });
    const opener = () => within(card).getByRole("button", { name: "Connect a Fathom site" });
    // Cancel: the form and its buttons are gone, and the focus is on the button that opens it.
    fireEvent.click(opener());
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(opener()));
    // No button of the form is `disabled`: a press without a valid site ID says why.
    fireEvent.click(opener());
    const read = within(card).getByRole("button", { name: "Read the events of this site" });
    expect(read.hasAttribute("disabled")).toBe(false);
    fireEvent.click(read);
    expect(await within(card).findByText(/A Fathom site ID has 1 to 32 letters/)).toBeTruthy();
    expect(calls.some((c) => c.path.includes("/events"))).toBe(false);
    fireEvent.input(within(card).getByLabelText("Fathom site ID"), { target: { value: "CDBUGS" } });
    fireEvent.click(read);
    await waitFor(() =>
      expect(calls.filter((c) => c.path === "/fathom/sites/CDBUGS/events")).toHaveLength(1),
    );
    // Save: while it runs, the button is off for assistive technology but still focusable, and
    // a second press sends nothing.
    const saveButton = within(card).getByRole("button", { name: "Save Fathom site" });
    fireEvent.click(saveButton);
    await waitFor(() => expect(saveButton.getAttribute("aria-disabled")).toBe("true"));
    expect(saveButton.hasAttribute("disabled")).toBe(false);
    fireEvent.click(saveButton);
    release();
    await waitFor(() => expect(within(card).queryByRole("button", { name: "Cancel" })).toBeNull());
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.id === "fathom-open" || active?.id === "fathom-title").toBe(true);
    });
  });

  it("picks the site and the event from the lists of the Fathom API", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, fathom: true } }),
      "GET /domains": () => domains(),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /fathom/sites": () => ({
        body: { sites: [{ id: "CDBUGS", name: "coywolf.com" }], more: false },
      }),
      "GET /fathom/sites/CDBUGS/events": () => ({
        body: { events: ["Newsletter signup", "Purchase"], more: false },
      }),
      "PATCH /domains/1": () => ({ body: { domain: {} } }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom for links.example.com" });
    fireEvent.click(within(card).getByRole("button", { name: "Connect a Fathom site" }));
    const site = await within(card).findByRole("combobox", { name: "Fathom site" });
    expect(within(site).getByRole("option", { name: "coywolf.com (CDBUGS)" })).toBeTruthy();
    fireEvent.change(site, { target: { value: "CDBUGS" } });
    const event = await within(card).findByRole("combobox", { name: "Conversion event" });
    fireEvent.change(event, { target: { value: "Newsletter signup" } });
    fireEvent.click(within(card).getByRole("button", { name: "Save Fathom site" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
        fathomSiteId: "CDBUGS",
        fathomEvent: "Newsletter signup",
      }),
    );
    // Each list was read one time.
    expect(calls.filter((c) => c.path === "/fathom/sites")).toHaveLength(1);
    expect(calls.filter((c) => c.path === "/fathom/sites/CDBUGS/events")).toHaveLength(1);
  });

  it("asks for the ID when the token cannot list sites, and asks before it changes a site", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...ME, fathom: true } }),
      "GET /domains": () =>
        domains({
          fathomSiteId: "OLDSITE",
          fathomEvent: null,
          fathomState: {
            through: "2026-11-30",
            from: "2026-11-01",
            code: "auth",
            at: "2026-12-01T06:47:03.000Z",
          },
        }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /fathom/sites": () => ({
        status: 409,
        body: { error: { code: "fathom_cannot_list", message: "This token cannot list." } },
      }),
      "GET /fathom/sites/OLDSITE/events": () => ({ body: { events: [], more: false } }),
      "PATCH /domains/1": () => ({ body: { domain: {} } }),
    });
    render(<App />);
    const card = await screen.findByRole("region", { name: "Fathom for links.example.com" });
    expect(within(card).getByText("OLDSITE")).toBeTruthy();
    expect(within(card).getByText(/Numbers from Nov 1, 2026 to Nov 30, 2026/)).toBeTruthy();
    expect(within(card).getByText(/Fathom refused the token/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Change Fathom site" }));
    expect(await within(card).findByText(/a token with Read some sites cannot/)).toBeTruthy();
    const input = within(card).getByLabelText("Fathom site ID");
    fireEvent.input(input, { target: { value: "NEWSITE" } });
    fireEvent.click(within(card).getByRole("button", { name: "Save Fathom site" }));
    const dialog = await screen.findByRole("dialog", { name: "Change the Fathom site?" });
    expect(within(dialog).getByText(/are deleted, and cannot be restored/)).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Change site" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
        fathomSiteId: "NEWSITE",
        fathomEvent: null,
      }),
    );
  });

  it("is not shown to a user who is not the owner, and reads nothing from Fathom", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: { ...memberMe({ 1: "editor" }), fathom: true } }),
      "GET /domains": () => domains(),
    });
    render(<App />);
    // The whole screen is for the owner only.
    await waitFor(() => expect(calls.some((c) => c.path === "/me")).toBe(true));
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    expect(screen.queryByRole("region", { name: /Fathom for/ })).toBeNull();
    expect(calls.some((c) => c.path.startsWith("/fathom"))).toBe(false);
  });
});

describe("Account", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/account");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const routes = (me: typeof ME) => ({
    "GET /me": () => ({ body: me }),
    "GET /account/passkeys": () => ({
      body: {
        passkeys: [
          {
            id: 1,
            name: "MacBook",
            createdAt: "2026-12-01T00:00:00.000Z",
            lastUsedAt: null,
            backedUp: true,
          },
        ],
      },
    }),
    "GET /account/sessions": () => ({
      body: {
        sessions: [
          {
            id: "h1",
            current: true,
            browser: "Chrome on macOS",
            createdAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2026-12-31T00:00:00.000Z",
          },
        ],
        trustedBrowsers: [],
      },
    }),
  });

  it("does not offer a password until the authenticator app is set up", async () => {
    mockApi(routes(ME));
    render(<App />);
    expect(
      await screen.findByText(
        "Set up an authenticator app first. A password always needs a second factor.",
      ),
    ).toBeTruthy();
    expect(document.querySelector('input[autocomplete="new-password"]')).toBeNull();
  });

  it("offers a password when the authenticator app is on", async () => {
    mockApi(routes({ ...ME, methods: { ...ME.methods, totp: true } }));
    render(<App />);
    const input = await screen.findByLabelText("Password");
    expect(input.getAttribute("autocomplete")).toBe("new-password");
  });

  it("shows the recovery note only after a sign-in with a recovery code", async () => {
    mockApi(routes(ME));
    render(<App />);
    await screen.findByRole("button", { name: "Rename MacBook" });
    expect(screen.queryByText(/You signed in with a recovery code/)).toBeNull();
    cleanup();

    goTo("/admin/account?recovered=1");
    mockApi(routes({ ...ME, methods: { ...ME.methods, recoveryCodes: 1 } }));
    render(<App />);
    const note = await screen.findByText(/You signed in with a recovery code/);
    expect(note.textContent).toBe(
      "You signed in with a recovery code. Add a new passkey now. You have 1 unused recovery code left.",
    );
  });

  it("moves the focus when a removal takes its own button off the page", async () => {
    const base = routes({ ...ME, methods: { ...ME.methods, totp: true, password: true } });
    let passkeys = [
      { id: 1, name: "MacBook", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null },
      { id: 2, name: "Phone", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null },
    ].map((p) => ({ ...p, backedUp: true }));
    let trusted = [
      { id: "t1", browser: "Firefox on Linux", createdAt: "", expiresAt: "2026-12-31T00:00:00Z" },
    ];
    let me = { ...ME, methods: { ...ME.methods, totp: true, password: true } };
    mockApi({
      ...base,
      "GET /me": () => ({ body: me }),
      "GET /account/passkeys": () => ({ body: { passkeys } }),
      "GET /account/sessions": () => ({
        body: { sessions: [], trustedBrowsers: trusted },
      }),
      "DELETE /account/passkeys/2": () => {
        passkeys = passkeys.filter((p) => p.id !== 2);
        return { status: 204 };
      },
      "DELETE /account/trusted-browsers/t1": () => {
        trusted = [];
        return { status: 204 };
      },
      "DELETE /account/password": () => {
        me = { ...me, methods: { ...me.methods, password: false } };
        return { status: 204 };
      },
      "DELETE /account/totp": () => {
        me = { ...me, methods: { ...me.methods, totp: false, password: false } };
        return { status: 204 };
      },
    });
    render(<App />);
    // A passkey: the list of passkeys.
    fireEvent.click(await screen.findByRole("button", { name: "Remove Phone" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove passkey" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove Phone" })).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("passkey-list"));
    // The last trusted browser: its list is gone, so the heading.
    fireEvent.click(screen.getByRole("button", { name: "Remove Firefox on Linux" }));
    await waitFor(() => expect(document.activeElement?.id).toBe("trusted-title"));
    expect(screen.queryByRole("list", { name: "Trusted browsers" })).toBeNull();
    // The password, then the authenticator app: the heading of each card.
    fireEvent.click(screen.getByRole("button", { name: "Remove password" }));
    fireEvent.click(
      within(document.querySelector("dialog[open]") as HTMLElement).getByRole("button", {
        name: "Remove password",
      }),
    );
    await waitFor(() => expect(document.activeElement?.id).toBe("password-title"));
    fireEvent.click(screen.getByRole("button", { name: "Remove the authenticator app" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove app" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove the authenticator app" })).toBeNull(),
    );
    await waitFor(() => expect(document.activeElement?.id).toBe("totp-title"));
  });

  it("turns single-key shortcuts off and on for this browser", async () => {
    resetSingleKeyShortcuts();
    mockApi(routes(ME));
    render(<App />);
    const box = (await screen.findByRole("checkbox", {
      name: "Single-key shortcuts",
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(singleKeyShortcutsOn()).toBe(true);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    expect(singleKeyShortcutsOn()).toBe(false);
    expect(localStorage.getItem("clck.singleKeyShortcuts")).toBe("off");
    fireEvent.click(box);
    expect(singleKeyShortcutsOn()).toBe(true);
    expect(localStorage.getItem("clck.singleKeyShortcuts")).toBeNull();
    // A browser without storage keeps the choice for the page load.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("no storage");
    });
    fireEvent.click(box);
    expect(singleKeyShortcutsOn()).toBe(false);
    vi.restoreAllMocks();
    resetSingleKeyShortcuts();
  });

  describe("the Updates card", () => {
    const update = (o: Record<string, unknown> = {}) => ({
      check: true,
      latest: null,
      newer: false,
      checkedAt: null,
      okAt: null,
      code: null,
      ...o,
    });
    const card = async () =>
      (await screen.findByRole("heading", { name: "Updates" })).closest(".card") as HTMLElement;

    it("is for the owner only", async () => {
      mockApi(routes({ ...memberMe({ 1: "editor" }), version: "1.0.0" } as typeof ME));
      render(<App />);
      await screen.findByRole("button", { name: "Rename MacBook" });
      expect(screen.queryByRole("heading", { name: "Updates" })).toBeNull();
      expect(screen.queryByLabelText("Check GitHub for new versions")).toBeNull();
    });

    it("says the result of the last check in plain text, never as a warning", async () => {
      const at = "2026-12-01T06:47:00.000Z";
      const states: [Record<string, unknown>, RegExp][] = [
        [update(), /No check ran yet\. The next one runs with the daily checks, at 06:47 UTC\./],
        [
          update({ checkedAt: at, okAt: at, code: "ok", latest: "1.0.0" }),
          /CLCK is up to date\. Last checked/,
        ],
        [
          update({ checkedAt: at, okAt: at, code: "none" }),
          /CLCK has no release on GitHub yet\. Last checked/,
        ],
        [
          update({ checkedAt: at, okAt: at, code: "ok", latest: "1.2.0", newer: true }),
          /Version 1\.2\.0 is available\./,
        ],
        [
          update({ checkedAt: at, okAt: null, code: "rate" }),
          /got no version from GitHub: GitHub limited the requests\. CLCK asks again/,
        ],
        [update({ checkedAt: at, okAt: null, code: "timeout" }), /GitHub: no connection\./],
        [
          update({ checkedAt: at, okAt: null, code: "invalid" }),
          /an answer that CLCK does not know/,
        ],
        [update({ check: false }), /^(?![\s\S]*(Last checked|No check ran))/],
      ];
      for (const [u, text] of states) {
        mockApi(routes({ ...ME, version: "1.0.0", update: u } as typeof ME));
        render(<App />);
        const c = await card();
        expect(c.textContent, JSON.stringify(u)).toMatch(text);
        expect(c.textContent).toContain("This install runs CLCK 1.0.0.");
        expect(c.querySelector('[role="alert"], [role="status"], .error-text, .warn')).toBeNull();
        expect(
          (screen.getByLabelText("Check GitHub for new versions") as HTMLInputElement).checked,
        ).toBe(u.check);
        cleanup();
      }
    });

    it("links a newer release to its notes and to the update steps", async () => {
      const at = "2026-12-01T06:47:00.000Z";
      mockApi(
        routes({
          ...ME,
          version: "1.0.0",
          update: update({ checkedAt: at, okAt: at, code: "ok", latest: "1.2.0", newer: true }),
        } as typeof ME),
      );
      render(<App />);
      const c = await card();
      const notes = within(c).getByRole("link", { name: "Release notes" });
      expect(notes.getAttribute("href")).toBe(
        "https://github.com/coywolf-llc/clck/releases/tag/v1.2.0",
      );
      expect(within(c).getByRole("link", { name: "How to update" }).getAttribute("href")).toBe(
        "https://github.com/coywolf-llc/clck/blob/v1.2.0/docs/setup.md#update",
      );
    });

    it(`links "Update on GitHub" to the owner's fork, also while the check is off`, async () => {
      const at = "2026-12-01T06:47:00.000Z";
      for (const u of [
        update({ checkedAt: at, okAt: at, code: "ok", latest: "1.2.0", newer: true }),
        update({ check: false }),
      ]) {
        mockApi(
          routes({
            ...ME,
            version: "1.0.0",
            update: { ...u, repo: "my-name/clck" },
          } as typeof ME),
        );
        render(<App />);
        const c = await card();
        const links = within(c).getAllByRole("link", { name: "Update on GitHub" });
        for (const link of links) {
          expect(link.getAttribute("href")).toBe("https://github.com/my-name/clck");
          expect(link.getAttribute("rel")).toBe("noopener noreferrer");
        }
        expect(links).toHaveLength(u.newer ? 2 : 1);
        expect(c.textContent).toContain(
          'deploys from your repository on GitHub, my-name/clck. When it gets a new release (in a fork, with "Sync fork")',
        );
        expect(within(c).queryByRole("link", { name: "How to update" })).toBeNull();
        cleanup();
      }
    });

    it("turns the check off with the server, then reads /me again", async () => {
      let me = { ...ME, version: "1.0.0", update: update() };
      const { calls } = mockApi({
        ...routes(me as typeof ME),
        "GET /me": () => ({ body: me }),
        "PUT /update-check": (body) => {
          me = { ...me, update: update({ check: (body as { on: boolean }).on }) };
          return { body: { on: (body as { on: boolean }).on, changed: true } };
        },
      });
      render(<App />);
      const box = (await screen.findByLabelText(
        "Check GitHub for new versions",
      )) as HTMLInputElement;
      expect(box.checked).toBe(true);
      fireEvent.click(box);
      await waitFor(() => expect(box.checked).toBe(false));
      expect(calls.filter((c) => c.path === "/update-check")).toEqual([
        { method: "PUT", path: "/update-check", body: { on: false } },
      ]);
      expect(await screen.findByText("Check GitHub for new versions: off.")).toBeTruthy();
    });

    it("asks to sign in again when the session is too old, and does not change the switch", async () => {
      mockApi({
        ...routes({ ...ME, version: "1.0.0", update: update() } as typeof ME),
        "PUT /update-check": () => ({
          status: 403,
          body: {
            error: {
              code: "reauth_required",
              message: "For your security, sign in again to make this change.",
            },
          },
        }),
      });
      render(<App />);
      const box = (await screen.findByLabelText(
        "Check GitHub for new versions",
      )) as HTMLInputElement;
      fireEvent.click(box);
      expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
      expect(box.checked).toBe(true);
    });
  });

  describe("Ask before links are deleted", () => {
    const LABEL = "Ask before links are deleted";

    it("is on by default, also when /me has no value (an older Worker)", async () => {
      mockApi(routes(ME));
      render(<App />);
      const box = (await screen.findByLabelText(LABEL)) as HTMLInputElement;
      expect(box.checked).toBe(true);
      expect(screen.getByRole("heading", { name: "Delete links" })).toBeTruthy();
      expect(document.getElementById("confirm-delete-hint")?.textContent).toContain(
        "You cannot undo a delete",
      );
    });

    it("is for a user who can delete links, never for a viewer on every domain", async () => {
      mockApi(routes(memberMe({ 1: "viewer", 2: "viewer" }) as typeof ME));
      render(<App />);
      await screen.findByRole("button", { name: "Rename MacBook" });
      expect(screen.queryByLabelText(LABEL)).toBeNull();
      cleanup();

      mockApi(routes(memberMe({ 1: "viewer", 2: "editor" }) as typeof ME));
      render(<App />);
      expect(await screen.findByLabelText(LABEL)).toBeTruthy();
    });

    it("turns the question off with the server, with no fresh sign-in, then reads /me again", async () => {
      let me = { ...memberMe({ 1: "editor" }), confirmDelete: true };
      const { calls } = mockApi({
        ...routes(me as typeof ME),
        "GET /me": () => ({ body: me }),
        "PUT /account/confirm-delete": (body) => {
          me = { ...me, confirmDelete: (body as { on: boolean }).on };
          return { body: { on: (body as { on: boolean }).on } };
        },
      });
      render(<App />);
      const box = (await screen.findByLabelText(LABEL)) as HTMLInputElement;
      expect(box.checked).toBe(true);
      fireEvent.click(box);
      await waitFor(() => expect(box.checked).toBe(false));
      expect(calls.filter((c) => c.path === "/account/confirm-delete")).toEqual([
        { method: "PUT", path: "/account/confirm-delete", body: { on: false } },
      ]);
      expect(await screen.findByText(`${LABEL}: off.`)).toBeTruthy();
      fireEvent.click(box);
      await waitFor(() => expect(box.checked).toBe(true));
      expect(await screen.findByText(`${LABEL}: on.`)).toBeTruthy();
    });

    it("keeps the switch as it is when the server refuses the change", async () => {
      mockApi({
        ...routes(ME),
        "PUT /account/confirm-delete": () => ({
          status: 400,
          body: { error: { code: "invalid_request", message: "on must be true or false." } },
        }),
      });
      render(<App />);
      const box = (await screen.findByLabelText(LABEL)) as HTMLInputElement;
      fireEvent.click(box);
      expect(await screen.findByText("on must be true or false.")).toBeTruthy();
      expect(box.checked).toBe(true);
    });
  });

  it("asks to sign in again when the session is too old", async () => {
    mockApi({
      ...routes(ME),
      "POST /account/recovery-codes": () => ({
        status: 403,
        body: {
          error: {
            code: "reauth_required",
            message: "For your security, sign in again to make this change.",
          },
        },
      }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Make new recovery codes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Make new codes" }));
    expect(await screen.findByRole("button", { name: "Sign in again" })).toBeTruthy();
  });
});
