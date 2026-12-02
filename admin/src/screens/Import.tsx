import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import type { ExistingLink, LinkWriteResult } from "../../../shared/importers/types";
import type { DetectResult } from "../../../shared/importers/yourls/detect";
import type { YourlsChoices, YourlsSettings } from "../../../shared/importers/yourls/index";
import {
  BLOCKER_TEXT,
  type DryRunReport,
  REASON_TEXT,
} from "../../../shared/importers/yourls/report";
import { ApiError, apiFetch, errorMessage } from "../api/client";
import { TypedConfirmDialog } from "../components/dialog";
import { codeInputProps, Field } from "../components/forms";
import { PageHeading } from "../components/page";
import { TableWrap } from "../components/table";
import type { DryRunDone, WriteRequest } from "../import/engine";
import { ImportFailure, ImportSession } from "../import/worker-client";
import { useApp } from "../state";

/**
 * YOURLS import (Import.dc.html, docs/plan-phase-2.md Task 12). Owner only.
 *
 * The dump is read and parsed in this browser, in a Web Worker: the file is never uploaded,
 * so its IP address columns never leave the computer. The dry run writes nothing. Nothing is
 * written before the owner selects Import. The import sends links and daily click totals in
 * batches, inside the write budget of the day; when the budget is used up, the owner comes
 * back the next day and selects Resume with the same file.
 */

interface RunView {
  id: number;
  status: string;
  fingerprint: string;
  settings: Partial<YourlsSettings> & { maxRowsPerDay?: number };
  linksTotal: number;
  linksDone: number;
  totalsTotal: number;
  totalsDone: number;
  createdAt: string;
  updatedAt: string;
}

interface ImportState {
  runs: RunView[];
  holder: { state: "none" | "import" | "clearing"; runId: number | null };
  budget: { allowed: number | null; resetsAt: string };
}

interface Form {
  prefix: string;
  convert: 36 | 62;
  phpTimeZone: string;
  mysqlTimeZone: string;
  allDims: boolean;
  maxRows: string;
  reserved: "skip" | "rename";
  invalid: "skip" | "rename";
  collisionOthers: "skip" | "rename";
  /** The keyword that keeps the slug, for each case collision group. Default: the first. */
  keep: Record<string, string>;
}

const DEFAULT_FORM: Form = {
  prefix: "yourls_",
  convert: 36,
  phpTimeZone: "UTC",
  mysqlTimeZone: "",
  allDims: false,
  maxRows: "",
  reserved: "skip",
  invalid: "skip",
  collisionOthers: "skip",
  keep: {},
};

const STEPS = ["Source", "Settings", "Dry run", "Import", "Verify and cut over"];
/** Case collision groups that are shown one by one. The others keep their first keyword. */
const GROUPS_SHOWN = 50;
const OPEN = new Set(["running", "paused"]);

const n = (value: number) => value.toLocaleString("en-US");

/** A number with the singular or the plural form of a word: "1 link", "2 links". */
const count = (value: number, one: string, many: string) =>
  `${n(value)} ${value === 1 ? one : many}`;

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

function time(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
}

/** The time zones of this browser, for the suggestions of the time zone fields. */
function timeZones(): string[] {
  try {
    const list = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.(
      "timeZone",
    );
    return list && list.length > 0 ? ["UTC", ...list] : ["UTC"];
  } catch {
    return ["UTC"];
  }
}

/** The settings of the importer from the form, with a choice for every collision group. */
function settingsOf(form: Form, groups: { slug: string; keywords: string[] }[]): YourlsSettings {
  const choices: YourlsChoices = { reserved: form.reserved, invalid: form.invalid };
  if (groups.length > 0) {
    choices.caseCollisions = Object.fromEntries(
      groups.map((g) => [
        g.slug,
        {
          keep: g.keywords.includes(form.keep[g.slug] ?? "")
            ? (form.keep[g.slug] as string)
            : (g.keywords[0] as string),
          others: form.collisionOthers,
        },
      ]),
    );
  }
  return {
    prefix: form.prefix.trim(),
    convert: form.convert,
    phpTimeZone: form.phpTimeZone.trim(),
    mysqlTimeZone: form.mysqlTimeZone.trim() === "" ? null : form.mysqlTimeZone.trim(),
    dims: form.allDims ? "all" : "basic",
    choices,
  };
}

/** The form of an open run, so the same file and settings give the same fingerprint. */
function formOf(run: RunView): Form {
  const s = run.settings;
  const groups = s.choices?.caseCollisions ?? {};
  const first = Object.values(groups)[0];
  return {
    prefix: s.prefix ?? DEFAULT_FORM.prefix,
    convert: s.convert === 62 ? 62 : 36,
    phpTimeZone: s.phpTimeZone ?? "UTC",
    mysqlTimeZone: s.mysqlTimeZone ?? "",
    allDims: s.dims === "all",
    maxRows: s.maxRowsPerDay ? String(s.maxRowsPerDay) : "",
    reserved: s.choices?.reserved ?? "skip",
    invalid: s.choices?.invalid ?? "skip",
    collisionOthers: first?.others ?? "skip",
    keep: Object.fromEntries(Object.entries(groups).map(([slug, g]) => [slug, g.keep])),
  };
}

