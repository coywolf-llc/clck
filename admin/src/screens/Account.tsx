import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { renderSVG } from "uqr";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { createPasskey } from "../auth/webauthn";
import { ConfirmDialog } from "../components/dialog";
import { codeInputProps, Field } from "../components/forms";
import { PageHeading } from "../components/page";
import { RecoveryCodesView } from "../components/recovery-codes";
import { useApp } from "../state";

interface Passkey {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  backedUp: boolean;
}
interface Session {
  id: string;
  current: boolean;
  browser: string | null;
  createdAt: string;
  expiresAt: string;
}
interface Trusted {
  id: string;
  browser: string | null;
  createdAt: string;
  expiresAt: string;
}

const when = (v: string | null) =>
  v ? new Date(v).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "Never";

type Confirm = { title: string; label: string; body: string; run: () => Promise<void> } | null;

/** Sign-in methods and sessions of the signed-in user. */
export function Account() {
  const { me, refresh, toast } = useApp();
  const { query, route } = useLocation();
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [trusted, setTrusted] = useState<Trusted[]>([]);
  const [reauth, setReauth] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [password, setPassword] = useState("");
  const [passkeyNameValue, setPasskeyNameValue] = useState("");
  const [renaming, setRenaming] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState("");

  const load = async () => {
    const [p, s] = await Promise.all([
      apiFetch<{ passkeys: Passkey[] }>("/account/passkeys"),
      apiFetch<{ sessions: Session[]; trustedBrowsers: Trusted[] }>("/account/sessions"),
    ]);
    setPasskeys(p.passkeys);
    setSessions(s.sessions);
    setTrusted(s.trustedBrowsers);
  };
  useEffect(() => {
    load().catch((e) => setMessage(errorMessage(e)));
  }, []);

  /** Runs an account change. A stale session gets the "sign in again" note. */
  const run = async (action: () => Promise<void>, done?: string) => {
    setMessage(null);
    try {
      await action();
      await Promise.all([refresh(), load()]);
      if (done) toast(done);
    } catch (e) {
      if (e instanceof ApiError && e.code === "reauth_required") setReauth(true);
      else setMessage(errorMessage(e));
    }
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/account");
    }
  };

  const addPasskey = () =>
    run(async () => {
      const { challengeId, options } = await apiFetch<{
        challengeId: string;
        options: Record<string, unknown>;
      }>("/account/passkeys/options", { body: {} });
      const response = await createPasskey(options);
      await apiFetch("/account/passkeys/verify", {
        body: { challengeId, response, name: passkeyNameValue },
      });
      setPasskeyNameValue("");
    }, "Added the passkey.");

  const qr = totpSetup
    ? `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(totpSetup.uri))}`
    : null;

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Account" />
      <p class="muted">{me.user.email}</p>
      {query.recovered === "1" ? (
        <div class="note warn" role="status">
          <p>
            You signed in with a recovery code. Add a new passkey now. You have{" "}
            {me.methods.recoveryCodes} unused recovery{" "}
            {me.methods.recoveryCodes === 1 ? "code" : "codes"} left.
          </p>
        </div>
      ) : null}
      {reauth ? (
        <div class="note warn stack-sm" role="alert">
          <p>For your security, sign in again to make this change.</p>
          <div>
            <button type="button" class="button" onClick={signInAgain}>
              Sign in again
            </button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p class="error-text" role="alert">
          {message}
        </p>
      ) : null}

      <div class="card stack">
        <h2>Passkeys</h2>
        <p class="muted small">
          A passkey is enough to sign in by itself. Add one on each device you use. You always keep
          at least one passkey.
        </p>
        <ul class="stack-sm" aria-label="Your passkeys">
          {passkeys.map((p) => (
            <li key={p.id} class="cluster">
              {renaming === p.id ? (
                <form
                  class="cluster"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      await apiFetch(`/account/passkeys/${p.id}`, {
                        method: "PATCH",
                        body: { name: renameValue },
                      });
                      setRenaming(null);
                    }, "Renamed the passkey.");
                  }}
                >
                  <label class="visually-hidden" for={`rename-${p.id}`}>
                    New name for {p.name}
                  </label>
                  <input
                    id={`rename-${p.id}`}
                    class="input grow-1"
                    type="text"
                    maxLength={60}
                    value={renameValue}
                    onInput={(e) => setRenameValue((e.currentTarget as HTMLInputElement).value)}
                  />
                  <button type="submit" class="button small">
                    Save name
                  </button>
                  <button type="button" class="button small" onClick={() => setRenaming(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <span class="grow-3">
                    <strong>{p.name}</strong>{" "}
                    <span class="muted small">
                      Added {when(p.createdAt)} · Last used {when(p.lastUsedAt)}
                      {p.backedUp ? " · Synced" : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    class="button small"
                    onClick={() => {
                      setRenaming(p.id);
                      setRenameValue(p.name);
                    }}
                  >
                    Rename<span class="visually-hidden"> {p.name}</span>
                  </button>
                  <button
                    type="button"
                    class="button small danger"
                    onClick={() =>
                      setConfirm({
                        title: `Remove the passkey ${p.name}?`,
                        label: "Remove passkey",
                        body: "You cannot sign in with this passkey after this.",
                        run: () =>
                          run(
                            () => apiFetch(`/account/passkeys/${p.id}`, { method: "DELETE" }),
                            "Removed the passkey.",
                          ),
                      })
                    }
                  >
                    Remove<span class="visually-hidden"> {p.name}</span>
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
        <div class="cluster">
          <div class="field grow-1">
            <label for="passkey-name">Name for a new passkey (optional)</label>
            <input
              id="passkey-name"
              class="input"
              type="text"
              maxLength={60}
              value={passkeyNameValue}
              onInput={(e) => setPasskeyNameValue((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          <button type="button" class="button primary" onClick={addPasskey}>
            Add a passkey
          </button>
        </div>
      </div>

      <div class="card stack">
        <h2>Authenticator app</h2>
        {me.methods.totp ? (
          <>
            <p>
              <span class="status-ok">On.</span> Password sign-in asks for a code from your
              authenticator app.
            </p>
            <div>
              <button
                type="button"
                class="button danger"
                onClick={() =>
                  setConfirm({
                    title: "Remove the authenticator app?",
                    label: "Remove app",
                    body: "Your password is removed too. A password always needs an authenticator app.",
                    run: () =>
                      run(
                        () => apiFetch("/account/totp", { method: "DELETE" }),
                        "Removed the authenticator app.",
                      ),
                  })
                }
              >
                Remove the authenticator app
              </button>
            </div>
          </>
        ) : totpSetup ? (
          <form
            class="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await apiFetch("/account/totp/confirm", { body: { code: totpCode } });
                setTotpSetup(null);
                setTotpCode("");
              }, "The authenticator app is set up.");
            }}
          >
            <p>
              Scan the QR code with your authenticator app, or type the key. Then type the code that
              the app shows.
            </p>
            {qr ? (
              <img
                class="qr"
                src={qr}
                width={192}
                height={192}
                alt="QR code for the authenticator app"
              />
            ) : null}
            <div class="stack-sm">
              <span class="label">Setup key</span>
              <p class="secret">{totpSetup.secret}</p>
            </div>
            <Field id="totp-code" label="Code from the app">
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  type="text"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  maxLength={6}
                  value={totpCode}
                  onInput={(e) => setTotpCode((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
            <div class="cluster">
              <button type="submit" class="button primary">
                Turn on
              </button>
              <button type="button" class="button" onClick={() => setTotpSetup(null)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <>
            <p class="muted">Off. Set it up to use a password as a second way to sign in.</p>
            <div>
              <button
                type="button"
                class="button"
                onClick={() =>
                  run(async () => {
                    setTotpSetup(
                      await apiFetch<{ secret: string; uri: string }>("/account/totp/start", {
                        body: {},
                      }),
                    );
                  })
                }
              >
                Set up an authenticator app
              </button>
            </div>
          </>
        )}
      </div>

      <div class="card stack">
        <h2>Password</h2>
        {!me.methods.totp ? (
          <p class="muted" id="password-unavailable">
            Set up an authenticator app first. A password always needs a second factor.
          </p>
        ) : (
          <>
            <p class="muted">
              {me.methods.password ? "A password is set." : "No password is set."}
            </p>
            <form
              class="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await apiFetch("/account/password", { method: "PUT", body: { password } });
                  setPassword("");
                }, "Saved the password.");
              }}
            >
              <input
                type="email"
                name="username"
                autocomplete="username"
                value={me.user.email}
                hidden
                readOnly
              />
              <Field
                id="new-password"
                label={me.methods.password ? "New password" : "Password"}
                hint="At least 12 characters."
              >
                {(aria) => (
                  <input
                    {...aria}
                    class="input"
                    type="password"
                    autocomplete="new-password"
                    minLength={12}
                    value={password}
                    onInput={(e) => setPassword((e.currentTarget as HTMLInputElement).value)}
                  />
                )}
              </Field>
              <div class="cluster">
                <button type="submit" class="button primary">
                  {me.methods.password ? "Change password" : "Set password"}
                </button>
                {me.methods.password ? (
                  <button
                    type="button"
                    class="button danger"
                    onClick={() =>
                      setConfirm({
                        title: "Remove the password?",
                        label: "Remove password",
                        body: "You can sign in with a passkey only.",
                        run: () =>
                          run(
                            () => apiFetch("/account/password", { method: "DELETE" }),
                            "Removed the password.",
                          ),
                      })
                    }
                  >
                    Remove password
                  </button>
                ) : null}
              </div>
            </form>
          </>
        )}
      </div>

      <div class="card stack">
        <h2>Recovery codes</h2>
        <p class="muted">
          {me.methods.recoveryCodes} unused codes. If you lose your passkey, sign in with your email
          and a recovery code. A recovery code can also take the place of the authenticator code.
          Each code works one time.
        </p>
        {codes ? <RecoveryCodesView codes={codes} host={me.primaryDomain} /> : null}
        <div>
          <button
            type="button"
            class="button"
            onClick={() =>
              setConfirm({
                title: "Make new recovery codes?",
                label: "Make new codes",
                body: "Your old recovery codes stop working.",
                run: () =>
                  run(async () => {
                    const r = await apiFetch<{ recoveryCodes: string[] }>(
                      "/account/recovery-codes",
                      { body: {} },
                    );
                    setCodes(r.recoveryCodes);
                  }),
              })
            }
          >
            Make new recovery codes
          </button>
        </div>
      </div>

      <div class="card stack">
        <h2>Sessions</h2>
        <ul class="stack-sm" aria-label="Signed-in browsers">
          {sessions.map((s) => (
            <li key={s.id} class="cluster">
              <span class="grow-3">
                <strong>{s.browser ?? "Unknown browser"}</strong>{" "}
                <span class="muted small">
                  Signed in {when(s.createdAt)} · Ends {when(s.expiresAt)}
                </span>
              </span>
              {s.current ? (
                <span class="badge">This browser</span>
              ) : (
                <button
                  type="button"
                  class="button small"
                  onClick={() =>
                    run(
                      () => apiFetch(`/account/sessions/${s.id}`, { method: "DELETE" }),
                      "Signed out the session.",
                    )
                  }
                >
                  Sign out<span class="visually-hidden"> {s.browser ?? "session"}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
        <h3>Trusted browsers</h3>
        {trusted.length === 0 ? (
          <p class="muted small">None. "Trust this browser" skips the code step for 30 days.</p>
        ) : (
          <ul class="stack-sm" aria-label="Trusted browsers">
            {trusted.map((t) => (
              <li key={t.id} class="cluster">
                <span class="grow-3">
                  <strong>{t.browser ?? "Unknown browser"}</strong>{" "}
                  <span class="muted small">Until {when(t.expiresAt)}</span>
                </span>
                <button
                  type="button"
                  class="button small"
                  onClick={() =>
                    run(
                      () => apiFetch(`/account/trusted-browsers/${t.id}`, { method: "DELETE" }),
                      "Removed the trusted browser.",
                    )
                  }
                >
                  Remove<span class="visually-hidden"> {t.browser ?? "browser"}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        confirmLabel={confirm?.label ?? "OK"}
        danger
        onConfirm={() => {
          const c = confirm;
          setConfirm(null);
          void c?.run();
        }}
        onClose={() => setConfirm(null)}
      >
        <p>{confirm?.body}</p>
      </ConfirmDialog>
    </section>
  );
}
