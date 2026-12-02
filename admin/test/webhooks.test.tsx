import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WEBHOOK_URL_TEXT } from "../../shared/webhook-url";
import { INSTALL_HOSTS, WEBHOOK_URL_CASES } from "../../test/fixtures/webhook-url";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import type { DeliveryItem, WebhookItem } from "../src/screens/domains/Webhooks";
import { goTo, type Handler, liveRegionText, ME, memberMe, mockApi } from "./helpers";

/** The webhooks card in the settings of a domain (docs/plan-phase-3.md, Task 11). */

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const FULL_URL = "https://hooks.zapier.com/hooks/catch/123/abc?token=s3cr3t-in-the-url";

const ZAPIER: WebhookItem = {
  id: 11,
  name: "Zapier",
  host: "hooks.zapier.com",
  events: ["links.created", "links.updated"],
  active: true,
  disabled_reason: null,
  failures: 0,
  last_code: "200",
  last_attempt_at: "2026-12-01T08:02:11.000Z",
  last_success_at: "2026-12-01T08:02:11.000Z",
  created_at: "2026-11-30T10:00:00.000Z",
  updated_at: "2026-11-30T10:00:00.000Z",
};

const GONE: WebhookItem = {
  ...ZAPIER,
  id: 12,
  name: "Old receiver",
  host: "old.example.org",
  events: ["links.deleted"],
  active: false,
  disabled_reason: "gone",
  failures: 1,
  last_code: "410",
};

const DELIVERIES: DeliveryItem[] = [
  {
    id: "msg_77",
    event: "links.updated",
    created_at: "2026-12-01T09:00:00.000Z",
    attempts: 2,
    status: "pending",
    code: "500",
    first_attempt_at: "2026-12-01T09:00:00.000Z",
    finished_at: null,
  },
  {
    id: "msg_76",
    event: "links.created",
    created_at: "2026-12-01T08:59:00.000Z",
    attempts: 6,
    status: "failed",
    code: "timeout",
    first_attempt_at: "2026-12-01T08:59:00.000Z",
    finished_at: "2026-12-02T09:00:00.000Z",
  },
  {
    id: "msg_75",
    event: "link.click_threshold",
    created_at: "2026-12-01T06:17:00.000Z",
    attempts: 1,
    status: "delivered",
    code: "204",
    first_attempt_at: "2026-12-01T06:17:00.000Z",
    finished_at: "2026-12-01T06:17:01.000Z",
  },
];

const REAUTH = {
  status: 403,
  body: {
    error: {
      code: "reauth_required",
      message: "For your security, sign in again to make this change.",
    },
  },
};

function routes(
  hooks: WebhookItem[],
  extra: Record<string, Handler> = {},
  me: unknown = ME,
): Record<string, Handler> {
  return {
    "GET /me": () => ({ body: me }),
    "GET /domains": () => ({ body: { domains: [] } }),
    "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
    "GET /domains/1/webhooks": () => ({ body: { webhooks: hooks } }),
    "GET /domains/1/webhooks/11/deliveries": () => ({ body: { deliveries: DELIVERIES } }),
    "GET /domains/1/webhooks/12/deliveries": () => ({ body: { deliveries: [] } }),
    ...extra,
  };
}

/** Waits until the panel of a webhook has done its action. */
const idle = (panel: HTMLElement) =>
  waitFor(() => expect(panel.getAttribute("aria-busy")).toBeNull());

