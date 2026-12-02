import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import type { OAuthScope } from "../../../shared/oauth";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { Brand, PageHeading } from "../components/page";

/**
 * The approval screen of an app (docs/plan-phase-6.md, "The approval screen", Task 12): one
 * card outside the sidebar frame, as the invite screen. An app sends the user here with an
 * authorization request (`/admin/oauth/authorize?<query>`). The screen shows what the server
 * checked: the app with its client ID or address, the domain, the resource, the scopes in
 * plain words, and the host that the browser goes back to.
 *
 * - The server checks the whole request again for "Approve" and "Deny", and the scopes against
 *   the role that it reads from D1 then. The screen sends the query of the address as it is,
 *   and the scopes that are checked. Nothing of the request is trusted from this page.
 * - Every value is text in the page (Preact escapes it), never HTML.
 * - The page has the admin's headers: `frame-ancestors 'none'` and `X-Frame-Options: DENY`
 *   (no frame can hold it), and `Cross-Origin-Opener-Policy: same-origin` (Q181).
 * - "Deny" comes first in the tab order and is the form's default button: Enter in the form
 *   denies. "Approve" never has the focus when the screen opens. Both are the same size.
 * - An approval is never remembered (Q163), and it needs a sign-in in the last 15 minutes
 *   (Q162): with an older one, "Approve" is replaced by "Sign in again to approve".
 */

/** What the read of the request gives (`GET /admin/api/oauth/authorization`). */
export interface AuthorizationView {
  app: {
    name: string;
    kind: "registered" | "document";
    /** `clck_app_…`, or the address of a document app. */
    clientId: string;
    /** No secret: anyone can start a request in its name (R105). */
    public: boolean;
    /** The host of a document app's address, or null. */
    documentHost: string | null;
  };
  domain: { id: number; hostname: string };
  resource: "mcp" | "api";
  scopes: { scope: OAuthScope; label: string; allowed: boolean }[];
  redirectHost: string;
  loopback: boolean;
  approvals: number;
  replaces: { approvedAt: number } | null;
  user: { email: string };
  fresh: boolean;
  grantDays: number;
}

/** Where the screen goes when it leaves the admin. Tests replace these. */
export const leave = {
  /** Back to the app, at an address that the server checked. */
  to(url: string): void {
    location.assign(url);
  },
  /** "Close": a window that a script opened closes. Another one stays, with its text. */
  close(): void {
    window.close();
  },
};

/** The codes of a request that has no way back to the app (rows 1 to 4 of the check). */
const STOP_CODES = new Set([
  "oauth_off",
  "request_too_long",
  "app_not_allowed",
  "redirect_not_registered",
]);

type View =
  | { kind: "loading" }
  /** The request could not be read (a network error, a server error). */
  | { kind: "failed"; message: string }
  /** Rows 1 to 4: the text and "Close". No link, no other button, no navigation. */
  | { kind: "stop"; message: string }
  /** Rows 5 to 11: the text and one button back to the app, with the error. */
  | { kind: "back"; message: string; redirectTo: string; denied: boolean }
  | { kind: "ready"; view: AuthorizationView };

/** An `https` or `http` (loopback) address, or null. Never `javascript:` or `data:`. */
function appAddress(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** The host that the browser goes to, for the text next to a button. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function approvedDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
}

/** The sign-in page, which comes back to this request. */
function signInPath(query: string): string {
  return `/login?next=${encodeURIComponent(`${location.pathname}${query}`)}`;
}

