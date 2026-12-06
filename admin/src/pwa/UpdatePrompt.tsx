import { useRegisterSW } from "virtual:pwa-register/preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useModalOpen } from "../modal-open";

/**
 * The service worker of the admin and its updates (docs/spec.md section 12, "Install the
 * admin as an app"), as in the other Coywolf apps (Recollect, Essential Support, Contact
 * Garden).
 *
 * `registerType: "prompt"` (admin/vite.config.ts): a new service worker installs and then
 * waits. While it waits, an open tab keeps the files of its own build from the old service
 * worker, so a screen that loads later in the visit never asks for a file that a deploy
 * removed. This component:
 *   1. Registers the service worker (`/admin/sw.js`, scope `/admin/`).
 *   2. Asks for a new version every 5 minutes while the page shows, and when the page shows
 *      again or gets the focus, at most one time a minute. Each check is one request for
 *      `/admin/sw.js`, which sends no data and reads nothing in D1.
 *   3. When a new service worker waits: the page loads from the network
 *      (admin/src/pwa/navigation.ts), so a page that was loaded after the deploy is already
 *      the new build. Then the new service worker takes over at once, with no reload. Else
 *      the bar "A new version of CLCK is available." with "Update" shows at the top of the
 *      page, and the page changes only when the person selects "Update".
 *   4. "Update" activates the new service worker and loads the page again. A reload after
 *      3 seconds is the fallback for a browser that does not report the change.
 */
const CHECK_EVERY_MS = 5 * 60 * 1000;
const MIN_CHECK_GAP_MS = 60 * 1000;
const RELOAD_FALLBACK_MS = 3000;
/** How long the text stays in the status region: read one time, then removed. */
const ANNOUNCE_MS = 5000;

export const UPDATE_TEXT = "A new version of CLCK is available.";

/** The entry script of an admin shell (`/admin/assets/index-<hash>.js`): it names the build. */
export function entryScriptOf(html: string): string | null {
  return /<script\b[^>]*\bsrc="(\/admin\/assets\/index-[\w-]+\.js)"/.exec(html)?.[1] ?? null;
}

/**
 * True when this page is the build that the Worker serves now. It reads the shell from the
 * network (a `fetch()`, which the service worker does not answer) and compares its entry
 * script with the one of this page. False when it cannot tell (no connection).
 */
export async function pageIsDeployedBuild(): Promise<boolean> {
  const own = document
    .querySelector('script[type="module"][src^="/admin/assets/index-"]')
    ?.getAttribute("src");
  if (!own) return false;
  try {
    const response = await fetch("/admin/", { cache: "no-store" });
    if (!response.ok) return false;
    return entryScriptOf(await response.text()) === own;
  } catch {
    return false;
  }
}

export function UpdatePrompt() {
  const registration = useRef<ServiceWorkerRegistration | null>(null);
  const [registered, setRegistered] = useState<ServiceWorkerRegistration | null>(null);
  // True only after "Update": then the change of service worker loads the page again. A new
  // service worker that takes over for an up-to-date page, or that another tab activated,
  // does not reload this page.
  const reloadOnChange = useRef(false);
  const [offer, setOffer] = useState(false);
  const [shown, setShown] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const modal = useModalOpen();

  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_url, reg) {
      registration.current = reg ?? null;
      setRegistered(reg ?? null);
    },
    onNeedReload() {
      if (reloadOnChange.current) window.location.reload();
    },
  });

  // The checks for a new version.
  useEffect(() => {
    if (!registered) return undefined;
    let last = Date.now();
    const check = (force: boolean) => {
      if (document.visibilityState !== "visible") return;
      if (!force && Date.now() - last < MIN_CHECK_GAP_MS) return;
      last = Date.now();
      registered.update().catch(() => {});
    };
    const id = window.setInterval(() => check(true), CHECK_EVERY_MS);
    const onShow = () => check(false);
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  }, [registered]);

  // A new service worker waits.
  useEffect(() => {
    if (!needRefresh) return undefined;
    let live = true;
    void pageIsDeployedBuild().then((current) => {
      if (!live) return;
      if (current) {
        // This page is the new build: the new service worker takes over without a reload.
        reloadOnChange.current = false;
        setNeedRefresh(false);
        void updateServiceWorker(false);
      } else {
        setOffer(true);
      }
    });
    return () => {
      live = false;
    };
  }, [needRefresh]);

  // The bar shows when no dialog is open (the page behind a modal dialog is inert), and then
  // stays. Its text goes to the status region one time.
  useEffect(() => {
    if (!offer || shown || modal) return undefined;
    setShown(true);
    const frame = requestAnimationFrame(() => setAnnouncement(UPDATE_TEXT));
    return () => cancelAnimationFrame(frame);
  }, [offer, shown, modal]);
  useEffect(() => {
    if (!announcement) return undefined;
    const id = window.setTimeout(() => setAnnouncement(""), ANNOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [announcement]);

  const update = useCallback(() => {
    // Another tab already activated the new version: this page only loads again.
    if (!registration.current?.waiting) {
      window.location.reload();
      return;
    }
    reloadOnChange.current = true;
    window.setTimeout(() => window.location.reload(), RELOAD_FALLBACK_MS);
    void updateServiceWorker(true);
  }, [updateServiceWorker]);

  return (
    <>
      <div class="visually-hidden" role="status">
        {announcement}
      </div>
      {shown ? (
        <div class="update-bar">
          <p>{UPDATE_TEXT}</p>
          <button type="button" class="button small" onClick={update}>
            Update
          </button>
        </div>
      ) : null}
    </>
  );
}
