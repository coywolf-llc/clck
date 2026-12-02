import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBERS_TEXT, SWITCH_TEXT } from "../../shared/oauth";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { resetFirstRoute } from "../src/components/page";
import type { AppView } from "../src/screens/apps/AppRow";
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
    "GET /domains/1/oauth/grants?mine=1": () => ({ body: { grants: [grant()], oauth: true } }),
    "GET /domains/2/oauth/grants?mine=1": () => ({ body: { grants: [], oauth: true } }),
    "GET /domains/1/oauth/grants": () => ({
      body: {
        grants: [grant(), grant({ id: 8, userId: 5, userEmail: "ed@example.com" })],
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
        "GET /domains/1/oauth/grants?mine=1": () => ({
          body: { grants: [grant({ userId: 5 })], oauth: true },
        }),
        "GET /domains/2/oauth/grants?mine=1": () => ({ body: { grants: [], oauth: true } }),
      });
      await openApps();
      await screen.findByText("Claude");
      expect(h2s()).toEqual(["Connected apps"]);
      // Only the user's own lists were read; no owner route.
      expect(calls.every((c) => c.path === "/me" || c.path.endsWith("?mine=1"))).toBe(true);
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
      "GET /domains/1/oauth/grants?mine=1": () => ({
        body: {
          grants: [
            grant({
              id: 1,
              scopes: ["links:read", "stats:read", "links:write"],
              scopesNow: ["links:read", "stats:read"],
              roleLimits: true,
            }),
            grant({
              id: 2,
              app: { ...grant().app, name: "Closed", members: false },
              appClosed: true,
              scopesNow: [],
            }),
            grant({ id: 3, app: { ...grant().app, name: "Old" }, state: "ended" }),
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
        "GET /domains/1/oauth/grants?mine=1": () => ({
          body: { grants: gone ? [] : [grant()], oauth: true },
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
        "GET /domains/1/oauth/grants?mine=1": () => ({
          body: { grants: gone ? [] : [own], oauth: true },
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
    expect(form.textContent).toContain("clck_app_NEW");
    expect(calls.find((c) => c.path === "/oauth/apps" && c.method === "POST")?.body).toEqual({
      name: "My tool",
      redirect_uris: ["https://tool.example/cb", "http://localhost/cb"],
      confidential: true,
      members: false,
    });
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
    const members = within(claude as HTMLElement).getByLabelText("Members may approve it");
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
    fireEvent.click(within(claude).getByLabelText("Members may approve it"));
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
