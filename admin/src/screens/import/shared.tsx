import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { ExistingLink, ImportKind } from "../../../../shared/importers/types";
import { ApiError, apiFetch, errorMessage } from "../../api/client";
import { ConfirmDialog } from "../../components/dialog";
import { TableWrap } from "../../components/table";
import type { ReservationText } from "../../import/engine";
import { ImportFailure, ImportSession } from "../../import/worker-client";

/**
 * What the import screens share (docs/plan-phase-5.md, Task 6): the YOURLS screen of
 * admin/src/screens/Import.tsx and the CSV and Bitly screen of LinksImport.tsx. Every value of a
 * file is shown as text, never as HTML.
 */

/** A run as the admin API gives it. */
export interface RunView {
  id: number;
  kind: ImportKind;
  status: string;
  fingerprint: string;
  settings: Record<string, unknown> | null;
  linksTotal: number;
  linksDone: number;
  totalsTotal: number;
  totalsDone: number;
  createdAt: string;
  updatedAt: string;
}

export interface ImportState {
  runs: RunView[];
  holder: { state: "none" | "import" | "clearing"; runId: number | null };
  budget: { allowed: number | null; resetsAt: string };
  /** YOURLS keyword numbers of the domain (Q54), or null. */
  yourls?: ReservationText | null;
}

export const OPEN = new Set(["running", "paused"]);

/** "Run the dry run" before a file is chosen: shown at the file field, which takes the focus. */
export const NO_FILE = "Choose a file first.";

export const STEPS = ["Source", "Settings", "Dry run", "Import", "Verify and cut over"];

/** The name of each kind, as the source step says it. */
export const KIND_NAME: Record<ImportKind, string> = {
  yourls: "YOURLS database dump",
  bitly: "Bitly export",
  csv: "CSV file",
};

const KIND_TEXT: Record<ImportKind, string> = {
  yourls: "A mysqldump file of YOURLS: links and their click history.",
  bitly: 'The file of "Export all links" in Bitly: links and their click counts.',
  csv: "A file with the columns slug and destination, and more if you have them.",
};

export const n = (value: number) => value.toLocaleString("en-US");

/** A number with the singular or the plural form of a word: "1 link", "2 links". */
export const count = (value: number, one: string, many: string) =>
  `${n(value)} ${value === 1 ? one : many}`;

export function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export function time(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
}

/** The time zones of this browser, for the suggestions of the time zone fields. */
export function timeZones(): string[] {
  try {
    const list = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.(
      "timeZone",
    );
    return list && list.length > 0 ? ["UTC", ...list] : ["UTC"];
  } catch {
    return ["UTC"];
  }
}

/**
 * The domain's links for the dry run, page by page, with each link's ID, import kind, offset,
 * and date (so the dry run counts its rows exactly, and a run that goes on does not send the
 * batches again that it wrote). `tags`: also the tags of the links, only for a CSV dry run
 * with "Add tags to links that exist": each tag is one more row that the database reads.
 */
export async function loadExisting(
  domainId: number,
  options: { tags?: boolean } = {},
): Promise<Map<string, ExistingLink>> {
  const out = new Map<string, ExistingLink>();
  const tags = options.tags ? "&tags=1" : "";
  let after = "";
  for (;;) {
    const page = await apiFetch<{
      links: (ExistingLink & { slug: string })[];
      next: string | null;
    }>(`/domains/${domainId}/import/links?after=${encodeURIComponent(after)}${tags}`);
    for (const { slug, ...link } of page.links) out.set(slug, link);
    if (!page.next) return out;
    after = page.next;
  }
}

/**
 * The import worker of a screen. A session whose worker failed is dead: it answers no step
 * (Phase 5 review, F6: the screen then waited for ever, with every control off). So a failure
 * with the code `worker` ends the session, and the next step makes a new worker. When a second
 * worker fails too, the text says to reload the page (the files of this tab are old, or the
 * connection is gone).
 */
