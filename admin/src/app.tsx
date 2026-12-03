import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { LocationProvider, useLocation } from "preact-iso";
import { ApiError, errorMessage } from "./api/client";
import { Palette, usePaletteShortcut } from "./components/palette";
import { Sidebar } from "./components/sidebar";
import { lazyScreen } from "./lazy";
import { LinkDetail } from "./screens/LinkDetail";
import { LinkForm } from "./screens/LinkForm";
import { Links } from "./screens/Links";
import { Login } from "./screens/Login";
import { NotFound } from "./screens/NotFound";
import { AppProvider, loadMe, type Me, useApp } from "./state";

// Screens that few visits open, in chunks of their own (docs/plan-phase-5.md, Task 12): the
// import screen (owner only) with its settings of three kinds, and the two report views.
const Import = lazyScreen(() => import("./screens/Import").then((m) => m.Import));
const LinkReport = lazyScreen(() => import("./screens/LinkReport").then((m) => m.LinkReport));
const DomainReport = lazyScreen(() => import("./screens/DomainReport").then((m) => m.DomainReport));
// Apps (Phase 6, Task 13): connected apps for every user, and the registry and the switches
// for the owner.
const Apps = lazyScreen(() => import("./screens/Apps").then((m) => m.Apps));
// The screens of settings, which most visits do not open: the first load of the admin has
// the links list, the link form, the report of a link, and the sign-in page only.
const Templates = lazyScreen(() => import("./screens/Templates").then((m) => m.Templates));
const Bio = lazyScreen(() => import("./screens/Bio").then((m) => m.Bio));
const Domains = lazyScreen(() => import("./screens/Domains").then((m) => m.Domains));
const Users = lazyScreen(() => import("./screens/Users").then((m) => m.Users));
const Account = lazyScreen(() => import("./screens/Account").then((m) => m.Account));
const Cloudflare = lazyScreen(() => import("./screens/Cloudflare").then((m) => m.Cloudflare));
// Pages outside the sidebar frame, each opened a few times at most: one card in the middle of
// the page, also while the code loads.
const Setup = lazyScreen(() => import("./screens/Setup").then((m) => m.Setup), { card: true });
const Invite = lazyScreen(() => import("./screens/Invite").then((m) => m.Invite), { card: true });
const Authorize = lazyScreen(() => import("./screens/Authorize").then((m) => m.Authorize), {
  card: true,
});

/** How long a plain message stays. An error message stays until it is closed. */
const TOAST_MS = 6000;

interface Note {
  text: string;
  error: boolean;
}

/**
 * True while a `<dialog>` of the page is open (every dialog of the admin is modal, and
 * `showModal()` sets the `open` attribute).
 */
function useModalOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const read = () => setOpen(document.querySelector("dialog[open]") !== null);
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => observer.disconnect();
  }, []);
  return open;
}

export function App() {
  return (
    <LocationProvider>
      <Routes />
    </LocationProvider>
  );
}

function Routes() {
  const { path } = useLocation();
  if (path === "/login") return <Login />;
  if (path === "/admin/setup") return <Setup />;
  // No session: the invited person has no account yet.
  if (path === "/admin/invite") return <Invite />;
  // The approval screen of an app (Phase 6): one card, outside the sidebar frame. It reads the
  // session itself, and sends a user without one to the sign-in page and back.
  if (path === "/admin/oauth/authorize") return <Authorize />;
  if (path === "/admin" || path.startsWith("/admin/")) return <Shell />;
  return (
    <main class="center-page">
      <NotFound />
    </main>
  );
}