export function Authorize() {
  const { route } = useLocation();
  // The query of the request, as the app sent it. It is read one time: it is what the screen
  // shows, and what "Approve" and "Deny" send.
  const [query] = useState(() => location.search);
  const [view, setView] = useState<View>({ kind: "loading" });

  /** An error of the server, as the view that it calls for. Returns false for other errors. */
  const showRefusal = (error: unknown): boolean => {
    if (!(error instanceof ApiError)) return false;
    if (error.status === 401) {
      route(signInPath(query), true);
      return true;
    }
    if (error.redirectTo !== null && appAddress(error.redirectTo) !== null) {
      setView({
        kind: "back",
        message: error.message,
        redirectTo: error.redirectTo,
        denied: error.status === 403,
      });
      return true;
    }
    if (STOP_CODES.has(error.code)) {
      setView({ kind: "stop", message: error.message });
      return true;
    }
    return false;
  };

  const load = async () => {
    setView({ kind: "loading" });
    try {
      const answer = await apiFetch<AuthorizationView>(`/oauth/authorization${query}`);
      setView({ kind: "ready", view: answer });
    } catch (error) {
      if (!showRefusal(error)) setView({ kind: "failed", message: errorMessage(error) });
    }
  };

  useEffect(() => {
    void load();
  }, []);

  let body: preact.ComponentChildren;
  if (view.kind === "loading") {
    body = (
      <>
        <PageHeading title="Approve an app" />
        <p class="muted">Checking the request of the app…</p>
      </>
    );
  } else if (view.kind === "failed") {
    body = (
      <>
        <PageHeading title="Approve an app" />
        <p class="error-text" role="alert">
          {view.message}
        </p>
        <div>
          <button type="button" class="button" onClick={() => void load()}>
            Try again
          </button>
        </div>
      </>
    );
  } else if (view.kind === "stop") {
    body = (
      <>
        <PageHeading title="This request cannot be approved" />
        <p class="error-text" role="alert">
          {view.message}
        </p>
        <p>Nothing was approved. Close this window.</p>
        <div>
          <button type="button" class="button" onClick={() => leave.close()}>
            Close
          </button>
        </div>
      </>
    );
  } else if (view.kind === "back") {
    body = <BackToApp {...view} />;
  } else {
    body = <Approval view={view.view} query={query} onRefusal={showRefusal} />;
  }

  return (
    <div class="center-page">
      <Brand />
      <section class="card card-lg stack" aria-labelledby="page-title">
        {body}
      </section>
    </div>
  );
}

/** Rows 5 to 11: the reason, and the one way back to the app, with the error. */
function BackToApp(props: { message: string; redirectTo: string; denied: boolean }) {
  return (
    <>
      <PageHeading title="This request cannot be approved" />
      <p class="error-text" role="alert">
        {props.message}
      </p>
      <p>
        {props.denied ? "Nothing was approved. " : "The app sent a request that does not work. "}
        The button tells the app. Your browser goes to{" "}
        <strong>
          <bdi>{hostOf(props.redirectTo)}</bdi>
        </strong>
        .
      </p>
      <div>
        <button type="button" class="button" onClick={() => leave.to(props.redirectTo)}>
          Go back to the app
        </button>
      </div>
    </>
  );
}

