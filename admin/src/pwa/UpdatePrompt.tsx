import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useModalOpen } from "../modal-open";
import { setUpdateOffer } from "./update-state";

/**
 * The service worker of the admin and its updates (docs/spec.md section 12, "Install the
 * admin as an app"), with the same behavior as the other Coywolf apps (Recollect, Essential
 * Support, Contact Garden).
 *
 * A new service worker installs and then waits (admin/src/pwa/sw.ts). While it waits, an open
 * tab keeps the files of its own build from the old service worker, so a screen that loads
 * later in the visit never asks for a file that a deploy removed. This component:
 *   1. Registers the service worker (`/admin/sw.js`, scope `/admin/`) after the page loads.
 *   2. Asks for a new version every 5 minutes while the page shows, and when the page shows
 *      again or gets the focus, at most one time a minute. Each check is one request for
 *      `/admin/sw.js`, which sends no data and reads nothing in D1.
 *   3. When a new service worker waits, it reads the deployed shell one time and compares its
 *      entry script with the one of this page. Navigations load from the network
 *      (admin/src/pwa/navigation.ts), so a page that loaded after the deploy is already that
 *      build: it shows nothing, and the new service worker takes over when no tab of an older
 *      build is open. A page of another build shows the bar "A new version of CLCK is
 *      available." with "Update" at the top of the page.
 *      The same read gives the version of the deployed build (`<meta name="clck-version">`),
 *      and the offer goes to the version line of the sidebar too (./update-state.ts), with the
 *      same "Update".
 *   4. "Update" activates the new service worker and loads the page again. A reload after
 *      3 seconds is the fallback for a browser that does not report the change. When another
 *      tab activated the new version first, this page gets the bar too, and "Update" only
 *      loads it again.
 *
 * It uses the service worker API of the browser, not workbox-window: workbox-window stops
 * following updates after the first one that it takes for another tab's, and reports a
 * change of service worker only to a page that was under control when it registered.
 */
export const SERVICE_WORKER_URL = "/admin/sw.js";
export const SERVICE_WORKER_SCOPE = "/admin/";
const CHECK_EVERY_MS = 5 * 60 * 1000;
const MIN_CHECK_GAP_MS = 60 * 1000;
const RELOAD_FALLBACK_MS = 3000;
/** The status region is on the page before its text changes, so a screen reader reads it. */
const ANNOUNCE_AFTER_MS = 100;
/** How long the text stays in the status region: read one time, then removed. */
const ANNOUNCE_MS = 5000;

export const UPDATE_TEXT = "A new version of CLCK is available.";

/** The entry script of an admin shell (`/admin/assets/index-<hash>.js`): it names the build. */
export function entryScriptOf(html: string): string | null {
  return /<script\b[^>]*\bsrc="(\/admin\/assets\/index-[\w-]+\.js)"/.exec(html)?.[1] ?? null;
}

/** The version of an admin shell (`<meta name="clck-version" content="1.2.3">`), or null. */
export function shellVersionOf(html: string): string | null {
  return (
    /<meta\b[^>]*\bname="clck-version"[^>]*\bcontent="(\d{1,5}\.\d{1,5}\.\d{1,5})"/.exec(
      html,
    )?.[1] ?? null
  );
}

/** What the compare found, and the version of the deployed build when the shell names it. */
export interface Deployed {
  result: "same" | "other" | "unknown";
  version: string | null;
}

/**
 * Compares this page with the build that the Worker serves now: it reads the shell from the
 * network (the service worker sends `/admin/` to the network, admin/src/pwa/sw.ts) and
 * compares the entry scripts. `unknown` when it cannot tell, for example without a
 * connection.
 */
export async function compareWithDeployed(): Promise<Deployed> {
  const unknown: Deployed = { result: "unknown", version: null };
  const own = document
    .querySelector('script[type="module"][src^="/admin/assets/index-"]')
    ?.getAttribute("src");
  if (!own) return unknown;
  try {
    const response = await fetch("/admin/", { cache: "no-store" });
    if (!response.ok) return unknown;
    const html = await response.text();
    const deployed = entryScriptOf(html);
    if (!deployed) return unknown;
    return { result: deployed === own ? "same" : "other", version: shellVersionOf(html) };
  } catch {
    return unknown;
  }
}

