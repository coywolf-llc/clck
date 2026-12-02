import { useEffect, useState } from "preact/hooks";
import {
  appNameProblem,
  MAX_REDIRECT_URIS,
  MEMBERS_TEXT,
  REDIRECT_URI_TEXT,
  redirectUriProblem,
} from "../../../../shared/oauth";
import { apiFetch } from "../../api/client";
import { CopyButton } from "../../components/copy";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../../components/forms";
import { SecretNote } from "../../components/secret";
import type { AppView } from "./AppRow";
import { appTitleId, useChange } from "./shared";

/**
 * "Register an app" (docs/plan-phase-6.md, "Apps", Q154, Q156): a name, the exact redirect
 * addresses, confidential (the default) or public, and "Members may approve it" (off). CLCK
 * makes the client ID, and the secret of a confidential app, which is shown one time here.
 */

/** The lines of a text area, without empty lines and spaces at the ends. */
export function uriLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** The problems of a list of redirect addresses, at the field `id`, or none. */
export function uriProblems(lines: string[], id: string): Problem[] {
  if (lines.length === 0) return [{ field: id, message: "Type at least one redirect address." }];
  if (lines.length > MAX_REDIRECT_URIS) {
    return [{ field: id, message: `Type at most ${MAX_REDIRECT_URIS} redirect addresses.` }];
  }
  for (const [i, line] of lines.entries()) {
    const problem = redirectUriProblem(line);
    if (problem) return [{ field: id, message: `Line ${i + 1}: ${REDIRECT_URI_TEXT[problem]}` }];
  }
  if (new Set(lines).size !== lines.length) {
    return [{ field: id, message: "Each redirect address can be in the list one time." }];
  }
  return [];
}

/** The problem of an app's name, at the field `id`, or none. */
export function nameProblems(name: string, id: string): Problem[] {
  const problem = appNameProblem(name);
  if (problem === null) return [];
  return [
    {
      field: id,
      message:
        problem === "hidden"
          ? "The name cannot have hidden characters (control, direction, or zero-width characters)."
          : "Type a name of 1 to 100 characters.",
    },
  ];
}

/** The ID of the field that an error of the server names (`name`, `redirect_uris.2`). */
export function fieldOf(field: string | null, ids: { name: string; uris: string }): string | null {
  if (field === "name") return ids.name;
  if (field?.startsWith("redirect_uris")) return ids.uris;
  return null;
}

export const REDIRECT_HINT =
  "One address on each line, at most 10, exactly as the app sends it. An https address, or http://localhost, http://127.0.0.1, or http://[::1] for an app on the user's computer (its port is not compared). For claude.ai: https://claude.ai/api/mcp/auth_callback";

export function RegisterApp(props: { full: boolean; onMade: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [uris, setUris] = useState("");
  const [confidential, setConfidential] = useState(true);
  const [members, setMembers] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [made, setMade] = useState<{ app: AppView; secret: string | null } | null>(null);
  const change = useChange();
  const ids = { name: "app-name", uris: "app-redirects" };
  const errorAt = (id: string) => problems.find((p) => p.field === id)?.message;

  const submit = async (e: Event) => {
    e.preventDefault();
    const lines = uriLines(uris);
    const found = [...nameProblems(name.trim(), ids.name), ...uriProblems(lines, ids.uris)];
    setProblems(found);
    if (found.length > 0) return;
    let answer: { app: AppView; secret: string | null } | null = null;
    const ok = await change.run(
      async () => {
        answer = await apiFetch<{ app: AppView; secret: string | null }>("/oauth/apps", {
          body: { name: name.trim(), redirect_uris: lines, confidential, members },
        });
      },
      (error) => {
        const field = fieldOf(error.field, ids);
        if (field === null) return false;
        setProblems([{ field, message: error.message }]);
        return true;
      },
    );
    if (ok && answer) {
      setName("");
      setUris("");
      setConfidential(true);
      setMembers(false);
      // The list first, so the row of the new app is on the page when the focus moves.
      await props.onMade();
      setMade(answer);
    }
  };

  // After "Register the app", the focus leaves the form that was just emptied: to the note of
  // the new secret (which must be copied now), or with no secret to the heading of the new
  // app's row. The secret note takes the focus itself (`focusOnShow`).
  useEffect(() => {
    if (made && !made.secret) document.getElementById(appTitleId(made.app.id))?.focus();
  }, [made]);

  return (
    <form class="stack" noValidate aria-labelledby="register-title" onSubmit={submit}>
      <h3 id="register-title">Register an app</h3>
      <p class="muted small">
        For an app whose own settings take a client ID, for example claude.ai with "Use your own
        OAuth client", or an app that uses the REST API.
      </p>
      <ErrorSummary problems={problems} />
      {change.notes}
      {made ? (
        <div class="stack-sm">
          <div class="cluster-sm">
            <span>
              Client ID of {made.app.name}: <code class="break">{made.app.clientId}</code>
            </span>
            <CopyButton text={made.app.clientId} label="Copy client ID" small />
          </div>
          {made.secret ? (
            <SecretNote
              id="new-app-secret"
              label={`Client secret of ${made.app.name}`}
              value={made.secret}
              announce="The client secret is shown below. Copy it now."
              copyLabel="Copy secret"
              focusOnShow
              onDone={() => setMade(null)}
            >
              <p>
                <strong>
                  Copy the secret now, and paste it into the app. You cannot see it again.
                </strong>
              </p>
            </SecretNote>
          ) : (
            <div>
              <button type="button" class="button" onClick={() => setMade(null)}>
                Done
              </button>
            </div>
          )}
        </div>
      ) : null}
      <Field
        id={ids.name}
        label="Name"
        hint="Shown on the approval screen."
        error={errorAt(ids.name)}
      >
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            maxLength={100}
            autocomplete="off"
            dir="auto"
            value={name}
            onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
          />
        )}
      </Field>
      <Field
        id={ids.uris}
        label="Redirect addresses"
        hint={REDIRECT_HINT}
        error={errorAt(ids.uris)}
      >
        {(aria) => (
          <textarea
            {...aria}
            {...codeInputProps}
            class="textarea"
            rows={3}
            value={uris}
            onInput={(e) => setUris((e.currentTarget as HTMLTextAreaElement).value)}
          />
        )}
      </Field>
      <fieldset>
        <legend>Kind</legend>
        <div class="stack-sm">
          <label class="choice">
            <input
              type="radio"
              name="app-kind"
              checked={confidential}
              onChange={() => setConfidential(true)}
            />
            Confidential: the app keeps a secret on its own server (recommended)
          </label>
          <label class="choice">
            <input
              type="radio"
              name="app-kind"
              checked={!confidential}
              onChange={() => setConfidential(false)}
            />
            Public: no secret. Anyone can start a request in its name.
          </label>
        </div>
      </fieldset>
      <div class="field">
        <label class="choice" for="app-members">
          <input
            id="app-members"
            type="checkbox"
            checked={members}
            aria-describedby="app-members-text"
            onChange={(e) => setMembers((e.currentTarget as HTMLInputElement).checked)}
          />
          Members may approve it
        </label>
        <p id="app-members-text" class="hint">
          {MEMBERS_TEXT}
        </p>
      </div>
      <div>
        <button
          type="submit"
          class="button primary"
          aria-disabled={change.busy || props.full ? "true" : undefined}
          disabled={props.full}
        >
          Register the app
        </button>
      </div>
      {props.full ? (
        <p class="hint">This install has the most apps that it can have. Remove one first.</p>
      ) : null}
    </form>
  );
}
