import { useEffect, useState } from "preact/hooks";
import { secretCommand } from "../../../../shared/cloudflare";
import { fathomEventProblem, isFathomSiteId } from "../../../../shared/fathom";
import { ApiError, apiFetch, clearReportCache, errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/dialog";
import { codeInputProps, ErrorSummary, Field, type Problem } from "../../components/forms";
import { focusSoon } from "../../focus";
import { dateTime, FATHOM_CODE_TEXT, longDate } from "../../reports";
import type { DomainInfo } from "../../state";
import { Command } from "../Cloudflare";

/**
 * "Fathom site" of a domain (Domains.dc.html, docs/plan-phase-4.md, Q118, Q121), for the owner:
 * the Fathom site and the conversion event, picked from lists that the server reads from the
 * Fathom API, or typed. A "Read some sites" token cannot list the sites of the account, so the
 * site ID can always be typed. Each list is one call to Fathom, which Fathom counts as one
 * pageview, so the lists load only when the owner asks for them.
 */

/** The Fathom state of a domain in `GET /domains` (owner only). */
export interface FathomStateInfo {
  through: string | null;
  from: string | null;
  code: string;
  at: string;
}

/** The Fathom settings of a domain, from `GET /domains`. */
export interface FathomInfo {
  siteId: string | null;
  event: string | null;
  state: FathomStateInfo | null;
}

interface Site {
  id: string;
  name: string;
}

/** The value of the select for "Type it": not a site ID or an event name (they have no `:`). */
const TYPED = ":typed";

/** The button that opens the form. The focus goes back to it when the form closes. */
const OPEN_ID = "fathom-open";

const SITE_ID_PROBLEM = "A Fathom site ID has 1 to 32 letters and digits only, for example CDBUGS.";

type ListState<T> =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "loaded"; items: T[]; more: boolean }
  | { kind: "failed"; message: string };

