import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { githubRepo, githubRepoUrl } from "../../../shared/github-repo.mjs";
import { parseVersion, releaseNotesUrl, updateDocUrl, VERSION } from "../../../shared/version";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { createPasskey } from "../auth/webauthn";
import { ConfirmDialog } from "../components/dialog";
import { codeInputProps, Field } from "../components/forms";
import { PageHeading } from "../components/page";
import { QrCode } from "../components/qr";
import { RecoveryCodesView } from "../components/recovery-codes";
import { focusSoon } from "../focus";
import { promptInstall, useInstallState } from "../pwa/install";
import { setSingleKeyShortcuts, singleKeyShortcutsOn } from "../shortcuts";
import { type UpdateInfo, useApp } from "../state";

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

/** `switch` on a checkbox: a switch in Safari, a checkbox in other browsers. */
const AS_SWITCH = { switch: true } as object;

/** Why the last update check got no version, in plain words. */
function checkProblem(code: string | null): string {
  if (code === "rate") return "GitHub limited the requests";
  if (code === "timeout" || code === "network" || code === "limit") return "no connection";
  return "an answer that CLCK does not know";
}

/**
 * The release notes and the update steps of a newer release. With the owner's fork
 * (`GITHUB_REPO`), "Update on GitHub" opens it: "Sync fork" there starts the deploy.
 */
function NewerRelease(props: { latest: string; fork: string | null }) {
  const numbers = parseVersion(props.latest);
  if (!numbers) return null;
  return (
    <p>
      Version {props.latest} is available.{" "}
      <a href={releaseNotesUrl(numbers)} target="_blank" rel="noopener noreferrer">
        Release notes
      </a>
      <span aria-hidden="true"> · </span>
      {props.fork ? (
        <a href={props.fork} target="_blank" rel="noopener noreferrer">
          Update on GitHub
        </a>
      ) : (
        <a href={updateDocUrl(numbers)} target="_blank" rel="noopener noreferrer">
          How to update
        </a>
      )}
    </p>
  );
}

/**
 * The owner's fork on GitHub (`GITHUB_REPO`), also while the check is off. CLCK sends nothing
 * to GitHub for it: it is a link that opens in the owner's browser.
 */
function ForkLink(props: { repo: string | null | undefined }) {
  const repo = githubRepo(props.repo);
  const fork = githubRepoUrl(repo);
  if (!repo || !fork) return null;
  return (
    <p>
      This install deploys from your repository on GitHub, {repo}. When it gets a new release (in a
      fork, with "Sync fork"), Cloudflare builds and deploys it.{" "}
      <a href={fork} target="_blank" rel="noopener noreferrer">
        Update on GitHub
      </a>
    </p>
  );
}

/**
 * The result of the update check, in plain text and never as a warning (docs/spec.md section
 * 12, "The version of CLCK"). Only while the check is on.
 */
function UpdateStatus(props: { update: UpdateInfo }) {
  const u = props.update;
  if (!u.check) return null;
  if (!u.checkedAt) {
    return (
      <p class="muted">No check ran yet. The next one runs with the daily checks, at 06:47 UTC.</p>
    );
  }
  const checked = when(u.checkedAt);
  const newer =
    u.newer && u.latest ? <NewerRelease latest={u.latest} fork={githubRepoUrl(u.repo)} /> : null;
  if (u.code === "ok" || u.code === "none") {
    return (
      <>
        {newer}
        <p class="muted">
          {u.code === "none" ? "CLCK has no release on GitHub yet. " : null}
          {u.code === "ok" && !newer ? "CLCK is up to date. " : null}
          Last checked {checked}.
        </p>
      </>
    );
  }
  return (
    <>
      {newer}
      <p class="muted">
        The last check, on {checked}, got no version from GitHub: {checkProblem(u.code)}. CLCK asks
        again at the next daily checks.
        {u.okAt ? ` The last answer was on ${when(u.okAt)}.` : ""}
      </p>
    </>
  );
}

