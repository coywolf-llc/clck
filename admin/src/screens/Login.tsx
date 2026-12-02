import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import {
  conditionalAvailable,
  getPasskey,
  passkeysSupported,
  signalUnknownCredential,
} from "../auth/webauthn";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { Brand, PageHeading } from "../components/page";

type Json = Record<string, unknown>;
interface OptionsResponse {
  challengeId: string;
  options: Json & { rpId?: string };
}

/** The page after sign-in when `next` is missing or not allowed. */
const DEFAULT_NEXT = "/admin/links";

/** The approval screen of an app (docs/plan-phase-6.md, "The authorization request"). */
export const AUTHORIZE_PATH = "/admin/oauth/authorize";

/** The longest query of an authorization request (row 2 of the server's check). */
export const AUTHORIZE_QUERY_MAX = 4_096;

/** What the sign-in page says for a `next` of the approval screen that does not pass. */
export const BAD_APP_REQUEST =
  "The request of the app is too long or not valid. Go back to the app and try again.";

/**
 * `next` for the approval screen: exactly its path, and a query of at most 4,096 characters,
 * each a visible ASCII character (no space, no control character, no `#`). The path is fixed,
 * so the sign-in page cannot send anybody to another page or another site. Returns `null`
 * when `next` is not for the approval screen, and `"bad"` when it starts with the path of the
 * screen and does not pass: the sign-in page then shows `BAD_APP_REQUEST` and signs nobody in,
 * and it never falls back to the links list.
 */
export function authorizeNext(value: string | undefined): string | "bad" | null {
  if (value === undefined || !value.startsWith(AUTHORIZE_PATH)) return null;
  const rest = value.slice(AUTHORIZE_PATH.length);
  if (rest === "") return value;
  if (!rest.startsWith("?")) return "bad";
  const query = rest.slice(1);
  if (query.length > AUTHORIZE_QUERY_MAX || !/^[\x21-\x22\x24-\x7e]*$/.test(query)) return "bad";
  return value;
}

/** True when a path has a `.` or `..` segment, also written with `%2e`. */
function hasDotSegment(value: string): boolean {
  const path = value.split("?")[0] ?? "";
  return path.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment));
}

/**
 * Only paths inside the admin are allowed as the page after sign-in: the approval screen of an
 * app with its query (`authorizeNext()`), or an admin path of a small set of characters with
 * no `.` or `..` segment.
 */
