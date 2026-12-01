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
}

/** The active domain: a domain ID, or "all" for the read-only "All domains" view. */
export type ActiveDomain = number | "all";

interface AppState {
  me: Me;
  refresh: () => Promise<void>;
  active: ActiveDomain;
  setActive: (value: ActiveDomain) => void;
  domain: DomainInfo | null;
  canEditLinks: boolean;
  isOwner: boolean;
  toast: (message: string) => void;
}

const AppContext = createContext<AppState | null>(null);

const STORAGE_KEY = "clck.activeDomain";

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
  toast: (message: string) => void;
  children: ComponentChildren;
}) {
  const { me } = props;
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
    };
  }, [me, active, setActive, props.reload, props.toast]);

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
