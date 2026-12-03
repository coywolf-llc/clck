import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_TOKEN_PERMISSIONS } from "../../shared/cloudflare";
import { App } from "../src/app";
import { formValues } from "../src/screens/Cloudflare";
import { goTo, ME, memberMe, mockApi } from "./helpers";

const CONNECTED = { ...ME, cloudflare: { configured: true } };
const ZONE = "0123456789abcdef0123456789abcdef";

const STATUS = {
  configured: true,
  valid: true,
  tokenKind: "user",
  account: { id: "acc", name: "Owner account" },
  worker: "clck",
  primaryZone: { id: ZONE, name: "example.com" },
  workerError: null,
  writesEnabled: true,
  tokenCheck: { ok: true, checked: true, extra: [], problems: [], message: "" },
  features: ADMIN_TOKEN_PERMISSIONS.map((p) => ({
    id: p.id,
    label: p.label,
    use: p.use,
    ok: p.id !== "dns_read",
    message: p.id === "dns_read" ? `Missing: ${p.label}` : null,
  })),
};

const WORKER = {
  worker: "clck",
  secrets: ["SESSION_SECRET", "SETUP_TOKEN"],
  missingSecrets: ["ENCRYPTION_KEY"],
  setupTokenPresent: true,
  vars: [{ name: "UNIQUE_VISITORS", value: "on" }],
  deployment: { createdOn: "2026-12-01T10:00:00Z", versions: [{ id: "v-2", percentage: 100 }] },
  versions: [
    { id: "v-2", number: 2, createdOn: "2026-12-01T10:00:00Z", source: "wrangler" },
    { id: "v-1", number: 1, createdOn: "2026-11-30T10:00:00Z", source: "wrangler" },
  ],
  errors: [],
};

const ZONES = {
  zones: [
    { id: ZONE, name: "example.com", plan: "free", clckHostnames: ["links.example.com"] },
    { id: "f".repeat(32), name: "other.org", plan: "free", clckHostnames: [] },
  ],
};

const SETTINGS = {
  zone: { id: ZONE, name: "example.com", plan: "free" },
  hostnames: ["links.example.com"],
  baseline: [
    {
      id: "always_use_https",
      label: "Always Use HTTPS",
      current: "Off",
      recommended: "On",
      ok: false,
      editable: true,
    },
  ],
  securityLevel: "medium",
  browserCheck: "on",
  notEditable: [],
};

const RULES = {
  rules: [
    {
      id: "2".repeat(32),
      description: "Block a bad bot",
      name: "Block a bad bot",
      expression: "x",
      action: "block",
      enabled: true,
      clck: false,
    },
  ],
};

function connectedRoutes(extra: Parameters<typeof mockApi>[0] = {}) {
  return {
    "GET /me": () => ({ body: CONNECTED }),
    "GET /cloudflare/status": () => ({ body: STATUS }),
    "GET /cloudflare/worker": () => ({ body: WORKER }),
    "GET /cloudflare/zones": () => ({ body: ZONES }),
    [`GET /cloudflare/zones/${ZONE}/settings`]: () => ({ body: SETTINGS }),
    [`GET /cloudflare/zones/${ZONE}/rules/waf`]: () => ({ body: RULES }),
    [`GET /cloudflare/zones/${ZONE}/rules/cache`]: () => ({ body: { rules: [] } }),
    [`GET /cloudflare/zones/${ZONE}/rules/ratelimit`]: () => ({ body: { rules: [] } }),
    ...extra,
  };
}

