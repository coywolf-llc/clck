import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { resetFirstRoute } from "../src/components/page";
import { goTo, ME, mockApi } from "./helpers";

const OPTIONS = { challengeId: "c1", options: { challenge: "abc", rpId: "links.example.com" } };

function stubWebAuthn(
  conditionalGet: boolean,
  get: (opts: CredentialRequestOptions) => Promise<unknown>,
) {
  vi.stubGlobal("PublicKeyCredential", {
    parseCreationOptionsFromJSON: (o: unknown) => o,
    parseRequestOptionsFromJSON: (o: unknown) => o,
    getClientCapabilities: async () => ({ conditionalGet }),
  });
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get: vi.fn(get), create: vi.fn() },
  });
}

describe("sign-in", () => {
  beforeEach(() => {
    goTo("/login");
    resetFirstRoute(true);
    stubWebAuthn(false, async () => null);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("has the right autocomplete values", async () => {
    mockApi({});
    render(<App />);
    const email = await screen.findByLabelText("Email");
    expect(email.getAttribute("autocomplete")).toBe("username webauthn");
    expect(email.getAttribute("type")).toBe("email");
    expect(screen.getByLabelText("Password").getAttribute("autocomplete")).toBe("current-password");
  });

  it("asks for the code in one numeric input after the password", async () => {
    mockApi({ "POST /auth/password": () => ({ body: { secondFactor: true, pendingId: "p1" } }) });
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email"), {
      target: { value: "owner@example.com" },
    });
    fireEvent.input(screen.getByLabelText("Password"), { target: { value: "a long password" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const code = await screen.findByLabelText("Authentication code");
    expect(code.getAttribute("type")).toBe("text");
    expect(code.getAttribute("inputmode")).toBe("numeric");
    expect(code.getAttribute("autocomplete")).toBe("one-time-code");
    // The code field is a new input: it must not keep the email address.
    expect((code as HTMLInputElement).value).toBe("");
    expect(document.querySelectorAll("input[name=code]")).toHaveLength(1);
  });

  it("shows a failed sign-in and moves focus to the error", async () => {
    mockApi({
      "POST /auth/password": () => ({
        status: 401,
        body: {
          error: { code: "invalid_credentials", message: "The email or password is not correct." },
        },
      }),
    });
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email"), {
      target: { value: "owner@example.com" },
    });
    fireEvent.input(screen.getByLabelText("Password"), { target: { value: "wrong password" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const summary = await screen.findByText("There is a problem");
    expect(screen.getByText("The email or password is not correct.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(summary.closest(".error-summary")));
    expect(document.title).toMatch(/^Error: /);
  });

  it("marks empty fields", async () => {
    mockApi({});
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await screen.findByText("There is a problem");
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
  });

  it("shows no error when the background autofill request fails", async () => {
    let called = false;
    stubWebAuthn(true, async () => {
      called = true;
      throw new DOMException("not allowed", "NotAllowedError");
    });
    mockApi({ "POST /auth/passkey/options": () => ({ body: OPTIONS }) });
    render(<App />);
    await waitFor(() => expect(called).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("There is a problem")).toBeNull();
  });

  it("cancels the autofill passkey request before the button starts a new one", async () => {
    const signals: AbortSignal[] = [];
    let abortedWhenButtonCalled: boolean | null = null;
    stubWebAuthn(true, (opts) => {
      if (opts.mediation === "conditional") {
        signals.push(opts.signal as AbortSignal);
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      }
      abortedWhenButtonCalled = signals[0]?.aborted ?? null;
      return Promise.resolve(null);
    });
    mockApi({ "POST /auth/passkey/options": () => ({ body: OPTIONS }) });
    render(<App />);
    await waitFor(() => expect(signals).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    await waitFor(() => expect(abortedWhenButtonCalled).toBe(true));
  });
});

describe("sign-in with a recovery code", () => {
  beforeEach(() => {
    goTo("/login");
    resetFirstRoute(true);
    stubWebAuthn(false, async () => null);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function openForm() {
    fireEvent.click(
      await screen.findByRole("button", { name: "Lost your passkey? Use a recovery code" }),
    );
    await screen.findByRole("heading", { name: "Sign in with a recovery code" });
  }

  it("shows an email field and one recovery code field that are new inputs", async () => {
    mockApi({});
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email"), {
      target: { value: "typed@example.com" },
    });
    await openForm();
    const email = screen.getByLabelText("Email") as HTMLInputElement;
    expect(email.getAttribute("type")).toBe("email");
    expect(email.getAttribute("autocomplete")).toBe("username");
    expect(email.getAttribute("name")).toBe("email");
    // The inputs of the first step are not reused.
    expect(email.value).toBe("");
    expect(screen.queryByLabelText("Password")).toBeNull();
    const code = screen.getByLabelText("Recovery code");
    expect(code.getAttribute("type")).toBe("text");
    expect(code.getAttribute("autocomplete")).toBe("off");
    expect(code.getAttribute("autocorrect")).toBe("off");
    expect(code.getAttribute("autocapitalize")).toBe("off");
    expect(document.querySelectorAll("input")).toHaveLength(2);
  });

  it("signs in and goes to Account with the recovered note", async () => {
    const { calls } = mockApi({
      "POST /auth/recovery": () => ({
        body: { user: ME.user, recovered: true, recoveryCodesLeft: 9 },
      }),
      "GET /me": () => ({ body: { ...ME, methods: { ...ME.methods, recoveryCodes: 9 } } }),
      "GET /account/passkeys": () => ({ body: { passkeys: [] } }),
      "GET /account/sessions": () => ({ body: { sessions: [], trustedBrowsers: [] } }),
    });
    render(<App />);
    await openForm();
    fireEvent.input(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.input(screen.getByLabelText("Recovery code"), {
      target: { value: "abcd-efgh-jkmn" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() =>
      expect(location.pathname + location.search).toBe("/admin/account?recovered=1"),
    );
    expect(calls.find((c) => c.path === "/auth/recovery")?.body).toEqual({
      email: "owner@example.com",
      code: "abcd-efgh-jkmn",
    });
    const note = await screen.findByText(
      /You signed in with a recovery code\. Add a new passkey now\./,
    );
    expect(note.textContent).toContain("You have 9 unused recovery codes left.");
  });

  it("shows a failed attempt and marks empty fields", async () => {
    const message = "The email or recovery code is not correct.";
    const { calls } = mockApi({
      "POST /auth/recovery": () => ({
        status: 401,
        body: { error: { code: "invalid_credentials", message } },
      }),
    });
    render(<App />);
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("There is a problem");
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Recovery code").getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((c) => c.path === "/auth/recovery")).toBe(false);
    fireEvent.input(screen.getByLabelText("Email"), { target: { value: "owner@example.com" } });
    fireEvent.input(screen.getByLabelText("Recovery code"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(location.pathname).toBe("/login");
  });

  it("goes back to the first step", async () => {
    mockApi({});
    render(<App />);
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Back to sign-in" }));
    expect(await screen.findByRole("button", { name: "Sign in with a passkey" })).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });
});

describe("setup", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says Not available when setup is closed", async () => {
    goTo("/admin/setup");
    mockApi({ "GET /setup/status": () => ({ body: { available: false } }) });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Not available" })).toBeTruthy();
  });

  it("asks for the token, the email, and a passkey when setup is open", async () => {
    goTo("/admin/setup");
    mockApi({ "GET /setup/status": () => ({ body: { available: true } }) });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Make the owner account" })).toBeTruthy();
    expect(screen.getByLabelText("Setup token")).toBeTruthy();
    expect(screen.getByLabelText("Email").getAttribute("autocomplete")).toBe("email");
  });
});
