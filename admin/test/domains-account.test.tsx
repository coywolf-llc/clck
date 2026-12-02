import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RESERVED_PATHS } from "../../shared/reserved";
import { App } from "../src/app";
import { goTo, ME, mockApi } from "./helpers";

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
    expect(await screen.findByText("clck_AbCdE0123456789012345678901234567890xyz")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy token" })).toBeTruthy();
    expect(screen.getByText("Copy the token now. You cannot see it again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(screen.queryByText("clck_AbCdE0123456789012345678901234567890xyz")).toBeNull(),
    );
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