/** The domain's links for the dry run, page by page. */
async function loadExisting(domainId: number): Promise<Map<string, ExistingLink>> {
  const out = new Map<string, ExistingLink>();
  let after = "";
  for (;;) {
    const page = await apiFetch<{
      links: (ExistingLink & { slug: string })[];
      next: string | null;
    }>(`/domains/${domainId}/import/links?after=${encodeURIComponent(after)}`);
    for (const l of page.links) {
      out.set(l.slug, { destination: l.destination, source: l.source, deleted: l.deleted });
    }
    if (!page.next) return out;
    after = page.next;
  }
}

/** Turns an API error into the failure that the worker passes on. */
function failureOf(error: unknown): ImportFailure {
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

type Outcome =
  | { kind: "done"; links: number }
  | { kind: "budget"; retryAt: string | null }
  | { kind: "cleared" }
  | { kind: "error"; message: string };

interface Progress {
  label: string;
  value: number;
  max: number;
}

export function Import() {
  const { me, active, toast } = useApp();
  const { route } = useLocation();
  const primary = me.domains.find((d) => d.isPrimary) ?? me.domains[0];
  const [domainId, setDomainId] = useState<number | undefined>(
    active === "all" ? primary?.id : active,
  );
  const domain = me.domains.find((d) => d.id === domainId) ?? primary;
  const [state, setState] = useState<ImportState | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [detected, setDetected] = useState<DetectResult | null>(null);
  const [form, setForm] = useState<Form>(DEFAULT_FORM);
  const [dry, setDry] = useState<DryRunDone | null>(null);
  const [dryKey, setDryKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [confirm, setConfirm] = useState<null | "before_import" | "remove">(null);
  const session = useRef<ImportSession | null>(null);
  const confirmed = useRef<((typed: string | null) => void) | null>(null);
  const zones = useMemo(timeZones, []);

  const worker = (): ImportSession => {
    session.current ??= new ImportSession();
    return session.current;
  };
  useEffect(() => () => session.current?.terminate(), []);

  const loadState = async () => {
    if (!domain) return;
    try {
      setState(await apiFetch<ImportState>(`/domains/${domain.id}/import/runs`));
    } catch (e) {
      setProblem(errorMessage(e));
    }
  };
  useEffect(() => {
    setState(null);
    setDry(null);
    void loadState();
  }, [domain?.id]);

  const openRun = state?.runs.find((r) => OPEN.has(r.status)) ?? null;
  const holderRun = state?.runs.find((r) => r.id === state.holder.runId) ?? null;
  const groups = dry?.collisions ?? [];
  const settings = settingsOf(form, groups);
  const key = JSON.stringify([domain?.id, settings]);
  const current = dry !== null && dryKey === key;
  const resumable = current && openRun !== null && openRun.fingerprint === dry.fingerprint;
  const step =
    outcome?.kind === "done" ? 4 : busy === "import" || resumable ? 3 : dry ? 2 : file ? 1 : 0;

  const onReadProgress = (label: string) => (read: number, total: number) =>
    setProgress({ label, value: read, max: Math.max(total, 1) });

  const chooseFile = async (chosen: File | null) => {
    setFile(chosen);
    setDry(null);
    setDetected(null);
    setOutcome(null);
    setProblem(null);
    if (!chosen) return;
    if (openRun) setForm(formOf(openRun));
    setBusy("detect");
    const w = worker();
    w.onProgress = onReadProgress("Reading the file");
    try {
      const found = await w.detect(chosen);
      setDetected(found);
      if (found.prefix !== null && !openRun)
        setForm((f) => ({ ...f, prefix: found.prefix as string }));
      if (found.candidates.length === 0) {
        setProblem("This file has no YOURLS tables. Make the dump with mysqldump.");
      }
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const runDryRun = async (event?: Event) => {
    event?.preventDefault();
    if (!file || !domain) return;
    setBusy("dryRun");
    setOutcome(null);
    setProblem(null);
    const w = worker();
    w.onProgress = onReadProgress("Reading the file");
    try {
      const existing = await loadExisting(domain.id);
      const result = await w.dryRun({
        file,
        settings,
        caseSensitive: domain.caseSensitive,
        existing,
      });
      // The key of the settings that this dry run used. A first dry run that finds case
      // collisions blocks the import: the owner checks the choice for each group, and runs
      // the dry run again with it.
      setDry(result);
      setDryKey(JSON.stringify([domain.id, settings]));
      await loadState();
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const downloadCsv = async () => {
    try {
      const text = await worker().csv();
      const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "yourls-dry-run.csv";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setProblem(errorMessage(e));
    }
  };

  /** Asks for the domain name. Resolves with the typed name, or null when cancelled. */
  const askName = (kind: "before_import" | "remove") =>
    new Promise<string | null>((resolve) => {
      confirmed.current = resolve;
      setConfirm(kind);
    });

  /** Runs `clear` on a run, step by step, until it is done. */
  const clearRun = async (runId: number, typed: string) => {
    if (!domain) return;
    let cursor: string | null = null;
    let steps = 0;
    setProgress({ label: "Removing imported clicks", value: 0, max: 1 });
    for (;;) {
      const r: { done: boolean; cursor: string | null } = await apiFetch(
        `/domains/${domain.id}/import/runs/${runId}/clear`,
        { body: { confirm: typed, cursor } },
      );
      steps += 1;
      setProgress({ label: `Removing imported clicks (step ${steps})`, value: 0, max: 1 });
      if (r.done) return;
      cursor = r.cursor;
    }
  };

  const fail = (e: unknown) => {
    const f = failureOf(e).failure;
    if (f.code === "reauth_required") setReauth(true);
    else if (f.code === "budget_reached")
      setOutcome({ kind: "budget", retryAt: f.retryAt ?? null });
    else setOutcome({ kind: "error", message: f.message });
  };

  const runImport = async () => {
    if (!dry || !domain || !current) return;
    setBusy("import");
    setOutcome(null);
    setProblem(null);
    setReauth(false);
    try {
      // The open run of this file goes on. Else a new run starts (a fresh sign-in is needed).
      let run: RunView;
      let needsClear: boolean;
      if (resumable && openRun) {
        run = openRun;
        needsClear =
          state?.holder.state === "clearing" ||
          (state?.holder.state === "import" && holderRun?.fingerprint !== run.fingerprint);
      } else {
        const maxRows = Number.parseInt(form.maxRows, 10);
        const started = await apiFetch<{ run: RunView; needsClear: boolean }>(
          `/domains/${domain.id}/import/runs`,
          {
            body: {
              kind: "yourls",
              fingerprint: dry.fingerprint,
              settings: { ...settings, maxRowsPerDay: Number.isFinite(maxRows) ? maxRows : 0 },
              report: dry.report,
              linksTotal: dry.linksTotal,
              totalsTotal: dry.totalsTotal,
            },
          },
        );
        run = started.run;
        needsClear = started.needsClear;
      }
      if (needsClear) {
        const typed = await askName("before_import");
        if (typed === null) {
          setBusy(null);
          await loadState();
          return;
        }
        await clearRun(run.id, typed);
      }

      // The batches. The worker plans them; this page sends them.
      let linksDone = 0;
      let totalsDone = run.totalsDone;
      const show = () =>
        setProgress(
          totalsDone > run.totalsDone || linksDone >= dry.linksTotal
            ? { label: "Click totals", value: totalsDone, max: Math.max(dry.totalsTotal, 1) }
            : { label: "Links", value: linksDone, max: Math.max(dry.linksTotal, 1) },
        );
      show();
      const send = async (request: WriteRequest): Promise<LinkWriteResult[] | null> => {
        try {
          if (request.kind === "links") {
            const r = await apiFetch<{ results: LinkWriteResult[] }>(
              `/domains/${domain.id}/import/runs/${run.id}/links`,
              { body: { start: request.start, links: request.links } },
            );
            linksDone = request.start + request.links.length;
            show();
            return r.results;
          }
          await apiFetch(`/domains/${domain.id}/import/runs/${run.id}/totals`, {
            body: {
              start: request.start,
              end: request.end,
              days: request.days,
              dims: request.dims,
            },
          });
          totalsDone = request.end;
          show();
          return null;
        } catch (e) {
          throw failureOf(e);
        }
      };
      const summary = await worker().import(run.totalsDone, send);

      setProgress({ label: "Computing the totals", value: 0, max: 1 });
      let cursor: string | null = null;
      for (;;) {
        const r: { done: boolean; cursor: string | null } = await apiFetch(
          `/domains/${domain.id}/import/runs/${run.id}/finish`,
          { body: { cursor } },
        );
        if (r.done) break;
        cursor = r.cursor;
      }
      setOutcome({ kind: "done", links: summary.links.created + summary.links.matched });
      toast("The import is done.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      setProgress(null);
      await loadState();
    }
  };

  const removeImported = async () => {
    const runId = state?.holder.runId ?? openRun?.id ?? state?.runs[0]?.id;
    if (!runId || !domain) return;
    const typed = await askName("remove");
    if (typed === null) return;
    setBusy("clear");
    setOutcome(null);
    setReauth(false);
    try {
      await clearRun(runId, typed);
      setOutcome({ kind: "cleared" });
      toast("The imported clicks are removed.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      setProgress(null);
      await loadState();
    }
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/import");
    }
  };

  const update = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const disabled = busy !== null;
  const report = current ? dry?.report : null;

  return (
    <section class="stack" aria-labelledby="page-title">
      <PageHeading title="Import from YOURLS" />
      <ol class="import-steps" aria-label="Import steps">
        {STEPS.map((label, i) => (
          <li
            class="import-step"
            key={label}
            aria-current={i === step ? "step" : undefined}
            data-done={i < step ? "" : undefined}
          >
            <span class="import-step-mark" aria-hidden="true">
              {i < step ? "✓" : i + 1}
            </span>
            <span>
              {label}
              {i < step ? <span class="visually-hidden"> (done)</span> : null}
            </span>
          </li>
        ))}
      </ol>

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
      {problem ? (
        <p class="error-text" role="alert">
          {problem}
        </p>
      ) : null}
      <OutcomeNote outcome={outcome} />
      <div role="status" class="stack-sm">
        {progress ? (
          <>
            <label for="import-progress">{progress.label}</label>
            <progress id="import-progress" value={progress.value} max={progress.max} />
          </>
        ) : null}
      </div>

      {state ? (
        <DomainImport
          state={state}
          disabled={disabled}
          onRemove={removeImported}
          openRun={openRun}
        />
      ) : null}

      <div class="import-layout">
        <div class="stack import-main">
          <form class="card stack" onSubmit={runDryRun} noValidate>
            <h2>Source</h2>
            <div class="field">
              <label for="import-domain">Import into</label>
              <select
                id="import-domain"
                class="select"
                value={String(domain?.id ?? "")}
                disabled={disabled}
                onChange={(e) => setDomainId(Number((e.currentTarget as HTMLSelectElement).value))}
              >
                {me.domains.map((d) => (
                  <option key={d.id} value={String(d.id)}>
                    {d.hostname}
                  </option>
                ))}
              </select>
            </div>
            <Field
              id="import-file"
              label="mysqldump file"
              hint="The file is read in this browser. It is not uploaded."
            >
              {(aria) => (
                <input
                  {...aria}
                  type="file"
                  class="input"
                  accept=".sql,.txt,application/sql,text/plain"
                  disabled={disabled}
                  onChange={(e) =>
                    void chooseFile((e.currentTarget as HTMLInputElement).files?.[0] ?? null)
                  }
                />
              )}
            </Field>
            {file ? (
              <p class="muted small">
                {file.name} · {size(file.size)}
                {detected?.prefix
                  ? ` · YOURLS tables found with the prefix ${detected.prefix}`
                  : ""}
              </p>
            ) : null}

            <h2>Settings from config.php</h2>
            <Field
              id="import-prefix"
              label="Table prefix"
              hint={
                detected && detected.candidates.length > 1
                  ? `The dump has more than one: ${detected.candidates.map((c) => c.prefix || "(none)").join(", ")}.`
                  : "As found in the dump."
              }
            >
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  value={form.prefix}
                  disabled={disabled}
                  onInput={(e) => update({ prefix: (e.currentTarget as HTMLInputElement).value })}
                />
              )}
            </Field>
            <fieldset>
              <legend>YOURLS_URL_CONVERT</legend>
              <div class="choices">
                {([36, 62] as const).map((value) => (
                  <label class="choice" key={value}>
                    <input
                      type="radio"
                      name="import-convert"
                      checked={form.convert === value}
                      disabled={disabled}
                      onChange={() => update({ convert: value })}
                    />
                    {value === 36 ? "36: lowercase slugs" : "62: case-sensitive slugs"}
                  </label>
                ))}
              </div>
            </fieldset>
            <Field
              id="import-php-zone"
              label="PHP time zone"
              hint="YOURLS sets UTC. Change it only when a plugin changed the time zone of YOURLS."
            >
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  list="import-zones"
                  value={form.phpTimeZone}
                  disabled={disabled}
                  onInput={(e) =>
                    update({ phpTimeZone: (e.currentTarget as HTMLInputElement).value })
                  }
                />
              )}
            </Field>
            <Field
              id="import-mysql-zone"
              label="MySQL time zone"
              hint={
                <>
                  The time zone of the YOURLS database. It sets the dates of the links. Find it with{" "}
                  <code class="command">SELECT @@global.time_zone, @@system_time_zone;</code>
                </>
              }
              error={
                report?.time.needsMysqlTimeZone && form.mysqlTimeZone.trim() === ""
                  ? BLOCKER_TEXT.mysql_time_zone
                  : null
              }
            >
              {(aria) => (
                <input
                  {...aria}
                  {...codeInputProps}
                  class="input"
                  list="import-zones"
                  value={form.mysqlTimeZone}
                  placeholder="For example America/Chicago"
                  disabled={disabled}
                  onInput={(e) =>
                    update({ mysqlTimeZone: (e.currentTarget as HTMLInputElement).value })
                  }
                />
              )}
            </Field>
            <datalist id="import-zones">
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
            <label class="choice">
              <input
                type="checkbox"
                checked={form.allDims}
                disabled={disabled}
                onChange={(e) => update({ allDims: (e.currentTarget as HTMLInputElement).checked })}
              />
              Also import devices, browsers, and operating systems
            </label>
            <Field
              id="import-max-rows"
              label="Rows to write each day (optional)"
              hint="Empty: what the write budget of the day allows. A lower number leaves more for other databases of your account."
            >
              {(aria) => (
                <input
                  {...aria}
                  class="input"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={form.maxRows}
                  disabled={disabled}
                  onInput={(e) =>
                    update({
                      maxRows: (e.currentTarget as HTMLInputElement).value.replace(/\D/g, ""),
                    })
                  }
                />
              )}
            </Field>
            <div class="note stack-sm">
              <p>
                <strong>IP addresses are not imported.</strong> The ip and ip_address columns are
                skipped while the dump is read. Referrer hosts and countries are imported. The user
                agent is read to find bots, and it is not stored.
              </p>
            </div>
            <div class="cluster">
              <button type="submit" class="button primary" disabled={disabled || !file}>
                {dry ? "Run the dry run again" : "Run the dry run"}
              </button>
              <span class="muted small">The dry run writes nothing.</span>
            </div>
          </form>

          {dry ? (
            <DryRunResult
              dry={dry}
              current={current}
              form={form}
              disabled={disabled}
              onChange={update}
            />
          ) : null}
        </div>

        <aside class="stack import-side" aria-label="Next">
          <div class="card stack">
            <h2>Next</h2>
            <p>
              Import is safe to run again. Links are matched on the domain and the slug. Imported
              clicks are kept in their own numbers, so you can remove them.
            </p>
            {report ? (
              <p class="muted small">
                About {count(report.writes.rows, "row", "rows")} to write.
                {state?.budget.allowed !== null && state?.budget.allowed !== undefined
                  ? ` Today the import can write ${count(state.budget.allowed, "row", "rows")}; the limit resets at ${time(state.budget.resetsAt)} UTC.`
                  : " The write budget is off, so there is no daily limit."}
              </p>
            ) : null}
            <button
              type="button"
              class="button primary big"
              disabled={disabled || !current || (report?.blockers.length ?? 1) > 0}
              onClick={() => void runImport()}
            >
              {report
                ? resumable
                  ? "Resume the import"
                  : `Import ${count(dry?.linksTotal ?? 0, "link", "links")} and click totals for ${count(report.span.days, "day", "days")}`
                : "Import"}
            </button>
            {dry && !current ? (
              <p class="muted small">
                The settings changed. Run the dry run again before you import.
              </p>
            ) : null}
            <button
              type="button"
              class="button"
              disabled={disabled || !current}
              onClick={() => void downloadCsv()}
            >
              Download dry-run report (CSV)
            </button>
            <p class="muted small">
              YOURLS users are not imported. <a href="/admin/users">Invite them in Users</a>.
            </p>
          </div>
        </aside>
      </div>

      <TypedConfirmDialog
        open={confirm !== null}
        title={
          confirm === "remove"
            ? `Remove the imported clicks of ${domain?.hostname ?? ""}?`
            : `Remove the clicks of the earlier import of ${domain?.hostname ?? ""}?`
        }
        expected={domain?.hostname ?? ""}
        confirmLabel="Remove imported clicks"
        onConfirm={(typed) => {
          setConfirm(null);
          confirmed.current?.(typed);
          confirmed.current = null;
        }}
        onClose={() => {
          setConfirm(null);
          confirmed.current?.(null);
          confirmed.current = null;
        }}
      >
        {confirm === "remove" ? (
          <p>
            Every imported click number of this domain becomes 0, also the click count that an
            imported link brought from YOURLS. The imported links stay, and clicks that CLCK
            recorded stay. You can import again later.
          </p>
        ) : (
          <p>
            This domain has the clicks of another import (another file, or other settings). They are
            removed first, so no old number stays. The imported links stay.
          </p>
        )}
      </TypedConfirmDialog>
    </section>
  );
}

function OutcomeNote(props: { outcome: Outcome | null }) {
  const o = props.outcome;
  if (!o) return null;
  if (o.kind === "done") {
    return (
      <div class="note ok stack-sm" role="status">
        <p>
          <strong>The import is done.</strong>{" "}
          {o.links === 1 ? "1 link has its clicks." : `${n(o.links)} links have their clicks.`}
        </p>
        <p>
          Verify a few links in the <a href="/admin/links">links list</a> and their reports. Then
          point the domain to CLCK, as in docs/setup.md, "Add more domains".
        </p>
      </div>
    );
  }
  if (o.kind === "budget") {
    return (
      <div class="note warn" role="alert">
        <p>
          Today's limit is reached. Come back tomorrow and select Resume.
          {o.retryAt ? ` The limit resets at ${time(o.retryAt)} UTC.` : ""} Choose the same file
          again.
        </p>
      </div>
    );
  }
  if (o.kind === "cleared") {
    return (
      <p class="note ok" role="status">
        The imported clicks are removed.
      </p>
    );
  }
  return (
    <p class="error-text" role="alert">
      {o.message}
    </p>
  );
}

/** What the domain holds: an import, a removal that is not finished, or an open run. */
function DomainImport(props: {
  state: ImportState;
  openRun: RunView | null;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { state, openRun } = props;
  const holder = state.runs.find((r) => r.id === state.holder.runId);
  if (state.holder.state === "none" && !openRun) return null;
  return (
    <div class="card stack-sm">
      {openRun ? (
        <p>
          <strong>An import is not finished</strong> (
          {openRun.status === "paused" ? "paused" : "running"}, {n(openRun.linksDone)} of{" "}
          {n(openRun.linksTotal)} links, {n(openRun.totalsDone)} of {n(openRun.totalsTotal)} total
          rows). Choose the same file, run the dry run with the same settings, and select Resume.
        </p>
      ) : null}
      {state.holder.state === "import" ? (
        <p>
          This domain has imported clicks
          {holder ? ` from the import of ${time(holder.createdAt)} UTC` : ""}.
        </p>
      ) : null}
      {state.holder.state === "clearing" ? (
        <p>A removal of imported clicks is not finished. Select the button to go on.</p>
      ) : null}
      {state.holder.state !== "none" ? (
        <div>
          <button
            type="button"
            class="button danger"
            disabled={props.disabled}
            onClick={props.onRemove}
          >
            Remove imported clicks
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Count(props: { label: string; value: number }) {
  return (
    <div class="stat-card">
      <dt>{props.label}</dt>
      <dd class="stat-value">{n(props.value)}</dd>
    </div>
  );
}

/** One issue of the dry run: a title, a short text, and the list behind it. */
function Issue(props: {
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

function SkipOrRename(props: {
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

function DryRunResult(props: {
  dry: DryRunDone;
  current: boolean;
  form: Form;
  disabled: boolean;
  onChange: (patch: Partial<Form>) => void;
}) {
  const { dry, form } = props;
  const r: DryRunReport = dry.report;
  const c = r.counts;
  const i = r.issues;
  const more = (list: { total: number; items: unknown[] }) => list.total - list.items.length;
  const issueCount = [
    i.reservedSlugs.total,
    i.invalidSlugs.total,
    i.caseCollisions.total,
    i.invalidDestinations.total,
    i.existing.total,
    i.counterMismatches.total,
    i.orphanKeywords.total,
    i.duplicates.total,
    r.problems.total,
  ].filter((x) => x > 0).length;
  const mapped = r.plugins.items.filter((p) => p.status !== "not_mapped");

  return (
    <>
      <section
        class="card stack"
        aria-labelledby="dry-title"
        aria-busy={props.disabled ? "true" : "false"}
      >
        <div class="page-header">
          <h2 id="dry-title">Dry run result</h2>
          <span class="muted small">
            {dry.fileName} · {size(dry.fileSize)} · nothing written yet
            {props.current ? "" : " · the settings changed since"}
          </span>
        </div>
        <dl class="stat-cards">
          <Count label="Links" value={c.links} />
          <Count label="Click log rows" value={c.logRows} />
          <Count label="Active plugins" value={r.plugins.items.length} />
          <Count label="Issues" value={issueCount} />
        </dl>
        <ul class="import-counts">
          <li>{count(c.create, "new link", "new links")}</li>
          <li>{count(c.rename, "new link with a new slug", "new links with a new slug")}</li>
          <li>
            {count(c.match, "link that is already imported", "links that are already imported")}
          </li>
          <li>
            {count(c.keep, "slug that is a CLCK link already", "slugs that are CLCK links already")}{" "}
            (kept)
          </li>
          <li>{count(c.skip, "link skipped", "links skipped")}</li>
          <li>
            {count(c.logRowsImported, "log row", "log rows")} imported ({n(c.logRowsBots)} of them
            bots), as daily totals for {count(r.span.days, "day", "days")}
            {r.span.first ? ` from ${r.span.first} to ${r.span.last}` : ""} (UTC)
          </li>
        </ul>
        {r.blockers.length > 0 ? (
          <div class="note danger stack-sm" role="alert">
            <p>
              <strong>The import cannot start yet:</strong>
            </p>
            <ul>
              {r.blockers.map((b) => (
                <li key={b}>{BLOCKER_TEXT[b]}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section class="card stack" aria-labelledby="issues-title">
        <h2 id="issues-title">Needs a decision</h2>
        {issueCount === 0 ? (
          <p class="muted">Nothing to decide. Every link can be imported as it is.</p>
        ) : null}
        <ul class="import-issues">
          {i.reservedSlugs.total > 0 ? (
            <Issue
              level="Conflict"
              title={`${count(i.reservedSlugs.total, "slug is a reserved path", "slugs are reserved paths")}`}
              detail="For example admin, api, or login. CLCK never uses them as slugs."
              items={i.reservedSlugs.items.map((x) =>
                x.slug ? `${x.keyword} → ${x.slug}` : x.keyword,
              )}
              more={more(i.reservedSlugs)}
            >
              <SkipOrRename
                id="import-reserved"
                label="Action for the reserved slugs"
                value={form.reserved}
                disabled={props.disabled}
                onChange={(reserved) => props.onChange({ reserved })}
              />
            </Issue>
          ) : null}
          {i.invalidSlugs.total > 0 ? (
            <Issue
              level="Conflict"
              title={`${count(i.invalidSlugs.total, "slug has", "slugs have")} characters that CLCK does not allow`}
              detail={REASON_TEXT.invalid_slug}
              items={i.invalidSlugs.items.map((x) =>
                x.slug ? `${x.keyword} → ${x.slug}` : x.keyword,
              )}
              more={more(i.invalidSlugs)}
            >
              <SkipOrRename
                id="import-invalid"
                label="Action for the slugs with characters that CLCK does not allow"
                value={form.invalid}
                disabled={props.disabled}
                onChange={(invalid) => props.onChange({ invalid })}
              />
            </Issue>
          ) : null}
          {dry.collisions.length > 0 ? (
            <Issue
              level="Conflict"
              title={`${count(dry.collisions.length, "slug collides", "slugs collide")} in lowercase`}
              detail="This domain is not case-sensitive, so Abc and abc are one slug. Choose the keyword that keeps each slug. To import both, make the domain case-sensitive while it has no links (Domains and API)."
            >
              <SkipOrRename
                id="import-collisions"
                label="Action for the other keywords of each group"
                value={form.collisionOthers}
                disabled={props.disabled}
                onChange={(collisionOthers) => props.onChange({ collisionOthers })}
              />
            </Issue>
          ) : null}
          {i.invalidDestinations.total > 0 ? (
            <Issue
              level="Check"
              title={`${count(i.invalidDestinations.total, "destination is", "destinations are")} not http or https`}
              detail="They are skipped. A CLCK link goes to an http or https URL only."
              items={i.invalidDestinations.items.map((x) => `${x.keyword}: ${x.url}`)}
              more={more(i.invalidDestinations)}
            />
          ) : null}
          {i.existing.total > 0 ? (
            <Issue
              level="Check"
              title={`${count(i.existing.total, "slug is a CLCK link", "slugs are CLCK links")} already`}
              detail="The CLCK link stays as it is, and it gets no imported clicks."
              items={i.existing.items.map((x) => `${x.slug}: ${REASON_TEXT[x.reason]}`)}
              more={more(i.existing)}
            />
          ) : null}
          {i.counterMismatches.total > 0 ? (
            <Issue
              level="Check"
              title={`${count(i.counterMismatches.total, "link", "links")}: the click counter is not the number of log rows`}
              detail="The counter minus the log rows is kept as a starting number, so the all-time clicks stay the same."
              items={i.counterMismatches.items.map(
                (x) => `${x.keyword}: counter ${n(x.counter)}, log rows ${n(x.logRows)}`,
              )}
              more={more(i.counterMismatches)}
            />
          ) : null}
          {i.orphanKeywords.total > 0 ? (
            <Issue
              level="Info"
              title={`${count(c.logRowsOrphan, "log row belongs", "log rows belong")} to no link of the dump`}
              detail="They are not imported."
              items={i.orphanKeywords.items.map((x) => `${x.keyword}: ${n(x.rows)} rows`)}
              more={more(i.orphanKeywords)}
            />
          ) : null}
          {i.duplicates.total > 0 ? (
            <Issue
              level="Info"
              title={`${count(i.duplicates.total, "keyword is", "keywords are")} in the dump more than once`}
              detail="Only the first one is imported."
              items={i.duplicates.items}
              more={more(i.duplicates)}
            />
          ) : null}
          {r.problems.total > 0 ? (
            <Issue
              level="Check"
              title={`${count(r.problems.total, "part", "parts")} of the dump could not be read`}
              detail="See the lines in the list."
              items={r.problems.items.map((p) => `Line ${p.line}: ${p.message}`)}
              more={more(r.problems)}
            />
          ) : null}
          {r.sequential.reservedWithoutLink && r.sequential.reservedWithoutLink !== "0" ? (
            <Issue
              level="Info"
              title={
                r.sequential.reservedWithoutLink === "1"
                  ? "1 YOURLS keyword was deleted in YOURLS"
                  : `${r.sequential.reservedWithoutLink} YOURLS keywords were deleted in YOURLS`
              }
              detail="CLCK never gives these keywords to a new link, so an old short link never points to a new place."
            />
          ) : null}
        </ul>
        {dry.collisions.length > 0 ? (
          <CollisionTable
            dry={dry}
            form={form}
            disabled={props.disabled}
            onChange={props.onChange}
          />
        ) : null}
      </section>

      <section class="card stack" aria-labelledby="time-title">
        <h2 id="time-title">Dates and times</h2>
        <p class="muted small">
          Check that the times in UTC are right. A wrong time zone moves every date.
          {r.time.dumpTimeZone
            ? ` The dump was written with SET TIME_ZONE='${r.time.dumpTimeZone}'.`
            : ""}
        </p>
        {r.time.linksNewerThanFirstClick > 0 ? (
          <p class="note warn">
            {r.time.linksNewerThanFirstClick === 1
              ? "1 link is newer than its first click."
              : `${n(r.time.linksNewerThanFirstClick)} links are newer than their first click.`}{" "}
            Check the MySQL time zone.
          </p>
        ) : null}
        {r.time.invalid.timestamp + r.time.invalid.clickTime > 0 ? (
          <p class="note warn">
            {count(r.time.invalid.timestamp, "link date", "link dates")} and{" "}
            {count(r.time.invalid.clickTime, "click time", "click times")} cannot be read, or are
            before 1970 or later than tomorrow. Such a link gets the date of its first click, or
            today. Such a click is not in the daily totals. It stays in the click count of its link.
          </p>
        ) : null}
        <SampleTable title="Links (timestamp)" samples={r.time.samples.url} />
        <SampleTable title="Click log (click_time)" samples={r.time.samples.log} />
      </section>

      {r.plugins.items.length > 0 ? (
        <section class="card stack" aria-labelledby="plugins-title">
          <h2 id="plugins-title">Active YOURLS plugins</h2>
          <TableWrap label="Active YOURLS plugins">
            <table>
              <thead>
                <tr>
                  <th scope="col">Plugin</th>
                  <th scope="col">Maps to</th>
                  <th scope="col">In CLCK</th>
                </tr>
              </thead>
              <tbody>
                {r.plugins.items.map((p) => (
                  <tr key={p.plugin}>
                    <td>{p.plugin}</td>
                    <td>
                      <span class={`badge ${p.status === "not_mapped" ? "warn" : "accent"}`}>
                        {PLUGIN_STATUS[p.status]}
                      </span>
                    </td>
                    <td>{p.feature || "Check what it did. Nothing is carried over."}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
          <p class="muted small">
            {n(mapped.length)} of {count(r.plugins.items.length, "plugin", "plugins")}{" "}
            {mapped.length === 1 ? "has" : "have"} a match in CLCK.
          </p>
        </section>
      ) : null}
    </>
  );
}

const PLUGIN_STATUS: Record<string, string> = {
  built_in: "Built in",
  later: "Later phase",
  setting: "A setting",
  not_needed: "Not needed",
  not_mapped: "No match",
};

function SampleTable(props: {
  title: string;
  samples: { keyword: string; dump: string | null; read: string | null; utc: string | null }[];
}) {
  if (props.samples.length === 0) return null;
  return (
    <TableWrap label={props.title}>
      <table>
        <caption>{props.title}</caption>
        <thead>
          <tr>
            <th scope="col">Keyword</th>
            <th scope="col">In the dump</th>
            <th scope="col">As YOURLS wrote it</th>
            <th scope="col">UTC</th>
          </tr>
        </thead>
        <tbody>
          {props.samples.map((s, i) => (
            <tr key={i}>
              <td>{s.keyword}</td>
              <td>{s.dump ?? "—"}</td>
              <td>{s.read ?? "Not a time"}</td>
              <td>{s.utc ? s.utc.replace("T", " ").replace(/\.000Z$/, "") : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

function CollisionTable(props: {
  dry: DryRunDone;
  form: Form;
  disabled: boolean;
  onChange: (patch: Partial<Form>) => void;
}) {
  const shown = props.dry.collisions.slice(0, GROUPS_SHOWN);
  const rest = props.dry.collisions.length - shown.length;
  return (
    <div class="stack-sm">
      <h3>The keyword that keeps each slug</h3>
      <TableWrap label="The keyword that keeps each slug">
        <table>
          <thead>
            <tr>
              <th scope="col">Slug</th>
              <th scope="col">Keeps the slug</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((g) => {
              const id = `import-keep-${g.slug}`;
              return (
                <tr key={g.slug}>
                  <td>
                    <label for={id}>{g.slug}</label>
                  </td>
                  <td>
                    <select
                      id={id}
                      class="select"
                      value={props.form.keep[g.slug] ?? g.keywords[0]}
                      disabled={props.disabled}
                      onChange={(e) =>
                        props.onChange({
                          keep: {
                            ...props.form.keep,
                            [g.slug]: (e.currentTarget as HTMLSelectElement).value,
                          },
                        })
                      }
                    >
                      {g.keywords.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
      {rest > 0 ? (
        <p class="muted small">
          {rest === 1
            ? "The other group keeps its first keyword in the dump."
            : `The other ${n(rest)} groups keep their first keyword in the dump.`}{" "}
          The CSV report lists them.
        </p>
      ) : null}
    </div>
  );
}
