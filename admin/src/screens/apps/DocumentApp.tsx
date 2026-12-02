import { useId, useState } from "preact/hooks";
import { normalizeHost } from "../../../../shared/public-host";
import { apiFetch, apiSteps } from "../../api/client";
import { codeInputProps, Field } from "../../components/forms";
import type { AppView } from "./AppRow";
import { useChange, useProgress } from "./shared";

/**
 * "Allow an app by its address" and "Read again" (docs/plan-phase-6.md, "Apps", Q154, Q155):
 * the owner types the address of an app's Client ID Metadata Document, from the app's own docs.
 * The server reads it one time and stores nothing. The screen shows its name, the host of the
 * document, and the host of each redirect address. To allow it, the owner types the host of
 * the document; the server checks it again, and stores the document only when it is still the
 * one that the owner saw.
 */

/** What `POST /oauth/apps/document/read` gives. */
export interface DocumentRead {
  clientId: string;
  host: string;
  name: string;
  redirectHosts: string[];
  hash: string;
  appId: number | null;
}

/** The typed host of a document, compared as the server does. An empty text never passes. */
export function hostMatches(typed: string, host: string): boolean {
  const value = normalizeHost(typed);
  return value !== "" && value === host;
}

/** The typed host and the button that is off until it matches. */
export function ConfirmHost(props: {
  host: string;
  label: string;
  busy: boolean;
  onConfirm: (typed: string) => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const matches = hostMatches(typed, props.host);
  return (
    <div class="stack-sm">
      <Field
        id={id}
        label={`To confirm, type ${props.host}`}
        hint="The host of the document, as the app's own docs name it."
        error={error}
      >
        {(aria) => (
          <input
            {...aria}
            {...codeInputProps}
            class="input"
            type="text"
            autocomplete="off"
            value={typed}
            onInput={(e) => {
              setTyped((e.currentTarget as HTMLInputElement).value);
              setError(null);
            }}
          />
        )}
      </Field>
      <div>
        <button
          type="button"
          class="button primary"
          aria-disabled={!matches || props.busy ? "true" : undefined}
          onClick={() => {
            if (props.busy) return;
            if (!matches) {
              setError(`Type ${props.host} exactly.`);
              return;
            }
            props.onConfirm(typed.trim());
          }}
        >
          {props.label}
        </button>
      </div>
    </div>
  );
}

/**
 * The kind of every app that is allowed by its address. CLCK serves it as a public app (`none`
 * with PKCE), also when its document names a key (ChatGPT's names `private_key_jwt`): the token
 * endpoint takes no secret and no key from it, and refuses one.
 */
export const DOCUMENT_KIND_TEXT =
  "Public: CLCK takes no secret and no key from this app. Anyone can start a request in its name.";

/** The hosts of a document, as a list. */
function Hosts(props: { hosts: string[] }) {
  return (
    <ul class="plain-list">
      {props.hosts.map((h) => (
        <li key={h}>
          <bdi>{h}</bdi>
        </li>
      ))}
    </ul>
  );
}

export function DocumentApp(props: { full: boolean; onMade: (name: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [read, setRead] = useState<DocumentRead | null>(null);
  const change = useChange();

  const readIt = async (e: Event) => {
    e.preventDefault();
    setRead(null);
    if (!url.trim()) {
      setError("Type the address of the app's document.");
      return;
    }
    setError(null);
    await change.run(
      async () => {
        setRead(
          await apiFetch<DocumentRead>("/oauth/apps/document/read", { body: { url: url.trim() } }),
        );
      },
      (err) => {
        if (err.field !== "url") return false;
        setError(err.message);
        return true;
      },
    );
  };

  const allow = async (confirm: string) => {
    const doc = read;
    if (!doc) return;
    const ok = await change.run(async () => {
      await apiFetch("/oauth/apps/document", {
        body: { url: doc.clientId, hash: doc.hash, confirm },
      });
    });
    if (ok) {
      setRead(null);
      setUrl("");
      await props.onMade(doc.name);
    }
  };

  return (
    <div class="stack">
      <form class="stack" noValidate aria-labelledby="document-title" onSubmit={readIt}>
        <h3 id="document-title">Allow an app by its address</h3>
        <p class="muted small">
          For an app that names the address of its document in its own docs, for example an AI tool
          that you add with only the address of this install. Never allow an address that a request
          or a message sent you.
        </p>
        {change.notes}
        <Field
          id="document-url"
          label="Address of the app's document"
          hint="An https address, for example https://app.example/oauth/client.json."
          error={error}
        >
          {(aria) => (
            <input
              {...aria}
              {...codeInputProps}
              class="input"
              type="url"
              inputmode="url"
              autocomplete="off"
              value={url}
              onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)}
            />
          )}
        </Field>
        <div>
          <button
            type="submit"
            class="button"
            aria-disabled={change.busy || props.full ? "true" : undefined}
            disabled={props.full}
          >
            Read the document
          </button>
        </div>
      </form>
      {read ? (
        <section class="note stack-sm" aria-labelledby="document-read-title">
          <h4 id="document-read-title">The document says</h4>
          <dl class="facts">
            <dt>Name</dt>
            <dd>
              <bdi>{read.name}</bdi>
            </dd>
            <dt>Host of the document</dt>
            <dd>
              <bdi>{read.host}</bdi>
            </dd>
            <dt>Hosts that codes go to</dt>
            <dd>
              <Hosts hosts={read.redirectHosts} />
            </dd>
            <dt>Kind</dt>
            <dd>{DOCUMENT_KIND_TEXT}</dd>
          </dl>
          {read.appId !== null ? (
            <p>This app is allowed already. Use "Read again" in its row to change its copy.</p>
          ) : (
            <ConfirmHost
              key={read.hash}
              host={read.host}
              label="Allow the app"
              busy={change.busy}
              onConfirm={(typed) => void allow(typed)}
            />
          )}
        </section>
      ) : null}
    </div>
  );
}

/**
 * "Read again" of a document app: the old and the new hosts, and the typed host. A removed
 * redirect address ends the approvals that were made with it, in steps; the app is off during
 * the steps and ends as it was.
 */
export function ReadAgain(props: {
  app: AppView;
  onDone: () => Promise<void>;
  /** A request of the save failed: the row reads the app again (it can be off now). */
  onFailed: () => Promise<void>;
  onCancel: () => void;
}) {
  const [read, setRead] = useState<DocumentRead | null>(null);
  // Whether the app is off when the save is done: as it was when this panel opened (F1).
  const [endDisabled] = useState(props.app.disabled);
  const change = useChange();
  const progress = useProgress();
  const titleId = useId();

  const readIt = () =>
    change.run(async () => {
      setRead(
        await apiFetch<DocumentRead>("/oauth/apps/document/read", {
          body: { url: props.app.clientId },
        }),
      );
    });

  const save = async (confirm: string) => {
    const doc = read;
    if (!doc) return;
    const ok = await change.run(async () => {
      await apiSteps(
        "/oauth/apps/document",
        {
          body: {
            url: doc.clientId,
            hash: doc.hash,
            confirm,
            id: props.app.id,
            disabled: endDisabled,
          },
        },
        progress.onStep,
      );
    });
    progress.clear();
    if (ok) await props.onDone();
    else await props.onFailed();
  };

  const removed = props.app.redirectHosts.filter((h) => !read?.redirectHosts.includes(h));
  const added = read?.redirectHosts.filter((h) => !props.app.redirectHosts.includes(h)) ?? [];

  return (
    <section class="stack-sm app-panel" aria-labelledby={titleId}>
      <h4 id={titleId}>Read the document of {props.app.name} again</h4>
      <p class="small">
        CLCK keeps the copy that you allowed and never reads the document by itself. Read it again
        when the app changed its redirect addresses.
      </p>
      {change.notes}
      {progress.region}
      {read === null ? (
        <div class="cluster">
          <button type="button" class="button" onClick={() => void readIt()}>
            Read the document now
          </button>
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      ) : (
        <>
          <dl class="facts">
            <dt>Name now</dt>
            <dd>
              <bdi>{read.name}</bdi>
            </dd>
            <dt>Hosts in your copy</dt>
            <dd>
              <Hosts hosts={props.app.redirectHosts} />
            </dd>
            <dt>Hosts in the document now</dt>
            <dd>
              <Hosts hosts={read.redirectHosts} />
            </dd>
            <dt>Kind</dt>
            <dd>{DOCUMENT_KIND_TEXT}</dd>
          </dl>
          {added.length > 0 ? (
            <p class="small">
              <strong>New: </strong>
              {added.join(", ")}. Codes can go there after you save.
            </p>
          ) : null}
          {removed.length > 0 ? (
            <p class="small">
              <strong>Gone: </strong>
              {removed.join(", ")}. Approvals made with these addresses end.
            </p>
          ) : null}
          <ConfirmHost
            host={read.host}
            label="Save the new copy"
            busy={change.busy}
            onConfirm={(typed) => void save(typed)}
          />
          <div>
            <button type="button" class="button" onClick={props.onCancel}>
              Cancel
            </button>
          </div>
        </>
      )}
    </section>
  );
}