/** Sign-in methods and sessions of the signed-in user. */
export function Account() {
  const { me, refresh, toast, isOwner } = useApp();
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
  // Single-key shortcuts ("/" on the links list), for this browser only (WCAG 2.1.4).
  const [shortcuts, setShortcuts] = useState(singleKeyShortcutsOn);
  const install = useInstallState();
  // "Ask before links are deleted": only for a user who can delete links on a domain. Missing
  // (an older Worker) means on.
  const canDeleteLinks = me.domains.some((d) => d.role === "owner" || d.role === "editor");
  const confirmDelete = me.confirmDelete !== false;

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

  /**
   * Runs an account change. A stale session gets the "sign in again" note. `focus`: where
   * the focus goes after a change that takes its own button off the page (the first of these
   * IDs that is on the page), so it does not fall to the top of the page (WCAG 2.4.3).
   */
  const run = async (action: () => Promise<void>, done?: string, focus?: string[]) => {
    setMessage(null);
    try {
      await action();
      await Promise.all([refresh(), load()]);
      if (focus) focusSoon(...focus);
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
        <h2 id="passkeys-title" tabIndex={-1}>
          Passkeys
        </h2>
        <p class="muted small">
          A passkey is enough to sign in by itself. Add one on each device you use. You always keep
          at least one passkey.
        </p>
        <ul class="stack-sm" aria-label="Your passkeys" id="passkey-list" tabIndex={-1}>
          {passkeys.map((p) => (
            <li key={p.id} class="cluster">
              {renaming === p.id ? (
                <form
                  class="cluster"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(
                      async () => {
                        await apiFetch(`/account/passkeys/${p.id}`, {
                          method: "PATCH",
                          body: { name: renameValue },
                        });
                        setRenaming(null);
                      },
                      "Renamed the passkey.",
                      [`passkey-rename-${p.id}`, "passkeys-title"],
                    );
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
                  <button
                    type="button"
                    class="button small"
                    onClick={() => {
                      setRenaming(null);
                      focusSoon(`passkey-rename-${p.id}`);
                    }}
                  >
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
                    id={`passkey-rename-${p.id}`}
                    onClick={() => {
                      setRenaming(p.id);
                      setRenameValue(p.name);
                      // The button gives its place to the field.
                      focusSoon(`rename-${p.id}`);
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
                            ["passkey-list", "passkeys-title"],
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
        <h2 id="totp-title" tabIndex={-1}>
          Authenticator app
        </h2>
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
                        ["totp-title"],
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
              void run(
                async () => {
                  await apiFetch("/account/totp/confirm", { body: { code: totpCode } });
                  setTotpSetup(null);
                  setTotpCode("");
                },
                "The authenticator app is set up.",
                ["totp-title"],
              );
            }}
          >
            <p>
              Scan the QR code with your authenticator app, or type the key. Then type the code that
              the app shows.
            </p>
            {/* Display only (Q91): no download, and the otpauth: text is in no attribute. */}
            <QrCode mode="display" text={totpSetup.uri} size={192} />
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
              <button
                type="button"
                class="button"
                onClick={() => {
                  setTotpSetup(null);
                  focusSoon("totp-title");
                }}
              >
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
                  run(
                    async () => {
                      setTotpSetup(
                        await apiFetch<{ secret: string; uri: string }>("/account/totp/start", {
                          body: {},
                        }),
                      );
                    },
                    undefined,
                    ["totp-title"],
                  )
                }
              >
                Set up an authenticator app
              </button>
            </div>
          </>
        )}
      </div>

      <div class="card stack">
        <h2 id="password-title" tabIndex={-1}>
          Password
        </h2>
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
                            ["password-title"],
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
        <h2 id="sessions-title" tabIndex={-1}>
          Sessions
        </h2>
        <ul class="stack-sm" aria-label="Signed-in browsers" id="session-list" tabIndex={-1}>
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
                      ["session-list", "sessions-title"],
                    )
                  }
                >
                  Sign out<span class="visually-hidden"> {s.browser ?? "session"}</span>
                </button>
              )}
            </li>
          ))}
        </ul>
        <h3 id="trusted-title" tabIndex={-1}>
          Trusted browsers
        </h3>
        {trusted.length === 0 ? (
          <p class="muted small">None. "Trust this browser" skips the code step for 30 days.</p>
        ) : (
          <ul class="stack-sm" aria-label="Trusted browsers" id="trusted-list" tabIndex={-1}>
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
                      ["trusted-list", "trusted-title"],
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

      <div class="card stack">
        <h2 id="install-title" tabIndex={-1}>
          Install the app
        </h2>
        {install.standalone ? (
          <p>You use the installed app on this device.</p>
        ) : install.installed ? (
          <p>CLCK is installed on this device. Open it from your apps.</p>
        ) : install.canPrompt ? (
          <>
            <p>
              Install CLCK as an app on this device. The app opens in its own window. When a new
              version is available, the app shows "Update".
            </p>
            <div>
              <button
                type="button"
                class="button"
                onClick={async () => {
                  // The button goes away after the browser's dialog: the focus goes to the
                  // heading of the card, not to the top of the page.
                  await promptInstall();
                  focusSoon("install-title");
                }}
              >
                Install CLCK
              </button>
            </div>
          </>
        ) : (
          <>
            <p>Install CLCK as an app on this device. The app opens in its own window.</p>
            <ul class="stack-sm">
              <li>iPhone or iPad, in Safari: select Share, then Add to Home Screen.</li>
              <li>Mac, in Safari: select File, then Add to Dock.</li>
              <li>Chrome or Edge on a computer: select the install button in the address bar.</li>
              <li>Android, in Chrome: open the menu, then select Install app.</li>
            </ul>
          </>
        )}
        <p id="share-hint" class="hint">
          On Android, the installed app is in the share menu of other apps as CLCK. Share a link to
          it: CLCK removes the tracking parameters, makes a short link, and copies it. Set up your
          own sites on the UTM templates screen. If CLCK is not in the share menu, wait one day for
          Chrome to update the app, or remove the app and install it again.
        </p>
      </div>

      {isOwner && me.update ? (
        <div class="card stack">
          <h2>Updates</h2>
          <p>This install runs CLCK {me.version ?? VERSION}.</p>
          <div class="field switch-field">
            <label class="choice" for="update-check">
              <input
                {...AS_SWITCH}
                id="update-check"
                type="checkbox"
                checked={me.update.check}
                aria-describedby="update-check-hint"
                onClick={(e) => {
                  // The state changes only when the server says so.
                  e.preventDefault();
                  const on = !me.update?.check;
                  void run(
                    () => apiFetch("/update-check", { method: "PUT", body: { on } }),
                    `Check GitHub for new versions: ${on ? "on" : "off"}.`,
                  );
                }}
              />
              Check GitHub for new versions
            </label>
            <p id="update-check-hint" class="hint">
              One time a day, CLCK asks github.com for the number of the latest CLCK release. The
              request sends nothing about this install: no domain, no version, and no ID. GitHub
              sees a request from Cloudflare. Off: CLCK sends no request to GitHub. Each change
              needs a sign-in in the last 15 minutes.
            </p>
          </div>
          <UpdateStatus update={me.update} />
          <ForkLink repo={me.update.repo} />
        </div>
      ) : null}

      {canDeleteLinks ? (
        <div class="card stack">
          <h2>Delete links</h2>
          <div class="field switch-field">
            <label class="choice" for="confirm-delete">
              <input
                {...AS_SWITCH}
                id="confirm-delete"
                type="checkbox"
                checked={confirmDelete}
                aria-describedby="confirm-delete-hint"
                onClick={(e) => {
                  // The state changes only when the server says so.
                  e.preventDefault();
                  const on = !confirmDelete;
                  void run(
                    () => apiFetch("/account/confirm-delete", { method: "PUT", body: { on } }),
                    `Ask before links are deleted: ${on ? "on" : "off"}.`,
                  );
                }}
              />
              Ask before links are deleted
            </label>
            <p id="confirm-delete-hint" class="hint">
              On: the Delete button of a link asks first, and a delete of selected links asks you to
              type the number of links. Off: the links are deleted at once, with no question. You
              cannot undo a delete: the short link stops working, and its slug stays taken. This
              setting is for your account, on all your devices. Another open tab uses it after the
              page loads again.
            </p>
          </div>
        </div>
      ) : null}

      <div class="card stack">
        <h2>Keyboard shortcuts</h2>
        <label class="choice">
          <input
            type="checkbox"
            id="single-key-shortcuts"
            checked={shortcuts}
            aria-describedby="single-key-shortcuts-hint"
            onChange={(e) => {
              const on = (e.currentTarget as HTMLInputElement).checked;
              setSingleKeyShortcuts(on);
              setShortcuts(on);
            }}
          />
          Single-key shortcuts
        </label>
        <p id="single-key-shortcuts-hint" class="hint">
          On the links list, the / key moves to the search box. Turn this off if a single key gets
          in your way, for example with speech input. ⌘K or Ctrl+K for "Jump to" always works. This
          setting is kept in this browser only.
        </p>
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
