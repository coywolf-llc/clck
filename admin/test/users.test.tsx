import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearReportCache } from "../src/api/client";
import { App } from "../src/app";
import { resetFirstRoute } from "../src/components/page";
import { INVITE_NOTE } from "../src/screens/Users";
import { goTo, liveRegionText, ME, memberMe, mockApi } from "./helpers";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde";
const LINK = `https://links.example.com/admin/invite#${TOKEN}`;

const USERS = {
  users: [
    {
      id: 1,
      email: "owner@example.com",
      owner: true,
      createdAt: "2026-11-01T00:00:00.000Z",
      domains: [],
    },
    {
      id: 5,
      email: "ed@example.com",
      owner: false,
      createdAt: "2026-11-20T00:00:00.000Z",
      domains: [{ id: 1, hostname: "links.example.com", role: "editor" }],
    },
  ],
};

const INVITES = {
  invites: [
    {
      id: 9,
      email: "open@example.com",
      createdAt: "2026-11-30T00:00:00.000Z",
      expiresAt: "2026-12-07T00:00:00.000Z",
      expired: false,
      domains: [{ id: 2, hostname: "two.example.net", role: "viewer" }],
    },
  ],
};

function usersRoutes(extra: Record<string, Parameters<typeof mockApi>[0][string]> = {}) {
  return {
    "GET /me": () => ({ body: ME }),
    "GET /users": () => ({ body: USERS }),
    "GET /invites": () => ({ body: INVITES }),
    ...extra,
  };
}

