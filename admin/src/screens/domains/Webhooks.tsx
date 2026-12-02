import { useEffect, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import {
  WEBHOOK_EVENT_TEXT,
  WEBHOOK_EVENTS,
  WEBHOOK_NAME_MAX,
  WEBHOOKS_MAX,
  type WebhookEvent,
} from "../../../../shared/webhook-events";
import { checkWebhookUrl, sameZoneHost } from "../../../../shared/webhook-url";
import { ApiError, apiFetch, errorMessage } from "../../api/client";
import { ConfirmDialog, FormDialog, TypedConfirmDialog } from "../../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../../components/forms";
import { SecretNote } from "../../components/secret";
import { TableWrap } from "../../components/table";
import { focusSoon } from "../../focus";
import { dateTime } from "../../reports";
import { type DomainInfo, useApp } from "../../state";

/**
 * The webhooks of a domain, a card in its settings (docs/plan-phase-3.md, Task 11, Q86, Q88,
 * Q95). Owner only. No mockup: a card in the style of Domains.dc.html.
 *
 * - The list shows the host of each URL, never the full URL. "Show the URL" reads it with a
 *   fresh session and shows it until another webhook is chosen.
 * - The secret is in the answer of "Add a webhook" and "New secret" only, and shows here one
 *   time, with a copy button. The list never has it.
 * - A change that the server refuses for an old session (`reauth_required`) shows the
 *   "sign in again" note of Phase 1.
 * - The URL field checks the rules of shared/webhook-url.ts when it loses focus. The server
 *   checks them again.
 * - Delete needs the host typed, checked on the server too.
 * - The deliveries list has status codes and fixed codes only, never a body.
 */

export interface WebhookItem {
  id: number;
  name: string;
  host: string;
  events: WebhookEvent[];
  active: boolean;
  disabled_reason: "owner" | "failures" | "gone" | null;
  failures: number;
  last_code: string | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeliveryItem {
  /** The `webhook-id` of the request. */
  id: string;
  event: string;
  created_at: string;
  attempts: number;
  status: "pending" | "delivered" | "failed";
  code: string | null;
  first_attempt_at: string | null;
  finished_at: string | null;
}

interface TestResult {
  status: number | null;
  code: string;
  delivered: boolean;
}

/** The fixed codes of a send (src/webhooks/deliver.ts) in words. */
const CODE_TEXT: Record<string, string> = {
  timeout: "No answer in 5 seconds",
  network: "Network error",
  redirect: "A redirect, not followed",
  blocked_url: "The URL rules refuse the URL",
  too_large: "The body is over 256 KB",
  secret_error: "The secret or the URL cannot be read",
  expired: "Expired 3 days after the first attempt",
  webhook_off: "Ended: the webhook was off",
  link_deleted: "Not sent: the link was deleted",
  not_sent: "Not sent",
};

/** An HTTP status or a fixed code, in words. Never a body: the server keeps none. */
export function codeText(code: string | null): string {
  if (code === null) return "No sends yet";
  if (/^\d{3}$/.test(code)) return `HTTP ${code}`;
  const text = CODE_TEXT[code];
  return text ? `${text} (${code})` : code;
}

/**
 * The warning for a URL whose host seems to be in the same Cloudflare zone as a domain of
 * this install, or null. Cloudflare does not run WAF rules on a request from a Worker to its
 * own zone.
 */
export function zoneWarning(url: string, installHosts: readonly string[]): string | null {
  const own = sameZoneHost(url, installHosts);
  if (!own) return null;
  return `This host seems to be in the same Cloudflare zone as ${own}. Cloudflare does not run the WAF custom rules and managed rules of a zone on requests from this app to that zone, so do not rely on them to protect this receiver. Check the signature of each request in the receiver.`;
}

const STATUS_TEXT: Record<DeliveryItem["status"], string> = {
  pending: "Waiting for a retry",
  delivered: "Delivered",
  failed: "Failed",
};

/** Why the app turned a webhook off, or null when it is on or the owner turned it off. */
export function offReason(h: Pick<WebhookItem, "active" | "disabled_reason">): string | null {
  if (h.active) return null;
  if (h.disabled_reason === "gone") return "the receiver answered 410 (Gone)";
  if (h.disabled_reason === "failures") {
    return "its sends failed for 3 days and at least 5 times in a row";
  }
  return null;
}

/** The most delete requests for one webhook in a row: 100,000 events. */
const DELETE_STEPS_MAX = 50;

/** The form values of a webhook. */
interface Draft {
  name: string;
  url: string;
  events: WebhookEvent[];
}

type FieldErrors = Partial<Record<"name" | "url" | "events", string>>;

/** The field of a server error code, for the message at the field. */
function fieldOf(error: ApiError): keyof FieldErrors | null {
  if (error.code.startsWith("url_")) return "url";
  if (error.code === "invalid_name") return "name";
  if (error.code === "invalid_events") return "events";
  return null;
}

/** The IDs of the fields of a form, from its prefix. */
const ids = (p: string) => ({
  name: `${p}-name`,
  url: `${p}-url`,
  events: `${p}-event-${WEBHOOK_EVENTS[0].replace(".", "-")}`,
});

const URL_HINT =
  "https:// only, on port 443, with a domain name. Not an IP address, a local name such as localhost, or a domain of this CLCK install. The URL is stored encrypted, because it can hold a token.";

/**
 * The fields of a webhook: name, URL, and events. `urlOptional` is for a change: an empty URL
 * keeps the one that is stored.
 */
function WebhookFields(props: {
  prefix: string;
  draft: Draft;
  errors: FieldErrors;
  installHosts: readonly string[];
  urlOptional?: boolean;
  /** Gets an update of the draft, so that two quick changes never undo each other. */
  onChange: (update: (draft: Draft) => Draft) => void;
  onErrors: (update: (errors: FieldErrors) => FieldErrors) => void;
}) {
  const { draft, errors } = props;
  const f = ids(props.prefix);
  const set = (patch: Partial<Draft>, clear: keyof FieldErrors) => {
    props.onChange((d) => ({ ...d, ...patch }));
    if (errors[clear]) props.onErrors((e) => ({ ...e, [clear]: undefined }));
  };
  const eventsHint = `${props.prefix}-events-hint`;
  const eventsError = errors.events ? `${props.prefix}-events-error` : null;
  return (
    <>
      <Field
        id={f.name}
        label="Name"
        hint="For you only, for example Zapier or n8n."
        error={errors.name}
      >
        {(aria) => (
          <input
            {...aria}
            class="input"
            type="text"
            maxLength={WEBHOOK_NAME_MAX}
            autocomplete="off"
            value={draft.name}
            onInput={(e) => set({ name: (e.currentTarget as HTMLInputElement).value }, "name")}
          />
        )}
      </Field>
      <Field
        id={f.url}
        label={props.urlOptional ? "New URL (optional)" : "URL"}
        hint={props.urlOptional ? `Leave it empty to keep the URL. ${URL_HINT}` : URL_HINT}
        note={errors.url ? null : zoneWarning(draft.url, props.installHosts)}
        error={errors.url}
      >
        {(aria) => (
          <input
            {...aria}
            {...codeInputProps}
            class="input"
            type="url"
            autocomplete="off"
            placeholder="https://hooks.example.com/clck"
            value={draft.url}
            onInput={(e) => set({ url: (e.currentTarget as HTMLInputElement).value }, "url")}
            onBlur={() => {
              // An empty field is checked when the form is sent, not when the focus passes.
              if (draft.url.trim() === "") return;
              const check = checkWebhookUrl(draft.url, props.installHosts);
              props.onErrors((e) => ({ ...e, url: check.ok ? undefined : check.message }));
            }}
          />
        )}
      </Field>
      <fieldset
        class="stack-sm"
        aria-describedby={[eventsHint, eventsError].filter(Boolean).join(" ")}
      >
        <legend>Events</legend>
        <div id={eventsHint} class="hint">
          The webhook gets a request for each of these events on this domain.
        </div>
        {errors.events ? (
          <p id={eventsError ?? undefined} class="error-text">
            <span class="visually-hidden">Error: </span>
            {errors.events}
          </p>
        ) : null}
        <div class="choice-grid">
          {WEBHOOK_EVENTS.map((event) => {
            const id = `${props.prefix}-event-${event.replace(".", "-")}`;
            return (
              <label class="choice-card" key={event} for={id}>
                <input
                  id={id}
                  type="checkbox"
                  checked={draft.events.includes(event)}
                  aria-invalid={errors.events ? "true" : "false"}
                  onChange={(e) => {
                    const on = (e.currentTarget as HTMLInputElement).checked;
                    props.onChange((d) => ({
                      ...d,
                      events: WEBHOOK_EVENTS.filter((x) =>
                        x === event ? on : d.events.includes(x),
                      ),
                    }));
                    if (errors.events) props.onErrors((x) => ({ ...x, events: undefined }));
                  }}
                />
                <span class="choice-card-text">
                  <code class="choice-card-name">{event}</code>
                  <span class="small muted">{WEBHOOK_EVENT_TEXT[event]}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
    </>
  );
}

/** Checks a draft in the browser, as the server does. Returns the errors by field. */
function checkDraft(draft: Draft, hosts: readonly string[], urlOptional = false): FieldErrors {
  const errors: FieldErrors = {};
  if (draft.name.trim() === "") errors.name = "Type a name for the webhook.";
  if (!(urlOptional && draft.url.trim() === "")) {
    const check = checkWebhookUrl(draft.url, hosts);
    if (!check.ok) errors.url = check.message;
  }
  if (draft.events.length === 0) errors.events = "Choose at least one event.";
  return errors;
}

function problemsOf(prefix: string, errors: FieldErrors): Problem[] {
  const f = ids(prefix);
  return (["name", "url", "events"] as const).flatMap((k) =>
    errors[k] ? [{ field: f[k], message: errors[k] as string }] : [],
  );
}

const emptyDraft = (): Draft => ({ name: "", url: "", events: ["links.created"] });

/** Webhooks of one domain. The owner only: the parent shows it to the owner. */
export function Webhooks(props: { domain: DomainInfo }) {
  const d = props.domain;
  const { me, toast } = useApp();
  const { route } = useLocation();
  const installHosts = [...new Set([me.primaryDomain, ...me.domains.map((x) => x.hostname)])];
  const [hooks, setHooks] = useState<WebhookItem[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);

  const base = `/domains/${d.id}/webhooks`;
  const load = async () => {
    const r = await apiFetch<{ webhooks: WebhookItem[] }>(base);
    setHooks(r.webhooks);
  };
  useEffect(() => {
    load().catch((e) => setMessage(errorMessage(e)));
  }, [d.id]);

  /**
   * Runs a change. A session older than 15 minutes gets the "sign in again" note. Any other
   * error shows at the top of the card, unless `quiet`: then the caller shows it (at a field).
   * Returns the error, or null when the change was made.
   */
  const run: Run = async (action, done, quiet = false) => {
    setMessage(null);
    try {
      await action();
    } catch (e) {
      const error = e instanceof ApiError ? e : new ApiError(0, "network", errorMessage(e));
      if (error.code === "reauth_required") setReauth(true);
      else if (!quiet) setMessage(error.message);
      return error;
    }
    setReauth(false);
    if (done) toast(done);
    await load().catch((e) => setMessage(errorMessage(e)));
    return null;
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/domains");
    }
  };

  const create = async (e: Event) => {
    e.preventDefault();
    if (busy) return;
    const found = checkDraft(draft, installHosts);
    setErrors(found);
    setProblems(problemsOf("webhook", found));
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    const name = draft.name.trim();
    const error = await run(
      async () => {
        const made = await apiFetch<{ webhook: WebhookItem; secret: string }>(base, {
          body: { name, url: draft.url.trim(), events: draft.events },
        });
        setSecret({ name: made.webhook.name, secret: made.secret });
        setDraft(emptyDraft());
        setSelectedId(made.webhook.id);
      },
      `Added the webhook ${name}.`,
      true,
    );
    setBusy(false);
    if (error && error.code !== "reauth_required") {
      const field = fieldOf(error);
      if (field) {
        const next = { [field]: error.message };
        setErrors(next);
        setProblems(problemsOf("webhook", next));
      } else {
        setProblems([{ field: null, message: error.message }]);
      }
    }
  };

  const selected = hooks?.find((h) => h.id === selectedId) ?? null;
  const offByApp = (hooks ?? []).filter((h) => offReason(h) !== null);
  const full = (hooks?.length ?? 0) >= WEBHOOKS_MAX;

  return (
    <div class="card stack">
      <h2 id={`webhooks-title-${d.id}`} tabIndex={-1}>
        Webhooks for {d.hostname}
      </h2>
      <p class="muted">
        A webhook sends a signed request to a URL of your choice when links change or pass a click
        threshold. Each domain can have {WEBHOOKS_MAX}. See "Webhooks" in docs/setup.md for the
        requests and how to check the signature.
      </p>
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
      {secret ? (
        <SecretNote
          id={`webhook-secret-${d.id}`}
          label={`Signing secret of ${secret.name}`}
          value={secret.secret}
          announce="The signing secret is shown below. Copy it now."
          copyLabel="Copy secret"
          onDone={() => setSecret(null)}
        >
          <p>
            <strong>Copy this secret now. You cannot see it again.</strong> Your receiver checks the
            signature of each request of {secret.name} with it.
          </p>
        </SecretNote>
      ) : null}
      {offByApp.map((h) => (
        <div class="note warn" role="status" key={`off-${h.id}`}>
          <p>
            <strong>
              The app turned off the webhook {h.name} ({h.host}):
            </strong>{" "}
            {offReason(h)}. Its open events ended. Fix the receiver, then turn the webhook on again.
          </p>
        </div>
      ))}

      {hooks === null ? (
        message ? null : (
          <p class="muted">Loading…</p>
        )
      ) : hooks.length === 0 ? (
        <p class="muted">No webhooks yet.</p>
      ) : (
        <TableWrap label={`Webhooks for ${d.hostname}`} id={`webhook-list-${d.id}`}>
          <table class="webhooks-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Host of the URL</th>
                <th scope="col">Events</th>
                <th scope="col">Last result</th>
                <th scope="col">State</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {hooks.map((h) => (
                <tr key={h.id}>
                  <td>{h.name}</td>
                  <td class="host">{h.host}</td>
                  <td>
                    <ul class="plain-list">
                      {h.events.map((event) => (
                        <li key={event}>
                          <code>{event}</code>
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td>
                    {codeText(h.last_code)}
                    {h.last_attempt_at ? (
                      <span class="small muted"> · {dateTime(h.last_attempt_at)}</span>
                    ) : null}
                  </td>
                  <td>
                    {h.active ? (
                      <span class="badge accent">On</span>
                    ) : (
                      <span class={offReason(h) ? "badge warn" : "badge"}>
                        {offReason(h) ? "Off, turned off by the app" : "Off"}
                      </span>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      class="button small"
                      aria-pressed={selectedId === h.id ? "true" : "false"}
                      onClick={() => setSelectedId(h.id)}
                    >
                      Manage<span class="visually-hidden"> {h.name}</span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}

      {selected ? (
        <WebhookPanel
          key={selected.id}
          base={base}
          hook={selected}
          installHosts={installHosts}
          run={run}
          onSecret={(s) => setSecret({ name: selected.name, secret: s })}
          reload={load}
          onRemoved={() => {
            setSelectedId(null);
            focusSoon(`webhook-list-${d.id}`, `webhooks-title-${d.id}`);
          }}
        />
      ) : null}

      {full ? (
        <p class="muted">
          This domain has {WEBHOOKS_MAX} webhooks, the most it can have. Delete one to add another.
        </p>
      ) : (
        <form class="stack" onSubmit={create} noValidate aria-labelledby={`add-webhook-${d.id}`}>
          <h3 id={`add-webhook-${d.id}`}>Add a webhook</h3>
          <ErrorSummary problems={problems} />
          <WebhookFields
            prefix="webhook"
            draft={draft}
            errors={errors}
            installHosts={installHosts}
            onChange={setDraft}
            onErrors={setErrors}
          />
          <p class="muted small">
            Adding a webhook needs a sign-in in the last 15 minutes. The secret shows one time after
            you add it.
          </p>
          <div>
            <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
              Add webhook
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

type Run = (
  action: () => Promise<void>,
  done?: string,
  quiet?: boolean,
) => Promise<ApiError | null>;

/** One webhook: its state, its actions, its full URL on request, and its last 20 events. */
function WebhookPanel(props: {
  base: string;
  hook: WebhookItem;
  installHosts: readonly string[];
  run: Run;
  onSecret: (secret: string) => void;
  onRemoved: () => void;
  /** Reads the list again, after a delete that stopped before its end. */
  reload: () => Promise<void>;
}) {
  const h = props.hook;
  const path = `${props.base}/${h.id}`;
  const [deliveries, setDeliveries] = useState<DeliveryItem[] | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [testText, setTestText] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [confirm, setConfirm] = useState<"secret" | "off" | "delete" | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Draft>({ name: h.name, url: "", events: h.events });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [changeError, setChangeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const titleId = `webhook-${h.id}-title`;
  const testHint = `webhook-${h.id}-test-hint`;

  const loadDeliveries = async () => {
    try {
      const r = await apiFetch<{ deliveries: DeliveryItem[] }>(`${path}/deliveries`);
      setDeliveries(r.deliveries);
      setDeliveryError(null);
    } catch (e) {
      setDeliveryError(errorMessage(e));
    }
  };
  useEffect(() => {
    void loadDeliveries();
  }, [h.id]);

  /** Runs one action at a time. */
  const act = async (action: () => Promise<void>, done?: string, quiet = false) => {
    if (busy) return null;
    setBusy(true);
    const error = await props.run(action, done, quiet);
    setBusy(false);
    return error;
  };

  const sendTest = async () => {
    if (!h.active || busy) return;
    setTestText("Sending the test event…");
    const error = await act(
      async () => {
        const r = await apiFetch<{ result: TestResult }>(`${path}/test`, { body: {} });
        const what = r.result.status === null ? codeText(r.result.code) : `HTTP ${r.result.status}`;
        setTestText(
          r.result.delivered
            ? `Test event delivered: ${what}.`
            : `Test event not delivered: ${what}.`,
        );
      },
      undefined,
      true,
    );
    if (error) {
      setTestText(
        error.code === "reauth_required" ? null : `Test event not sent: ${error.message}`,
      );
    }
    await loadDeliveries();
  };

  const showUrl = async () => {
    await act(async () => {
      const r = await apiFetch<{ webhook: WebhookItem & { url: string | null } }>(path);
      setUrl(r.webhook.url);
    });
  };

  const newSecret = async () => {
    setConfirm(null);
    await act(async () => {
      const r = await apiFetch<{ secret: string }>(`${path}/secret`, { body: {} });
      props.onSecret(r.secret);
    }, `Made a new secret for ${h.name}.`);
  };

  const setActive = async (active: boolean) => {
    setConfirm(null);
    await act(
      async () => {
        await apiFetch(path, { method: "PATCH", body: { active } });
      },
      active ? `Turned on ${h.name}.` : `Turned off ${h.name}.`,
    );
    await loadDeliveries();
  };

  const remove = async (typed: string) => {
    setConfirm(null);
    const error = await act(async () => {
      // A request deletes a limited number of events. While the server says that events are
      // left (202), the same request goes again.
      for (let step = 0; step < DELETE_STEPS_MAX; step++) {
        const answer = await apiFetch<{ removed?: boolean } | undefined>(path, {
          method: "DELETE",
          body: { confirm: typed },
        });
        if (answer?.removed !== false) return;
      }
      throw new ApiError(
        409,
        "events_left",
        "The webhook is off, and many of its events are deleted, but some are left. Delete it again to go on.",
      );
    }, `Deleted the webhook ${h.name}.`);
    if (!error) props.onRemoved();
    // A delete that stopped (for example at the write budget) has turned the webhook off.
    else await props.reload().catch(() => {});
  };

  const saveChange = async () => {
    const found = checkDraft(draft, props.installHosts, true);
    setErrors(found);
    setChangeError(null);
    if (Object.keys(found).length > 0) {
      const first = problemsOf(`webhook-${h.id}-change`, found)[0];
      if (first?.field) document.getElementById(first.field)?.focus();
      return;
    }
    const body: Record<string, unknown> = {};
    if (draft.name.trim() !== h.name) body.name = draft.name.trim();
    if (draft.url.trim() !== "") body.url = draft.url.trim();
    if (draft.events.join(" ") !== h.events.join(" ")) body.events = draft.events;
    if (Object.keys(body).length === 0) {
      setEditing(false);
      return;
    }
    const error = await act(
      async () => {
        await apiFetch(path, { method: "PATCH", body });
      },
      `Saved the webhook ${draft.name.trim()}.`,
      true,
    );
    if (!error) {
      setEditing(false);
      setUrl(undefined);
      return;
    }
    if (error.code === "reauth_required") {
      setEditing(false);
      return;
    }
    const field = fieldOf(error);
    if (field) setErrors({ [field]: error.message });
    else setChangeError(error.message);
  };

  return (
    <section
      class="stack webhook-panel"
      aria-labelledby={titleId}
      aria-busy={busy ? "true" : undefined}
    >
      <h3 id={titleId}>
        {h.name} <span class="muted small">{h.host}</span>
      </h3>
      <p>
        {h.active
          ? "On."
          : offReason(h)
            ? `Off: the app turned it off, because ${offReason(h)}.`
            : "Off."}{" "}
        Last result: {codeText(h.last_code)}
        {h.last_attempt_at ? ` (${dateTime(h.last_attempt_at)})` : ""}.
        {h.last_success_at ? ` Last delivered: ${dateTime(h.last_success_at)}.` : ""}
      </p>
      {h.last_code === "secret_error" ? (
        <p class="note warn">
          The secret or the URL cannot be read, for example after a change of{" "}
          <code>ENCRYPTION_KEY</code>. Make a new secret, and type the URL again with "Change".
        </p>
      ) : null}
      <div class="cluster">
        <button
          type="button"
          class="button"
          aria-disabled={!h.active || busy ? "true" : undefined}
          aria-describedby={h.active ? undefined : testHint}
          onClick={sendTest}
        >
          Send test event
        </button>
        <button type="button" class="button" onClick={showUrl}>
          Show the URL
        </button>
        <button
          type="button"
          class="button"
          onClick={() => {
            setDraft({ name: h.name, url: "", events: h.events });
            setErrors({});
            setChangeError(null);
            setEditing(true);
          }}
        >
          Change
        </button>
        <button type="button" class="button" onClick={() => setConfirm("secret")}>
          New secret
        </button>
        {h.active ? (
          <button type="button" class="button" onClick={() => setConfirm("off")}>
            Turn off
          </button>
        ) : (
          <button type="button" class="button" onClick={() => setActive(true)}>
            Turn on
          </button>
        )}
        <button type="button" class="button danger" onClick={() => setConfirm("delete")}>
          Delete
        </button>
      </div>
      {h.active ? null : (
        <p id={testHint} class="muted small">
          Turn the webhook on to send a test event.
        </p>
      )}
      <p role="status" class={testText ? undefined : "visually-hidden"}>
        {testText ?? ""}
      </p>
      {url !== undefined ? (
        <div class="stack-sm">
          {url === null ? (
            <p class="note warn">
              The URL cannot be read, for example after a change of <code>ENCRYPTION_KEY</code>.
              Type it again with "Change".
            </p>
          ) : (
            <p>
              URL: <code class="command">{url}</code>
            </p>
          )}
          <div>
            <button type="button" class="button small" onClick={() => setUrl(undefined)}>
              Hide the URL
            </button>
          </div>
        </div>
      ) : null}

      <h4>Last 20 events</h4>
      {deliveryError ? (
        <p class="error-text" role="alert">
          {deliveryError}
        </p>
      ) : deliveries === null ? (
        <p class="muted">Loading…</p>
      ) : deliveries.length === 0 ? (
        <p class="muted">No events yet.</p>
      ) : (
        <TableWrap label={`Last 20 events of ${h.name}`}>
          <table class="deliveries-table">
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">Made</th>
                <th scope="col" class="num">
                  Attempts
                </th>
                <th scope="col">Status</th>
                <th scope="col">Last result</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((x) => (
                <tr key={x.id}>
                  <td>
                    <code>{x.event}</code>
                  </td>
                  <td>{dateTime(x.created_at)}</td>
                  <td class="num">{x.attempts}</td>
                  <td>{STATUS_TEXT[x.status] ?? x.status}</td>
                  <td>{x.attempts === 0 ? "Not sent yet" : codeText(x.code)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
      <div>
        <button type="button" class="button small" onClick={() => void loadDeliveries()}>
          Reload the events
        </button>
      </div>

      <FormDialog
        open={editing}
        title={`Change ${h.name}`}
        submitLabel="Save webhook"
        busy={busy}
        onSubmit={saveChange}
        onClose={() => setEditing(false)}
      >
        {changeError ? (
          <p class="error-text" role="alert">
            {changeError}
          </p>
        ) : null}
        <WebhookFields
          prefix={`webhook-${h.id}-change`}
          draft={draft}
          errors={errors}
          installHosts={props.installHosts}
          urlOptional
          onChange={setDraft}
          onErrors={setErrors}
        />
        <p class="muted small">A new URL or new events need a sign-in in the last 15 minutes.</p>
      </FormDialog>
      <ConfirmDialog
        open={confirm === "secret"}
        title={`Make a new secret for ${h.name}?`}
        confirmLabel="Make new secret"
        onConfirm={newSecret}
        onClose={() => setConfirm(null)}
      >
        <p>
          The old secret stops at once. Put the new one in your receiver right away, or it refuses
          the next requests.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === "off"}
        title={`Turn off ${h.name}?`}
        confirmLabel="Turn off"
        danger
        onConfirm={() => setActive(false)}
        onClose={() => setConfirm(null)}
      >
        <p>Its open events end and are not sent. Turning it on again sends no old event.</p>
      </ConfirmDialog>
      <TypedConfirmDialog
        open={confirm === "delete"}
        title={`Delete the webhook ${h.name}?`}
        expected={h.host}
        confirmLabel="Delete webhook"
        onConfirm={remove}
        onClose={() => setConfirm(null)}
      >
        <p>
          The webhook and its events are deleted. This cannot be undone. A webhook with many events
          is turned off first, and its events are deleted in steps.
        </p>
      </TypedConfirmDialog>
    </section>
  );
}
