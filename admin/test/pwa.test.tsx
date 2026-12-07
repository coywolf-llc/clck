import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app";
import { captureInstallPrompt, resetInstallState } from "../src/pwa/install";
import { entryScriptOf, shellVersionOf, UPDATE_TEXT, UpdatePrompt } from "../src/pwa/UpdatePrompt";
import { useUpdateOffer } from "../src/pwa/update-state";
import { goTo, ME, mockApi } from "./helpers";

/** The installed app: the "Update" bar and the "Install the app" card (docs/spec.md 12). */

const OWN_ENTRY = "/admin/assets/index-Own12345.js";
const NEW_ENTRY = "/admin/assets/index-New12345.js";

/** A service worker, with the events of the browser's API. */
class FakeWorker extends EventTarget {
  messages: unknown[] = [];
  constructor(public state: ServiceWorkerState) {
    super();
  }
  postMessage(message: unknown) {
    this.messages.push(message);
  }
  to(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeRegistration extends EventTarget {
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  update = vi.fn(async () => undefined);
}

/** `navigator.serviceWorker` of a page, with the registration of /admin/sw.js. */
class FakeContainer extends EventTarget {
  registration = new FakeRegistration();
  register = vi.fn(async () => this.registration);
  constructor(public controller: FakeWorker | null) {
    super();
  }
  /** A new version installs, and then waits. */
  newVersion(): FakeWorker {
    const worker = new FakeWorker("installing");
    this.registration.installing = worker;
    this.registration.dispatchEvent(new Event("updatefound"));
    this.registration.installing = null;
    this.registration.waiting = worker;
    worker.to("installed");
    return worker;
  }
  /** A service worker takes over this page (`clientsClaim`, or after Update in some tab). */
  takeOver(worker = new FakeWorker("activated")) {
    if (this.registration.waiting === worker) this.registration.waiting = null;
    this.controller = worker;
    this.dispatchEvent(new Event("controllerchange"));
  }
}

let container: FakeContainer;
let visibility: DocumentVisibilityState = "visible";

/** The deployed shell, as the Worker sends it, with its entry script (and its version). */
function shell(entry: string, version?: string): Response {
  const meta = version ? `<meta name="clck-version" content="${version}">` : "";
  return new Response(
    `<!doctype html><head>${meta}<script type="module" crossorigin src="${entry}"></script></head>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

function deployed(entry: string | null) {
  const fetch = vi.fn(async () => {
    if (entry === null) throw new TypeError("Failed to fetch");
    return shell(entry);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** Renders the prompt, and waits until it registered the service worker. */
async function mount() {
  render(<UpdatePrompt />);
  if (document.readyState !== "complete") window.dispatchEvent(new Event("load"));
  await waitFor(() => expect(container.register).toHaveBeenCalled());
  // The registration reaches the component, and its listeners are on.
  await settle();
}

function settle() {
  return act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("the Update bar of the installed app", () => {
  let reload: ReturnType<typeof vi.fn<() => void>>;
  beforeEach(() => {
    container = new FakeContainer(new FakeWorker("activated"));
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: container });
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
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
    Reflect.deleteProperty(navigator, "serviceWorker");
    Reflect.deleteProperty(document, "visibilityState");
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

  it("reads the version of a shell from its meta element", () => {
    expect(shellVersionOf('<meta name="clck-version" content="1.20.3">')).toBe("1.20.3");
    expect(
      shellVersionOf('<meta charset="utf-8"><meta name="clck-version" content="v1.2.3">'),
    ).toBeNull();
    expect(shellVersionOf('<meta name="clck-version" content="1.2">')).toBeNull();
    expect(shellVersionOf("<p>no meta</p>")).toBeNull();
  });

  it("gives the same offer, with the deployed version, to the version line of the sidebar", async () => {
    const fetch = vi.fn(async () => shell(NEW_ENTRY, "9.8.7"));
    vi.stubGlobal("fetch", fetch);
    function Probe() {
      const offer = useUpdateOffer();
      return offer ? (
        <button type="button" onClick={offer.apply}>
          Probe {offer.version ?? "none"}
        </button>
      ) : null;
    }
    render(<Probe />);
    await mount();
    let worker = new FakeWorker("installed");
    act(() => {
      worker = container.newVersion();
    });
    const probe = await screen.findByRole("button", { name: "Probe 9.8.7" });
    // One read of the shell for the bar and the sidebar.
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(probe);
    expect(worker.messages).toEqual([{ type: "SKIP_WAITING" }]);
    act(() => container.takeOver(worker));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("registers /admin/sw.js with the scope /admin/", async () => {
    deployed(OWN_ENTRY);
    await mount();
    expect(container.register).toHaveBeenCalledWith("/admin/sw.js", { scope: "/admin/" });
  });

  it("offers Update when a new version waits and this page is an older build", async () => {
    const fetch = deployed(NEW_ENTRY);
    await mount();
    expect(fetch).not.toHaveBeenCalled();
    let worker = new FakeWorker("installed");
    act(() => {
      worker = container.newVersion();
    });
    const button = await screen.findByRole("button", { name: "Update" });
    expect(screen.getByText(UPDATE_TEXT, { selector: "p" })).toBeTruthy();
    // It read the deployed shell from the network, with no cache, one time.
    expect(fetch).toHaveBeenCalledWith("/admin/", { cache: "no-store" });
    expect(fetch).toHaveBeenCalledTimes(1);
    // The text goes to the status region one time.
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(UPDATE_TEXT));
    // Nothing changes before the person selects Update.
    expect(worker.messages).toEqual([]);
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(worker.messages).toEqual([{ type: "SKIP_WAITING" }]);
    // The change of service worker loads the page again.
    act(() => container.takeOver(worker));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("marks the root while the bar shows, so the sidebar can end at the bottom of the window", async () => {
    const sizes: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          sizes.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    deployed(NEW_ENTRY);
    await mount();
    const root = document.documentElement;
    expect(root.dataset.updateBar).toBeUndefined();
    act(() => {
      container.newVersion();
    });
    await screen.findByRole("button", { name: "Update" });
    await waitFor(() => expect(root.dataset.updateBar).toBe(""));
    // The measured height of the bar, rounded up.
    act(() => {
      sizes[0]?.(
        [
          {
            borderBoxSize: [{ blockSize: 46.2, inlineSize: 800 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
    });
    expect(root.style.getPropertyValue("--update-bar-size")).toBe("47px");
    // Preact 11 runs the cleanup of an effect after paint, not during the unmount.
    cleanup();
    await waitFor(() => expect(root.dataset.updateBar).toBeUndefined());
    expect(root.style.getPropertyValue("--update-bar-size")).toBe("");
  });

  it("reloads after 3 seconds when the browser does not report the change", async () => {
    deployed(NEW_ENTRY);
    await mount();
    act(() => {
      container.newVersion();
    });
    const button = await screen.findByRole("button", { name: "Update" });
    vi.useFakeTimers();
    fireEvent.click(button);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("shows nothing, and lets the new version wait, when this page is the deployed build", async () => {
    const fetch = deployed(OWN_ENTRY);
    await mount();
    let worker = new FakeWorker("installed");
    act(() => {
      worker = container.newVersion();
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    // The new service worker waits until no tab of an older build is open.
    expect(worker.messages).toEqual([]);
    // A later check of the same version reads the shell no more.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    expect(container.registration.update).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("offers a later version, after a first one that was this page's build", async () => {
    const fetch = deployed(OWN_ENTRY);
    await mount();
    act(() => {
      container.newVersion();
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await settle();
    // Another deploy: a newer service worker takes the place of the waiting one.
    deployed(NEW_ENTRY);
    act(() => {
      container.newVersion();
    });
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("offers a version that waits since an earlier visit", async () => {
    deployed(NEW_ENTRY);
    container.registration.waiting = new FakeWorker("installed");
    await mount();
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("follows a service worker that was installing when the page registered", async () => {
    deployed(NEW_ENTRY);
    const worker = new FakeWorker("installing");
    container.registration.installing = worker;
    await mount();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    act(() => {
      container.registration.installing = null;
      container.registration.waiting = worker;
      worker.to("installed");
    });
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("decides again for a change that comes while it reads the shell", async () => {
    // The first read is slow and finds this page's build.
    let first: (response: Response) => void = () => {};
    const fetch = vi.fn<() => Promise<Response>>();
    fetch.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)));
    fetch.mockImplementation(async () => shell(NEW_ENTRY));
    vi.stubGlobal("fetch", fetch);
    await mount();
    act(() => {
      container.newVersion();
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    // Meanwhile another tab activates a newer version.
    act(() => container.takeOver());
    await act(async () => {
      first(shell(OWN_ENTRY));
    });
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shows the bar, with no reload, when another tab activated the new version", async () => {
    deployed(NEW_ENTRY);
    await mount();
    // Another tab selected Update: the new service worker took over this page too.
    act(() => container.takeOver());
    const button = await screen.findByRole("button", { name: "Update" });
    expect(reload).not.toHaveBeenCalled();
    // No service worker waits, so Update only loads the page again.
    fireEvent.click(button);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not take the first service worker of a page for a new version", async () => {
    container.controller = null;
    const fetch = deployed(NEW_ENTRY);
    await mount();
    act(() => container.takeOver());
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("offers nothing while it cannot read the deployed shell, and asks again at the next check", async () => {
    const offline = deployed(null);
    await mount();
    act(() => {
      container.newVersion();
    });
    await waitFor(() => expect(offline).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    // The connection is back. The next check compares again.
    deployed(NEW_ENTRY);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("waits while a dialog is open", async () => {
    const fetch = deployed(NEW_ENTRY);
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    await mount();
    act(() => {
      container.newVersion();
    });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await settle();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    dialog.remove();
    expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
  });

  it("says the text when the page shows, also when the bar came while it was hidden", async () => {
    deployed(NEW_ENTRY);
    visibility = "hidden";
    await mount();
    act(() => {
      container.newVersion();
    });
    await screen.findByRole("button", { name: "Update" });
    await settle();
    await settle();
    expect(screen.getByRole("status").textContent).toBe("");
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(UPDATE_TEXT));
  });

  it("asks for a new version when the page shows again, at most one time a minute", async () => {
    deployed(OWN_ENTRY);
    await mount();
    const update = container.registration.update;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now + 30_000);
    window.dispatchEvent(new Event("focus"));
    expect(update).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 61_000);
    window.dispatchEvent(new Event("focus"));
    expect(update).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(update).toHaveBeenCalledTimes(1);
    // Never while the page is hidden.
    visibility = "hidden";
    clock.mockReturnValue(now + 200_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("is on every page of the admin, also on the sign-in page", async () => {
    goTo("/login");
    mockApi({});
    render(<App />);
    if (document.readyState !== "complete") window.dispatchEvent(new Event("load"));
    await waitFor(() => expect(container.register).toHaveBeenCalled());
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