/** The signed-in frame: sidebar, main column, and one status region for messages. */
function Shell() {
  const { url, route } = useLocation();
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // The message at the bottom of the window. `asked` waits while a modal dialog is open.
  const [asked, setAsked] = useState<Note | null>(null);
  const [shown, setShown] = useState<Note | null>(null);
  const modal = useModalOpen();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const frame = useRef(0);
  // What had the focus before "Close" of an error message: it gets the focus back.
  const before = useRef<Element | null>(null);
  // The command palette: the "Jump to" button of the sidebar, and ⌘K or Ctrl+K.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  usePaletteShortcut(openPalette, me !== null);

  const reload = useCallback(async () => {
    try {
      setMe(await loadMe());
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        route(`/login?next=${encodeURIComponent(url)}`, true);
      } else {
        setFailed(errorMessage(error));
      }
    }
  }, []);

  const toast = useCallback((text: string, kind?: "error") => {
    setAsked({ text, error: kind === "error" });
  }, []);
  // A message never shows while a modal dialog is open: the page behind a dialog is inert, so
  // the message could not be reached, and a screen reader may not read it. It waits for the
  // dialog to close. An error message that is on the page when a dialog opens is hidden for
  // that time, and comes back.
  useEffect(() => {
    if (!asked || modal) return;
    setAsked(null);
    setShown(null);
    clearTimeout(timer.current);
    cancelAnimationFrame(frame.current);
    before.current = null;
    // Set the text after the empty region is in the DOM, so it is announced.
    frame.current = requestAnimationFrame(() => setShown(asked));
    // A plain message goes away. An error stays until "Close" or the next message.
    if (!asked.error) timer.current = setTimeout(() => setShown(null), TOAST_MS);
  }, [asked, modal]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      cancelAnimationFrame(frame.current);
    },
    [],
  );
  const closeButton = useRef<HTMLButtonElement>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  const closeError = useCallback(() => {
    setShown(null);
    const target = before.current;
    before.current = null;
    // The button goes away. If it had the focus (Safari gives a clicked button none), the
    // focus goes back to where it was, or to the page heading.
    if (document.activeElement !== closeButton.current) return;
    if (target instanceof HTMLElement && target.isConnected) target.focus();
    else document.getElementById("page-title")?.focus();
  }, []);
  const errorText = shown?.error ? shown.text : "";
  const errorOpen = errorText !== "" && !modal;

  // Escape closes the error message: "Close" is the last control of the page, a long way by
  // Tab. Not while a dialog is open (Escape closes the dialog, and the message is hidden
  // then), and not when the key press was used by something else: a handler that used it
  // calls `preventDefault()` (the bulk bar of the links list, the menu of the sidebar), and
  // this listener is on the window, so it runs after those of the page. Escape in a search
  // box with text clears the box, as the browser does.
  useEffect(() => {
    if (!errorOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (document.querySelector("dialog[open]")) return;
      const at = e.target;
      if (at instanceof HTMLInputElement && at.type === "search" && at.value !== "") return;
      e.preventDefault();
      closeError();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [errorOpen, closeError]);

  // The error message is a fixed box at the bottom of the window, and it stays. The page and
  // the scroll position of a focused control make room for it (components.css), for its real
  // height, so no control is under it (WCAG 2.4.11).
  useEffect(() => {
    const root = globalThis.document?.documentElement;
    const box = errorBox.current;
    if (!root || !errorOpen) return;
    root.dataset.errorToast = "";
    const observer =
      box && typeof ResizeObserver === "function"
        ? new ResizeObserver(([entry]) => {
            const size = entry?.borderBoxSize?.[0]?.blockSize ?? box.offsetHeight;
            root.style.setProperty("--error-toast-size", `${Math.ceil(size)}px`);
          })
        : null;
    if (box) observer?.observe(box);
    return () => {
      observer?.disconnect();
      root.style.removeProperty("--error-toast-size");
      delete root.dataset.errorToast;
    };
  }, [errorOpen]);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (!me) {
    return (
      <main class="center-page">
        <p class={failed ? "error-text" : "muted"} role={failed ? "alert" : undefined}>
          {failed ?? "Loading…"}
        </p>
      </main>
    );
  }
  return (
    <AppProvider me={me} reload={reload} toast={toast} openPalette={openPalette}>
      <a class="skip-link" href="#page-title">
        Skip to main content
      </a>
      <div class="app">
        <Sidebar />
        <main class="main" id="main">
          <Screen />
        </main>
      </div>
      <div class="toast" role="status">
        {shown && !shown.error ? shown.text : ""}
      </div>
      {/* The region of an error is always on the page, so its text is announced when it
          comes, at once, as an alert is (`aria-live="assertive"`; an empty `role="alert"` would
          be a second alert on every screen). "Close" is outside of it, so only the message
          is read. Escape closes the message too. */}
      <div
        ref={errorBox}
        class={errorOpen ? "toast toast-error" : "toast toast-error visually-hidden"}
      >
        <p aria-live="assertive" aria-atomic="true">
          {errorText}
        </p>
        {errorOpen ? (
          <button
            ref={closeButton}
            type="button"
            class="button small toast-close"
            onFocus={(e) => {
              before.current ??= e.relatedTarget instanceof Element ? e.relatedTarget : null;
            }}
            onClick={closeError}
          >
            Close<span class="visually-hidden"> the error message</span>
          </button>
        ) : null}
      </div>
      <Palette open={paletteOpen} onClose={closePalette} />
    </AppProvider>
  );
}

function Screen() {
  const { path } = useLocation();
  if (path === "/admin" || path === "/admin/" || path === "/admin/links") return <Links />;
  if (path === "/admin/links/new") return <LinkForm />;
  const edit = /^\/admin\/links\/(\d+)$/.exec(path);
  if (edit) return <LinkForm id={Number(edit[1])} />;
  const stats = /^\/admin\/links\/(\d+)\/stats$/.exec(path);
  if (stats) return <LinkDetail id={Number(stats[1])} />;
  // The report view of a link, for print and "Save as PDF" (Q140). Viewers and up.
  const report = /^\/admin\/links\/(\d+)\/report$/.exec(path);
  if (report) return <LinkReport id={Number(report[1])} />;
  // The report view of the active domain (Q141). Viewers and up.
  if (path === "/admin/report") return <DomainReport />;
  if (path === "/admin/templates") return <Templates />;
  if (path === "/admin/bio") return <Bio />;
  if (path === "/admin/domains")
    return (
      <OwnerOnly>
        <Domains />
      </OwnerOnly>
    );
  if (path === "/admin/users")
    return (
      <OwnerOnly>
        <Users />
      </OwnerOnly>
    );
  if (path === "/admin/import")
    return (
      <OwnerOnly>
        <Import />
      </OwnerOnly>
    );
  // Every user: "Connected apps". The owner's cards are inside (the server checks again).
  if (path === "/admin/apps") return <Apps />;
  if (path === "/admin/account") return <Account />;
  if (path === "/admin/cloudflare")
    return (
      <OwnerOnly>
        <Cloudflare />
      </OwnerOnly>
    );
  return <NotFound />;
}

function OwnerOnly(props: { children: ComponentChildren }) {
  const { isOwner } = useApp();
  if (!isOwner) return <NotFound />;
  return <div class="stack">{props.children}</div>;
}
