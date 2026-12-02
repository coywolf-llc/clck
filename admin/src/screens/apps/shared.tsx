import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { ApiError, apiFetch, errorMessage } from "../../api/client";

/**
 * Parts that the cards of the Apps screen share (docs/plan-phase-6.md, "Admin: the Apps
 * screen"): the note of an old session, the run of an owner's change, a switch, and dates.
 */

/** The ID of the heading of an app's row in the registry: the focus goes there. */
export const appTitleId = (appId: number) => `app-${appId}-title`;

/**
 * The note of an app that a change of its redirect addresses left off (Phase 6 review, F1): the
 * server turns the app off before it ends the approvals of a removed address, and turns it on
 * again only when the change is done.
 */
export const UNFINISHED_TEXT =
  "The app is off until the change is done. Save the change again, then turn the app on if it should be on.";

/** `switch` on a checkbox: a switch in Safari, a checkbox in other browsers (Bio.tsx). */
export const AS_SWITCH = { switch: true } as object;

/** A time in milliseconds as "Dec 2, 2026" (UTC, as every day of the admin). */
export function day(ms: number | null): string {
  if (ms === null) return "";
  return new Date(ms).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
}

/**
 * "For your security, sign in again", as on the other screens: the server refused a change
 * for a session older than 15 minutes (`reauth_required`). The button signs out and comes back
 * to the Apps screen after the sign-in.
 */
export function ReauthNote() {
  const { route } = useLocation();
  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/apps");
    }
  };
  return (
    <div class="note warn stack-sm" role="alert">
      <p>For your security, sign in again to make this change.</p>
      <div>
        <button type="button" class="button" onClick={signInAgain}>
          Sign in again
        </button>
      </div>
    </div>
  );
}

/**
 * The state of an owner's change: `run()` runs it, shows "Sign in again" for an old session,
 * and keeps the message of any other error (or gives it to `onError`, for a form that shows it
 * at a field). Returns true when the change is made.
 */
export function useChange() {
  const [reauth, setReauth] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (
    action: () => Promise<void>,
    onError?: (error: ApiError) => boolean,
  ): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setMessage(null);
    setReauth(false);
    try {
      await action();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.code === "reauth_required") setReauth(true);
      else if (!(error instanceof ApiError && onError?.(error))) setMessage(errorMessage(error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const notes: ComponentChildren = (
    <>
      {reauth ? <ReauthNote /> : null}
      {message ? (
        <p class="error-text" role="alert">
          {message}
        </p>
      ) : null}
    </>
  );
  return { run, busy, notes, setMessage };
}

/**
 * The progress of a change that the server does in steps (`202`, at most 100 approvals in one
 * request), in a status region that is always on the page.
 */
export function useProgress() {
  const [text, setText] = useState("");
  const onStep = (left: number) =>
    setText(`Ending app approvals: ${left} left. This goes on by itself.`);
  const region = (
    <p class="small muted" role="status">
      {text}
    </p>
  );
  return { onStep, clear: () => setText(""), region };
}
