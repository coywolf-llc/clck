import { type ComponentChildren, createContext } from "preact";
import { useCallback, useContext, useEffect, useMemo, useState } from "preact/hooks";
import { apiFetch } from "./api/client";

/** The user's role on one domain (Q44). The owner has every domain. */
export type DomainRole = "owner" | "editor" | "viewer";

export interface DomainInfo {
  id: number;
  hostname: string;
  isPrimary: boolean;
  caseSensitive: boolean;
  rootMode: "redirect" | "bio" | "not_found";
  rootUrl: string | null;
  rootStatus: 301 | 302;
  notFoundMode: "page" | "redirect_root";
  defaultStatus: 301 | 302 | 307 | 308;
  /** The user's role on this domain. The server reads it from D1 for each request. */
  role: DomainRole;
}

export interface Me {
  /** `role` is `owner` for the owner. For every other user it is `viewer` and gives nothing. */
  user: { id: number; email: string; role: "owner" | "editor" | "viewer" };
  primaryDomain: string;
  localMode: boolean;
  domains: DomainInfo[];
  methods: { passkeys: number; totp: boolean; password: boolean; recoveryCodes: number };
  session: { fresh: boolean; createdAt: string };
  /** Whether the optional Cloudflare admin token (CF_API_TOKEN) is set. Owner only. */
  cloudflare?: { configured: boolean };
  /**
   * The Free plan values: `D1_WRITE_BUDGET` is not 0 (docs/setup.md, "Plan limits"). The link
   * form then shows the note on the CPU time of a link password. Missing means true.
   */
  freePlanValues?: boolean;
  /** `LINK_HEALTH` is on: the checks run sends health checks. Missing means on. */
  linkHealth?: boolean;
  /** A Safe Browsing key is set (never the key). Missing means no key. */
  safeBrowsing?: boolean;
  /** A Fathom token is set (never the token). Missing means no token. */
  fathom?: boolean;
  /** The version of the Worker (shared/version.ts). */
  version?: string;
  /** The update check (docs/spec.md section 12, "The version of CLCK"). Owner only. */
  update?: UpdateInfo;
  /**
   * "Ask before links are deleted" of the Account screen: the user's own choice, on every
   * device. Missing (an older Worker during a deploy) means true: the admin asks.
   */
  confirmDelete?: boolean;
}

/** The daily check of GitHub for a new release, and its last result. */
export interface UpdateInfo {
  /** The check is on (the default). */
  check: boolean;
  /** The latest release on GitHub ("1.1.0"), or null. */
  latest: string | null;
  /** The latest release is higher than the version of the Worker. */
  newer: boolean;
  /** ISO times of the last check and of the last answer, or null. */
  checkedAt: string | null;
  okAt: string | null;
  /** The result of the last check (shared/version.ts, `RELEASE_CODES`), or null. */
  code: string | null;
  /**
   * The owner's fork on GitHub (`GITHUB_REPO`, `owner/name`), or null. Then "Update on GitHub"
   * links to it (docs/setup.md, "Deploy from GitHub"). Missing from an older Worker.
   */
  repo?: string | null;
}

/** The active domain: a domain ID, or "all" for the read-only "All domains" view. */
export type ActiveDomain = number | "all";

/**
 * What the command palette hands to the next screen, in memory and never in the address
 * bar: a destination for the new-link form ("Shorten https://…"), or a search for the
 * links list ("Search links for …"). The screen takes it and sets it back to null.
 */
export type Handoff = { kind: "destination"; value: string } | { kind: "search"; value: string };

interface AppState {
  me: Me;
  refresh: () => Promise<void>;
  active: ActiveDomain;
  setActive: (value: ActiveDomain) => void;
  domain: DomainInfo | null;
  canEditLinks: boolean;
  isOwner: boolean;
  /**
   * Shows a message at the bottom of the window. A plain message goes away after a few
   * seconds. With `"error"` it stays until the person closes it or another message takes
   * its place, and it is announced as an alert: a failure must not be missed (WCAG 2.2.1).
   */
  toast: (message: string, kind?: "error") => void;
  /** Opens the command palette ("Jump to"). */
  openPalette: () => void;
  handoff: Handoff | null;
  setHandoff: (value: Handoff | null) => void;
}

const AppContext = createContext<AppState | null>(null);

const STORAGE_KEY = "clck.activeDomain";

const noop = () => {};

function readStored(): ActiveDomain | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "all") return "all";
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function AppProvider(props: {
  me: Me;
  reload: () => Promise<void>;
  toast: (message: string, kind?: "error") => void;
  openPalette?: () => void;
  children: ComponentChildren;
}) {
  const { me } = props;
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const primary = me.domains.find((d) => d.isPrimary) ?? me.domains[0] ?? null;
  const [active, setActiveState] = useState<ActiveDomain>(() => {
    const stored = readStored();
    if (stored === "all") return "all";
    if (stored && me.domains.some((d) => d.id === stored)) return stored;
    return primary?.id ?? "all";
  });

  // If the active domain was removed, fall back to the primary domain.
  useEffect(() => {
    if (active !== "all" && !me.domains.some((d) => d.id === active)) {
      setActiveState(primary?.id ?? "all");
    }
  }, [me.domains, active, primary]);

  const setActive = useCallback((value: ActiveDomain) => {
    setActiveState(value);
    try {
      localStorage.setItem(STORAGE_KEY, String(value));
    } catch {
      // private mode: keep it in memory only
    }
  }, []);

  const value = useMemo<AppState>(() => {
    const domain = active === "all" ? null : (me.domains.find((d) => d.id === active) ?? null);
    return {
      me,
      refresh: props.reload,
      active,
      setActive,
      domain,
      // The role on the active domain decides (Q44). The server checks it again.
      canEditLinks: domain !== null && (domain.role === "owner" || domain.role === "editor"),
      isOwner: me.user.role === "owner",
      toast: props.toast,
      openPalette: props.openPalette ?? noop,
      handoff,
      setHandoff,
    };
  }, [me, active, setActive, props.reload, props.toast, props.openPalette, handoff]);

  return <AppContext.Provider value={value}>{props.children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const state = useContext(AppContext);
  if (!state) throw new Error("useApp outside AppProvider");
  return state;
}

export function loadMe(): Promise<Me> {
  return apiFetch<Me>("/me");
}