function Approval(props: {
  view: AuthorizationView;
  query: string;
  onRefusal: (error: unknown) => boolean;
}) {
  const { route } = useLocation();
  const { app, domain } = props.view;
  const [fresh, setFresh] = useState(props.view.fresh);
  // The scopes as the app asked, without those that the user's role cannot give.
  const [checked, setChecked] = useState<OAuthScope[]>(() =>
    props.view.scopes.filter((s) => s.allowed).map((s) => s.scope),
  );
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canApprove = props.view.scopes.some((s) => s.allowed);

  /** Goes back to the app at the address of an answer. */
  const go = (url: string) => {
    const address = appAddress(url);
    if (address === null) {
      setBusy(false);
      setProblem("The address of the app is not valid. Nothing was sent to it.");
      return;
    }
    leave.to(address);
  };

  const fail = (error: unknown) => {
    setBusy(false);
    if (error instanceof ApiError && error.code === "reauth_required") {
      setFresh(false);
      setProblem("Your sign-in is more than 15 minutes old. Sign in again to approve.");
      return;
    }
    if (props.onRefusal(error)) return;
    setProblem(errorMessage(error));
  };

  const deny = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await apiFetch<{ redirect_to: string }>("/oauth/authorization/deny", {
        body: { query: props.query },
      });
      go(res.redirect_to);
    } catch (error) {
      fail(error);
    }
  };

  const approve = async () => {
    if (busy) return;
    if (checked.length === 0) {
      setScopeError("Check at least one thing that the app may do.");
      const first = props.view.scopes.find((s) => s.allowed);
      if (first) document.getElementById(`scope-${first.scope}`)?.focus();
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const res = await apiFetch<{ redirect_to: string }>("/oauth/authorization/approve", {
        body: { query: props.query, scopes: checked },
      });
      go(res.redirect_to);
    } catch (error) {
      fail(error);
    }
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route(signInPath(props.query));
    }
  };

  const toggle = (scope: OAuthScope, on: boolean) => {
    setScopeError(null);
    setChecked((list) =>
      on ? [...list.filter((s) => s !== scope), scope] : list.filter((s) => s !== scope),
    );
  };

  const through =
    props.view.resource === "mcp" ? "through the AI tools endpoint (MCP)" : "through the REST API";

  return (
    <>
      <PageHeading title={`Approve ${app.name} for ${domain.hostname}?`}>
        Approve <bdi>{app.name}</bdi> for <bdi>{domain.hostname}</bdi>?
      </PageHeading>
      <p class="muted">
        Signed in as <bdi class="email">{props.view.user.email}</bdi>.
      </p>
      <p>
        <strong>
          <bdi>{app.name}</bdi>
        </strong>{" "}
        asks to use the links of{" "}
        <strong>
          <bdi>{domain.hostname}</bdi>
        </strong>{" "}
        {through}.
      </p>
      <div class="stack-sm">
        {app.kind === "document" ? (
          <p>
            The owner allowed this app by its address:{" "}
            <strong>
              <bdi>{app.documentHost}</bdi>
            </strong>
            .
          </p>
        ) : (
          <p>The owner registered this app.</p>
        )}
        <p class="small muted break">
          {app.kind === "document" ? "Address: " : "App ID: "}
          <code>{app.clientId}</code>
        </p>
      </div>
      {app.public ? (
        <p class="note warn">
          <strong>Warning: </strong>Anyone can start this request. Approve it only if you started it
          in this app, in this browser, just now. Never approve a request from a link that someone
          sent you.
        </p>
      ) : null}
      {props.view.loopback ? (
        <p class="note warn">
          <strong>Warning: </strong>This app runs on this computer. Any program on this computer can
          pretend to be it.
        </p>
      ) : null}
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      <form
        class="stack"
        noValidate
        aria-labelledby="page-title"
        onSubmit={(e) => {
          // Enter in the form denies: "Deny" is the default button.
          e.preventDefault();
          void deny();
        }}
      >
        <fieldset aria-describedby={scopeError ? "scopes-error" : undefined}>
          <legend>What the app may do</legend>
          <div class="stack-sm">
            {props.view.scopes.map((s) => {
              const id = `scope-${s.scope}`;
              return (
                <div key={s.scope}>
                  <label class="choice" for={id}>
                    <input
                      id={id}
                      type="checkbox"
                      checked={s.allowed && checked.includes(s.scope)}
                      disabled={!s.allowed}
                      aria-describedby={s.allowed ? undefined : `${id}-note`}
                      onChange={(e) =>
                        toggle(s.scope, (e.currentTarget as HTMLInputElement).checked)
                      }
                    />
                    {s.label}
                  </label>
                  {s.allowed ? null : (
                    <p id={`${id}-note`} class="hint">
                      Your role on this domain cannot give this.
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          {scopeError ? (
            <p id="scopes-error" class="error-text" role="alert">
              <span class="visually-hidden">Error: </span>
              {scopeError}
            </p>
          ) : null}
        </fieldset>
        {canApprove ? null : (
          <p class="note warn">
            Your role on this domain cannot give what the app asks for. Deny the request, or ask the
            owner.
          </p>
        )}
        <p>
          After you approve, your browser goes to{" "}
          <strong>
            <bdi>{props.view.redirectHost}</bdi>
          </strong>
          .
        </p>
        {props.view.replaces ? (
          <p>
            You approved this app {props.view.approvals} times for this domain. The oldest approval
            (from {approvedDate(props.view.replaces.approvedAt)}) ends when you approve.
          </p>
        ) : null}
        <p class="muted small">
          The app keeps its access for {props.view.grantDays} days, or until you revoke it in Apps.
        </p>
        {fresh || problem !== null ? null : (
          <p class="note warn">
            Your sign-in is more than 15 minutes old. To approve, sign in again. Then this request
            opens again.
          </p>
        )}
        <div class="consent-actions">
          <button type="submit" class="button big" aria-disabled={busy ? "true" : undefined}>
            Deny
          </button>
          {!canApprove ? null : fresh ? (
            <button
              type="button"
              class="button big"
              aria-disabled={busy ? "true" : undefined}
              onClick={() => void approve()}
            >
              Approve
            </button>
          ) : (
            <button type="button" class="button big" onClick={() => void signInAgain()}>
              Sign in again to approve
            </button>
          )}
        </div>
      </form>
    </>
  );
}