export function useImportSession() {
  const session = useRef<ImportSession | null>(null);
  const failures = useRef(0);
  const drop = () => {
    session.current?.terminate();
    session.current = null;
  };
  useEffect(() => drop, []);
  return {
    /** The session, or a new one when there is none or the last one is dead. */
    worker(): ImportSession {
      if (session.current?.dead) drop();
      session.current ??= new ImportSession();
      return session.current;
    },
    /**
     * After a step that failed: ends a session whose worker failed. Returns the text to show,
     * and whether the worker failed (the dry run that it held is gone with it).
     */
    failed(error: unknown): { message: string; code: string; workerLost: boolean } {
      const f = failureOf(error).failure;
      if (f.code !== "worker") return { message: f.message, code: f.code, workerLost: false };
      drop();
      failures.current += 1;
      return {
        message:
          failures.current >= 2
            ? "The file could not be read again. Reload the page, then choose the file again."
            : f.message,
        code: f.code,
        workerLost: true,
      };
    },
    /** After a step that ended well. */
    ok(): void {
      failures.current = 0;
    },
  };
}

/** Turns an API error into the failure that the worker passes on. */
export function failureOf(error: unknown): ImportFailure {
  if (error instanceof ImportFailure) return error;
  if (error instanceof ApiError) {
    return new ImportFailure({
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.retryAt ? { retryAt: error.retryAt } : {}),
    });
  }
  return new ImportFailure({ status: 0, code: "network", message: errorMessage(error) });
}

export interface Progress {
  label: string;
  value: number;
  max: number;
}

