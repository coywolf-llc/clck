import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { apiFetch, errorMessage } from "../api/client";
import { createPasskey, passkeysSupported } from "../auth/webauthn";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../components/forms";
import { Brand, PageHeading } from "../components/page";
import { RecoveryCodesView } from "../components/recovery-codes";

type Json = Record<string, unknown>;

/** First run: setup token, email, and a passkey make the owner account (spec section 10). */
export function Setup() {
  const { route } = useLocation();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch<{ available: boolean }>("/setup/status")
      .then((r) => setAvailable(r.available))
      .catch(() => setAvailable(false));
  }, []);

  const submit = async (e: Event) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget as HTMLFormElement);
    const token = String(data.get("token") ?? "").trim();
    const email = String(data.get("email") ?? "").trim();
    const name = String(data.get("name") ?? "").trim();
    const found: Record<string, string> = {};
    if (!token) found.token = "Type the setup token.";
    if (!email) found.email = "Type your email address.";
    setErrors(found);
    if (Object.keys(found).length > 0) {
      setProblems(Object.entries(found).map(([field, message]) => ({ field, message })));
      return;
    }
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
      const { challengeId, options } = await apiFetch<{ challengeId: string; options: Json }>(
        "/setup/options",
        { body: { token, email } },
      );
      const response = await createPasskey(options);
      const result = await apiFetch<{ recoveryCodes: string[] }>("/setup/verify", {
        body: { token, challengeId, response, name },
      });
      setCodes(result.recoveryCodes);
    } catch (error) {
      setProblems([{ field: null, message: errorMessage(error) }]);
    } finally {
      setBusy(false);
    }
  };

  let body: preact.ComponentChildren;
  if (available === null) {
    body = <p class="muted">Loading…</p>;
  } else if (codes) {
    body = (
      <>
        <PageHeading title="Save your recovery codes" />
        <p>
          Your account is ready. When you sign in with a password, a recovery code can take the
          place of the authenticator-app code. To use them, set up an authenticator app and a
          password in Account. Also add a second passkey there.
        </p>
        <RecoveryCodesView codes={codes} host={location.hostname} />
        <button type="button" class="button primary" onClick={() => route("/admin/links")}>
          I saved the codes. Continue
        </button>
      </>
    );
  } else if (!available) {
    body = (
      <>
        <PageHeading title="Not available" />
        <p>Setup is closed. An owner account exists, or the SETUP_TOKEN secret is not set.</p>
        <a class="button primary" href="/login">
          Sign in
        </a>
      </>
    );
  } else {
    body = (
      <>
        <PageHeading title="Make the owner account" />
        <ErrorSummary problems={problems} />
        <p class="muted">Type the setup token, your email address, and add a passkey.</p>
        <form class="stack" onSubmit={submit} noValidate>
          <Field
            id="token"
            label="Setup token"
            hint="The SETUP_TOKEN secret that you set."
            error={errors.token}
          >
            {(aria) => (
              <input
                {...aria}
                {...codeInputProps}
                class="input"
                name="token"
                type="password"
                autocomplete="off"
              />
            )}
          </Field>
          <Field id="email" label="Email" error={errors.email}>
            {(aria) => (
              <input
                {...aria}
                {...codeInputProps}
                class="input"
                name="email"
                type="email"
                autocomplete="email"
              />
            )}
          </Field>
          <Field id="name" label="Passkey name (optional)" hint="For example: MacBook, iPhone.">
            {(aria) => (
              <input
                {...aria}
                class="input"
                name="name"
                type="text"
                maxLength={60}
                autocomplete="off"
              />
            )}
          </Field>
          <button type="submit" class="button primary" disabled={busy}>
            Add a passkey and make the account
          </button>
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
