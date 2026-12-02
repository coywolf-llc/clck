import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBERS_TEXT, SWITCH_TEXT } from "../../shared/oauth";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { resetFirstRoute } from "../src/components/page";
import type { AppView } from "../src/screens/apps/AppRow";
import { DOCUMENT_KIND_TEXT } from "../src/screens/apps/DocumentApp";
import type { GrantView } from "../src/screens/apps/Grants";
import { goTo, type Handler, liveRegionText, ME, memberMe, mockApi } from "./helpers";

/**
 * The Apps screen (docs/plan-phase-6.md, "Admin: the Apps screen", Task 13): "Connected apps"
 * for every user, and for the owner the grants of every user, the app registry, and the
 * switches.
 */

const SECRET = "clck_cs_SECRETSECRETSECRETSECRETSECRETSECRET12";

function grant(over: Partial<GrantView> = {}): GrantView {
  return {
    id: 7,
    domainId: 1,
    userId: 1,
    userEmail: null,
    app: { id: 3, name: "Claude", kind: "registered", members: true, disabled: false },
    resource: "mcp",
    scopes: ["links:read", "stats:read"],
    scopesNow: ["links:read", "stats:read"],
    roleLimits: false,
    appClosed: false,
    state: "active",
    approvedAt: Date.UTC(2026, 10, 20, 12),
    lastUsedAt: null,
    endsAt: Date.UTC(2027, 1, 18, 12),
    idleEndsAt: Date.UTC(2026, 11, 20, 12),
    ...over,
  };
}

/** A grant of `GET /oauth/grants/mine`: with the hostname of its domain. */
const mine = (over: Partial<GrantView> = {}) => ({ ...grant(over), hostname: "links.example.com" });

const APP: AppView = {
  id: 3,
  clientId: "clck_app_AAAAAAAAAAAAAAAAAAAAAA",
  kind: "registered",
  name: "Claude",
  redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
  redirectHosts: ["claude.ai"],
  confidential: true,
  members: false,
  disabled: false,
  documentReadAt: null,
  createdAt: 1,
  updatedAt: 1,
  lastUsedAt: null,
  grants: 2,
};

const DOC_APP: AppView = {
  ...APP,
  id: 4,
  clientId: "https://chatgpt.com/oauth/client.json",
  kind: "document",
  name: "ChatGPT",
  redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  redirectHosts: ["chatgpt.com"],
  confidential: false,
  documentReadAt: Date.UTC(2026, 11, 1, 12),
  grants: 0,
};

const SETTINGS = {
  oauth: true,
  domains: [
    { id: 1, hostname: "links.example.com", mcp: true, mcpCreate: false, mcpUpdate: false },
    { id: 2, hostname: "two.example.net", mcp: false, mcpCreate: false, mcpUpdate: false },
  ],
};

function ownerRoutes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "GET /me": () => ({ body: ME }),
    "GET /oauth/grants/mine": () => ({ body: { grants: [mine()], oauth: true } }),
    "GET /domains/1/oauth/grants": () => ({
      body: {
        grants: [grant(), grant({ id: 8, userId: 5, userEmail: "ed@example.com" })],
        next_cursor: null,
        oauth: true,
      },
    }),
    "GET /oauth/apps": () => ({ body: { apps: [APP, DOC_APP], max: 50 } }),
    "GET /oauth/settings": () => ({ body: SETTINGS }),
    ...extra,
  };
}

const h2s = () => [...document.querySelectorAll("main .card > h2")].map((h) => h.textContent);
const card = (title: string) =>
  [...document.querySelectorAll("main .card")].find(
    (c) => c.querySelector("h2")?.textContent === title,
  ) as HTMLElement;

async function openApps() {
  render(<App />);
  return screen.findByRole("heading", { level: 1, name: "Apps" });
}