describe("Cloudflare screen", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/cloudflare");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("explains the admin token and its exact permissions when not connected", async () => {
    const { calls } = mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Not connected" })).toBeTruthy();
    expect(screen.getAllByText("CF_API_TOKEN").length).toBeGreaterThan(0);
    for (const p of ADMIN_TOKEN_PERMISSIONS) expect(screen.getByText(p.label)).toBeTruthy();
    expect(screen.getByText("User > API Tokens > Read")).toBeTruthy();
    expect(screen.getByText(/and no others/)).toBeTruthy();
    expect(screen.getByText(/reads the token's own permissions before every change/)).toBeTruthy();
    // No account-level write permission is ever suggested.
    expect(document.body.textContent).not.toMatch(/Rulesets/);
    expect(screen.getByText("npm run cf -- secrets set CF_API_TOKEN")).toBeTruthy();
    expect(calls.some((c) => c.path.startsWith("/cloudflare"))).toBe(false);
  });

  it("is in the navigation for the owner only", async () => {
    mockApi({ "GET /me": () => ({ body: ME }) });
    render(<App />);
    expect(await screen.findByRole("link", { name: "Cloudflare" })).toBeTruthy();
    cleanup();
    goTo("/admin/cloudflare");
    mockApi({ "GET /me": () => ({ body: memberMe({ 1: "editor" }) }) });
    render(<App />);
    expect(await screen.findByRole("link", { name: "Links" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Cloudflare" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Not connected" })).toBeNull();
  });

  it("shows the status, missing permissions, and read-only Worker facts with commands", async () => {
    mockApi(connectedRoutes());
    render(<App />);
    expect(await screen.findByText("Owner account")).toBeTruthy();
    expect(screen.getByText("Missing")).toBeTruthy();
    expect(await screen.findByText("ENCRYPTION_KEY is missing.")).toBeTruthy();
    expect(screen.getByText("npm run cf -- secrets set ENCRYPTION_KEY --random")).toBeTruthy();
    expect(screen.getByText("npm run cf -- secrets delete SETUP_TOKEN")).toBeTruthy();
    expect(screen.getByText("npm run cf -- rollback v-1")).toBeTruthy();
    expect(screen.getByText("npm run cf -- vars set UNIQUE_VISITORS <value>")).toBeTruthy();
    // The Worker card has no button that changes the Worker.
    expect(screen.queryByRole("button", { name: /roll back|rollback|delete secret/i })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a red warning with the extra permissions, and turns changes off", async () => {
    mockApi(
      connectedRoutes({
        "GET /cloudflare/status": () => ({
          body: {
            ...STATUS,
            writesEnabled: false,
            tokenCheck: {
              ok: false,
              checked: true,
              extra: ["Workers Scripts Write", "DNS Write"],
              problems: [],
              message: "",
            },
          },
        }),
      }),
    );
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Changes from the admin are off.");
    expect(within(alert).getByText("Workers Scripts Write")).toBeTruthy();
    expect(within(alert).getByText("DNS Write")).toBeTruthy();
    const add = await screen.findByRole("button", { name: "Add the rule" });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    const purge = await screen.findByRole("button", { name: "Purge the cache" });
    expect((purge as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the error when the token check failed or WORKER_NAME is wrong", async () => {
    mockApi(
      connectedRoutes({
        "GET /cloudflare/status": () => ({
          body: {
            ...STATUS,
            workerError: "The token cannot read a Worker named other in this account.",
            writesEnabled: false,
            tokenCheck: {
              ok: false,
              checked: false,
              extra: [],
              problems: ["Could not check the token: Cloudflare answered with status 403."],
              message: "",
            },
          },
        }),
      }),
    );
    render(<App />);
    const alerts = await screen.findAllByRole("alert");
    const text = alerts.map((a) => a.textContent).join(" ");
    expect(text).toContain("The token cannot read a Worker named other");
    expect(text).toContain("Cloudflare answered with status 403.");
    expect(text).toContain("could not confirm");
  });

  it("shows rules that CLCK did not make as read-only", async () => {
    mockApi(connectedRoutes());
    render(<App />);
    expect(await screen.findByText("Block a bad bot")).toBeTruthy();
    expect(screen.getByText("Someone else (read only)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit Block a bad bot" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Block a bad bot" })).toBeNull();
  });

  it("moves the focus to the heading of the card after the last CLCK rule is deleted", async () => {
    const id = "3".repeat(32);
    let rules = [
      { ...RULES.rules[0], id, name: "Limit bots", description: "Limit bots", clck: true },
    ];
    const { calls } = mockApi(
      connectedRoutes({
        [`GET /cloudflare/zones/${ZONE}/rules/waf`]: () => ({ body: { rules } }),
        [`DELETE /cloudflare/zones/${ZONE}/rules/waf/${id}`]: () => {
          rules = [];
          return { status: 204 };
        },
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Limit bots" }));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    const input = within(dialog).getByLabelText(/To confirm, type/);
    const expected = input.closest(".field")?.querySelector("strong")?.textContent ?? "";
    fireEvent.input(input, { target: { value: expected } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE")).toBe(true));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Delete Limit bots" })).toBeNull(),
    );
    // The Delete button is gone with its row: the focus is not left on the page body.
    await waitFor(() => expect(document.activeElement?.id).toBe("cf-rules-waf-title"));
  });

  it("purges only after the hostname is typed", async () => {
    const { calls } = mockApi(
      connectedRoutes({
        "POST /cloudflare/purge": () => ({ body: { purged: "links.example.com" } }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Purge the cache" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Purge the cache for links.example.com?" })
    ).closest("dialog") as HTMLElement;
    const input = within(dialog).getByLabelText(/To confirm, type/);
    fireEvent.input(input, { target: { value: "links.example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Purge cache" }));
    expect(await within(dialog).findByText("Type links.example.com exactly.")).toBeTruthy();
    expect(calls.some((c) => c.path === "/cloudflare/purge")).toBe(false);
    // The focus goes from the button to the field, which names its error.
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const described = document.getElementById(input.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe("Error: Type links.example.com exactly.");
    fireEvent.input(input, { target: { value: "links.example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Purge cache" }));
    await waitFor(() => expect(calls.some((c) => c.path === "/cloudflare/purge")).toBe(true));
    expect(calls.find((c) => c.path === "/cloudflare/purge")?.body).toEqual({
      hostname: "links.example.com",
      confirm: "links.example.com",
    });
  });

  it("applies the baseline only after the zone name is typed", async () => {
    const { calls } = mockApi(
      connectedRoutes({
        [`POST /cloudflare/zones/${ZONE}/baseline`]: () => ({
          body: { applied: ["always_use_https"] },
        }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Apply the chosen settings" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Change 1 setting(s) on example.com?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply settings" }));
    expect(await within(dialog).findByText("Type example.com exactly.")).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith("/baseline"))).toBe(false);
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Apply settings" }));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/baseline"))?.body).toEqual({
        items: ["always_use_https"],
        confirm: "example.com",
      }),
    );
  });

  it("turns Browser Integrity Check off only after the zone name is typed", async () => {
    const { calls } = mockApi(
      connectedRoutes({
        [`POST /cloudflare/zones/${ZONE}/browser-check`]: () => ({ body: { browserCheck: "off" } }),
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn it off" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Turn Browser Integrity Check off?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn it off" }));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/browser-check"))?.body).toEqual({
        value: "off",
        confirm: "example.com",
      }),
    );
  });

  it("explains why a block rule on the admin paths is refused", async () => {
    const { calls } = mockApi(connectedRoutes());
    render(<App />);
    const buttons = await screen.findAllByRole("button", { name: "Add a rule" });
    fireEvent.click(buttons[0] as HTMLElement); // custom rules (WAF) come first
    fireEvent.input(await screen.findByLabelText("Path starts with (optional)"), {
      target: { value: "/admin" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    expect((await screen.findAllByText(/could lock you out/)).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });
});

describe("rules on the paths of apps (Q184)", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/cloudflare");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  async function addWafRule(pathPrefix: string, action = "Block") {
    const buttons = await screen.findAllByRole("button", { name: "Add a rule" });
    fireEvent.click(buttons[0] as HTMLElement); // custom rules (WAF) come first
    fireEvent.input(await screen.findByLabelText("Path starts with (optional)"), {
      target: { value: pathPrefix },
    });
    fireEvent.click(screen.getByLabelText(action));
    fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
    return (await screen.findByRole("heading", { name: "Save this rule on example.com?" })).closest(
      "dialog",
    ) as HTMLElement;
  }

  const saved = { rule: { id: "3".repeat(32), name: "block", description: "CLCK: block" } };

  it("warns and asks before a block rule on /api/mcp while apps are on, then saves it", async () => {
    const { calls } = mockApi(
      connectedRoutes({
        "GET /cloudflare/status": () => ({ body: { ...STATUS, oauth: true } }),
        [`POST /cloudflare/zones/${ZONE}/rules/waf`]: () => ({ status: 201, body: saved }),
      }),
    );
    render(<App />);
    const dialog = await addWafRule("/api/mcp");
    expect(dialog.textContent).toContain("Warning: Apps (OAuth) are on");
    expect(dialog.textContent).toContain("/api/mcp");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save the rule anyway" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({
        confirmAppPaths: true,
        pathPrefix: "/api/mcp",
        action: "block",
      }),
    );
  });

  it("has no warning while apps are off, or for another path, or for skip", async () => {
    for (const [oauth, path, action] of [
      [false, "/api/mcp", "Block"],
      [true, "/sale", "Block"],
      [true, "/api/mcp", "Skip the other custom rules"],
    ] as const) {
      goTo("/admin/cloudflare");
      const { calls } = mockApi(
        connectedRoutes({
          "GET /cloudflare/status": () => ({ body: { ...STATUS, oauth } }),
          [`POST /cloudflare/zones/${ZONE}/rules/waf`]: () => ({ status: 201, body: saved }),
        }),
      );
      render(<App />);
      const dialog = await addWafRule(path, action);
      expect(dialog.textContent, `${oauth} ${path}`).not.toContain("Apps (OAuth) are on");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
      await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
      expect(calls.find((c) => c.method === "POST")?.body).not.toHaveProperty("confirmAppPaths");
      cleanup();
    }
  });

  it("asks again when the server says that apps are on", async () => {
    let first = true;
    const { calls } = mockApi(
      connectedRoutes({
        [`POST /cloudflare/zones/${ZONE}/rules/waf`]: () => {
          if (first) {
            first = false;
            return {
              status: 409,
              body: { error: { code: "app_paths_confirm", message: "Apps are on." } },
            };
          }
          return { status: 201, body: saved };
        },
      }),
    );
    render(<App />);
    const dialog = await addWafRule("/.well-known/");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    const again = await within(dialog).findByRole("button", { name: "Save the rule anyway" });
    expect(dialog.textContent).toContain("Warning: Apps (OAuth) are on");
    fireEvent.click(again);
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "POST")[1]?.body).toMatchObject({
      confirmAppPaths: true,
    });
  });
});

