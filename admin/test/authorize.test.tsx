import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { resetFirstRoute } from "../src/components/page";
import { type AuthorizationView, leave } from "../src/screens/Authorize";
import { AUTHORIZE_PATH, authorizeNext, BAD_APP_REQUEST, safeNext } from "../src/screens/Login";
import { goTo, type Handler, mockApi } from "./helpers";

/**
 * The approval screen of an app (docs/plan-phase-6.md, Task 12): what it shows, its buttons,
 * its errors, and the way through the sign-in page and back.
 */

const QUERY =
  "?response_type=code&client_id=clck_app_AAAAAAAAAAAAAAAAAAAAAA" +
  "&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback" +
  "&scope=links%3Aread+stats%3Aread+links%3Awrite&state=a%26b%23c" +
  "&resource=https%3A%2F%2Flinks.example.com%2Fapi%2Fmcp" +
  "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256";
const URL_PATH = `${AUTHORIZE_PATH}${QUERY}`;
const BACK = "https://claude.ai/api/mcp/auth_callback?code=clck_ac_x&state=a%26b%23c&iss=x";

function screenView(over: Partial<AuthorizationView> = {}): AuthorizationView {
  return {
    app: {
      name: "Claude",
      kind: "registered",
      clientId: "clck_app_AAAAAAAAAAAAAAAAAAAAAA",
      public: false,
      documentHost: null,
    },
    domain: { id: 1, hostname: "links.example.com" },
    resource: "mcp",
    scopes: [
      { scope: "links:read", label: "Read links and UTM templates", allowed: true },
      { scope: "stats:read", label: "Read click numbers", allowed: true },
      {
        scope: "links:write",
        label: "Make links, and change titles, notes, and tags",
        allowed: true,
      },
    ],
    redirectHost: "claude.ai",
    loopback: false,
    approvals: 0,
    replaces: null,
    user: { email: "owner@example.com" },
    fresh: true,
    grantDays: 90,
    ...over,
  };
}

const READ = `GET /oauth/authorization${QUERY}`;

function routes(view: AuthorizationView | Handler, extra: Record<string, Handler> = {}) {
  return {
    [READ]: typeof view === "function" ? view : () => ({ body: view }),
    ...extra,
  };
}

/** Waits for the page heading with this text. */
async function heading(text: string): Promise<HTMLElement> {
  return waitFor(() => {
    const h1 = document.querySelector("h1");
    expect(h1?.textContent).toBe(text);
    return h1 as HTMLElement;
  });
}

/** The card of the screen. */
const card = () => document.querySelector("section.card") as HTMLElement;

let to: ReturnType<typeof vi.spyOn>;
let close: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  goTo(URL_PATH);
  resetFirstRoute(true);
  to = vi.spyOn(leave, "to").mockImplementation(() => {});
  close = vi.spyOn(leave, "close").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("safeNext and the approval path", () => {
  it("takes the approval path with its query, and refuses other sites and dot segments", () => {
    expect(safeNext(URL_PATH)).toBe(URL_PATH);
    expect(safeNext(AUTHORIZE_PATH)).toBe(AUTHORIZE_PATH);
    expect(safeNext("/admin/links?q=1")).toBe("/admin/links?q=1");
    for (const bad of [
      "//evil.example",
      "//evil.example/admin",
      "https://evil.example/admin",
      "/admin/oauth/authorize/../x",
      "/admin/../x",
      "/admin/%2e%2e/x",
      "/admin/./links",
      "/adminx",
    ]) {
      expect(safeNext(bad), bad).toBe("/admin/links");
    }
  });

  it("calls a next of the approval path that does not pass bad, never another page", () => {
    const long = `${AUTHORIZE_PATH}?${"a".repeat(4097)}`;
    const max = `${AUTHORIZE_PATH}?${"a".repeat(4096)}`;
    expect(authorizeNext(max)).toBe(max);
    for (const bad of [
      long,
      `${AUTHORIZE_PATH}?a=1\nb`,
      `${AUTHORIZE_PATH}?a=1\u0000`,
      `${AUTHORIZE_PATH}?a=1 b`,
      `${AUTHORIZE_PATH}?a=1#frag`,
      `${AUTHORIZE_PATH}?a=é`,
      `${AUTHORIZE_PATH}/../x`,
      `${AUTHORIZE_PATH}x`,
    ]) {
      expect(authorizeNext(bad), bad).toBe("bad");
      expect(safeNext(bad), bad).toBe("/admin/links");
    }
    expect(authorizeNext("/admin/links")).toBeNull();
    expect(authorizeNext(undefined)).toBeNull();
  });
});