beforeEach(() => {
  localStorage.clear();
  clearReportCache();
  goTo("/admin/apps");
  resetFirstRoute(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("who sees what", () => {
  it("shows a viewer and an editor only their own connected apps", async () => {
    for (const me of [memberMe({ 1: "viewer" }), memberMe({ 1: "editor", 2: "viewer" })]) {
      goTo("/admin/apps");
      const { calls } = mockApi({
        "GET /me": () => ({ body: me }),
        "GET /oauth/grants/mine": () => ({
          body: { grants: [mine({ userId: 5 })], oauth: true },
        }),
      });
      await openApps();
      await screen.findByText("Claude");
      expect(h2s()).toEqual(["Connected apps"]);
      // Only the user's own list was read, in one request (review F5); no owner route.
      expect(calls.map((c) => c.path).sort()).toEqual(["/me", "/oauth/grants/mine"]);
      cleanup();
    }
  });

  it("shows the owner all four cards", async () => {
    mockApi(ownerRoutes());
    await openApps();
    await waitFor(() =>
      expect(h2s()).toEqual([
        "Connected apps",
        "All connected apps on links.example.com",
        "Apps",
        "Switches",
      ]),
    );
  });

  it("asks the owner to choose a domain for the apps of every user in All domains", async () => {
    localStorage.setItem("clck.activeDomain", "all");
    mockApi(ownerRoutes());
    await openApps();
    expect(await screen.findByText(/Choose one domain in the sidebar/)).toBeTruthy();
  });
});

describe("connected apps", () => {
  it("lists each approval with its domain, access, scopes in words, and dates", async () => {
    mockApi(ownerRoutes());
    await openApps();
    const own = await waitFor(() => {
      const c = card("Connected apps");
      expect(c.textContent).toContain("Claude");
      return c;
    });
    const row = within(own).getByRole("row", { name: /Claude/ });
    const text = row.textContent ?? "";
    expect(text).toContain("links.example.com");
    expect(text).toContain("AI tools (MCP)");
    expect(text).toContain("Read links and UTM templates");
    expect(text).toContain("Read click numbers");
    expect(text).toContain("Nov 20, 2026");
    expect(text).toContain("Not used");
    expect(text).toContain("Feb 18, 2027");
    // The owner's list has the user of each approval.
    const all = card("All connected apps on links.example.com");
    await waitFor(() => expect(all.textContent).toContain("ed@example.com"));
  });

  it("says when the role or the app gives less than the approval shows", async () => {
    mockApi({
      "GET /me": () => ({ body: memberMe({ 1: "viewer" }) }),
      "GET /oauth/grants/mine": () => ({
        body: {
          grants: [
            mine({
              id: 1,
              scopes: ["links:read", "stats:read", "links:write"],
              scopesNow: ["links:read", "stats:read"],
              roleLimits: true,
            }),
            mine({
              id: 2,
              app: { ...grant().app, name: "Closed", members: false },
              appClosed: true,
              scopesNow: [],
            }),
            mine({ id: 3, app: { ...grant().app, name: "Old" }, state: "ended" }),
          ],
          oauth: false,
        },
      }),
    });
    await openApps();
    const own = card("Connected apps");
    await waitFor(() => expect(own.textContent).toContain("Closed"));
    expect(own.textContent).toContain(
      "Note: Your role on this domain now gives only: Read links and UTM templates; Read click numbers.",
    );
    expect(own.textContent).toContain(
      "Note: The app is no longer open to members. It works for nothing now.",
    );
    expect(own.textContent).toContain("Note: Ended.");
    expect(own.textContent).toContain("Apps are turned off on this install.");
  });

  it("asks before a revoke, and removes the row", async () => {
    let gone = false;
    const { calls } = mockApi(
      ownerRoutes({
        "GET /oauth/grants/mine": () => ({
          body: { grants: gone ? [] : [mine()], oauth: true },
        }),
        "DELETE /domains/1/oauth/grants/7": () => {
          gone = true;
          return { status: 204 };
        },
      }),
    );
    await openApps();
    const own = await waitFor(() => {
      const c = card("Connected apps");
      expect(c.textContent).toContain("Claude");
      return c;
    });
    fireEvent.click(
      within(own).getByRole("button", { name: "Revoke Claude on links.example.com" }),
    );
    const dialog = (
      await screen.findByRole("heading", { name: "Revoke Claude on links.example.com?" })
    ).closest("dialog") as HTMLElement;
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    // Cancel has the focus first.
    expect(within(dialog).getByRole("button", { name: "Cancel" }).hasAttribute("autofocus")).toBe(
      true,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(card("Connected apps").textContent).toContain("You have not approved an app."),
    );
    expect(calls.find((c) => c.method === "DELETE")?.path).toBe("/domains/1/oauth/grants/7");
  });

  it("reloads both grant cards after a revoke, and keeps the focus on the card (Task 16)", async () => {
    // The owner's own grant is in "Connected apps" and in "All connected apps".
    let gone = false;
    const own = grant({ userEmail: "owner@example.com" });
    const other = grant({ id: 8, userId: 5, userEmail: "ed@example.com" });
    mockApi(
      ownerRoutes({
        "GET /oauth/grants/mine": () => ({
          body: { grants: gone ? [] : [{ ...own, hostname: "links.example.com" }], oauth: true },
        }),
        "GET /domains/1/oauth/grants": () => ({
          body: { grants: gone ? [other] : [own, other], oauth: true },
        }),
        "DELETE /domains/1/oauth/grants/7": () => {
          gone = true;
          return { status: 204 };
        },
      }),
    );
    await openApps();
    const title = "All connected apps on links.example.com";
    await waitFor(() => expect(card(title).textContent).toContain("owner@example.com"));
    fireEvent.click(
      within(card("Connected apps")).getByRole("button", {
        name: "Revoke Claude on links.example.com",
      }),
    );
    const dialog = (
      await screen.findByRole("heading", { name: "Revoke Claude on links.example.com?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(card(title).textContent).not.toContain("owner@example.com"));
    expect(card(title).textContent).toContain("ed@example.com");
    // The row and its button are gone: the focus is on the heading of the card, not lost.
    const heading = card("Connected apps").querySelector("h2") as HTMLElement;
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(heading);
  });
});

describe("lists that load in parts (F5, C6)", () => {
  it("keeps the approvals on the page when a later load fails, and shows the error", async () => {
    let fail = false;
    mockApi(
      ownerRoutes({
        "GET /oauth/grants/mine": () =>
          fail
            ? { status: 500, body: { error: { code: "internal", message: "Try again." } } }
            : { body: { grants: [mine()], oauth: true } },
        "DELETE /domains/1/oauth/grants/8": () => {
          fail = true;
          return { status: 204 };
        },
      }),
    );
    await openApps();
    const title = "All connected apps on links.example.com";
    await waitFor(() => expect(card(title).textContent).toContain("ed@example.com"));
    // A revoke in the owner's card reads both cards again; the read of this card now fails.
    fireEvent.click(
      within(card(title)).getByRole("button", {
        name: "Revoke Claude on links.example.com for ed@example.com",
      }),
    );
    const dialog = (
      await screen.findByRole("heading", { name: "Revoke Claude on links.example.com?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    const own = card("Connected apps");
    const alert = await within(own).findByRole("alert");
    expect(alert.textContent).toBe("The list could not be read again. Try again.");
    // What was loaded stays.
    expect(
      within(own).getByRole("button", { name: "Revoke Claude on links.example.com" }),
    ).toBeTruthy();
  });

  it("shows the owner 100 approvals, and the next ones with Show more approvals", async () => {
    const page = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) =>
        grant({ id: from + i, userId: 5, userEmail: `u${from + i}@example.com` }),
      );
    let failNext = true;
    const { calls } = mockApi(
      ownerRoutes({
        "GET /domains/1/oauth/grants": () => ({
          body: { grants: page(1, 100), next_cursor: "5.100", oauth: true },
        }),
        "GET /domains/1/oauth/grants?cursor=5.100": () => {
          if (failNext) {
            failNext = false;
            return { status: 500, body: { error: { code: "internal", message: "Try again." } } };
          }
          return { body: { grants: page(101, 30), next_cursor: null, oauth: true } };
        },
      }),
    );
    await openApps();
    const title = "All connected apps on links.example.com";
    const rows = () => card(title).querySelectorAll("tbody tr").length;
    await waitFor(() => expect(rows()).toBe(100));
    const more = within(card(title)).getByRole("button", { name: "Show more approvals" });
    expect(card(title).textContent).toContain(
      "100 shown, in the order of the users. There are more.",
    );
    // The next page fails: the error shows, and the 100 stay with the button.
    fireEvent.click(more);
    const alert = await within(card(title)).findByRole("alert");
    expect(alert.textContent).toBe("The next approvals could not be read. Try again.");
    expect(rows()).toBe(100);
    fireEvent.click(within(card(title)).getByRole("button", { name: "Show more approvals" }));
    await waitFor(() => expect(rows()).toBe(130));
    expect(within(card(title)).queryByRole("alert")).toBeNull();
    // At the end, the button goes, and a status region says what was added.
    expect(within(card(title)).queryByRole("button", { name: "Show more approvals" })).toBeNull();
    const status = [...card(title).querySelectorAll('[role="status"]')].map((e) => e.textContent);
    expect(status).toContain("30 more shown, 130 in all. That is every approval of this domain.");
    expect(
      calls.filter((c) => c.path.startsWith("/domains/1/oauth/grants")).map((c) => c.path),
    ).toEqual([
      "/domains/1/oauth/grants",
      "/domains/1/oauth/grants?cursor=5.100",
      "/domains/1/oauth/grants?cursor=5.100",
    ]);
  });
});

describe("the app registry", () => {
  it("registers a confidential app by default with members off, and shows the secret one time", async () => {
    const { calls } = mockApi(
      ownerRoutes({
        "POST /oauth/apps": (body) => ({
          status: 201,
          body: {
            app: { ...APP, id: 9, name: (body as { name: string }).name, clientId: "clck_app_NEW" },
            secret: SECRET,
          },
        }),
      }),
    );
    await openApps();
    const form = (await screen.findByRole("heading", { name: "Register an app" })).closest(
      "form",
    ) as HTMLElement;
    const confidential = within(form).getByLabelText(/^Confidential/) as HTMLInputElement;
    const members = within(form).getByLabelText("Members may approve it") as HTMLInputElement;
    expect(confidential.checked).toBe(true);
    expect(members.checked).toBe(false);
    expect(
      document.getElementById(members.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe(MEMBERS_TEXT);
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "My tool" } });
    fireEvent.input(within(form).getByLabelText("Redirect addresses"), {
      target: { value: " https://tool.example/cb \n\nhttp://localhost/cb\n" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Register the app" }));
    const field = (await screen.findByLabelText("Client secret of My tool")) as HTMLInputElement;
    expect(field.value).toBe(SECRET);
    expect(field.readOnly).toBe(true);
    expect(liveRegionText()).not.toContain(SECRET);
    // The focus moved to the note of the new secret (Q2): a group whose name has no secret.
    // Never to the field itself, which a screen reader would read aloud with its value.
    const note = field.closest(".note") as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(note));
    expect(note.getAttribute("role")).toBe("group");
    expect(note.getAttribute("aria-label")).toBe("The client secret is shown below. Copy it now.");
    expect(note.getAttribute("aria-label")).not.toContain(SECRET);
    expect(document.activeElement).not.toBe(field);
    expect(form.textContent).toContain("clck_app_NEW");
    expect(calls.find((c) => c.path === "/oauth/apps" && c.method === "POST")?.body).toEqual({
      name: "My tool",
      redirect_uris: ["https://tool.example/cb", "http://localhost/cb"],
      confidential: true,
      members: false,
    });
  });

  it("moves the focus to the row of a new public app, which has no secret (Q2)", async () => {
    const made = {
      ...APP,
      id: 9,
      name: "Open tool",
      clientId: "clck_app_OPEN",
      confidential: false,
    };
    let listed = false;
    mockApi(
      ownerRoutes({
        "GET /oauth/apps": () => ({ body: { apps: listed ? [APP, made] : [APP], max: 50 } }),
        "POST /oauth/apps": () => {
          listed = true;
          return { status: 201, body: { app: made, secret: null } };
        },
      }),
    );
    await openApps();
    const form = (await screen.findByRole("heading", { name: "Register an app" })).closest(
      "form",
    ) as HTMLElement;
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "Open tool" } });
    fireEvent.input(within(form).getByLabelText("Redirect addresses"), {
      target: { value: "https://tool.example/cb" },
    });
    fireEvent.click(within(form).getByLabelText(/^Public/));
    fireEvent.click(within(form).getByRole("button", { name: "Register the app" }));
    const heading = await screen.findByRole("heading", { level: 3, name: /^Open tool/ });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(heading.getAttribute("tabindex")).toBe("-1");
  });

  it("shows an app as off, and says what to do, when a step of an address change fails (F1)", async () => {
    // The first request ends approvals and turns the app off; the second one fails.
    let sent = 0;
    let disabled = false;
    const { calls } = mockApi(
      ownerRoutes({
        "GET /oauth/apps": () => ({ body: { apps: [{ ...APP, disabled }], max: 50 } }),
        "PATCH /oauth/apps/3": () => {
          sent += 1;
          if (sent === 1) {
            disabled = true;
            return { status: 202, body: { done: false, grantsLeft: 3 } };
          }
          if (sent === 2) {
            return {
              status: 429,
              body: { error: { code: "budget_reached", message: "No room." } },
            };
          }
          disabled = false;
          return { body: { app: APP } };
        },
      }),
    );
    await openApps();
    const row = await waitFor(() => {
      const r = card("Apps").querySelector(".app-row") as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    });
    expect(row.textContent).not.toContain("Disabled");
    fireEvent.click(within(row).getByRole("button", { name: "Edit Claude" }));
    const uris = await within(row).findByLabelText("Redirect addresses");
    fireEvent.input(uris, { target: { value: "https://claude.ai/new" } });
    fireEvent.click(within(row).getByRole("button", { name: "Save the app" }));
    // The row was read again: it shows the app as it is on the server now, and why.
    const note = await within(row).findByText(
      "The app is off until the change is done. Save the change again, then turn the app on if it should be on.",
    );
    expect(note.getAttribute("role")).toBe("status");
    expect(within(row).getByText("Disabled")).toBeTruthy();
    expect(row.textContent).toContain("No room.");
    expect(within(row).getByRole("button", { name: "Enable Claude" })).toBeTruthy();
    // The form is still open with what was typed. The second try ends as the first one asked:
    // the app on, not off because the row now shows it off.
    fireEvent.click(within(row).getByRole("button", { name: "Save the app" }));
    await waitFor(() => expect(sent).toBe(3));
    const bodies = calls.filter((c) => c.method === "PATCH").map((c) => c.body);
    expect(bodies).toEqual([
      { redirect_uris: ["https://claude.ai/new"], disabled: false },
      { redirect_uris: ["https://claude.ai/new"], disabled: false },
      { redirect_uris: ["https://claude.ai/new"], disabled: false },
    ]);
    await waitFor(() => expect(row.textContent).not.toContain("The app is off until"));
    await waitFor(() => expect(within(row).queryByText("Disabled")).toBeNull());
  });

  it("ties each error to its field, before and after the server", async () => {
    let answer: { status: number; body: unknown } = {
      status: 400,
      body: {
        error: {
          code: "invalid_redirect_uri",
          message: "The address must match exactly.",
          field: "redirect_uris.0",
        },
      },
    };
    const { calls } = mockApi(ownerRoutes({ "POST /oauth/apps": () => answer }));
    await openApps();
    const form = (await screen.findByRole("heading", { name: "Register an app" })).closest(
      "form",
    ) as HTMLElement;
    fireEvent.click(within(form).getByRole("button", { name: "Register the app" }));
    await within(form).findByText("There is a problem");
    const name = within(form).getByLabelText("Name");
    const uris = within(form).getByLabelText("Redirect addresses");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(uris.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(`${uris.id}-error`)?.textContent).toContain(
      "Type at least one redirect address.",
    );
    expect(uris.getAttribute("aria-describedby")).toContain(`${uris.id}-error`);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    // A javascript: address is refused here too.
    fireEvent.input(name, { target: { value: "X" } });
    fireEvent.input(uris, { target: { value: "javascript:alert(1)" } });
    fireEvent.click(within(form).getByRole("button", { name: "Register the app" }));
    await waitFor(() =>
      expect(document.getElementById(`${uris.id}-error`)?.textContent).toContain("Line 1"),
    );
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    // An error of the server at its field.
    fireEvent.input(uris, { target: { value: "https://tool.example/cb" } });
    fireEvent.click(within(form).getByRole("button", { name: "Register the app" }));
    await waitFor(() =>
      expect(document.getElementById(`${uris.id}-error`)?.textContent).toContain(
        "The address must match exactly.",
      ),
    );
    answer = { status: 201, body: { app: APP, secret: null } };
  });

  it("shows each app with its kind, client ID, redirect hosts, members text, and approvals", async () => {
    mockApi(ownerRoutes());
    await openApps();
    const registry = await waitFor(() => {
      const c = card("Apps");
      expect(c.querySelectorAll(".app-row")).toHaveLength(2);
      return c;
    });
    const [claude, chatgpt] = [...registry.querySelectorAll(".app-row")] as HTMLElement[];
    expect(claude?.textContent).toContain("Registered");
    expect(claude?.textContent).toContain("Confidential");
    expect(claude?.textContent).toContain("clck_app_AAAAAAAAAAAAAAAAAAAAAA");
    expect(claude?.textContent).toContain("claude.ai");
    expect(
      within(claude as HTMLElement).getByRole("button", { name: "Copy the client ID of Claude" }),
    ).toBeTruthy();
    expect(chatgpt?.textContent).toContain("Allowed by its address");
    expect(chatgpt?.textContent).toContain("Public");
    expect(chatgpt?.textContent).toContain("chatgpt.com");
    // A document app has Read again, and no Edit and no new secret.
    expect(within(chatgpt as HTMLElement).queryByRole("button", { name: /^Edit/ })).toBeNull();
    expect(within(chatgpt as HTMLElement).queryByRole("button", { name: /new secret/ })).toBeNull();
    expect(
      within(chatgpt as HTMLElement).getByRole("button", { name: /^Read again/ }),
    ).toBeTruthy();
    // Each row names its app in the label of the switch (Q2): no two switches share a name.
    const members = within(claude as HTMLElement).getByLabelText("Members may approve Claude");
    expect(
      within(chatgpt as HTMLElement).getByLabelText("Members may approve ChatGPT"),
    ).toBeTruthy();
    expect(screen.getAllByLabelText(/^Members may approve/)).toHaveLength(3);
    expect(
      document.getElementById(members.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe(MEMBERS_TEXT);
  });

  it("asks before members may approve an app, with the text of the switch", async () => {
    const { calls } = mockApi(
      ownerRoutes({ "PATCH /oauth/apps/3": () => ({ body: { app: { ...APP, members: true } } }) }),
    );
    await openApps();
    const registry = await waitFor(() => {
      const c = card("Apps");
      expect(c.querySelectorAll(".app-row")).toHaveLength(2);
      return c;
    });
    const claude = registry.querySelector(".app-row") as HTMLElement;
    fireEvent.click(within(claude).getByLabelText("Members may approve Claude"));
    const dialog = (
      await screen.findByRole("heading", { name: "Let members approve Claude?" })
    ).closest("dialog") as HTMLElement;
    expect(dialog.textContent).toContain(MEMBERS_TEXT);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Let members approve it" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ members: true }),
    );
  });

  it("makes a new secret after a confirm, in a read-only field that no live region has", async () => {
    mockApi(ownerRoutes({ "POST /oauth/apps/3/secret": () => ({ body: { secret: SECRET } }) }));
    await openApps();
    fireEvent.click(await screen.findByRole("button", { name: "Make a new secret for Claude" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Make a new secret for Claude?" })
    ).closest("dialog") as HTMLElement;
    expect(dialog.textContent).toContain("The old secret stops at once.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Make a new secret" }));
    const field = (await screen.findByLabelText("New client secret of Claude")) as HTMLInputElement;
    expect(field.value).toBe(SECRET);
    expect(field.readOnly).toBe(true);
    expect(liveRegionText()).not.toContain(SECRET);
  });

  it("removes an app only with its typed name, and shows the steps while approvals end", async () => {
    let release: (() => void) | undefined;
    let step = 0;
    const { calls } = mockApi(
      ownerRoutes({
        "DELETE /oauth/apps/3": () => {
          step++;
          if (step === 1) return { status: 202, body: { done: false, grantsLeft: 100 } };
          return new Promise((resolve) => {
            release = () => resolve({ status: 204 });
          });
        },
      }),
    );
    await openApps();
    fireEvent.click(await screen.findByRole("button", { name: "Remove Claude" }));
    const dialog = (await screen.findByRole("heading", { name: "Remove Claude?" })).closest(
      "dialog",
    ) as HTMLElement;
    const button = within(dialog).getByRole("button", { name: "Remove app" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const input = within(dialog).getByLabelText(/To confirm, type/);
    fireEvent.input(input, { target: { value: "" } });
    fireEvent.click(button);
    expect(await within(dialog).findByText("Type Claude exactly.")).toBeTruthy();
    fireEvent.input(input, { target: { value: "Claud" } });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.input(input, { target: { value: "Claude" } });
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    await waitFor(() =>
      expect(document.body.textContent).toContain("Ending app approvals: 100 left."),
    );
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.body)).toEqual([
      { confirm: "Claude" },
      { confirm: "Claude" },
    ]);
    release?.();
    await waitFor(() =>
      expect(document.body.textContent).not.toContain("Ending app approvals: 100 left."),
    );
  });

  it("allows an app by its address only after the host of the document is typed", async () => {
    const read = {
      clientId: "https://tool.example/oauth/client.json",
      host: "tool.example",
      name: "Tool",
      redirectHosts: ["tool.example", "localhost"],
      hash: "a".repeat(64),
      appId: null,
    };
    const { calls } = mockApi(
      ownerRoutes({
        "POST /oauth/apps/document/read": () => ({ body: read }),
        "POST /oauth/apps/document": () => ({ status: 201, body: { app: DOC_APP } }),
      }),
    );
    await openApps();
    fireEvent.input(await screen.findByLabelText("Address of the app's document"), {
      target: { value: "https://tool.example/oauth/client.json" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Read the document" }));
    const panel = (await screen.findByRole("heading", { name: "The document says" })).closest(
      "section",
    ) as HTMLElement;
    expect(panel.textContent).toContain("Tool");
    expect(panel.textContent).toContain("Host of the document");
    expect(panel.textContent).toContain("tool.example");
    expect(panel.textContent).toContain("localhost");
    // Every app allowed by its address is public: no secret and no key.
    expect(panel.textContent).toContain(`Kind${DOCUMENT_KIND_TEXT}`);
    const allow = within(panel).getByRole("button", { name: "Allow the app" });
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(allow);
    expect(await within(panel).findByText("Type tool.example exactly.")).toBeTruthy();
    fireEvent.input(within(panel).getByLabelText("To confirm, type tool.example"), {
      target: { value: "evil.example" },
    });
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    expect(calls.some((c) => c.path === "/oauth/apps/document")).toBe(false);
    fireEvent.input(within(panel).getByLabelText("To confirm, type tool.example"), {
      target: { value: "Tool.Example" },
    });
    expect(allow.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(allow);
    await waitFor(() =>
      expect(calls.find((c) => c.path === "/oauth/apps/document")?.body).toEqual({
        url: "https://tool.example/oauth/client.json",
        hash: "a".repeat(64),
        confirm: "Tool.Example",
      }),
    );
  });

  it("reads a document again and shows the old and the new hosts before the typed host", async () => {
    const { calls } = mockApi(
      ownerRoutes({
        "POST /oauth/apps/document/read": () => ({
          body: {
            clientId: DOC_APP.clientId,
            host: "chatgpt.com",
            name: "ChatGPT",
            redirectHosts: ["chatgpt.com", "new.chatgpt.com"],
            hash: "b".repeat(64),
            appId: 4,
          },
        }),
        "POST /oauth/apps/document": () => ({ body: { app: DOC_APP } }),
      }),
    );
    await openApps();
    fireEvent.click(
      await screen.findByRole("button", { name: "Read again the document of ChatGPT" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Read the document now" }));
    const panel = (
      await screen.findByRole("heading", { name: "Read the document of ChatGPT again" })
    ).closest("section") as HTMLElement;
    await within(panel).findByText("Hosts in the document now");
    expect(panel.textContent).toContain("Hosts in your copy");
    expect(panel.textContent).toContain(`Kind${DOCUMENT_KIND_TEXT}`);
    expect(panel.textContent).toContain("New: new.chatgpt.com.");
    const save = within(panel).getByRole("button", { name: "Save the new copy" });
    expect(save.getAttribute("aria-disabled")).toBe("true");
    fireEvent.input(within(panel).getByLabelText("To confirm, type chatgpt.com"), {
      target: { value: "chatgpt.com" },
    });
    fireEvent.click(save);
    await waitFor(() =>
      expect(calls.find((c) => c.path === "/oauth/apps/document")?.body).toEqual({
        url: DOC_APP.clientId,
        hash: "b".repeat(64),
        confirm: "chatgpt.com",
        id: 4,
        disabled: false,
      }),
    );
  });
});

describe("switches", () => {
  it("shows each switch with its text, and the address to paste when it is on", async () => {
    mockApi(ownerRoutes());
    await openApps();
    const switches = await waitFor(() => {
      const c = card("Switches");
      expect(c.querySelectorAll("fieldset")).toHaveLength(2);
      return c;
    });
    const oauth = within(switches).getByLabelText(SWITCH_TEXT.oauth.label) as HTMLInputElement;
    expect(oauth.checked).toBe(true);
    expect(document.getElementById(oauth.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      SWITCH_TEXT.oauth.text,
    );
    expect(switches.textContent).toContain("https://links.example.com/api/mcp");
    expect(switches.textContent).toContain("https://links.example.com/api/v1");
    // The second domain's endpoint is off: no address for it.
    expect(switches.textContent).not.toContain("https://two.example.net/api/mcp");
    const create = document.getElementById("switch-mcp_create-1") as HTMLInputElement;
    expect(create.checked).toBe(false);
    expect(document.getElementById("switch-mcp_create-1-text")?.textContent).toBe(
      SWITCH_TEXT.mcp_create.text,
    );
    expect(SWITCH_TEXT.mcp_create.text).toContain("not health-checked until a person saves it");
    // A real switch control with a label.
    expect(create.getAttribute("type")).toBe("checkbox");
    expect(create.labels?.[0]?.textContent).toBe(SWITCH_TEXT.mcp_create.label);
  });

  it("asks before a switch goes on, and turns one off at once", async () => {
    const { calls } = mockApi(
      ownerRoutes({
        "PUT /oauth/settings": (body) => ({ body: { ...(body as object), changed: true } }),
      }),
    );
    await openApps();
    await waitFor(() => expect(document.getElementById("switch-mcp_create-1")).toBeTruthy());
    fireEvent.click(document.getElementById("switch-mcp_create-1") as HTMLElement);
    const dialog = (
      await screen.findByRole("heading", {
        name: `Turn on ${SWITCH_TEXT.mcp_create.label} on links.example.com?`,
      })
    ).closest("dialog") as HTMLElement;
    expect(dialog.textContent).toContain(SWITCH_TEXT.mcp_create.text);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
        key: "mcp_create",
        on: true,
        domainId: 1,
      }),
    );
    // When the first change is done, the switches take clicks again.
    await waitFor(() =>
      expect(document.getElementById("switch-mcp-1")?.getAttribute("aria-disabled")).toBeNull(),
    );
    fireEvent.click(document.getElementById("switch-mcp-1") as HTMLElement);
    await waitFor(() =>
      expect(calls.filter((c) => c.method === "PUT")[1]?.body).toEqual({
        key: "mcp",
        on: false,
        domainId: 1,
      }),
    );
  });

  it("shows the sign-in note for a session older than 15 minutes", async () => {
    mockApi(
      ownerRoutes({
        "PUT /oauth/settings": () => ({
          status: 403,
          body: { error: { code: "reauth_required", message: "Sign in again." } },
        }),
      }),
    );
    await openApps();
    await waitFor(() => expect(document.getElementById("switch-mcp-1")).toBeTruthy());
    fireEvent.click(document.getElementById("switch-mcp-1") as HTMLElement);
    const switches = card("Switches");
    expect(
      await within(switches).findByText("For your security, sign in again to make this change."),
    ).toBeTruthy();
    expect(within(switches).getByRole("button", { name: "Sign in again" })).toBeTruthy();
    // The switch did not change.
    expect((document.getElementById("switch-mcp-1") as HTMLInputElement).checked).toBe(true);
  });
});

describe("keyboard and labels", () => {
  it("labels every control, uses native controls, and sets no tab order of its own", async () => {
    mockApi(ownerRoutes());
    await openApps();
    await waitFor(() => expect(document.getElementById("switch-mcp-1")).toBeTruthy());
    const main = document.querySelector("main") as HTMLElement;
    for (const control of main.querySelectorAll("input, textarea, select")) {
      expect(
        (control as HTMLInputElement).labels?.length ?? 0,
        control.outerHTML.slice(0, 80),
      ).toBeGreaterThan(0);
    }
    expect(main.querySelectorAll("[tabindex]:not([tabindex='-1']):not(.table-wrap)")).toHaveLength(
      0,
    );
    expect(main.querySelectorAll("[onclick]:not(button), div[role=button]")).toHaveLength(0);
  });
});