describe("rule form", () => {
  it("reads a CLCK rule back into the form for editing", () => {
    const zone = {
      id: ZONE,
      name: "example.com",
      plan: "free",
      clckHostnames: ["a.example.com", "links.example.com"],
    };
    const waf = formValues(
      {
        id: "3".repeat(32),
        description: "CLCK: api",
        name: "api",
        expression:
          '(http.host eq "links.example.com") and starts_with(http.request.uri.path, "/api/") and http.request.method eq "POST"',
        action: "skip",
        actionParameters: {},
        enabled: true,
        clck: true,
      },
      zone,
    );
    expect(waf).toMatchObject({
      name: "api",
      hostname: "links.example.com",
      pathPrefix: "/api/",
      method: "POST",
      action: "skip",
    });
    const cache = formValues(
      {
        id: "4".repeat(32),
        description: "CLCK: c",
        name: "c",
        expression: '(http.host eq "a.example.com")',
        action: "set_cache_settings",
        actionParameters: { cache: true, edge_ttl: { default: 60 }, browser_ttl: { default: 30 } },
        enabled: true,
        clck: true,
      },
      zone,
    );
    expect(cache).toMatchObject({
      hostname: "a.example.com",
      pathPrefix: "",
      mode: "cache",
      edgeTtl: "60",
      browserTtl: "30",
    });
    expect(formValues(null, zone)).toMatchObject({
      hostname: "a.example.com",
      mode: "bypass",
      action: "block",
    });
  });
});