describe("the sign-in page with the request of an app", () => {
  for (const [label, next] of [
    ["a query of 4,097 characters", `${AUTHORIZE_PATH}?${"a".repeat(4097)}`],
    ["a control character", `${AUTHORIZE_PATH}?state=a\u0007b`],
  ] as const) {
    it(`shows the error for ${label}, offers no sign-in, and stays`, async () => {
      goTo(`/login?next=${encodeURIComponent(next)}`);
      const { calls } = mockApi({});
      render(<App />);
      expect(await screen.findByText(BAD_APP_REQUEST)).toBeTruthy();
      expect(screen.getByText(BAD_APP_REQUEST).getAttribute("role")).toBe("alert");
      expect(document.querySelectorAll("input, button, a")).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(location.pathname).toBe("/login");
      // No passkey request in the background either.
      expect(calls).toHaveLength(0);
    });
  }
});

describe("the approval screen", () => {
  it("goes to the sign-in page without a session, and comes back with every parameter", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    let signedIn = false;
    const { calls } = mockApi({
      [READ]: () =>
        signedIn
          ? { body: screenView() }
          : { status: 401, body: { error: { code: "signed_out", message: "Sign in." } } },
      "POST /auth/password": () => {
        signedIn = true;
        return { body: { user: { id: 1 } } };
      },
    });
    render(<App />);
    await waitFor(() => expect(location.pathname).toBe("/login"));
    expect(new URLSearchParams(location.search).get("next")).toBe(URL_PATH);
    fireEvent.input(await screen.findByLabelText("Email"), {
      target: { value: "owner@example.com" },
    });
    fireEvent.input(screen.getByLabelText("Password"), { target: { value: "a long password" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await heading("Approve Claude for links.example.com?")).toBeTruthy();
    expect(`${location.pathname}${location.search}`).toBe(URL_PATH);
    // Both reads sent the query of the request as it is.
    expect(calls.filter((c) => c.method === "GET").map((c) => c.path)).toEqual([
      `/oauth/authorization${QUERY}`,
      `/oauth/authorization${QUERY}`,
    ]);
    // After the route change, the heading has the focus, never "Approve".
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
  });

  it("shows the app, its ID, the domain, the resource, each scope, and the redirect host", async () => {
    mockApi(routes(screenView()));
    render(<App />);
    await heading("Approve Claude for links.example.com?");
    const text = card().textContent ?? "";
    expect(text).toContain("Signed in as owner@example.com.");
    expect(text).toContain(
      "Claude asks to use the links of links.example.com through the AI tools endpoint (MCP).",
    );
    expect(text).toContain("The owner registered this app.");
    expect(text).toContain("App ID: clck_app_AAAAAAAAAAAAAAAAAAAAAA");
    expect(text).toContain("After you approve, your browser goes to claude.ai.");
    expect(text).toContain("The app keeps its access for 90 days, or until you revoke it in Apps.");
    const group = screen.getByRole("group", { name: "What the app may do" });
    for (const label of [
      "Read links and UTM templates",
      "Read click numbers",
      "Make links, and change titles, notes, and tags",
    ]) {
      const box = within(group).getByLabelText(label) as HTMLInputElement;
      expect(box.checked, label).toBe(true);
      expect(box.disabled, label).toBe(false);
    }
    // A confidential app: no warning.
    expect(text).not.toContain("Anyone can start this request");
    expect(text).not.toContain("runs on this computer");
    expect(text).not.toContain("The oldest approval");
  });

  it("names the REST API, and a document app by its host and address", async () => {
    mockApi(
      routes(
        screenView({
          resource: "api",
          app: {
            name: "ChatGPT",
            kind: "document",
            clientId: "https://chatgpt.com/oauth/client.json",
            public: true,
            documentHost: "chatgpt.com",
          },
        }),
      ),
    );
    render(<App />);
    await heading("Approve ChatGPT for links.example.com?");
    const text = card().textContent ?? "";
    expect(text).toContain("through the REST API.");
    expect(text).toContain("The owner allowed this app by its address: chatgpt.com.");
    expect(text).toContain("Address: https://chatgpt.com/oauth/client.json");
    // A public app: the warning, as text and not as a color only.
    expect(text).toContain(
      "Warning: Anyone can start this request. Approve it only if you started it in this app, in this browser, just now. Never approve a request from a link that someone sent you.",
    );
    // Nothing says that the app proves who it is with a key: it is a public app.
    expect(text.toLowerCase()).not.toMatch(/\bkeys?\b|jwt|assertion/);
    // The address is text, not a link: nothing on the screen goes to the app's site.
    expect(card().querySelectorAll("a")).toHaveLength(0);
  });

  it("warns about a loopback redirect, and names the oldest of five approvals", async () => {
    mockApi(
      routes(
        screenView({
          loopback: true,
          redirectHost: "localhost",
          approvals: 5,
          replaces: { approvedAt: Date.UTC(2026, 10, 3, 12) },
        }),
      ),
    );
    render(<App />);
    await heading("Approve Claude for links.example.com?");
    const text = card().textContent ?? "";
    expect(text).toContain(
      "Warning: This app runs on this computer. Any program on this computer can pretend to be it.",
    );
    expect(text).toContain(
      "You approved this app 5 times for this domain. The oldest approval (from November 3, 2026) ends when you approve.",
    );
  });

  it("shows a scope that the role cannot give unchecked and disabled, with its text", async () => {
    const view = screenView({
      scopes: [
        { scope: "links:read", label: "Read links and UTM templates", allowed: true },
        { scope: "links:write", label: "Make, change, and delete links", allowed: false },
      ],
    });
    const { calls } = mockApi(
      routes(view, {
        "POST /oauth/authorization/approve": () => ({ body: { redirect_to: BACK } }),
      }),
    );
    render(<App />);
    const write = (await screen.findByLabelText(
      "Make, change, and delete links",
    )) as HTMLInputElement;
    expect(write.checked).toBe(false);
    expect(write.disabled).toBe(true);
    const note = document.getElementById(write.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe("Your role on this domain cannot give this.");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(to).toHaveBeenCalledWith(BACK));
    expect(calls.find((c) => c.path === "/oauth/authorization/approve")?.body).toEqual({
      query: QUERY,
      scopes: ["links:read"],
    });
  });

  it("offers only Deny when the role can give nothing that the app asks for", async () => {
    mockApi(
      routes(
        screenView({
          scopes: [
            { scope: "links:write", label: "Make, change, and delete links", allowed: false },
          ],
        }),
      ),
    );
    render(<App />);
    await screen.findByText(/cannot give what the app asks for/);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("puts Deny first in the tab order, as the default button, and never focuses Approve", async () => {
    mockApi(routes(screenView()));
    render(<App />);
    const deny = await screen.findByRole("button", { name: "Deny" });
    const approve = screen.getByRole("button", { name: "Approve" });
    const buttons: HTMLElement[] = [...card().querySelectorAll("button")];
    expect(buttons.indexOf(deny)).toBeLessThan(buttons.indexOf(approve));
    expect(deny.getAttribute("type")).toBe("submit");
    expect(approve.getAttribute("type")).toBe("button");
    // Nothing on the page sets its own tab order.
    expect(document.querySelectorAll("[tabindex]:not([tabindex='-1'])")).toHaveLength(0);
    expect(document.activeElement).not.toBe(approve);
    // Same size: both are big buttons of the same row.
    expect(deny.className).toBe(approve.className);
  });

  it("sends exactly the query of the address and the checked scopes, and goes back to the app", async () => {
    const { calls } = mockApi(
      routes(screenView(), {
        "POST /oauth/authorization/approve": () => ({ body: { redirect_to: BACK } }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Make links, and change titles, notes, and tags"));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(to).toHaveBeenCalledWith(BACK));
    const sent = calls.find((c) => c.path === "/oauth/authorization/approve");
    expect(sent?.method).toBe("POST");
    expect(sent?.body).toEqual({ query: QUERY, scopes: ["links:read", "stats:read"] });
  });

  it("asks for one scope at least, and sends nothing without one", async () => {
    const { calls } = mockApi(routes(screenView()));
    render(<App />);
    for (const label of [
      "Read links and UTM templates",
      "Read click numbers",
      "Make links, and change titles, notes, and tags",
    ]) {
      fireEvent.click(await screen.findByLabelText(label));
    }
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const error = await screen.findByText("Check at least one thing that the app may do.");
    expect(error.closest("[role=alert]")).toBeTruthy();
    expect(screen.getByRole("group").getAttribute("aria-describedby")).toBe("scopes-error");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(to).not.toHaveBeenCalled();
  });

  it("denies with the query, also with Enter in the form", async () => {
    const denied = "https://claude.ai/api/mcp/auth_callback?error=access_denied&state=a%26b%23c";
    const { calls } = mockApi(
      routes(screenView(), {
        "POST /oauth/authorization/deny": () => ({ body: { redirect_to: denied } }),
      }),
    );
    render(<App />);
    const box = await screen.findByLabelText("Read click numbers");
    // Enter in the form is a submit: the default button is Deny.
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    await waitFor(() => expect(to).toHaveBeenCalledWith(denied));
    expect(calls.find((c) => c.path === "/oauth/authorization/deny")?.body).toEqual({
      query: QUERY,
    });
    expect(calls.some((c) => c.path === "/oauth/authorization/approve")).toBe(false);
  });

  it("has no Approve with a session older than 15 minutes", async () => {
    mockApi(routes(screenView({ fresh: false }), { "POST /auth/sign-out": () => ({ body: {} }) }));
    render(<App />);
    const again = await screen.findByRole("button", { name: "Sign in again to approve" });
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    fireEvent.click(again);
    await waitFor(() => expect(location.pathname).toBe("/login"));
    expect(new URLSearchParams(location.search).get("next")).toBe(URL_PATH);
  });

  it("replaces Approve when the server says that the session is too old", async () => {
    mockApi(
      routes(screenView(), {
        "POST /oauth/authorization/approve": () => ({
          status: 403,
          body: { error: { code: "reauth_required", message: "Sign in again." } },
        }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("button", { name: "Sign in again to approve" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("more than 15 minutes old");
    expect(to).not.toHaveBeenCalled();
  });

  it("does not go to an address that is not http or https", async () => {
    mockApi(
      routes(screenView(), {
        "POST /oauth/authorization/approve": () => ({
          body: { redirect_to: "javascript:alert(1)" },
        }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/The address of the app is not valid/)).toBeTruthy();
    expect(to).not.toHaveBeenCalled();
  });

  it("shows a name with markup as text", async () => {
    mockApi(routes(screenView({ app: { ...screenView().app, name: "<img src=x onerror=1>" } })));
    render(<App />);
    await heading("Approve <img src=x onerror=1> for links.example.com?");
    expect(card().querySelector("img")).toBeNull();
  });

  it("labels every control", async () => {
    mockApi(routes(screenView()));
    render(<App />);
    await screen.findByRole("button", { name: "Deny" });
    for (const input of card().querySelectorAll("input")) {
      expect(input.labels?.length ?? 0, input.id).toBeGreaterThan(0);
    }
    expect(card().querySelectorAll("[role=button], div[onclick], span[onclick]")).toHaveLength(0);
  });
});

describe("the errors of the check", () => {
  const stops: [string, number, string][] = [
    ["oauth_off", 404, "Apps are turned off on this install."],
    ["request_too_long", 400, "The request of the app is too long."],
    ["app_not_allowed", 400, "This app is not allowed on this install."],
    ["redirect_not_registered", 400, "The app sent an address that it did not register."],
  ];
  for (const [code, status, message] of stops) {
    it(`${code}: shows the text, only Close, no link, and never navigates`, async () => {
      mockApi(routes(() => ({ status, body: { error: { code, message } } })));
      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(message);
      const buttons = card().querySelectorAll("button");
      expect([...buttons].map((b) => b.textContent)).toEqual(["Close"]);
      expect(document.querySelectorAll("a")).toHaveLength(0);
      expect(card().textContent).not.toContain("clck_app_");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(close).toHaveBeenCalledTimes(1);
      expect(to).not.toHaveBeenCalled();
      expect(`${location.pathname}${location.search}`).toBe(URL_PATH);
    });
  }

  const backs: [string, number, string][] = [
    ["invalid_request", 400, "The request has no code_challenge."],
    ["invalid_target", 400, "The resource is not a resource of this install."],
    ["invalid_scope", 400, "The scope has an unknown scope."],
    ["no_access", 403, "This install has no such domain, or you have no access to it."],
    ["owner_only", 403, "Only the owner can approve this app."],
    ["too_many_grants", 403, "Revoke an app first."],
  ];
  for (const [code, status, message] of backs) {
    it(`${code}: shows the text and one button back to the app`, async () => {
      const redirect = `https://claude.ai/api/mcp/auth_callback?error=${code === "no_access" || code === "owner_only" || code === "too_many_grants" ? "access_denied" : code}&iss=x`;
      mockApi(
        routes(() => ({ status, body: { error: { code, message }, redirect_to: redirect } })),
      );
      render(<App />);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(message);
      expect(card().textContent).toContain("Your browser goes to claude.ai.");
      expect([...card().querySelectorAll("button")].map((b) => b.textContent)).toEqual([
        "Go back to the app",
      ]);
      expect(to).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Go back to the app" }));
      expect(to).toHaveBeenCalledWith(redirect);
    });
  }

  it("shows a refusal of the approve that goes back to the app", async () => {
    const redirect = "https://claude.ai/api/mcp/auth_callback?error=access_denied&iss=x";
    mockApi(
      routes(screenView(), {
        "POST /oauth/authorization/approve": () => ({
          status: 403,
          body: {
            error: { code: "owner_only", message: "Only the owner can approve this app." },
            redirect_to: redirect,
          },
        }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Only the owner can approve this app.",
    );
    expect(to).not.toHaveBeenCalled();
  });

  it("shows a scope over the role, and a changed request, without leaving", async () => {
    let answer = {
      status: 403,
      body: {
        error: {
          code: "scope_not_allowed",
          message: "Your role on this domain cannot give links:write.",
        },
      },
    };
    mockApi(routes(screenView(), { "POST /oauth/authorization/approve": () => answer }));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toContain("cannot give links:write");
    answer = {
      status: 409,
      body: {
        error: {
          code: "request_changed",
          message: "Something changed while you approved. Start again in the app.",
        },
      },
    };
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Something changed"),
    );
    expect(to).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("offers Try again when the request cannot be read", async () => {
    let fail = true;
    mockApi(
      routes(() =>
        fail
          ? { status: 500, body: { error: { code: "internal", message: "Something went wrong." } } }
          : { body: screenView() },
      ),
    );
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong.");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
  });
});