export function UpdatePrompt() {
  const [registration, setRegistration] = useState<ServiceWorkerRegistration | null>(null);
  // True after "Update": then the change of service worker loads the page again.
  const reloading = useRef(false);
  const [offer, setOffer] = useState(false);
  // The version of the deployed build, for the version line of the sidebar.
  const [offerVersion, setOfferVersion] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const modal = useModalOpen();

  // Register the service worker after the page loads, so it does not slow the first load.
  useEffect(() => {
    const container = navigator.serviceWorker;
    if (!container) return undefined;
    let live = true;
    const register = () => {
      container
        .register(SERVICE_WORKER_URL, { scope: SERVICE_WORKER_SCOPE })
        .then((registered) => {
          if (live) setRegistration(registered);
        })
        .catch(() => {});
    };
    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });
    return () => {
      live = false;
      window.removeEventListener("load", register);
    };
  }, []);

  // Find a new version, and decide if this page offers it.
  useEffect(() => {
    if (!registration) return undefined;
    const container = navigator.serviceWorker;
    let live = true;
    // The waiting service worker that this page compared already: one read of the shell for
    // each new version.
    let compared: ServiceWorker | null = null;
    // A page without a service worker gets its first one through `clientsClaim`: that change
    // is not a new version.
    let controlled = Boolean(container.controller);
    let changed = false;
    let busy = false;
    let offered = false;

    // An event that comes during a compare runs the decision again after it.
    let again = false;
    const decide = async () => {
      if (!live || offered) return;
      if (busy) {
        again = true;
        return;
      }
      const waiting = registration.waiting;
      const newWorker = waiting !== null && waiting !== compared;
      if (!newWorker && !changed) return;
      const wasChanged = changed;
      changed = false;
      busy = true;
      const { result, version } = await compareWithDeployed();
      busy = false;
      if (!live) return;
      if (result === "unknown") {
        // Asked again at the next check.
        changed = changed || wasChanged;
      } else {
        if (waiting) compared = waiting;
        if (result === "other") {
          offered = true;
          setOfferVersion(version);
          setOffer(true);
          return;
        }
      }
      if (again) {
        again = false;
        void decide();
      }
    };

    // A new service worker: decide when it waits.
    const follow = (worker: ServiceWorker | null) => {
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed") void decide();
      });
    };
    const onUpdateFound = () => follow(registration.installing);
    const onControllerChange = () => {
      if (reloading.current) {
        window.location.reload();
        return;
      }
      if (!controlled) {
        controlled = true;
        return;
      }
      // Another tab activated a new version.
      changed = true;
      void decide();
    };

    let last = Date.now();
    const check = (force: boolean) => {
      if (document.visibilityState !== "visible") return;
      if (!force && Date.now() - last < MIN_CHECK_GAP_MS) return;
      last = Date.now();
      registration.update().then(
        () => decide(),
        () => {},
      );
    };
    const id = window.setInterval(() => check(true), CHECK_EVERY_MS);
    const onShow = () => check(false);

    registration.addEventListener("updatefound", onUpdateFound);
    container.addEventListener("controllerchange", onControllerChange);
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    // A service worker that installs since the registration, or waits since an earlier visit.
    follow(registration.installing);
    void decide();
    return () => {
      live = false;
      window.clearInterval(id);
      registration.removeEventListener("updatefound", onUpdateFound);
      container.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  }, [registration]);

  // The bar shows when no dialog is open (the page behind a modal dialog is inert), and then
  // stays.
  useEffect(() => {
    if (offer && !modal) setShown(true);
  }, [offer, modal]);

  // Its text goes to the status region one time, when the page shows.
  useEffect(() => {
    if (!shown) return undefined;
    let timer = 0;
    const announce = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", announce);
      timer = window.setTimeout(() => setAnnouncement(UPDATE_TEXT), ANNOUNCE_AFTER_MS);
    };
    document.addEventListener("visibilitychange", announce);
    announce();
    return () => {
      document.removeEventListener("visibilitychange", announce);
      window.clearTimeout(timer);
    };
  }, [shown]);
  useEffect(() => {
    if (!announcement) return undefined;
    const id = window.setTimeout(() => setAnnouncement(""), ANNOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [announcement]);

  const update = useCallback(() => {
    const waiting = registration?.waiting;
    // Another tab already activated the new version: this page only loads again.
    if (!waiting) {
      window.location.reload();
      return;
    }
    reloading.current = true;
    window.setTimeout(() => window.location.reload(), RELOAD_FALLBACK_MS);
    waiting.postMessage({ type: "SKIP_WAITING" });
  }, [registration]);

  // The version line of the sidebar offers the same "Update" (./update-state.ts).
  useEffect(() => {
    if (!offer) return undefined;
    setUpdateOffer({ version: offerVersion, apply: update });
    return () => setUpdateOffer(null);
  }, [offer, offerVersion, update]);

  // While the bar shows, the root names its height (`data-update-bar`, `--update-bar-size`):
  // from 48rem the sidebar is the height of the window, and it starts under the bar, so it is
  // shorter by the bar and its version line stays at the bottom of the window
  // (components.css).
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = globalThis.document?.documentElement;
    const box = bar.current;
    if (!root || !shown || !box) return undefined;
    root.dataset.updateBar = "";
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(([entry]) => {
            const size = entry?.borderBoxSize?.[0]?.blockSize ?? box.offsetHeight;
            root.style.setProperty("--update-bar-size", `${Math.ceil(size)}px`);
          })
        : null;
    observer?.observe(box);
    return () => {
      observer?.disconnect();
      root.style.removeProperty("--update-bar-size");
      delete root.dataset.updateBar;
    };
  }, [shown]);

  return (
    <>
      <div class="visually-hidden" role="status">
        {announcement}
      </div>
      {shown ? (
        <div class="update-bar" ref={bar}>
          <p>{UPDATE_TEXT}</p>
          <button type="button" class="button small" onClick={update}>
            Update
          </button>
        </div>
      ) : null}
    </>
  );
}
