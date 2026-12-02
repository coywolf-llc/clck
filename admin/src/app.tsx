import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { LocationProvider, useLocation } from "preact-iso";
import { ApiError, errorMessage } from "./api/client";
import { Palette, usePaletteShortcut } from "./components/palette";
import { Sidebar } from "./components/sidebar";
import { lazyScreen } from "./lazy";
import { Account } from "./screens/Account";
import { Authorize } from "./screens/Authorize";
import { Bio } from "./screens/Bio";
import { Cloudflare } from "./screens/Cloudflare";
import { Domains } from "./screens/Domains";
import { Invite } from "./screens/Invite";
import { LinkDetail } from "./screens/LinkDetail";
import { LinkForm } from "./screens/LinkForm";
import { Links } from "./screens/Links";
import { Login } from "./screens/Login";
import { NotFound } from "./screens/NotFound";
import { Setup } from "./screens/Setup";
import { Templates } from "./screens/Templates";
import { Users } from "./screens/Users";
import { AppProvider, loadMe, type Me, useApp } from "./state";

// Screens that few visits open, in chunks of their own (docs/plan-phase-5.md, Task 12): the
// import screen (owner only) with its settings of three kinds, and the two report views.
const Import = lazyScreen(() => import("./screens/Import").then((m) => m.Import));
const LinkReport = lazyScreen(() => import("./screens/LinkReport").then((m) => m.LinkReport));
const DomainReport = lazyScreen(() => import("./screens/DomainReport").then((m) => m.DomainReport));
// Apps (Phase 6, Task 13): connected apps for every user, and the registry and the switches
// for the owner.
const Apps = lazyScreen(() => import("./screens/Apps").then((m) => m.Apps));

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
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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

  const toast = useCallback((text: string) => {
    setMessage("");
    clearTimeout(timer.current);
    // Set the text after the empty region is in the DOM, so it is announced.
    requestAnimationFrame(() => setMessage(text));
    timer.current = setTimeout(() => setMessage(""), 6000);
  }, []);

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
        {message}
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