/** The steps of an import, with the current one. */
export function ImportSteps(props: { step: number }) {
  return (
    <ol class="import-steps" aria-label="Import steps">
      {STEPS.map((label, i) => (
        <li
          class="import-step"
          key={label}
          aria-current={i === props.step ? "step" : undefined}
          data-done={i < props.step ? "" : undefined}
        >
          <span class="import-step-mark" aria-hidden="true">
            {i < props.step ? "✓" : i + 1}
          </span>
          <span>
            {label}
            {i < props.step ? <span class="visually-hidden"> (done)</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

/** The progress of a step: a native `<progress>` with a label, in a polite live region. */
export function ProgressNote(props: { progress: Progress | null }) {
  const p = props.progress;
  return (
    <div role="status" class="stack-sm">
      {p ? (
        <>
          <label for="import-progress">{p.label}</label>
          <progress id="import-progress" value={p.value} max={p.max} />
        </>
      ) : null}
    </div>
  );
}

/**
 * The source step: what the owner imports. Real radio buttons in a fieldset: the arrow keys
 * move between them. A new source shows its own steps, and `focus` puts the focus back on the
 * checked radio button, so a keyboard user stays where they were.
 */
export function SourceChoice(props: {
  value: ImportKind;
  disabled: boolean;
  focus?: boolean;
  onChange: (kind: ImportKind) => void;
}) {
  const checked = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (props.focus) checked.current?.focus();
  }, []);
  return (
    <fieldset>
      <legend>What do you import?</legend>
      <div class="choice-grid">
        {(["yourls", "bitly", "csv"] as const).map((kind) => (
          <label class="choice-card" key={kind}>
            <input
              ref={props.value === kind ? checked : undefined}
              id={`import-source-${kind}`}
              type="radio"
              name="import-source"
              value={kind}
              checked={props.value === kind}
              disabled={props.disabled}
              onChange={() => props.onChange(kind)}
            />
            <span class="choice-card-text">
              <span class="choice-card-name">{KIND_NAME[kind]}</span>
              {/* In the label, so it is read with the name, one time. */}
              <span class="muted small">{KIND_TEXT[kind]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** The domain to import into. */
export function DomainSelect(props: {
  domains: { id: number; hostname: string }[];
  value: number | undefined;
  disabled: boolean;
  onChange: (id: number) => void;
}) {
  return (
    <div class="field">
      <label for="import-domain">Import into</label>
      <select
        id="import-domain"
        class="select"
        value={String(props.value ?? "")}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Number((e.currentTarget as HTMLSelectElement).value))}
      >
        {props.domains.map((d) => (
          <option key={d.id} value={String(d.id)}>
            {d.hostname}
          </option>
        ))}
      </select>
    </div>
  );
}

/** "1 of 3 links" and, for a YOURLS run, its total rows. */
function runProgress(run: RunView): string {
  const links = `${n(run.linksDone)} of ${count(run.linksTotal, "link", "links")}`;
  return run.kind === "yourls"
    ? `${links}, ${n(run.totalsDone)} of ${n(run.totalsTotal)} total rows`
    : links;
}

/**
 * An open run of the domain (Q131): its kind, its state, and its progress, with the two ways
 * on: go on with it (the same file and settings, then Resume), or stop it. A domain has one
 * open run that writes, so another import waits until this one is done or stopped.
 */
export function OpenRunNote(props: {
  run: RunView;
  /** The kind of the screen: "Go on with it" switches to the run's kind when it is another. */
  kind: ImportKind;
  disabled: boolean;
  onGoOn: (run: RunView) => void;
  onStop: (run: RunView) => void;
}) {
  const { run } = props;
  const other = run.kind !== props.kind;
  return (
    <div class="card stack-sm" id="import-open-run">
      <h2>An import is not finished</h2>
      <p>
        {KIND_NAME[run.kind]}, started {time(run.createdAt)} UTC:{" "}
        {run.status === "paused" ? "paused" : "running"}, {runProgress(run)}.
      </p>
      <p class="muted small">
        A domain has one open import at a time. To go on with it, choose its file again with the
        same settings, run the dry run, and select Resume. Or stop it: its links stay, and you can
        start another import.
      </p>
      <div class="cluster">
        <button
          type="button"
          class="button"
          disabled={props.disabled}
          onClick={() => props.onGoOn(run)}
        >
          {other ? `Go on with it (${KIND_NAME[run.kind]})` : "Go on with it"}
        </button>
        <button
          type="button"
          class="button danger"
          disabled={props.disabled}
          onClick={() => props.onStop(run)}
        >
          Stop this import
        </button>
      </div>
    </div>
  );
}

/** The confirm of "Stop this import". Cancel has the focus first. */
export function StopDialog(props: {
  run: RunView | null;
  hostname: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      open={props.run !== null}
      title={`Stop the import into ${props.hostname}?`}
      confirmLabel="Stop this import"
      danger
      onConfirm={props.onConfirm}
      onClose={props.onClose}
    >
      <p>
        The import stops now and takes no more batches. The links that it wrote stay.
        {props.run?.kind === "yourls"
          ? " The click totals that it wrote stay too; Remove imported clicks removes them."
          : ""}{" "}
        To import the rest later, start the import again with the same file.
      </p>
    </ConfirmDialog>
  );
}

/** Stops a run (a fresh session; the server writes the audit row first). */
export async function stopImportRun(domainId: number, runId: number): Promise<void> {
  await apiFetch(`/domains/${domainId}/import/runs/${runId}/stop`, { body: {} });
}

/** Saves a text file that this page made (the dry-run report). */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A number of the dry run. */
export function Count(props: { label: string; value: number }) {
  return (
    <div class="stat-card">
      <dt>{props.label}</dt>
      <dd class="stat-value">{n(props.value)}</dd>
    </div>
  );
}

/** One issue of the dry run: a title, a short text, and the list behind it. */
export function Issue(props: {
  level: "Conflict" | "Check" | "Info";
  title: string;
  detail: ComponentChildren;
  items?: string[];
  more?: number;
  children?: ComponentChildren;
}) {
  return (
    <li class="import-issue">
      <span
        class={`badge ${props.level === "Conflict" ? "warn" : props.level === "Check" ? "accent" : ""}`}
      >
        {props.level}
      </span>
      <div class="stack-sm import-issue-text">
        <strong>{props.title}</strong>
        <span class="muted small">{props.detail}</span>
        {props.items && props.items.length > 0 ? (
          <details>
            <summary>Show the list</summary>
            <ul class="import-list">
              {props.items.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
            {props.more ? (
              <p class="muted small">And {n(props.more)} more in the CSV report.</p>
            ) : null}
          </details>
        ) : null}
      </div>
      {props.children ? <div class="import-issue-action">{props.children}</div> : null}
    </li>
  );
}

export function SkipOrRename(props: {
  id: string;
  label: string;
  value: "skip" | "rename";
  disabled: boolean;
  onChange: (value: "skip" | "rename") => void;
}) {
  return (
    <div class="field">
      <label for={props.id} class="visually-hidden">
        {props.label}
      </label>
      <select
        id={props.id}
        class="select"
        value={props.value}
        disabled={props.disabled}
        onChange={(e) =>
          props.onChange((e.currentTarget as HTMLSelectElement).value as "skip" | "rename")
        }
      >
        <option value="skip">Skip these</option>
        <option value="rename">Rename with a -1 suffix</option>
      </select>
    </div>
  );
}

/** The click-count setting of a CSV or Bitly import (Q132). */
export type ClickChoice = "import" | "keep" | "reset";

const CLICK_CHOICES: { value: ClickChoice; label: string; hint: string }[] = [
  {
    value: "import",
    label: "Import the click counts of the file",
    hint: 'They are added to "Clicks, all time" of each link, as clicks from before the import. An empty cell keeps the number that a link has.',
  },
  {
    value: "keep",
    label: "Keep the click counts that CLCK has",
    hint: "A new link starts at 0. A link that this kind of import made before keeps its number.",
  },
  {
    value: "reset",
    label: "Set the click counts to 0",
    hint: "Undoes the click counts of an earlier import of this kind, for the links of this file. You type the domain name before the import starts.",
  },
];

/** Click counts: three radio buttons, each with its hint (Q132). */
export function ClickCountsField(props: {
  value: ClickChoice;
  /** The file has a click count column. */
  hasClicks: boolean | null;
  disabled: boolean;
  onChange: (value: ClickChoice) => void;
}) {
  return (
    <fieldset aria-describedby="import-clicks-hint">
      <legend>Click counts</legend>
      <p id="import-clicks-hint" class="hint">
        {props.hasClicks === false
          ? "This file has no click count column."
          : "The click count of each link of the file."}
      </p>
      <div class="stack-sm">
        {CLICK_CHOICES.map((c) => (
          <div key={c.value}>
            <label class="choice">
              <input
                id={`import-clicks-${c.value}`}
                type="radio"
                name="import-clicks"
                value={c.value}
                checked={props.value === c.value}
                disabled={props.disabled}
                aria-describedby={`import-clicks-${c.value}-hint`}
                onChange={() => props.onChange(c.value)}
              />
              {c.label}
            </label>
            <p id={`import-clicks-${c.value}-hint`} class="hint choice-hint">
              {c.hint}
            </p>
          </div>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * The class of a table cell with a value of the file: a short value stays on one line, and a
 * long one (a reason, a URL) wraps in a column wide enough to read it.
 */
export function cellClass(value: string | number | null): string {
  return typeof value === "string" && value.length > 24 ? "import-cell-long" : "import-cell";
}

/**
 * A list of the dry run as a table: a heading, a count, and the first 200 rows in a
 * disclosure (all of them are in the CSV report). Every value is text.
 */
export function ListTable(props: {
  title: string;
  total: number;
  columns: string[];
  rows: (string | number | null)[][];
  children?: ComponentChildren;
}) {
  if (props.total === 0) return null;
  const more = props.total - props.rows.length;
  return (
    <div class="stack-sm">
      <h3>
        {props.title} ({n(props.total)})
      </h3>
      {props.children}
      <details>
        <summary>Show the list</summary>
        <TableWrap label={props.title}>
          <table>
            <caption class="visually-hidden">{props.title}</caption>
            <thead>
              <tr>
                {props.columns.map((c) => (
                  <th scope="col" key={c}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {props.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((cell, j) => (
                    <td key={j} class={cellClass(cell)}>
                      {cell === null || cell === ""
                        ? "—"
                        : typeof cell === "number"
                          ? n(cell)
                          : cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
        {more > 0 ? <p class="muted small">And {n(more)} more in the CSV report.</p> : null}
      </details>
    </div>
  );
}
