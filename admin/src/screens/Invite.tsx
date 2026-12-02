import { useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { createPasskey, passkeysSupported } from "../auth/webauthn";
import { ErrorSummary, Field, type Problem } from "../components/forms";
import { Brand, PageHeading } from "../components/page";
import { RecoveryCodesView } from "../components/recovery-codes";

type Json = Record<string, unknown>;

/** The server keeps the challenge for 5 minutes. Older options are fetched again. */
const OPTIONS_MAX_AGE_MS = 4 * 60 * 1000;

/**
 * Reads the invite token from the address (`/admin/invite#<token>`) and removes it from the
 * address bar at once, before any request, so it is not in the history, a bookmark, or a
 * shared screen. The token is never in a URL that is sent: it goes in a POST body only.
 */
export function takeInviteToken(): string {
  const token = location.hash.slice(1);
  if (location.hash) {
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  }
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : "";
}

type View =
  | { kind: "loading" }
  | { kind: "invalid" }
  | { kind: "ready"; email: string }
  | { kind: "done"; codes: string[] };

/** Accept an invite (Q45): the invited person adds a passkey and saves the recovery codes. */
export function Invite() {
  const { route } = useLocation();
  // Runs in the first render, before the effect below sends a request.
  const [token, setToken] = useState(takeInviteToken);
  /** The token of the screen now. A late answer for an older token is dropped. */
  const live = useRef(token);
  const [view, setView] = useState<View>(() => (token ? { kind: "loading" } : { kind: "invalid" }));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const options = useRef<{ options: Json; at: number } | null>(null);

  const fetchOptions = async (): Promise<{ email: string; options: Json } | null> => {
    const res = await apiFetch<{ email: string; options: Json }>("/auth/invite/options", {
      body: { token },
    });
    if (live.current !== token) return null;
    options.current = { options: res.options, at: Date.now() };
    return res;
  };

  // A second invite link that is opened in the same tab changes only the fragment, so the
  // page does not load again. Read the new token, remove it from the address bar, and start
  // the screen again: nothing of the first invite stays (its token, options, or name).
  useEffect(() => {
    const onHashChange = () => {
      if (!location.hash) return;
      const next = takeInviteToken();
      live.current = next;
      options.current = null;
      setToken(next);
      setView(next ? { kind: "loading" } : { kind: "invalid" });
      setProblems([]);
      setBusy(false);
      setName("");
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!token) return;
    fetchOptions()
      .then((res) => {
        if (res) setView({ kind: "ready", email: res.email });
      })
      .catch((error) => {
        if (live.current !== token) return;
        if (error instanceof ApiError && error.status === 404) setView({ kind: "invalid" });
        else setProblems([{ field: null, message: errorMessage(error) }]);
      });
  }, [token]);

  const accept = async (e: Event) => {
    e.preventDefault();
    if (!passkeysSupported()) {
      setProblems([
        {
          field: null,
          message: "This browser cannot make passkeys. Update it, or use another browser.",
        },
      ]);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      // The options from the page load are used when they are fresh, so the passkey prompt
      // follows the click with no request in between.
      const current =
        options.current && Date.now() - options.current.at < OPTIONS_MAX_AGE_MS
          ? options.current.options
          : (await fetchOptions())?.options;
      // Another invite link was opened meanwhile. That screen has its own state.
      if (!current || live.current !== token) return;
      const response = await createPasskey(current);
      if (live.current !== token) return;
      const result = await apiFetch<{ recoveryCodes: string[] }>("/auth/invite/verify", {
        body: { token, response, name: name.trim() },
      });
      if (live.current !== token) return;
      options.current = null;
      setView({ kind: "done", codes: result.recoveryCodes });
    } catch (error) {
      if (live.current !== token) return;
      if (error instanceof ApiError && error.status === 404) {
        setView({ kind: "invalid" });
      } else {
        if (error instanceof ApiError && error.code === "challenge_expired") {
          options.current = null;
        }
        setProblems([{ field: null, message: errorMessage(error) }]);
      }
    } finally {
      if (live.current === token) setBusy(false);
    }
  };

  let body: preact.ComponentChildren;
  if (view.kind === "loading") {
    body = (
      <>
        <PageHeading title="Accept the invite" />
        <ErrorSummary problems={problems} />
        {problems.length === 0 ? <p class="muted">Checking the invite link…</p> : null}
      </>
    );
  } else if (view.kind === "invalid") {
    body = (
      <>
        <PageHeading title="This invite link does not work" />
        <p>
          The link is not complete, was used already, was revoked, or is more than 7 days old. Ask
          the person who invited you for a new link.
        </p>
        <a class="button" href="/login">
          Sign in
        </a>
      </>
    );
  } else if (view.kind === "done") {
    body = (
      <>
        <PageHeading title="Save your recovery codes" />
        <p>
          Your account is ready. If you lose your passkey, you can sign in with your email and a
          recovery code, one time for each code. Keep the codes in a safe place. Also add a second
          passkey in Account.
        </p>
        <RecoveryCodesView codes={view.codes} host={location.hostname} />
        <button type="button" class="button primary" onClick={() => route("/admin/links")}>
          I saved the codes. Continue
        </button>
      </>
    );
  } else {
    body = (
      <>
        <PageHeading title="Accept the invite" />
        <ErrorSummary problems={problems} />
        <p>
          You are invited to CLCK as <strong>{view.email}</strong>. Add a passkey to make your
          account. You sign in with it from now on.
        </p>
        <form class="stack" onSubmit={accept} noValidate>
          <Field id="name" label="Passkey name (optional)" hint="For example: MacBook, iPhone.">
            {(aria) => (
              <input
                {...aria}
                class="input"
                name="name"
                type="text"
                maxLength={60}
                autocomplete="off"
                value={name}
                onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
              />
            )}
          </Field>
          <div>
            <button type="submit" class="button primary" disabled={busy}>
              Add a passkey and make the account
            </button>
          </div>
        </form>
      </>
    );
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