export function FathomSettings(props: {
  domain: DomainInfo;
  info: FathomInfo | null;
  tokenSet: boolean;
  onSaved: (text: string) => Promise<void>;
}) {
  const d = props.domain;
  const info = props.info ?? { siteId: null, event: null, state: null };
  const [editing, setEditing] = useState(false);
  const [siteId, setSiteId] = useState(info.siteId ?? "");
  const [siteTyped, setSiteTyped] = useState(true);
  const [event, setEvent] = useState(info.event ?? "");
  const [eventTyped, setEventTyped] = useState(true);
  const [sites, setSites] = useState<ListState<Site>>({ kind: "idle" });
  const [events, setEvents] = useState<ListState<string>>({ kind: "idle" });
  const [problems, setProblems] = useState<Problem[]>([]);
  const [siteError, setSiteError] = useState<string | null>(null);
  const [eventError, setEventError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadEvents = async (id: string) => {
    if (!props.tokenSet || !isFathomSiteId(id)) return;
    setEvents({ kind: "loading" });
    try {
      const r = await apiFetch<{ events: string[]; more: boolean }>(
        `/fathom/sites/${encodeURIComponent(id)}/events`,
      );
      setEvents({ kind: "loaded", items: r.events, more: r.more });
      setEventTyped(event !== "" && !r.events.includes(event));
    } catch (error) {
      setEvents({ kind: "failed", message: errorMessage(error) });
      setEventTyped(true);
    }
  };

  const loadSites = async () => {
    setSites({ kind: "loading" });
    try {
      const r = await apiFetch<{ sites: Site[]; more: boolean }>("/fathom/sites");
      setSites({ kind: "loaded", items: r.sites, more: r.more });
      setSiteTyped(
        r.sites.length === 0 || (siteId !== "" && !r.sites.some((s) => s.id === siteId)),
      );
    } catch (error) {
      const message =
        error instanceof ApiError && error.code === "fathom_cannot_list"
          ? "This token cannot list the sites of your Fathom account (a token with Read some sites cannot). Type the site ID."
          : errorMessage(error);
      setSites({ kind: "failed", message });
      setSiteTyped(true);
    }
  };

  // Opening the form reads the list of sites one time, and the events of the site that is set.
  useEffect(() => {
    if (!editing || !props.tokenSet) return;
    void loadSites();
    if (info.siteId) void loadEvents(info.siteId);
  }, [editing]);

  const open = () => {
    setSiteId(info.siteId ?? "");
    setEvent(info.event ?? "");
    setSiteTyped(true);
    setEventTyped(true);
    setSites({ kind: "idle" });
    setEvents({ kind: "idle" });
    setProblems([]);
    setSiteError(null);
    setEventError(null);
    setEditing(true);
  };

  /** The values to save, or null after it showed the problems. */
  const check = (): { site: string | null; event: string | null } | null => {
    const site = siteId.trim();
    const name = event.trim();
    const out: Problem[] = [];
    let sError: string | null = null;
    let eError: string | null = null;
    if (site !== "" && !isFathomSiteId(site)) {
      sError = SITE_ID_PROBLEM;
      out.push({ field: "fathom-site", message: sError });
    }
    if (name !== "") {
      eError = fathomEventProblem(name);
      if (eError) out.push({ field: "fathom-event", message: eError });
    }
    setSiteError(sError);
    setEventError(eError);
    setProblems(out);
    if (out.length > 0) return null;
    return { site: site === "" ? null : site, event: name === "" ? null : name };
  };

  /**
   * The form is gone after a save or a cancel, and its button with it: the focus goes to the
   * button that opens the form, or to the heading of the card (WCAG 2.4.3).
   */
  const backToCard = () => focusSoon(OPEN_ID, "fathom-title");

  const save = async () => {
    if (busy) return;
    const values = check();
    if (!values) return;
    setBusy(true);
    try {
      await apiFetch(`/domains/${d.id}`, {
        method: "PATCH",
        body: { fathomSiteId: values.site, fathomEvent: values.event },
      });
      // The reports of the domain change with the site or the event.
      clearReportCache();
      setConfirm(false);
      setEditing(false);
      await props.onSaved(
        values.site
          ? `Saved the Fathom site of ${d.hostname}. The checks run reads it at 06:47 UTC.`
          : `Removed the Fathom site of ${d.hostname}.`,
      );
      backToCard();
    } catch (error) {
      setConfirm(false);
      const code = error instanceof ApiError ? error.code : null;
      const field =
        code === "invalid_fathom_site"
          ? "fathom-site"
          : code === "invalid_fathom_event"
            ? "fathom-event"
            : null;
      if (field === "fathom-site") setSiteError(errorMessage(error));
      if (field === "fathom-event") setEventError(errorMessage(error));
      setProblems([{ field, message: errorMessage(error) }]);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: Event) => {
    e.preventDefault();
    // The button stays focusable while a save runs (`aria-disabled`), so the guard is here.
    if (busy) return;
    const values = check();
    if (!values) return;
    // A new site, or none: the stored numbers of the old site are deleted. Ask first.
    if (info.siteId !== null && values.site !== info.siteId) {
      setConfirm(true);
      return;
    }
    void save();
  };

  const state = info.state;
  const problem =
    state && state.code !== "ok" && state.code !== "capped" ? FATHOM_CODE_TEXT[state.code] : null;
  const siteList = sites.kind === "loaded" && sites.items.length > 0 ? sites.items : null;
  const eventList = events.kind === "loaded" && events.items.length > 0 ? events.items : null;

  return (
    <section class="card stack" aria-labelledby="fathom-title">
      <h2 id="fathom-title" tabIndex={-1}>
        Fathom for {d.hostname}
      </h2>
      <p class="muted">
        Each day at 06:47 UTC, CLCK reads the visits and conversions of your links' campaigns from
        Fathom and shows them next to your clicks. CLCK only reads from Fathom. It never sends click
        data to Fathom.
      </p>
      {!props.tokenSet ? (
        <div class="note stack-sm">
          <p>
            Fathom is not set up. Make a Fathom API token with <strong>Read some sites</strong>{" "}
            access at app.usefathom.com/api, then store it on your computer:
          </p>
          <Command text={secretCommand("FATHOM_API_TOKEN")} />
          <p class="small">See "Fathom" in docs/setup.md.</p>
        </div>
      ) : null}
      <dl class="stack-sm">
        <div>
          <dt class="label">Fathom site</dt>
          <dd>{info.siteId ? <code>{info.siteId}</code> : "Not connected"}</dd>
        </div>
        <div>
          <dt class="label">Conversion event</dt>
          <dd>{info.event ?? "None: visits only"}</dd>
        </div>
        {info.siteId ? (
          <div>
            <dt class="label">Last read</dt>
            <dd>
              {state?.through
                ? `Numbers from ${state.from ? longDate(state.from) : "–"} to ${longDate(state.through)}, read ${dateTime(state.at)}.`
                : state
                  ? `Not read yet. Last try ${dateTime(state.at)}.`
                  : "Not read yet."}
            </dd>
          </div>
        ) : null}
      </dl>
      {problem ? <p class="note warn">Last Fathom read: {problem}</p> : null}

      {editing ? (
        <form class="stack" onSubmit={submit} noValidate aria-labelledby="fathom-form-title">
          <h3 id="fathom-form-title">Change the Fathom site</h3>
          <ErrorSummary problems={problems} />
          {props.tokenSet ? (
            <p class="hint" role="status">
              {sites.kind === "loading"
                ? "Reading your sites from Fathom…"
                : sites.kind === "failed"
                  ? sites.message
                  : sites.kind === "loaded" && sites.items.length === 0
                    ? "Fathom listed no site for this token. Type the site ID."
                    : sites.kind === "loaded" && sites.more
                      ? "Fathom listed the first 100 sites. Type the ID of another one."
                      : ""}
            </p>
          ) : null}
          {siteList ? (
            <div class="field">
              <label for={siteTyped ? "fathom-site-pick" : "fathom-site"}>Fathom site</label>
              <select
                id={siteTyped ? "fathom-site-pick" : "fathom-site"}
                class="input"
                value={siteTyped ? TYPED : siteId}
                onChange={(e) => {
                  const value = (e.currentTarget as HTMLSelectElement).value;
                  if (value === TYPED) {
                    setSiteTyped(true);
                    return;
                  }
                  setSiteTyped(false);
                  setSiteId(value);
                  setSiteError(null);
                  setEvents({ kind: "idle" });
                  if (value) void loadEvents(value);
                }}
              >
                <option value="">Not connected</option>
                {siteList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.id})
                  </option>
                ))}
                <option value={TYPED}>Type a site ID</option>
              </select>
            </div>
          ) : null}
          {!siteList || siteTyped ? (
            <Field
              id="fathom-site"
              label={siteList ? "Site ID" : "Fathom site ID"}
              hint="The ID in the Fathom tracking code of the site, for example CDBUGS: 1 to 32 letters and digits. Leave it empty to disconnect."
              error={siteError}
            >
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  type="text"
                  autocomplete="off"
                  maxLength={32}
                  value={siteId}
                  onInput={(e) => setSiteId((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
          ) : null}

          {eventList ? (
            <div class="field">
              <label for={eventTyped ? "fathom-event-pick" : "fathom-event"}>
                Conversion event
              </label>
              <select
                id={eventTyped ? "fathom-event-pick" : "fathom-event"}
                class="input"
                value={eventTyped ? TYPED : event}
                onChange={(e) => {
                  const value = (e.currentTarget as HTMLSelectElement).value;
                  if (value === TYPED) {
                    setEventTyped(true);
                    return;
                  }
                  setEventTyped(false);
                  setEvent(value);
                  setEventError(null);
                }}
              >
                <option value="">None: visits only</option>
                {eventList.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
                <option value={TYPED}>Type an event name</option>
              </select>
            </div>
          ) : null}
          {!eventList || eventTyped ? (
            <Field
              id="fathom-event"
              label={eventList ? "Event name" : "Conversion event"}
              hint="The name of the Fathom event that counts as a conversion, as Fathom shows it. Leave it empty for visits only."
              error={eventError}
            >
              {(aria) => (
                <input
                  {...aria}
                  class="input"
                  type="text"
                  autocomplete="off"
                  maxLength={100}
                  value={event}
                  onInput={(e) => setEvent((e.currentTarget as HTMLInputElement).value)}
                />
              )}
            </Field>
          ) : null}
          {props.tokenSet ? (
            <div class="cluster">
              <button
                type="button"
                class="button small"
                aria-disabled={events.kind === "loading" ? "true" : undefined}
                onClick={() => {
                  // The button is never `disabled`: it stays in the Tab order, and a press
                  // without a valid site ID says what is missing at the field.
                  if (events.kind === "loading") return;
                  if (!isFathomSiteId(siteId.trim())) {
                    setSiteError(SITE_ID_PROBLEM);
                    return;
                  }
                  setSiteError(null);
                  void loadEvents(siteId.trim());
                }}
              >
                Read the events of this site
              </button>
              <span class="hint" role="status">
                {events.kind === "loading"
                  ? "Reading the events from Fathom…"
                  : events.kind === "failed"
                    ? `The events did not load: ${events.message}`
                    : events.kind === "loaded" && events.items.length === 0
                      ? "Fathom has no event for this site yet. Type the event name."
                      : ""}
              </span>
            </div>
          ) : null}
          <p class="hint">
            A new site deletes the Fathom numbers that are stored for {d.hostname}, because they
            belong to the old site. The next run reads the last 31 days of the new site. A new event
            reads the last 31 days again.
          </p>
          <div class="cluster">
            <button type="submit" class="button primary" aria-disabled={busy ? "true" : undefined}>
              Save Fathom site
            </button>
            <button
              type="button"
              class="button"
              onClick={() => {
                setEditing(false);
                backToCard();
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div>
          <button id={OPEN_ID} type="button" class="button" onClick={open}>
            {info.siteId ? "Change Fathom site" : "Connect a Fathom site"}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirm}
        title={siteId.trim() ? "Change the Fathom site?" : "Disconnect the Fathom site?"}
        confirmLabel={siteId.trim() ? "Change site" : "Disconnect"}
        danger
        onConfirm={() => void save()}
        onClose={() => setConfirm(false)}
      >
        <p>
          The Fathom numbers that are stored for {d.hostname} belong to the site {info.siteId}. They
          are deleted, and cannot be restored.
          {siteId.trim()
            ? " The next checks run reads the last 31 days of the new site."
            : " The reports show no Fathom numbers for this domain."}
        </p>
      </ConfirmDialog>
    </section>
  );
}
