import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { githubRepoUrl } from "../../../shared/github-repo.mjs";
import { parseVersion, releaseNotesUrl, updateDocUrl, VERSION } from "../../../shared/version";
import { apiFetch } from "../api/client";
import { useUpdateOffer } from "../pwa/update-state";
import { useApp } from "../state";
import { Brand } from "./page";
import { isApplePlatform, paletteKey } from "./palette";

const PANEL_ID = "main-menu";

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

/**
 * The version line under "Sign out" (docs/spec.md section 12, "The version of CLCK"): small,
 * muted text, with no live region. From 48rem it is at the bottom of the sidebar, which stays
 * in view with the height of the window (layout.css).
 * - Every user sees the version of the open page ("CLCK 1.0.0").
 * - When the Worker serves a newer build than this tab, the "Update" bar finds it
 *   (admin/src/pwa/UpdatePrompt.tsx), and this line offers the same "Update".
 * - The owner sees a release on GitHub that is higher than the Worker's version, with its
 *   release notes and the update steps, or "Update on GitHub" when the install deploys from
 *   the owner's fork (`GITHUB_REPO`). A check that failed shows nothing here: the Account
 *   screen says it. While a newer build is ready for this tab, only "Update" shows: `/me` was
 *   read before the deploy, so its release can be the one that the Worker runs now.
 */
export function SidebarVersion() {
  const { me, isOwner } = useApp();
  const offer = useUpdateOffer();
  const update = isOwner ? me.update : undefined;
  const latest =
    !offer && update?.check && update.newer && update.latest ? parseVersion(update.latest) : null;
  const fork = githubRepoUrl(update?.repo);
  return (
    <div class="sidebar-version">
      <p>CLCK {VERSION}</p>
      {offer ? (
        <div class="sidebar-version-row">
          <p>
            {offer.version && offer.version !== VERSION
              ? `Version ${offer.version} is ready.`
              : "A new version is ready."}
          </p>
          <button type="button" class="button small" onClick={offer.apply}>
            Update
          </button>
        </div>
      ) : null}
      {latest ? (
        <p>
          Version {update?.latest} is available.{" "}
          <a href={releaseNotesUrl(latest)} target="_blank" rel="noopener noreferrer">
            Release notes
          </a>
          <span aria-hidden="true"> · </span>
          {fork ? (
            <a href={fork} target="_blank" rel="noopener noreferrer">
              Update on GitHub
            </a>
          ) : (
            <a href={updateDocUrl(latest)} target="_blank" rel="noopener noreferrer">
              How to update
            </a>
          )}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The sidebar (Q61). At phone width (below 48rem) it is one row with the brand, the "Jump to"
 * button of the command palette, and a "Menu" disclosure button. The panel with the domain
 * switcher, the navigation, "Sign out", and the version is closed at first and hidden with
 * `display: none`, so it is out of the tab order and out of the accessibility tree. `Escape`
 * closes it and moves focus to the button. A route change closes it. At wider widths the
 * CSS hides the "Menu" button and always shows the panel, "Jump to" is a row under the
 * brand, and the sidebar stays in view while the page scrolls (sticky, the height of the
 * window, with its own scroll when it is taller). No focus trap: the panel pushes the page
 * down and is not a dialog.
 *
 * "Jump to" is outside the panel, so the palette opens with one tap at phone width and
 * without a keyboard. It shows the key of the platform: ⌘K or Ctrl+K.
 */
export function Sidebar() {
  const { me, active, setActive, isOwner, openPalette } = useApp();
  const { url, route } = useLocation();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const shownUrl = useRef(url);
  const [key] = useState(() => paletteKey(isApplePlatform()));

  // A route change closes the panel. The new page heading then takes the focus.
  useEffect(() => {
    if (shownUrl.current === url) return;
    shownUrl.current = url;
    setOpen(false);
  }, [url]);

  const signOut = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login");
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !open) return;
    // This key press is used: it does not also close an error message (app.tsx).
    e.preventDefault();
    setOpen(false);
    button.current?.focus();
  };

  return (
    <nav class="sidebar" aria-label="Main" onKeyDown={onKeyDown}>
      <div class="sidebar-bar">
        <Brand />
        <button
          type="button"
          class="button small jump-button"
          aria-haspopup="dialog"
          onClick={openPalette}
        >
          Jump to
          <kbd>{key}</kbd>
        </button>
        <button
          ref={button}
          type="button"
          class="button small menu-button"
          aria-expanded={open ? "true" : "false"}
          aria-controls={PANEL_ID}
          onClick={() => setOpen((o) => !o)}
        >
          Menu
        </button>
      </div>
      <div id={PANEL_ID} class="sidebar-panel" data-open={open ? "" : undefined}>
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
        </div>
        <ul class="nav-list">
          <NavLink
            href="/admin/links"
            label="Links"
            match={(p) => p === "/admin" || p === "/admin/" || p.startsWith("/admin/links")}
          />
          <NavLink href="/admin/templates" label="UTM templates" />
          <NavLink href="/admin/bio" label="Link-in-bio page" />
        </ul>
        <ul class="nav-list nav-group">
          {isOwner ? <NavLink href="/admin/domains" label="Domains and API" /> : null}
          {isOwner ? <NavLink href="/admin/users" label="Users" /> : null}
          {isOwner ? <NavLink href="/admin/import" label="Import" /> : null}
          {isOwner ? <NavLink href="/admin/cloudflare" label="Cloudflare" /> : null}
          <NavLink href="/admin/apps" label="Apps" />
          <NavLink href="/admin/account" label="Account" />
          <li>
            <button type="button" onClick={signOut}>
              Sign out
            </button>
          </li>
        </ul>
        <SidebarVersion />
      </div>
    </nav>
  );
}
