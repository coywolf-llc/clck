import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { LocationProvider, useLocation } from "preact-iso";
import { ApiError, apiFetch, errorMessage } from "./api/client";
import { Brand } from "./components/page";
import { Account } from "./screens/Account";
import { Cloudflare } from "./screens/Cloudflare";
import { Domains } from "./screens/Domains";
import { LinkForm } from "./screens/LinkForm";
import { Links } from "./screens/Links";
import { Login } from "./screens/Login";
import { NotFound } from "./screens/NotFound";
import { Setup } from "./screens/Setup";
import { AppProvider, loadMe, type Me, useApp } from "./state";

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
    <AppProvider me={me} reload={reload} toast={toast}>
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
    </AppProvider>
  );
}

function Screen() {
  const { path } = useLocation();
  if (path === "/admin" || path === "/admin/" || path === "/admin/links") return <Links />;
  if (path === "/admin/links/new") return <LinkForm />;
  const edit = /^\/admin\/links\/(\d+)$/.exec(path);
  if (edit) return <LinkForm id={Number(edit[1])} />;
  if (path === "/admin/domains") return <Domains />;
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

function NavLink(props: { href: string; label: string; match?: (path: string) => boolean }) {
  const { path } = useLocation();
  const current = props.match ? props.match(path) : path === props.href;
  return (
    <li>
      <a href={props.href} aria-current={current ? "page" : undefined}>
        {props.label}
      </a>
    </li>
  );
}

function Sidebar() {
  const { me, active, setActive, isOwner } = useApp();
  const { route } = useLocation();
  const signOut = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login");
    }
  };
  return (
    <nav class="sidebar" aria-label="Main">
      <Brand />
      <div class="field">
        <label for="domain-switcher">Domain</label>
        <select
          id="domain-switcher"
          class="select"
          value={String(active)}
          onChange={(e) => {
            const v = (e.currentTarget as HTMLSelectElement).value;
            setActive(v === "all" ? "all" : Number(v));
          }}
        >
          {me.domains.map((d) => (
            <option key={d.id} value={String(d.id)}>
              {d.hostname}
            </option>
          ))}
          <option value="all">All domains (read only)</option>
        </select>
        {isOwner ? (
          <a class="small" href="/admin/domains">
            Add or manage domains
          </a>
        ) : null}
      </div>
      <ul class="nav-list">
        <NavLink
          href="/admin/links"
          label="Links"
          match={(p) => p === "/admin" || p === "/admin/" || p.startsWith("/admin/links")}
        />
      </ul>
      <ul class="nav-list nav-group">
        <NavLink href="/admin/domains" label="Domains and API" />
        {isOwner ? <NavLink href="/admin/cloudflare" label="Cloudflare" /> : null}
        <NavLink href="/admin/account" label="Account" />
        <li>
          <button type="button" onClick={signOut}>
            Sign out
          </button>
        </li>
      </ul>
      <p class="muted small">{me.user.email}</p>
    </nav>
  );
}