/** Opens the panel of a webhook. Its name is the webhook's name and host. */
async function manage(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Manage ${name}` }));
  return screen.findByRole("region", { name: new RegExp(`^${name} [a-z]`) });
}

describe("Webhooks card", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/domains");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("adds a webhook and shows its secret one time, never in the list", async () => {
    const made: WebhookItem = { ...ZAPIER, id: 13, name: "n8n", host: "n8n.example.net" };
    let list: WebhookItem[] = [];
    const { calls } = mockApi(
      routes([], {
        "GET /domains/1/webhooks": () => ({ body: { webhooks: list } }),
        "POST /domains/1/webhooks": () => {
          list = [made];
          return { status: 201, body: { webhook: made, secret: SECRET } };
        },
        "GET /domains/1/webhooks/13/deliveries": () => ({ body: { deliveries: [] } }),
      }),
    );
    render(<App />);
    expect(await screen.findByText("No webhooks yet.")).toBeTruthy();
    const form = screen.getByRole("form", { name: "Add a webhook" });
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "n8n" } });
    fireEvent.input(within(form).getByLabelText("URL"), {
      target: { value: "https://n8n.example.net/webhook/1?key=abc" },
    });
    fireEvent.click(within(form).getByLabelText(/links\.deleted/));
    fireEvent.click(within(form).getByRole("button", { name: "Add webhook" }));

    // The secret is in a plain labelled field. No live region has it: a screen reader says
    // only that the secret is shown (follow-up item 4).
    const field = (await screen.findByLabelText("Signing secret of n8n")) as HTMLInputElement;
    expect(field.value).toBe(SECRET);
    expect(field.readOnly).toBe(true);
    expect(await screen.findByText("The signing secret is shown below. Copy it now.")).toBeTruthy();
    expect(liveRegionText()).not.toContain(SECRET);
    expect(liveRegionText()).not.toContain(SECRET.slice(6));
    expect(screen.getByText("Copy this secret now. You cannot see it again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy secret" })).toBeTruthy();
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      name: "n8n",
      url: "https://n8n.example.net/webhook/1?key=abc",
      events: ["links.created", "links.deleted"],
    });
    // The list shows the host only.
    const table = await screen.findByRole("region", { name: "Webhooks for links.example.com" });
    expect(within(table).getByText("n8n.example.net")).toBeTruthy();
    expect(table.textContent).not.toContain("key=abc");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByText(SECRET)).toBeNull());
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain("key=abc");
  });

  it("checks the URL rules when the field loses focus, with the reason at the field", async () => {
    // The install of the shared URL table: its hostnames are domains of the owner.
    const me = {
      ...ME,
      domains: ME.domains.map((d, i) => ({ ...d, hostname: INSTALL_HOSTS[i] as string })),
    };
    mockApi(routes([], {}, me));
    render(<App />);
    const form = await screen.findByRole("form", { name: "Add a webhook" });
    const input = within(form).getByLabelText("URL") as HTMLInputElement;
    for (const c of WEBHOOK_URL_CASES) {
      fireEvent.input(input, { target: { value: c.url } });
      // An empty field is checked when the form is sent.
      if (c.url === "") continue;
      fireEvent.blur(input);
      const error = form.querySelector("#webhook-url-error");
      if (c.expect.ok) {
        expect(error, c.url).toBeNull();
        expect(input.getAttribute("aria-invalid"), c.url).toBe("false");
      } else {
        expect(error?.textContent, c.url).toBe(`Error: ${WEBHOOK_URL_TEXT[c.expect.code]}`);
        expect(input.getAttribute("aria-invalid"), c.url).toBe("true");
        expect(input.getAttribute("aria-describedby"), c.url).toContain("webhook-url-error");
      }
    }
    // Typing clears the error.
    fireEvent.input(input, { target: { value: "https://10.0.0.1/" } });
    fireEvent.blur(input);
    expect(form.querySelector("#webhook-url-error")).not.toBeNull();
    fireEvent.input(input, { target: { value: "https://hooks.example.com/" } });
    expect(form.querySelector("#webhook-url-error")).toBeNull();
  });

  it("sends nothing for a refused URL, and shows a refusal of the server at the field", async () => {
    let posts = 0;
    mockApi(
      routes([], {
        "POST /domains/1/webhooks": () => {
          posts += 1;
          return {
            status: 400,
            body: {
              error: { code: "url_install_host", message: WEBHOOK_URL_TEXT.install_host },
            },
          };
        },
      }),
    );
    render(<App />);
    const form = await screen.findByRole("form", { name: "Add a webhook" });
    fireEvent.input(within(form).getByLabelText("Name"), { target: { value: "Mine" } });
    fireEvent.input(within(form).getByLabelText("URL"), {
      target: { value: "http://hooks.example.com/" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Add webhook" }));
    expect(await screen.findByText("There is a problem")).toBeTruthy();
    expect(within(form).getAllByText(WEBHOOK_URL_TEXT.not_https).length).toBe(2);
    expect(posts).toBe(0);

    // A hostname that the browser does not know as one of the install: the server refuses it.
    fireEvent.input(within(form).getByLabelText("URL"), {
      target: { value: "https://other-install.example.com/" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Add webhook" }));
    await waitFor(() => expect(posts).toBe(1));
    expect(
      (await within(form).findAllByText(WEBHOOK_URL_TEXT.install_host)).length,
    ).toBeGreaterThan(0);
    expect(within(form).getByLabelText("URL").getAttribute("aria-invalid")).toBe("true");
  });

  it("asks to sign in again when the server says the session is too old", async () => {
    const { calls } = mockApi(
      routes([ZAPIER], {
        "POST /domains/1/webhooks": () => REAUTH,
        "GET /domains/1/webhooks/11": () => REAUTH,
        "POST /auth/sign-out": () => ({ status: 204 }),
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Show the URL" }));
    const again = await screen.findByRole("button", { name: "Sign in again" });
    expect(screen.getByText("For your security, sign in again to make this change.")).toBeTruthy();
    expect(document.body.textContent).not.toContain(FULL_URL);
    fireEvent.click(again);
    await waitFor(() =>
      expect(calls.some((c) => c.method === "POST" && c.path === "/auth/sign-out")).toBe(true),
    );
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(window.location.search).toBe("?next=/admin/domains");
  });

  it("shows the full URL only on request, with a fresh session", async () => {
    mockApi(
      routes([ZAPIER], {
        "GET /domains/1/webhooks/11": () => ({ body: { webhook: { ...ZAPIER, url: FULL_URL } } }),
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    // The list and the panel have the host, never the URL.
    expect(document.body.textContent).toContain("hooks.zapier.com");
    expect(document.body.textContent).not.toContain("token=");
    fireEvent.click(within(panel).getByRole("button", { name: "Show the URL" }));
    expect(await within(panel).findByText(FULL_URL)).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Hide the URL" }));
    await waitFor(() => expect(document.body.textContent).not.toContain(FULL_URL));
  });

  it("shows the result of a test event, and the test button is off for a webhook that is off", async () => {
    let answer = { status: 200 as number | null, code: "200", delivered: true };
    const { calls } = mockApi(
      routes([ZAPIER, GONE], {
        "POST /domains/1/webhooks/11/test": () => ({ body: { result: answer } }),
        "POST /domains/1/webhooks/12/test": () => ({
          status: 409,
          body: { error: { code: "webhook_off", message: "This webhook is off." } },
        }),
      }),
    );
    render(<App />);
    let panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Send test event" }));
    expect(await within(panel).findByText("Test event delivered: HTTP 200.")).toBeTruthy();
    await idle(panel);
    answer = { status: null, code: "timeout", delivered: false };
    fireEvent.click(within(panel).getByRole("button", { name: "Send test event" }));
    expect(
      await within(panel).findByText("Test event not delivered: No answer in 5 seconds (timeout)."),
    ).toBeTruthy();

    panel = await manage("Old receiver");
    const test = within(panel).getByRole("button", { name: "Send test event" });
    expect(test.getAttribute("aria-disabled")).toBe("true");
    expect(test.getAttribute("aria-describedby")).toBeTruthy();
    expect(within(panel).getByText("Turn the webhook on to send a test event.")).toBeTruthy();
    fireEvent.click(test);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.path === "/domains/1/webhooks/12/test")).toBe(false);
  });

  it("warns about a webhook that the app turned off, with the reason", async () => {
    mockApi(
      routes([ZAPIER, GONE, { ...GONE, id: 14, name: "Flaky", disabled_reason: "failures" }]),
    );
    render(<App />);
    expect(
      await screen.findByText("The app turned off the webhook Old receiver (old.example.org):"),
    ).toBeTruthy();
    const text = document.body.textContent ?? "";
    expect(text).toContain("the receiver answered 410 (Gone). Its open events ended.");
    expect(text).toContain("its sends failed for 3 days and at least 5 times in a row.");
    expect(screen.getAllByText("Off, turned off by the app")).toHaveLength(2);
    // A webhook that the owner turned off has no warning.
    cleanup();
    mockApi(routes([{ ...GONE, disabled_reason: "owner" }]));
    render(<App />);
    expect(await screen.findByText("Off")).toBeTruthy();
    expect(document.body.textContent).not.toContain("The app turned off");
  });

  it("keeps the delete button off until the typed text is the host", async () => {
    const { calls } = mockApi(
      routes([ZAPIER], { "DELETE /domains/1/webhooks/11": () => ({ status: 204 }) }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the webhook Zapier?" });
    const button = within(dialog).getByRole("button", { name: "Delete webhook" });
    const input = within(dialog).getByLabelText(/To confirm, type/);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.input(input, { target: { value: "hooks.zapier" } });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // Selected while off, it says what to type and sends nothing.
    fireEvent.click(button);
    expect(await within(dialog).findByText("Type hooks.zapier.com exactly.")).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.input(input, { target: { value: "hooks.zapier.com" } });
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    await waitFor(() =>
      expect(calls.find((c) => c.method === "DELETE")).toEqual({
        method: "DELETE",
        path: "/domains/1/webhooks/11",
        body: { confirm: "hooks.zapier.com" },
      }),
    );
    // The panel of the webhook is gone: the focus goes to the webhook table, not to the page.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("region", { name: "Webhooks for links.example.com" }),
      ),
    );
  });

  it("sends the delete again while the server answers 202 (W8)", async () => {
    let n = 0;
    const { calls } = mockApi(
      routes([ZAPIER], {
        "DELETE /domains/1/webhooks/11": () =>
          ++n < 3 ? { status: 202, body: { removed: false } } : { status: 204 },
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete the webhook Zapier?" });
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "hooks.zapier.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete webhook" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(3));
    expect(
      calls
        .filter((c) => c.method === "DELETE")
        .every((c) => {
          return JSON.stringify(c.body) === JSON.stringify({ confirm: "hooks.zapier.com" });
        }),
    ).toBe(true);
    await waitFor(() => expect(liveRegionText()).toContain("Deleted the webhook Zapier."));
  });

  it("warns, without an error, about a URL that seems to be in the Cloudflare zone of the install (W5)", async () => {
    mockApi(routes([]));
    render(<App />);
    const url = (await screen.findByLabelText("URL")) as HTMLInputElement;
    // links.example.com is a domain of the install: hooks.example.com is likely in its zone.
    fireEvent.input(url, { target: { value: "https://hooks.example.com/in" } });
    const note = await screen.findByText(/seems to be in the same Cloudflare zone as/);
    expect(note.textContent).toContain("Warning: ");
    expect(note.textContent).toContain("do not rely on them");
    expect(url.getAttribute("aria-describedby")).toContain(note.id);
    expect(url.getAttribute("aria-invalid")).toBe("false");
    // Another zone: no warning.
    fireEvent.input(url, { target: { value: "https://hooks.zapier.com/in" } });
    await waitFor(() =>
      expect(screen.queryByText(/seems to be in the same Cloudflare zone as/)).toBeNull(),
    );
  });

  it("lists the last events with status codes and fixed codes only", async () => {
    mockApi(routes([ZAPIER]));
    render(<App />);
    const panel = await manage("Zapier");
    const table = await within(panel).findByRole("region", { name: "Last 20 events of Zapier" });
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent));
    expect(rows).toEqual([
      ["links.updated", expect.any(String), "2", "Waiting for a retry", "HTTP 500"],
      ["links.created", expect.any(String), "6", "Failed", "No answer in 5 seconds (timeout)"],
      ["link.click_threshold", expect.any(String), "1", "Delivered", "HTTP 204"],
    ]);
  });

  it("makes a new secret after a confirm, and shows it one time", async () => {
    const { calls } = mockApi(
      routes([ZAPIER], {
        "POST /domains/1/webhooks/11/secret": () => ({
          body: { webhook: ZAPIER, secret: `${SECRET}x` },
        }),
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "New secret" }));
    const dialog = await screen.findByRole("dialog", { name: "Make a new secret for Zapier?" });
    expect(dialog.textContent).toContain("The old secret stops at once.");
    expect(calls.some((c) => c.path.endsWith("/secret"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Make new secret" }));
    const field = (await screen.findByLabelText("Signing secret of Zapier")) as HTMLInputElement;
    expect(field.value).toBe(`${SECRET}x`);
    expect(liveRegionText()).not.toContain(SECRET);
    expect(screen.getByRole("button", { name: "Copy secret" })).toBeTruthy();
  });

  it("turns a webhook off after a confirm, and on again", async () => {
    let hook = ZAPIER;
    const { calls } = mockApi(
      routes([], {
        "GET /domains/1/webhooks": () => ({ body: { webhooks: [hook] } }),
        "PATCH /domains/1/webhooks/11": (body) => {
          hook = {
            ...hook,
            active: (body as { active: boolean }).active,
            disabled_reason: "owner",
          };
          return { body: { webhook: hook } };
        },
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Turn off" }));
    const dialog = await screen.findByRole("dialog", { name: "Turn off Zapier?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect(await within(panel).findByRole("button", { name: "Turn on" })).toBeTruthy();
    await idle(panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Turn on" }));
    expect(await within(panel).findByRole("button", { name: "Turn off" })).toBeTruthy();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { active: false },
      { active: true },
    ]);
  });

  it("changes the name and events, and sends a new URL only when one is typed", async () => {
    const { calls } = mockApi(
      routes([ZAPIER], {
        "PATCH /domains/1/webhooks/11": () => ({ body: { webhook: ZAPIER } }),
      }),
    );
    render(<App />);
    const panel = await manage("Zapier");
    fireEvent.click(within(panel).getByRole("button", { name: "Change" }));
    const dialog = await screen.findByRole("dialog", { name: "Change Zapier" });
    fireEvent.input(within(dialog).getByLabelText("Name"), { target: { value: "Zapier 2" } });
    fireEvent.click(within(dialog).getByLabelText(/link\.click_threshold/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save webhook" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
      name: "Zapier 2",
      events: ["links.created", "links.updated", "link.click_threshold"],
    });
  });

  it("allows at most 5 webhooks, and is for the owner only", async () => {
    const five = [1, 2, 3, 4, 5].map((i) => ({ ...ZAPIER, id: 20 + i, name: `Hook ${i}` }));
    mockApi(routes(five));
    render(<App />);
    expect(
      await screen.findByText(
        "This domain has 5 webhooks, the most it can have. Delete one to add another.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Add a webhook" })).toBeNull();
    cleanup();

    const { calls } = mockApi(routes([ZAPIER], {}, memberMe({ 1: "editor" })));
    render(<App />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("Webhooks for links.example.com")).toBeNull();
    expect(calls.some((c) => c.path.includes("/webhooks"))).toBe(false);
  });
});