describe("Users screen", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
    goTo("/admin/users");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists users with their roles, with no controls on the owner's row", async () => {
    mockApi(usersRoutes());
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Users" })).toBeTruthy();
    const ownerRow = (
      await screen.findByText("owner@example.com", { selector: "span.email" })
    ).closest("tr") as HTMLElement;
    expect(within(ownerRow).getByText("Every domain")).toBeTruthy();
    expect(within(ownerRow).queryByRole("button")).toBeNull();
    const row = screen
      .getByText("ed@example.com", { selector: "span.email" })
      .closest("tr") as HTMLElement;
    expect(within(row).getByText("links.example.com: Editor")).toBeTruthy();
    expect(
      within(row).getByRole("button", { name: "Change roles of ed@example.com" }),
    ).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Remove user ed@example.com" })).toBeTruthy();
  });

  it("makes each scrolling table a named region that the keyboard can focus (K3)", async () => {
    mockApi(usersRoutes());
    render(<App />);
    for (const name of ["Users", "Open invites"]) {
      // The page section can have the same name. The scroll box is the one with the class.
      const region = await waitFor(() => {
        const box = screen
          .getAllByRole("region", { name })
          .find((el) => el.classList.contains("table-wrap"));
        if (!box) throw new Error(`no scroll box named ${name}`);
        return box;
      });
      expect(region.getAttribute("tabindex")).toBe("0");
      expect(within(region).getByRole("table")).toBeTruthy();
      region.focus();
      expect(document.activeElement).toBe(region);
    }
  });

  it("shows the invite link one time, with the copy button and the note, never in the list", async () => {
    const { calls } = mockApi(
      usersRoutes({
        "POST /invites": () => ({
          status: 201,
          body: {
            invite: { id: 10, email: "new@example.com", domains: [] },
            link: LINK,
          },
        }),
      }),
    );
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email address"), {
      target: { value: "New@Example.com" },
    });
    const form = screen.getByRole("form", { name: "Invite a user" });
    fireEvent.change(within(form).getByLabelText("links.example.com"), {
      target: { value: "editor" },
    });
    fireEvent.change(within(form).getByLabelText("two.example.net"), {
      target: { value: "viewer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make invite link" }));

    expect(((await screen.findByLabelText(/^Invite link for /)) as HTMLInputElement).value).toBe(
      LINK,
    );
    expect(liveRegionText()).not.toContain(LINK);
    expect(screen.getByText(INVITE_NOTE)).toBeTruthy();
    expect(INVITE_NOTE).toBe(
      "Send this link yourself. CLCK sends no email. It works one time and ends in 7 days.",
    );
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
    const post = calls.find((c) => c.method === "POST" && c.path === "/invites");
    expect(post?.body).toEqual({
      email: "New@Example.com",
      domains: [
        { id: 1, role: "editor" },
        { id: 2, role: "viewer" },
      ],
    });
    // The list of open invites never has the link.
    const list = screen
      .getByRole("heading", { name: "Open invites" })
      .closest("div") as HTMLElement;
    expect(list.textContent).not.toContain(TOKEN);
    // No request ever has the token.
    expect(JSON.stringify(calls)).not.toContain(TOKEN);

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(document.body.textContent).not.toContain(TOKEN));
  });

  it("still shows the invite link when the lists cannot be read again", async () => {
    let reads = 0;
    mockApi(
      usersRoutes({
        "GET /invites": () => {
          reads++;
          return reads === 1
            ? { body: INVITES }
            : { status: 500, body: { error: { code: "internal", message: "Try again." } } };
        },
        "POST /invites": () => ({
          status: 201,
          body: { invite: { id: 10, email: "new@example.com", domains: [] }, link: LINK },
        }),
      }),
    );
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email address"), {
      target: { value: "new@example.com" },
    });
    const form = screen.getByRole("form", { name: "Invite a user" });
    fireEvent.change(within(form).getByLabelText("links.example.com"), {
      target: { value: "viewer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make invite link" }));
    expect(((await screen.findByLabelText(/^Invite link for /)) as HTMLInputElement).value).toBe(
      LINK,
    );
    expect(liveRegionText()).not.toContain(LINK);
    expect(await screen.findByText("Try again.")).toBeTruthy();
  });

  it("needs an email address and a role on a domain before it asks the server", async () => {
    const { calls } = mockApi(usersRoutes());
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Make invite link" }));
    expect(await screen.findByRole("heading", { name: "There is a problem" })).toBeTruthy();
    expect(screen.getAllByText("Type the email address of the person you invite.").length).toBe(2);
    expect(screen.getAllByText("Choose Viewer or Editor for at least one domain.").length).toBe(2);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("asks for a new sign-in when the session is older than 15 minutes", async () => {
    mockApi(
      usersRoutes({
        "POST /invites": () => ({
          status: 403,
          body: { error: { code: "reauth_required", message: "Sign in again." } },
        }),
      }),
    );
    render(<App />);
    fireEvent.input(await screen.findByLabelText("Email address"), {
      target: { value: "x@example.com" },
    });
    const form = screen.getByRole("form", { name: "Invite a user" });
    fireEvent.change(within(form).getByLabelText("links.example.com"), {
      target: { value: "viewer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make invite link" }));
    expect(
      await screen.findByText("For your security, sign in again to make this change."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  });

  it("asks before it revokes an invite", async () => {
    const { calls } = mockApi(usersRoutes({ "DELETE /invites/9": () => ({ status: 204 }) }));
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Revoke the invite for open@example.com" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Revoke the invite for open@example.com?",
    });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Revoke the invite for open@example.com" }));
    const again = await screen.findByRole("dialog", {
      name: "Revoke the invite for open@example.com?",
    });
    fireEvent.click(within(again).getByRole("button", { name: "Revoke invite" }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/invites/9")).toBe(true),
    );
  });

  it("removes a user only after the email address is typed", async () => {
    const { calls } = mockApi(usersRoutes({ "DELETE /users/5": () => ({ status: 204 }) }));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove user ed@example.com" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove ed@example.com?" });
    const input = within(dialog).getByLabelText(/To confirm, type/);
    fireEvent.input(input, { target: { value: "someone@example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove user" }));
    expect(await within(dialog).findByText("Type ed@example.com exactly.")).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.input(input, { target: { value: "ed@example.com" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove user" }));
    await waitFor(() => {
      const del = calls.find((c) => c.method === "DELETE" && c.path === "/users/5");
      expect(del?.body).toEqual({ confirm: "ed@example.com" });
    });
  });

  it("repeats a removal while app approvals of the user are left to end (Phase 6, 202)", async () => {
    let left = 2;
    const { calls } = mockApi(
      usersRoutes({
        "DELETE /users/5": () => {
          if (left === 0) return { status: 204 };
          left -= 1;
          return { status: 202, body: { done: false, grantsLeft: left * 100 } };
        },
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove user ed@example.com" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove ed@example.com?" });
    fireEvent.input(within(dialog).getByLabelText(/To confirm, type/), {
      target: { value: "ed@example.com" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove user" }));
    expect(await screen.findByText("Removed ed@example.com.")).toBeTruthy();
    const deletes = calls.filter((c) => c.method === "DELETE" && c.path === "/users/5");
    expect(deletes).toHaveLength(3);
    expect(deletes.every((d) => JSON.stringify(d.body) === '{"confirm":"ed@example.com"}')).toBe(
      true,
    );
  });

  it("repeats a role change while app approvals of removed roles are left to end", async () => {
    let left = 1;
    const { calls } = mockApi(
      usersRoutes({
        "PATCH /users/5": () => {
          if (left === 0) return { body: { ok: true } };
          left -= 1;
          return { status: 202, body: { done: false, grantsLeft: 40 } };
        },
      }),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Change roles of ed@example.com" }));
    const form = await screen.findByRole("form", { name: "Roles of ed@example.com" });
    fireEvent.click(within(form).getByRole("button", { name: "Save roles" }));
    expect(await screen.findByText("Saved the roles of ed@example.com.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
  });

  it("changes the roles of a user for each domain", async () => {
    const { calls } = mockApi(usersRoutes({ "PATCH /users/5": () => ({ body: { ok: true } }) }));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Change roles of ed@example.com" }));
    const form = await screen.findByRole("form", { name: "Roles of ed@example.com" });
    const first = within(form).getByLabelText("links.example.com") as HTMLSelectElement;
    expect(first.value).toBe("editor");
    fireEvent.change(first, { target: { value: "viewer" } });
    fireEvent.change(within(form).getByLabelText("two.example.net"), {
      target: { value: "editor" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save roles" }));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toEqual({
        domains: [
          { id: 1, role: "viewer" },
          { id: 2, role: "editor" },
        ],
      });
    });
  });

  it("is for the owner only", async () => {
    mockApi({
      "GET /me": () => ({ body: memberMe({ 1: "editor" }) }),
      "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    expect(await screen.findByRole("link", { name: "Links" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Users" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Users" })).toBeNull();
  });
});

describe("Members column", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the number of members of each domain", async () => {
    localStorage.clear();
    goTo("/admin/domains");
    mockApi({
      "GET /me": () => ({ body: ME }),
      "GET /domains": () => ({
        body: {
          domains: [
            { id: 1, members: 3 },
            { id: 2, members: 1 },
          ],
        },
      }),
      "GET /domains/1/tokens": () => ({ body: { tokens: [] } }),
    });
    render(<App />);
    expect(await screen.findByRole("columnheader", { name: "Members" })).toBeTruthy();
    const row = (await screen.findByText("two.example.net", { selector: "strong" })).closest(
      "tr",
    ) as HTMLElement;
    await waitFor(() => expect(within(row).getAllByRole("cell")[3]?.textContent).toBe("1"));
    const first = screen
      .getByText("links.example.com", { selector: "strong" })
      .closest("tr") as HTMLElement;
    expect(within(first).getAllByRole("cell")[3]?.textContent).toBe("3");
  });
});

describe("edit controls follow the role on the active domain", () => {
  beforeEach(() => {
    localStorage.clear();
    clearReportCache();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const linkRoutes = (me: unknown) => ({
    "GET /me": () => ({ body: me }),
    "GET /domains/1/links": () => ({ body: { links: [], nextCursor: null } }),
    "GET /domains/2/links": () => ({ body: { links: [], nextCursor: null } }),
  });

  it("shows a viewer no New link button, and an editor one", async () => {
    goTo("/admin/links");
    mockApi(linkRoutes(memberMe({ 1: "viewer" })));
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Links" })).toBeTruthy();
    await screen.findByText(/viewer, read only/);
    expect(screen.queryByRole("link", { name: "New link" })).toBeNull();
    cleanup();

    goTo("/admin/links");
    mockApi(linkRoutes(memberMe({ 1: "editor" })));
    render(<App />);
    expect(await screen.findByRole("link", { name: "New link" })).toBeTruthy();
  });

  it("follows the active domain: editor on one, viewer on the other", async () => {
    goTo("/admin/links");
    localStorage.setItem("clck.activeDomain", "2");
    mockApi(linkRoutes(memberMe({ 1: "editor", 2: "viewer" })));
    render(<App />);
    expect(await screen.findByText(/two\.example\.net · viewer, read only/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New link" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "1" } });
    expect(await screen.findByRole("link", { name: "New link" })).toBeTruthy();
  });

  it("shows a viewer no link form", async () => {
    goTo("/admin/links/new");
    mockApi(linkRoutes(memberMe({ 1: "viewer" })));
    render(<App />);
    expect(await screen.findByText(/Your role on links\.example\.com is Viewer/)).toBeTruthy();
    expect(screen.queryByLabelText("Destination URL")).toBeNull();
  });

  it("tells a user without domains to ask the owner", async () => {
    goTo("/admin/links");
    mockApi({
      "GET /me": () => ({ body: memberMe({}) }),
      "GET /links?scope=all": () => ({ body: { links: [], nextCursor: null } }),
    });
    render(<App />);
    expect(await screen.findByText(/You have no domains yet/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New link" })).toBeNull();
  });
});

describe("accept an invite", () => {
  const create = vi.fn();

  beforeEach(() => {
    resetFirstRoute(true);
    create.mockReset();
    create.mockResolvedValue({ toJSON: () => ({ id: "cred", type: "public-key" }) });
    vi.stubGlobal("PublicKeyCredential", {
      parseCreationOptionsFromJSON: (o: unknown) => o,
      parseRequestOptionsFromJSON: (o: unknown) => o,
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: vi.fn(), create },
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("removes the token from the address bar before any request, and sends it in the body only", async () => {
    goTo(`/admin/invite#${TOKEN}`);
    let hashAtFirstRequest: string | null = null;
    const { calls } = mockApi({
      "POST /auth/invite/options": () => {
        hashAtFirstRequest ??= location.hash;
        return { body: { email: "new@example.com", options: { challenge: "c" } } };
      },
      "POST /auth/invite/verify": () => ({
        status: 201,
        body: {
          user: { id: 7, email: "new@example.com", role: "viewer" },
          recoveryCodes: Array.from({ length: 10 }, (_, i) => `code-${i}`),
        },
      }),
    });
    render(<App />);
    expect(await screen.findByText("new@example.com")).toBeTruthy();
    expect(hashAtFirstRequest).toBe("");
    expect(location.hash).toBe("");
    expect(location.href).not.toContain(TOKEN);
    expect(location.pathname).toBe("/admin/invite");
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/auth/invite/options",
      body: { token: TOKEN },
    });

    fireEvent.input(screen.getByLabelText("Passkey name (optional)"), {
      target: { value: "Laptop" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add a passkey and make the account" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Save your recovery codes" }),
    ).toBeTruthy();
    expect(screen.getByText("code-0")).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    const verify = calls.find((c) => c.path === "/auth/invite/verify");
    expect(verify?.body).toEqual({
      token: TOKEN,
      response: { id: "cred", type: "public-key" },
      name: "Laptop",
    });
    // The token is never in a request path.
    for (const c of calls) expect(c.path).not.toContain(TOKEN);
    // The options of the page load were used: one options request.
    expect(calls.filter((c) => c.path === "/auth/invite/options")).toHaveLength(1);
  });

  it("reads the token again when a second invite link is opened in the same tab (K2)", async () => {
    const SECOND = "ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-ZYXWV";
    goTo(`/admin/invite#${TOKEN}`);
    const { calls } = mockApi({
      "POST /auth/invite/options": (body) => ({
        body: {
          email:
            (body as { token: string }).token === TOKEN ? "one@example.com" : "two@example.com",
          options: { challenge: (body as { token: string }).token },
        },
      }),
      "POST /auth/invite/verify": () => ({
        status: 201,
        body: { user: { id: 8, email: "two@example.com", role: "viewer" }, recoveryCodes: ["c"] },
      }),
    });
    render(<App />);
    expect(await screen.findByText("one@example.com")).toBeTruthy();
    fireEvent.input(screen.getByLabelText("Passkey name (optional)"), {
      target: { value: "First" },
    });

    // The second link changes only the fragment, so the page does not load again.
    location.hash = `#${SECOND}`;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByText("two@example.com")).toBeTruthy();
    expect(screen.queryByText("one@example.com")).toBeNull();
    // The new token is out of the address bar too, and the form starts again.
    expect(location.hash).toBe("");
    expect(location.href).not.toContain(SECOND);
    expect((screen.getByLabelText("Passkey name (optional)") as HTMLInputElement).value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Add a passkey and make the account" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Save your recovery codes" }),
    ).toBeTruthy();
    // The second invite is accepted with its own token and its own options.
    expect(create).toHaveBeenLastCalledWith({ publicKey: { challenge: SECOND } });
    expect(calls.find((c) => c.path === "/auth/invite/verify")?.body).toMatchObject({
      token: SECOND,
    });

    // A fragment that is not a token shows that the link does not work.
    location.hash = "#nope";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(
      await screen.findByRole("heading", { level: 1, name: "This invite link does not work" }),
    ).toBeTruthy();
    expect(location.hash).toBe("");
  });

  it("says that the link does not work for a 404", async () => {
    goTo(`/admin/invite#${TOKEN}`);
    mockApi({
      "POST /auth/invite/options": () => ({
        status: 404,
        body: { error: { code: "invite_invalid", message: "This invite link does not work." } },
      }),
    });
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "This invite link does not work" }),
    ).toBeTruthy();
    expect(location.hash).toBe("");
    expect(create).not.toHaveBeenCalled();
  });

  it("says that the link does not work when it has no token, with no request", async () => {
    goTo("/admin/invite");
    const { calls } = mockApi({});
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "This invite link does not work" }),
    ).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it("shows the 404 screen when the invite was used meanwhile", async () => {
    goTo(`/admin/invite#${TOKEN}`);
    mockApi({
      "POST /auth/invite/options": () => ({
        body: { email: "new@example.com", options: { challenge: "c" } },
      }),
      "POST /auth/invite/verify": () => ({
        status: 404,
        body: { error: { code: "invite_invalid", message: "This invite link does not work." } },
      }),
    });
    render(<App />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add a passkey and make the account" }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "This invite link does not work" }),
    ).toBeTruthy();
  });
});
