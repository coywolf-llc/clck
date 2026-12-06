import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { captureInstallPrompt, resetInstallState } from "../src/pwa/install";
import { entryScriptOf, UPDATE_TEXT, UpdatePrompt } from "../src/pwa/UpdatePrompt";
import { goTo, ME, mockApi } from "./helpers";
import { pwaStub } from "./stubs/pwa-register";

/** The installed app: the "Update" bar and the "Install the app" card (docs/spec.md 12). */

const OWN_ENTRY = "/admin/assets/index-Own12345.js";

/** A registration of a service worker, with a new one waiting or not. */
function registration(waiting: boolean) {
  return {
    waiting: waiting ? ({} as ServiceWorker) : null,
    update: vi.fn(async () => undefined),
  } as unknown as ServiceWorkerRegistration;
}

/** The deployed shell, as the Worker sends it, with its entry script. */
function shell(entry: string): Response {
  return new Response(
    `<!doctype html><head><script type="module" crossorigin src="${entry}"></script></head>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

describe("the Update bar of the installed app", () => {
  let reload: ReturnType<typeof vi.fn<() => void>>;
  beforeEach(() => {
    pwaStub.reset();
    reload = vi.fn<() => void>();
    vi.spyOn(window.location, "reload").mockImplementation(reload);
    // The entry script of this page. It goes in as data first, so the test DOM loads nothing.
    const script = document.createElement("script");
    script.type = "text/plain";
    script.setAttribute("src", OWN_ENTRY);
    script.id = "entry";
    document.head.append(script);
    script.setAttribute("type", "module");
  });
  afterEach(() => {
    cleanup();
    document.getElementById("entry")?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("names the build of a shell by its entry script", () => {
    expect(
      entryScriptOf('<script type="module" crossorigin src="/admin/assets/index-Ab_c-1.js">'),
    ).toBe("/admin/assets/index-Ab_c-1.js");
    expect(entryScriptOf('<script src="/admin/assets/Account-Ab.js">')).toBeNull();
    expect(entryScriptOf("<p>no script</p>")).toBeNull();
  });

  it("offers Update when a new version waits and this page is an older build", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => shell("/admin/assets/index-New12345.js")),
    );
    render(<UpdatePrompt />);
    act(() => pwaStub.options?.onRegisteredSW?.("/admin/sw.js", registration(true)));
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    act(() => pwaStub.setNeedRefresh?.(true));
    const button = await screen.findByRole("button", { name: "Update" });
    expect(screen.getByText(UPDATE_TEXT, { selector: "p" })).toBeTruthy();
    // It read the deployed shell from the network, with no cache.
    expect(fetch).toHaveBeenCalledWith("/admin/", { cache: "no-store" });
    // The text goes to the status region one time.
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(UPDATE_TEXT));
    // Nothing changes before the person selects Update.
    expect(pwaStub.updates).toEqual([]);
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(pwaStub.updates).toEqual([true]);
    // The change of service worker loads the page again.
    pwaStub.options?.onNeedReload?.();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads after 3 seconds when the browser does not report the change", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => shell("/admin/assets/index-New12345.js")),
    );
    render(<UpdatePrompt />);
    act(() => pwaStub.options?.onRegisteredSW?.("/admin/sw.js", registration(true)));
    act(() => pwaStub.setNeedRefresh?.(true));
    const button = await screen.findByRole("button", { name: "Update" });
    vi.useFakeTimers();
    fireEvent.click(button);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("takes the new service worker without a reload when this page is the deployed build", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => shell(OWN_ENTRY)),
    );
    render(<UpdatePrompt />);
    act(() => pwaStub.options?.onRegisteredSW?.("/admin/sw.js", registration(true)));
    act(() => pwaStub.setNeedRefresh?.(true));
    await waitFor(() => expect(pwaStub.updates).toEqual([false]));
    // The change of service worker does not reload this page, and no bar shows.
    pwaStub.options?.onNeedReload?.();
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("does not reload when another tab activated the new version, and Update then reloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => shell("/admin/assets/index-New12345.js")),
    );
    render(<UpdatePrompt />);
    const reg = registration(true);
    act(() => pwaStub.options?.onRegisteredSW?.("/admin/sw.js", reg));
    act(() => pwaStub.setNeedRefresh?.(true));
    const button = await screen.findByRole("button", { name: "Update" });
    // Another tab selected Update: the new service worker took over this page too.
    pwaStub.options?.onNeedReload?.();
    expect(reload).not.toHaveBeenCalled();
    (reg as { waiting: ServiceWorker | null }).waiting = null;
    fireEvent.click(button);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(pwaStub.updates).toEqual([]);
  });

  it("offers Update when it cannot read the deployed shell (no connection)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    render(<UpdatePrompt />);
    act(() => pwaStub.setNeedRefresh?.(true));
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("waits while a dialog is open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => shell("/admin/assets/index-New12345.js")),
    );
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    render(<UpdatePrompt />);
    act(() => pwaStub.setNeedRefresh?.(true));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    dialog.remove();
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("asks for a new version when the page shows again, at most one time a minute", async () => {
    render(<UpdatePrompt />);
    const reg = registration(false);
    act(() => pwaStub.options?.onRegisteredSW?.("/admin/sw.js", reg));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now + 30_000);
    window.dispatchEvent(new Event("focus"));
    expect(reg.update).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 61_000);
    window.dispatchEvent(new Event("focus"));
    expect(reg.update).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it("is on every page of the admin, also on the sign-in page", async () => {
    goTo("/login");
    mockApi({});
    render(<App />);
    expect(pwaStub.options).not.toBeNull();
  });
});

describe("the Install the app card of the Account screen", () => {
  const routes = {
    "GET /me": () => ({ body: ME }),
    "GET /account/passkeys": () => ({ body: { passkeys: [] } }),
    "GET /account/sessions": () => ({ body: { sessions: [], trustedBrowsers: [] } }),
  };
  beforeEach(() => {
    resetInstallState();
    captureInstallPrompt();
    goTo("/admin/account");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("gives the steps of each browser when the browser sent no install event", async () => {
    mockApi(routes);
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Install the app" })).toBeTruthy();
    expect(screen.getByText(/in Safari: select Share, then Add to Home Screen/)).toBeTruthy();
    expect(screen.getByText(/select File, then Add to Dock/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Install CLCK" })).toBeNull();
  });

  it("shows the browser's install dialog, then moves the focus to the heading of the card", async () => {
    mockApi(routes);
    render(<App />);
    await screen.findByRole("heading", { name: "Install the app" });
    const prompt = vi.fn(async () => undefined);
    const event = Object.assign(new Event("beforeinstallprompt"), {
      prompt,
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    });
    act(() => {
      window.dispatchEvent(event);
    });
    const button = await screen.findByRole("button", { name: "Install CLCK" });
    // The browser's own install button stays.
    expect(event.defaultPrevented).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Install the app" })),
    );
    // The event works one time.
    expect(screen.queryByRole("button", { name: "Install CLCK" })).toBeNull();
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(await screen.findByText(/CLCK is installed on this device/)).toBeTruthy();
  });

  it("says so in the installed app", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: query === "(display-mode: standalone)" }) as MediaQueryList,
    );
    mockApi(routes);
    render(<App />);
    expect(await screen.findByText("You use the installed app on this device.")).toBeTruthy();
  });
});