describe("Domains screen with Cloudflare", () => {
  beforeEach(() => {
    localStorage.clear();
    goTo("/admin/domains");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("checks a domain in four steps and shows the command to attach it", async () => {
    const { calls } = mockApi(
      connectedRoutes({
        "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
        "GET /cloudflare/domains/check?hostname=go.example.com": () => ({
          body: {
            hostname: "go.example.com",
            inClck: false,
            zone: { id: ZONE, name: "example.com" },
            conflicts: [{ type: "CNAME", name: "go.example.com", proxied: true }],
            attached: false,
            attachedTo: null,
            certificate: { status: "none", detail: null },
            command: "npm run cf -- domains add go.example.com",
            errors: [],
          },
        }),
        "POST /domains": () => ({
          status: 201,
          body: { domain: { ...ME.domains[1], id: 3, hostname: "go.example.com" } },
        }),
      }),
    );
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Add a custom domain" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Add a domain" })).toBeNull();
    const select = screen.getByLabelText("Domain", { selector: "#cf-zone-pick" });
    await screen.findByRole("option", { name: "example.com" });
    fireEvent.change(select, { target: { value: "example.com" } });
    fireEvent.input(screen.getByLabelText("Subdomain (optional)"), { target: { value: "go" } });
    fireEvent.click(screen.getByRole("button", { name: "Check domain" }));
    expect(
      await screen.findByText("Zone example.com found in your Cloudflare account"),
    ).toBeTruthy();
    expect(
      screen.getByText(/DNS records on the hostname block a custom domain: CNAME/),
    ).toBeTruthy();
    expect(screen.getByText("Not attached to the CLCK Worker yet")).toBeTruthy();
    expect(screen.getByText("npm run cf -- domains add go.example.com")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add domain" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "POST" && c.path === "/domains")?.body).toEqual({
        hostname: "go.example.com",
      }),
    );
  });

  it("removes a domain only after the hostname is typed", async () => {
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/2/tokens": () => ({ body: { tokens: [] } }),
      "DELETE /domains/2": () => ({ status: 204 }),
    });
    localStorage.setItem("clck.activeDomain", "2");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove domain two.example.net" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Remove two.example.net from CLCK?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "two.example.net" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove domain" }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === "DELETE")?.body).toEqual({
        confirm: "two.example.net",
      }),
    );
  });

  it("moves the focus to the list of domains after a domain is removed", async () => {
    let me = ME;
    mockApi({
      "GET /me": () => ({ body: me }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
      "GET /domains/2/tokens": () => ({ body: { tokens: [] } }),
      "DELETE /domains/2": () => {
        me = { ...ME, domains: ME.domains.filter((d) => d.id !== 2) };
        return { status: 204 };
      },
    });
    localStorage.setItem("clck.activeDomain", "2");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove domain two.example.net" }));
    const dialog = document.querySelector("dialog[open]") as HTMLElement;
    const input = within(dialog).getByLabelText(/To confirm, type/);
    fireEvent.input(input, { target: { value: "two.example.net" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove domain" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove domain two.example.net" })).toBeNull(),
    );
    // The card of the domain is gone with its button.
    await waitFor(() => expect(document.activeElement?.id).toBe("domains-list"));
  });

  it("repeats the removal of a domain while its app approvals are left to end (Phase 6, 202)", async () => {
    let left = 2;
    const { calls } = mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains/2/tokens": () => ({ body: { tokens: [] } }),
      "DELETE /domains/2": () => {
        if (left === 0) return { status: 204 };
        left -= 1;
        return { status: 202, body: { done: false, grantsLeft: left * 100 } };
      },
    });
    localStorage.setItem("clck.activeDomain", "2");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove domain two.example.net" }));
    const dialog = (
      await screen.findByRole("heading", { name: "Remove two.example.net from CLCK?" })
    ).closest("dialog") as HTMLElement;
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "two.example.net" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove domain" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(3));
  });
});