export function safeNext(value: string | undefined): string {
  const authorize = authorizeNext(value);
  if (authorize !== null) return authorize === "bad" ? DEFAULT_NEXT : authorize;
  if (
    value &&
    /^\/admin(\/[\w\-./?=&%]*)?$/.test(value) &&
    !value.startsWith("//") &&
    !hasDotSegment(value)
  ) {
    return value;
  }
  return DEFAULT_NEXT;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export function Login() {
  const { query } = useLocation();
  // The request of an app that does not pass: no sign-in is offered, so nobody signs in and
  // lands somewhere else than the approval screen.
  if (authorizeNext(query.next) === "bad") return <BadAppRequest />;
  return <SignIn next={safeNext(query.next)} />;
}

function BadAppRequest() {
  return (
    <div class="center-page">
      <Brand />
      <section class="card card-lg stack" aria-labelledby="page-title">
        <PageHeading title="Sign in" />
        <p class="error-text" role="alert">
          {BAD_APP_REQUEST}
        </p>
      </section>
    </div>
  );
}

function SignIn(props: { next: string }) {
  const { route } = useLocation();
  const { next } = props;
  const [step, setStep] = useState<"start" | "code" | "recovery">("start");
  const [pendingId, setPendingId] = useState("");
  const [method, setMethod] = useState<"totp" | "recovery">("totp");
  const [problems, setProblems] = useState<Problem[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const conditional = useRef<AbortController | null>(null);

  const showError = (error: unknown, field: string | null = null) => {
    setProblems([{ field, message: errorMessage(error) }]);
  };

  const finishPasskey = useCallback(
    async (challengeId: string, response: Json, rpId: string | undefined) => {
      try {
        await apiFetch("/auth/passkey/verify", { body: { challengeId, response } });
        route(next);
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.status === 404 &&
          rpId &&
          typeof response.id === "string"
        ) {
          await signalUnknownCredential(rpId, response.id);
          setProblems([
            {
              field: null,
              message:
                "This passkey is not known here. It may belong to an old install. Remove it from your passkey manager.",
            },
          ]);
          return;
        }
        throw error;
      }
    },
    [next, route],
  );

  /** Passkeys in the email field's autofill (conditional UI). */
  const arm = useCallback(async () => {
    if (!(await conditionalAvailable())) return;
    conditional.current?.abort();
    const controller = new AbortController();
    conditional.current = controller;
    let picked = false;
    try {
      const { challengeId, options } = await apiFetch<OptionsResponse>("/auth/passkey/options", {
        body: {},
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const response = await getPasskey(options, true, controller.signal);
      if (!response || controller.signal.aborted) return;
      picked = true;
      await finishPasskey(challengeId, response, options.rpId);
    } catch (error) {
      // The autofill request is a background helper: its own failures stay silent.
      // An error is shown only after the user picked a passkey from the autofill.
      if (!picked || controller.signal.aborted || isAbort(error)) return;
      showError(error);
    }
  }, [finishPasskey]);

  useEffect(() => {
    if (step !== "start") return;
    void arm();
    return () => conditional.current?.abort();
  }, [step, arm]);

  const passkeyButton = async () => {
    // Stop the autofill request before an explicit one starts.
    conditional.current?.abort();
    conditional.current = null;
    setProblems([]);
    setBusy(true);
    try {
      if (!passkeysSupported()) throw new Error("unsupported");
      const { challengeId, options } = await apiFetch<OptionsResponse>("/auth/passkey/options", {
        body: {},
      });
      const response = await getPasskey(options, false);
      if (response) await finishPasskey(challengeId, response, options.rpId);
    } catch (error) {
      if (!isAbort(error)) {
        setProblems([
          {
            field: null,
            message:
              error instanceof Error && error.message === "unsupported"
                ? "This browser cannot use passkeys here. Use your email and password."
                : errorMessage(error),
          },
        ]);
      }
      void arm();
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = async (e: Event) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const errors: Record<string, string> = {};
    if (!email) errors.email = "Type your email address.";
    if (!password) errors.password = "Type your password.";
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setProblems(Object.entries(errors).map(([field, message]) => ({ field, message })));
      return;
    }
    conditional.current?.abort();
    setBusy(true);
    setProblems([]);
    try {
      const result = await apiFetch<{ secondFactor?: boolean; pendingId?: string }>(
        "/auth/password",
        {
          body: { email, password },
        },
      );
      if (result.secondFactor && result.pendingId) {
        setPendingId(result.pendingId);
        setMethod("totp");
        setStep("code");
      } else {
        route(next);
      }
    } catch (error) {
      showError(error, "password");
      void arm();
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e: Event) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const code = String(data.get("code") ?? "").trim();
    if (!code) {
      setFieldErrors({ code: "Type the code." });
      setProblems([{ field: "code", message: "Type the code." }]);
      return;
    }
    setBusy(true);
    setProblems([]);
    setFieldErrors({});
    try {
      await apiFetch("/auth/second-factor", {
        body: { pendingId, code, method, trust: data.get("trust") === "on" },
      });
      route(next);
    } catch (error) {
      if (error instanceof ApiError && error.code === "challenge_expired") {
        setStep("start");
      }
      showError(error, "code");
    } finally {
      setBusy(false);
    }
  };

  /** Account recovery: an email address and a recovery code, without a password. */
  const submitRecovery = async (e: Event) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const email = String(data.get("email") ?? "").trim();
    const code = String(data.get("code") ?? "").trim();
    const errors: Record<string, string> = {};
    if (!email) errors["recovery-email"] = "Type your email address.";
    if (!code) errors["recovery-code"] = "Type a recovery code.";
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setProblems(Object.entries(errors).map(([field, message]) => ({ field, message })));
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      await apiFetch("/auth/recovery", { body: { email, code } });
      route("/admin/account?recovered=1");
    } catch (error) {
      showError(error, "recovery-code");
    } finally {
      setBusy(false);
    }
  };

  const goToStep = (to: "start" | "recovery") => {
    setStep(to);
    setFieldErrors({});
    setProblems([]);
  };

  return (
    <div class="center-page">
      <Brand />
      <section class="card card-lg stack" aria-labelledby="page-title">
        {step === "start" ? (
          <>
            <PageHeading title="Sign in" />
            <ErrorSummary problems={problems} />
            <button
              type="button"
              class="button primary big"
              disabled={busy}
              onClick={passkeyButton}
            >
              Sign in with a passkey
            </button>
            <p class="muted small" aria-hidden="true">
              or
            </p>
            <form key="password-step" class="stack" onSubmit={submitPassword} noValidate>
              <Field id="email" label="Email" error={fieldErrors.email}>
                {(aria) => (
                  <input
                    {...aria}
                    {...codeInputProps}
                    enterkeyhint="next"
                    class="input"
                    name="email"
                    type="email"
                    autocomplete="username webauthn"
                  />
                )}
              </Field>
              <Field id="password" label="Password" error={fieldErrors.password}>
                {(aria) => (
                  <input
                    {...aria}
                    class="input"
                    name="password"
                    type="password"
                    autocomplete="current-password"
                  />
                )}
              </Field>
              <button type="submit" class="button" disabled={busy}>
                Continue
              </button>
            </form>
            <p class="muted small">
              Password sign-in always asks for a second factor. Accounts are invite-only.
            </p>
            <div>
              <button type="button" class="link-button" onClick={() => goToStep("recovery")}>
                Lost your passkey? Use a recovery code
              </button>
            </div>
          </>
        ) : step === "recovery" ? (
          <>
            <PageHeading title="Sign in with a recovery code" />
            <ErrorSummary problems={problems} />
            <p class="muted">
              Type your email address and one of the recovery codes that you saved. Each code works
              one time. Then add a new passkey.
            </p>
            <form key="recovery-step" class="stack" onSubmit={submitRecovery} noValidate>
              <Field id="recovery-email" label="Email" error={fieldErrors["recovery-email"]}>
                {(aria) => (
                  <input
                    {...aria}
                    {...codeInputProps}
                    enterkeyhint="next"
                    class="input"
                    name="email"
                    type="email"
                    autocomplete="username"
                  />
                )}
              </Field>
              <Field id="recovery-code" label="Recovery code" error={fieldErrors["recovery-code"]}>
                {(aria) => (
                  <input
                    {...aria}
                    {...codeInputProps}
                    class="input"
                    name="code"
                    type="text"
                    autocomplete="off"
                  />
                )}
              </Field>
              <button type="submit" class="button primary" disabled={busy}>
                Sign in
              </button>
            </form>
            <div>
              <button type="button" class="link-button" onClick={() => goToStep("start")}>
                Back to sign-in
              </button>
            </div>
            <p class="muted small">After 5 failed attempts, sign-in is locked for 15 minutes.</p>
          </>
        ) : (
          <>
            <PageHeading title={method === "totp" ? "Enter your code" : "Enter a recovery code"} />
            <ErrorSummary problems={problems} />
            <p class="muted">
              {method === "totp"
                ? "Open your authenticator app and type the 6-digit code."
                : "Type one of the recovery codes that you saved. Each code works one time."}
            </p>
            <form key="code-step" class="stack" onSubmit={submitCode} noValidate>
              <Field
                id="code"
                label={method === "totp" ? "Authentication code" : "Recovery code"}
                error={fieldErrors.code}
              >
                {(aria) =>
                  method === "totp" ? (
                    <input
                      {...aria}
                      {...codeInputProps}
                      class="input"
                      name="code"
                      type="text"
                      inputmode="numeric"
                      key="totp"
                      autocomplete="one-time-code"
                      maxLength={6}
                    />
                  ) : (
                    <input
                      {...aria}
                      {...codeInputProps}
                      class="input"
                      name="code"
                      type="text"
                      key="recovery"
                      autocomplete="off"
                    />
                  )
                }
              </Field>
              <label class="choice">
                <input type="checkbox" name="trust" /> Trust this browser for 30 days
              </label>
              <button type="submit" class="button primary" disabled={busy}>
                Verify
              </button>
            </form>
            <div class="cluster">
              <button
                type="button"
                class="link-button"
                onClick={() => {
                  setStep("start");
                  setProblems([]);
                  void passkeyButton();
                }}
              >
                Use a passkey instead
              </button>
              <button
                type="button"
                class="link-button"
                onClick={() => {
                  setMethod(method === "totp" ? "recovery" : "totp");
                  setFieldErrors({});
                  setProblems([]);
                }}
              >
                {method === "totp" ? "Use a recovery code" : "Use the authenticator app"}
              </button>
            </div>
            <p class="muted small">After 5 wrong codes, sign-in is locked for 15 minutes.</p>
          </>
        )}
      </section>
    </div>
  );
}
