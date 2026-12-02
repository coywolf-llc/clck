import { useEffect, useRef, useState } from "preact/hooks";
import { MEMBERS_TEXT } from "../../../../shared/oauth";
import { apiFetch, apiSteps } from "../../api/client";
import { CopyButton } from "../../components/copy";
import { ConfirmDialog, TypedConfirmDialog } from "../../components/dialog";
import { ErrorSummary, Field, type Problem } from "../../components/forms";
import { SecretNote } from "../../components/secret";
import { useApp } from "../../state";
import { ReadAgain } from "./DocumentApp";
import { fieldOf, nameProblems, REDIRECT_HINT, uriLines, uriProblems } from "./RegisterApp";
import { AS_SWITCH, appTitleId, day, UNFINISHED_TEXT, useChange, useProgress } from "./shared";

/**
 * One app of the registry (docs/plan-phase-6.md, "Admin: the Apps screen"): its name, kind,
 * client ID with a copy button, the host of each redirect address, "Members may approve it"
 * with its text, its approvals, and when it was last used. The owner's actions: Edit (a
 * registered app), Make a new secret (a confidential one), Read again (a document app),
 * Disable or Enable, and Remove with the typed name. Never a secret but the one that was just
 * made.
 */

/** An app as `GET /oauth/apps` gives it. */
export interface AppView {
  id: number;
  clientId: string;
  kind: "registered" | "document";
  name: string;
  redirectUris: string[];
  redirectHosts: string[];
  confidential: boolean;
  members: boolean;
  disabled: boolean;
  documentReadAt: number | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  grants: number;
}

type Panel = "none" | "edit" | "read";

function EditApp(props: {
  app: AppView;
  onDone: () => Promise<void>;
  /** A request of the change failed: the row reads the app again (it can be off now). */
  onFailed: () => Promise<void>;
  onCancel: () => void;
}) {
  const { app } = props;
  // Whether the app is off when the change is done: as it was when this form opened. A step
  // that failed leaves the app off, and a second try of this form must not keep it off.
  const [endDisabled] = useState(app.disabled);
  const [name, setName] = useState(app.name);
  const [uris, setUris] = useState(app.redirectUris.join("\n"));
  const [problems, setProblems] = useState<Problem[]>([]);
  const change = useChange();
  const progress = useProgress();
  const base = `app-${app.id}`;
  const ids = { name: `${base}-name`, uris: `${base}-redirects` };
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const errorAt = (id: string) => problems.find((p) => p.field === id)?.message;

  const submit = async (e: Event) => {
    e.preventDefault();
    const lines = uriLines(uris);
    const found = [...nameProblems(name.trim(), ids.name), ...uriProblems(lines, ids.uris)];
    setProblems(found);
    if (found.length > 0) return;
    const body: Record<string, unknown> = {};
    if (name.trim() !== app.name) body.name = name.trim();
    if (lines.join("\n") !== app.redirectUris.join("\n")) {
      body.redirect_uris = lines;
      // The state of the app when the change is done: as it was when the form opened.
      body.disabled = endDisabled;
    }
    if (Object.keys(body).length === 0) {
      props.onCancel();
      return;
    }
    const ok = await change.run(
      async () => {
        await apiSteps(`/oauth/apps/${app.id}`, { method: "PATCH", body }, progress.onStep);
      },
      (error) => {
        const field = fieldOf(error.field, ids);
        if (field === null) return false;
        setProblems([{ field, message: error.message }]);
        return true;
      },
    );
    progress.clear();
    if (ok) await props.onDone();
    // The server may have turned the app off for the steps: show the row as it is now.
    else await props.onFailed();
  };

  return (
    <form class="stack-sm app-panel" noValidate aria-labelledby={`${base}-edit`} onSubmit={submit}>
      <h4 id={`${base}-edit`} ref={heading} tabIndex={-1}>
        Edit {app.name}
      </h4>
      <ErrorSummary problems={problems} />
      {change.notes}
      {progress.region}
      <Field id={ids.name} label="Name" error={errorAt(ids.name)}>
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
        hint={`${REDIRECT_HINT} A removed address ends the approvals that were made with it.`}
        error={errorAt(ids.uris)}
      >
        {(aria) => (
          <textarea
            {...aria}
            class="textarea"
            rows={3}
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            value={uris}
            onInput={(e) => setUris((e.currentTarget as HTMLTextAreaElement).value)}
          />
        )}
      </Field>
      <div class="cluster">
        <button
          type="submit"
          class="button primary"
          aria-disabled={change.busy ? "true" : undefined}
        >
          Save the app
        </button>
        <button type="button" class="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function AppRow(props: { app: AppView; onChanged: () => Promise<void> }) {
  const { app } = props;
  const { toast } = useApp();
  const [panel, setPanel] = useState<Panel>("none");
  const [secret, setSecret] = useState<string | null>(null);
  const [ask, setAsk] = useState<"secret" | "members" | "disable" | "enable" | null>(null);
  const [removing, setRemoving] = useState(false);
  const change = useChange();
  const progress = useProgress();
  const titleId = appTitleId(app.id);
  const membersId = `app-${app.id}-members`;
  // A change of the redirect addresses stopped part way (F1). The server turned the app off
  // for its steps, so the row says why it is off and what to do.
  const [unfinished, setUnfinished] = useState(false);
  const stepFailed = async () => {
    setUnfinished(true);
    await props.onChanged();
  };

  const patch = async (body: Record<string, unknown>, done: string) => {
    const ok = await change.run(async () => {
      await apiFetch(`/oauth/apps/${app.id}`, { method: "PATCH", body });
    });
    if (ok) {
      toast(done);
      await props.onChanged();
    }
  };

  const newSecret = async () => {
    let made: string | null = null;
    const ok = await change.run(async () => {
      made = (await apiFetch<{ secret: string }>(`/oauth/apps/${app.id}/secret`, { body: {} }))
        .secret;
    });
    if (ok) setSecret(made);
  };

  const remove = async (typed: string) => {
    const ok = await change.run(async () => {
      await apiSteps(
        `/oauth/apps/${app.id}`,
        { method: "DELETE", body: { confirm: typed } },
        progress.onStep,
      );
    });
    progress.clear();
    if (ok) {
      toast(`Removed ${app.name}.`);
      await props.onChanged();
    }
  };

  const confirmText: Record<
    NonNullable<typeof ask>,
    { title: string; label: string; text: string }
  > = {
    secret: {
      title: `Make a new secret for ${app.name}?`,
      label: "Make a new secret",
      text: "The old secret stops at once. Paste the new one into the app, or the app cannot sign in.",
    },
    members: {
      title: `Let members approve ${app.name}?`,
      label: "Let members approve it",
      text: MEMBERS_TEXT,
    },
    disable: {
      title: `Disable ${app.name}?`,
      label: "Disable",
      text: "Every approval of this app stops at once, and nobody can approve it. The approvals stay, and work again when you enable it.",
    },
    enable: {
      title: `Enable ${app.name}?`,
      label: "Enable",
      text: "Its approvals work again, and users can approve it again.",
    },
  };

  return (
    <li class="app-row stack-sm">
      <article class="stack-sm" aria-labelledby={titleId}>
        <h3 id={titleId} class="cluster-sm" tabIndex={-1}>
          <bdi>{app.name}</bdi>
          <span class="badge">
            {app.kind === "registered" ? "Registered" : "Allowed by its address"}
          </span>
          <span class="badge">{app.confidential ? "Confidential" : "Public"}</span>
          {app.disabled ? <span class="badge warn">Disabled</span> : null}
        </h3>
        <dl class="facts">
          <dt>{app.kind === "registered" ? "Client ID" : "Address (client ID)"}</dt>
          <dd class="cluster-sm">
            <code class="break">{app.clientId}</code>
            <CopyButton text={app.clientId} label={`Copy the client ID of ${app.name}`} small />
          </dd>
          <dt>Codes go to</dt>
          <dd>
            <ul class="plain-list">
              {app.redirectHosts.map((h) => (
                <li key={h}>
                  <bdi>{h}</bdi>
                </li>
              ))}
            </ul>
          </dd>
          <dt>Approvals</dt>
          <dd>{app.grants}</dd>
          <dt>Last used</dt>
          <dd>{app.lastUsedAt ? day(app.lastUsedAt) : "Not used"}</dd>
          {app.kind === "document" && app.documentReadAt ? (
            <>
              <dt>Document read</dt>
              <dd>{day(app.documentReadAt)}</dd>
            </>
          ) : null}
        </dl>
        <div class="field">
          <label class="choice" for={membersId}>
            <input
              {...AS_SWITCH}
              id={membersId}
              type="checkbox"
              checked={app.members}
              aria-describedby={`${membersId}-text`}
              onClick={(e) => {
                // The state changes only when the server says so. On asks first.
                e.preventDefault();
                if (change.busy) return;
                if (app.members)
                  void patch({ members: false }, `Only you can approve ${app.name} now.`);
                else setAsk("members");
              }}
            />
            {/* The name of the app is in the label: each row has this switch. */}
            <span>
              Members may approve <bdi>{app.name}</bdi>
            </span>
          </label>
          <p id={`${membersId}-text`} class="hint">
            {MEMBERS_TEXT}
          </p>
        </div>
        {change.notes}
        {progress.region}
        {unfinished && app.disabled ? (
          <p class="note warn" role="status">
            {UNFINISHED_TEXT}
          </p>
        ) : null}
        {secret ? (
          <SecretNote
            id={`app-${app.id}-secret`}
            label={`New client secret of ${app.name}`}
            value={secret}
            announce="The new client secret is shown below. Copy it now."
            copyLabel="Copy secret"
            onDone={() => setSecret(null)}
          >
            <p>
              <strong>
                Copy the secret now, and paste it into the app. You cannot see it again.
              </strong>
            </p>
          </SecretNote>
        ) : null}
        <div class="cluster-sm">
          {app.kind === "registered" ? (
            <button
              type="button"
              class="button small"
              aria-expanded={panel === "edit" ? "true" : "false"}
              onClick={() => setPanel(panel === "edit" ? "none" : "edit")}
            >
              Edit<span class="visually-hidden"> {app.name}</span>
            </button>
          ) : (
            <button
              type="button"
              class="button small"
              aria-expanded={panel === "read" ? "true" : "false"}
              onClick={() => setPanel(panel === "read" ? "none" : "read")}
            >
              Read again<span class="visually-hidden"> the document of {app.name}</span>
            </button>
          )}
          {app.kind === "registered" && app.confidential ? (
            <button type="button" class="button small" onClick={() => setAsk("secret")}>
              Make a new secret<span class="visually-hidden"> for {app.name}</span>
            </button>
          ) : null}
          <button
            type="button"
            class="button small"
            onClick={() => setAsk(app.disabled ? "enable" : "disable")}
          >
            {app.disabled ? "Enable" : "Disable"}
            <span class="visually-hidden"> {app.name}</span>
          </button>
          <button type="button" class="button small danger" onClick={() => setRemoving(true)}>
            Remove<span class="visually-hidden"> {app.name}</span>
          </button>
        </div>
        {panel === "edit" ? (
          <EditApp
            app={app}
            onCancel={() => setPanel("none")}
            onFailed={stepFailed}
            onDone={async () => {
              setPanel("none");
              setUnfinished(false);
              toast(`Saved ${app.name}.`);
              await props.onChanged();
            }}
          />
        ) : null}
        {panel === "read" ? (
          <ReadAgain
            app={app}
            onCancel={() => setPanel("none")}
            onFailed={stepFailed}
            onDone={async () => {
              setPanel("none");
              setUnfinished(false);
              toast(`Saved the new copy of ${app.name}.`);
              await props.onChanged();
            }}
          />
        ) : null}
      </article>
      <ConfirmDialog
        open={ask !== null}
        title={ask ? confirmText[ask].title : ""}
        confirmLabel={ask ? confirmText[ask].label : ""}
        danger={ask === "disable" || ask === "secret"}
        onClose={() => setAsk(null)}
        onConfirm={() => {
          const what = ask;
          setAsk(null);
          if (what === "secret") void newSecret();
          else if (what === "members") {
            void patch({ members: true }, `Members may approve ${app.name} now.`);
          } else if (what === "disable") void patch({ disabled: true }, `Disabled ${app.name}.`);
          else if (what === "enable") void patch({ disabled: false }, `Enabled ${app.name}.`);
        }}
      >
        <p>{ask ? confirmText[ask].text : ""}</p>
      </ConfirmDialog>
      <TypedConfirmDialog
        open={removing}
        title={`Remove ${app.name}?`}
        expected={app.name}
        confirmLabel="Remove app"
        onClose={() => setRemoving(false)}
        onConfirm={(typed) => {
          setRemoving(false);
          void remove(typed);
        }}
      >
        <p>
          Every approval of this app ends ({app.grants}), and its tokens stop at once. The app
          cannot be approved again until you register it or allow it again. This cannot be undone.
        </p>
      </TypedConfirmDialog>
    </li>
  );
}
