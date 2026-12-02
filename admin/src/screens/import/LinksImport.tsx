import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useLocation } from "preact-iso";
import { CSV_LIMITS, CsvError } from "../../../../shared/importers/csv-reader";
import { TimeZone } from "../../../../shared/importers/timezone";
import type { LinkImportKind, LinkWriteResult } from "../../../../shared/importers/types";
import { apiFetch, errorMessage } from "../../api/client";
import { TypedConfirmDialog } from "../../components/dialog";
import { ErrorSummary, Field, type Problem } from "../../components/forms";
import type { LinksDetected, LinksDryRunDone, WriteRequest } from "../../import/engine";
import { ImportFailure } from "../../import/worker-client";
import { useApp } from "../../state";
import type { SourceProps } from "../Import";
import { BitlySettingsFields } from "./BitlySettings";
import { CsvSettingsFields } from "./CsvSettings";
import { LinksDryRunResult } from "./LinksDryRun";
import { DEFAULT_LINKS_FORM, formOfRun, type LinksForm, settingsOf } from "./links-form";
import {
  type ClickChoice,
  count,
  DomainSelect,
  downloadText,
  failureOf,
  type ImportState,
  ImportSteps,
  loadExisting,
  NO_FILE,
  n,
  OPEN,
  OpenRunNote,
  type Progress,
  ProgressNote,
  type RunView,
  SourceChoice,
  StopDialog,
  size,
  stopImportRun,
  time,
  timeZones,
  useImportSession,
} from "./shared";

/**
 * The import of a Bitly export or a CSV file (docs/plan-phase-5.md, section 3 and Task 6).
 * Owner only. The file is read in this browser, in the import Web Worker, with the strict CSV
 * reader: it is never uploaded, and the cells of a column that the importer does not read (an
 * IP address column, for example) are never read. The dry run writes nothing. The import
 * sends batches of at most 100 links inside the write budget of the day; at the limit, the run
 * pauses and goes on the next day with Resume. "Stop this import" ends an open run.
 */

type Outcome =
  | {
      kind: "done";
      links: { created: number; matched: number; kept: number; refused: number };
      tagsOverLimit: number;
    }
  | { kind: "budget"; retryAt: string | null }
  | { kind: "paused" }
  | { kind: "stopped" }
  | { kind: "error"; message: string };

/** The name of an import of each kind, in a sentence. */
const IMPORT_NAME: Record<LinkImportKind, string> = { csv: "CSV import", bitly: "Bitly import" };

const FILE_LABEL: Record<LinkImportKind, string> = {
  csv: "CSV file",
  bitly: "Bitly export (CSV file)",
};

const NOT_IMPORTED: Record<LinkImportKind, string> = {
  csv: "Columns other than slug, destination, title, tags, created_at, clicks, and note are not read. There are no clicks for each day: a click count goes into Clicks, all time.",
  bitly:
    "Bitly's export has no tags, no clicks for each day, and no click log. The link reports of an imported link start empty; its click count goes into Clicks, all time.",
};

export function LinksImport(props: SourceProps & { kind: LinkImportKind }) {
  const { me, toast } = useApp();
  const { route } = useLocation();
  const { domain, kind } = props;
  const [state, setState] = useState<ImportState | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [detected, setDetected] = useState<LinksDetected | null>(null);
  const [form, setForm] = useState<LinksForm>(() =>
    props.goOn?.kind === kind ? formOfRun(props.goOn) : DEFAULT_LINKS_FORM,
  );
  const [dry, setDry] = useState<LinksDryRunDone | null>(null);
  const [dryKey, setDryKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [askReset, setAskReset] = useState(false);
  const [stopping, setStopping] = useState<RunView | null>(null);
  const importSession = useImportSession();
  const resetAnswer = useRef<((typed: string | null) => void) | null>(null);
  const pauseAsked = useRef(false);
  const zones = useMemo(timeZones, []);
  // The plan values of the install (`GET /me`): the estimates of the dry run use them.
  const freePlan = me.freePlanValues !== false;

  const worker = importSession.worker;
  // "Go on with it" from the screen of another source: the file comes next.
  useEffect(() => {
    if (props.goOn?.kind === kind) document.getElementById("import-file")?.focus();
  }, []);

  const loadState = async () => {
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
  }, [domain.id]);

  const openRun = state?.runs.find((r) => OPEN.has(r.status)) ?? null;
  const defaultClicks: ClickChoice =
    detected?.kind === "csv"
      ? detected.csv.clicks
      : detected?.kind === "bitly"
        ? detected.bitly.clicks
        : "keep";
  const groups = dry?.collisions ?? [];
  const linksSettings = settingsOf(kind, form, groups, defaultClicks);
  const key = JSON.stringify([domain.id, linksSettings]);
  const current = dry !== null && dryKey === key;
  const resumable =
    current && openRun !== null && openRun.kind === kind && openRun.fingerprint === dry.fingerprint;
  const step =
    outcome?.kind === "done" ? 4 : busy === "import" || resumable ? 3 : dry ? 2 : file ? 1 : 0;
  const hosts = detected?.kind === "bitly" ? detected.bitly.hosts : [];
  const disabled = busy !== null;
  const unpicked = groups.filter((g) => !g.keywords.includes(form.keep[g.slug] ?? "\u0000"));

  // The error summary stays until the next dry run or start, as the owner fixes each field.
  const update = (patch: Partial<LinksForm>) => setForm((f) => ({ ...f, ...patch }));

  const onReadProgress = (read: number, total: number) =>
    setProgress({ label: "Reading the file", value: read, max: Math.max(total, 1) });

  /** A file that breaks a rule of its format: shown at the file field and in the summary. */
  const showFileError = (message: string) => {
    setFileError(message);
    setProblems([{ field: "import-file", message }]);
  };

  const chooseFile = async (chosen: File | null) => {
    setFile(chosen);
    setDry(null);
    setDetected(null);
    setOutcome(null);
    setProblem(null);
    setFileError(null);
    setProblems([]);
    if (!chosen) return;
    // The admin refuses a file over 64 MB before it reads it (Q134).
    if (chosen.size > CSV_LIMITS.fileBytes) {
      showFileError(new CsvError("file_too_large", null).message);
      return;
    }
    setBusy("detect");
    const w = worker();
    w.onProgress = onReadProgress;
    try {
      const found = await w.detectLinks(kind, chosen);
      importSession.ok();
      setDetected(found);
      if (found.kind === "bitly" && form.host === "") {
        // The default short domain is the CLCK domain's own name, when the file has it.
        if (found.bitly.hosts.some((h) => h.host === domain.hostname)) {
          setForm((f) => ({ ...f, host: domain.hostname }));
        }
      }
    } catch (e) {
      // A worker that failed is ended here, so choosing the file again makes a new one.
      const f = importSession.failed(e);
      if (f.code === "file") showFileError(f.message);
      else setProblem(f.message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  /** The problems of the form before a dry run, each with its field. */
  const formProblems = (): Problem[] => {
    const out: Problem[] = [];
    if (fileError) out.push({ field: "import-file", message: fileError });
    if (kind === "csv" && !TimeZone.parse(form.timeZone.trim())) {
      out.push({
        field: "import-time-zone",
        message: "Enter a time zone, such as UTC or America/Chicago.",
      });
    }
    if (kind === "bitly" && hosts.length > 0 && !hosts.some((h) => h.host === form.host)) {
      out.push({
        field: "import-host-0",
        message: "Choose the short domain of the links to import.",
      });
    }
    return out;
  };

  const runDryRun = async (event?: Event) => {
    event?.preventDefault();
    // The button stays focusable while a step runs (`aria-disabled`), so the guard is here.
    if (busy !== null) return;
    if (!file) {
      // The button is on before a file is chosen, and says what is missing, at the field.
      setProblems([]);
      setFileError(NO_FILE);
      document.getElementById("import-file")?.focus();
      return;
    }
    const found = formProblems();
    setProblems(found);
    if (found.length > 0) return;
    setBusy("dryRun");
    setOutcome(null);
    setProblem(null);
    const w = worker();
    w.onProgress = onReadProgress;
    try {
      // The tags of the links are read only when the dry run uses them (each is a row read).
      const existing = await loadExisting(domain.id, {
        tags: linksSettings.kind === "csv" && linksSettings.settings.addTags === true,
      });
      const result = await w.dryRunLinks({
        file,
        settings: linksSettings,
        caseSensitive: domain.caseSensitive,
        existing,
        hostname: domain.hostname,
        reservation: state?.yourls ?? null,
        freePlanValues: freePlan,
      });
      // The key of the settings that this dry run used. A first dry run that finds case
      // collisions blocks the import: the owner picks for each group, and runs it again.
      importSession.ok();
      setDry(result);
      setDryKey(key);
      await loadState();
    } catch (e) {
      const f = importSession.failed(e);
      if (f.code === "file") showFileError(f.message);
      else setProblem(f.message);
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const downloadCsv = async () => {
    try {
      downloadText(`${kind}-dry-run.csv`, await worker().csv());
    } catch (e) {
      setProblem(errorMessage(e));
    }
  };

  const fail = (e: unknown) => {
    const f = failureOf(e).failure;
    if (f.code === "reauth_required") setReauth(true);
    else if (f.code === "budget_reached")
      setOutcome({ kind: "budget", retryAt: f.retryAt ?? null });
    else if (f.code === "paused") setOutcome({ kind: "paused" });
    else {
      // A worker that failed held the dry run: it is gone, and the next dry run makes a new one.
      const lost = importSession.failed(e);
      if (lost.workerLost) setDry(null);
      setOutcome({ kind: "error", message: lost.message });
    }
  };

  /** Asks for the domain name before `reset`. Resolves with the typed name, or null. */
  const askName = () =>
    new Promise<string | null>((resolve) => {
      resetAnswer.current = resolve;
      setAskReset(true);
    });

  /** What stops "Start import": each with the field that fixes it. */
  const startProblems = (): Problem[] => {
    if (!dry) return [{ field: "import-file", message: "Run the dry run first." }];
    if (!current) {
      return [
        {
          field: "import-dry-run",
          message: "The settings changed. Run the dry run again before you import.",
        },
      ];
    }
    const out: Problem[] = [];
    for (const g of unpicked) {
      out.push({
        field: `import-keep-${groups.indexOf(g)}`,
        message: `Choose the one that keeps the slug ${g.slug}.`,
      });
    }
    for (const b of dry.report.blockers) {
      if (b === "case_collisions" && unpicked.length > 0) continue;
      if (b === "case_collisions") {
        out.push({
          field: "import-dry-run",
          message: "Run the dry run again with the picks of the case collisions.",
        });
      } else if (b === "time_zone") {
        out.push({
          field: "import-time-zone",
          message: "Enter a time zone, such as UTC or America/Chicago.",
        });
      } else {
        out.push({
          field: hosts.length > 0 ? "import-host-0" : "import-file",
          message: "No link of the file is on the short domain of this import. Choose another one.",
        });
      }
    }
    return out;
  };

  const runImport = async () => {
    const found = startProblems();
    setProblems(found);
    if (found.length > 0 || !dry) return;
    setOutcome(null);
    setProblem(null);
    setReauth(false);
    try {
      // The open run of this file goes on. Else a new run starts (a fresh sign-in is needed).
      let run: RunView;
      if (resumable && openRun) {
        run = openRun;
      } else {
        let confirm: string | null = null;
        if (linksSettings.settings.clicks === "reset") {
          confirm = await askName();
          if (confirm === null) return;
        }
        setBusy("import");
        const maxRows = Number.parseInt(form.maxRows, 10);
        const started = await apiFetch<{ run: RunView }>(`/domains/${domain.id}/import/runs`, {
          body: {
            kind,
            fingerprint: dry.fingerprint,
            settings: {
              ...linksSettings.settings,
              maxRowsPerDay: Number.isFinite(maxRows) ? maxRows : 0,
            },
            report: dry.runReport,
            linksTotal: dry.linksTotal,
            totalsTotal: 0,
            ...(confirm === null ? {} : { confirm }),
          },
        });
        run = started.run;
      }
      setBusy("import");
      pauseAsked.current = false;

      // The batches. The worker plans them; this page sends them.
      let linksDone = 0;
      let tagsOverLimit = 0;
      const show = () =>
        setProgress({ label: "Links", value: linksDone, max: Math.max(dry.linksTotal, 1) });
      show();
      const send = async (request: WriteRequest): Promise<LinkWriteResult[] | null> => {
        if (pauseAsked.current) {
          throw new ImportFailure({ status: 0, code: "paused", message: "The import is paused." });
        }
        if (request.kind !== "links") throw new Error("A CSV or Bitly import has no totals.");
        try {
          const r = await apiFetch<{ results: LinkWriteResult[] }>(
            `/domains/${domain.id}/import/runs/${run.id}/links`,
            { body: { start: request.start, links: request.links } },
          );
          linksDone = request.start + request.links.length;
          tagsOverLimit += r.results.filter((x) => x.tagsOverLimit).length;
          show();
          return r.results;
        } catch (e) {
          throw failureOf(e);
        }
      };
      const summary = await worker().import(0, send);
      setProgress({ label: "Finishing", value: 0, max: 1 });
      let cursor: string | null = null;
      for (let i = 0; i < 100; i++) {
        const r: { done: boolean; cursor: string | null } = await apiFetch(
          `/domains/${domain.id}/import/runs/${run.id}/finish`,
          { body: { cursor } },
        );
        if (r.done) break;
        cursor = r.cursor;
      }
      setOutcome({ kind: "done", links: summary.links, tagsOverLimit });
      toast("The import is done.");
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      setProgress(null);
      await loadState();
    }
  };

  /** "Stop this import": a fresh session, and the audit row first (on the server). */
  const stopRun = async () => {
    const run = stopping;
    setStopping(null);
    if (!run) return;
    setBusy("stop");
    setOutcome(null);
    setReauth(false);
    try {
      await stopImportRun(domain.id, run.id);
      setOutcome({ kind: "stopped" });
      toast("The import is stopped.");
      // The button had the focus, and it is gone with the run: the heading takes it.
      document.getElementById("page-title")?.focus();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      await loadState();
    }
  };

  const goOn = (run: RunView) => {
    if (run.kind !== kind) {
      props.onGoOn(run);
      return;
    }
    setForm(formOfRun(run));
    setDry(null);
    document.getElementById("import-file")?.focus();
  };

  const signInAgain = async () => {
    try {
      await apiFetch("/auth/sign-out", { body: {} });
    } finally {
      route("/login?next=/admin/import");
    }
  };

  const report = current ? dry?.report : null;
  const hostError = problems.find((p) => p.field === "import-host-0")?.message ?? null;
  const zoneError = problems.find((p) => p.field === "import-time-zone")?.message ?? null;
  const resetList = dry?.report.offsets.items.filter((o) => o.new === 0) ?? [];

  return (
    <>
      <ErrorSummary problems={problems} />
      <ImportSteps step={step} />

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
      <ProgressNote progress={progress} />
      {busy === "import" ? (
        <div>
          <button
            type="button"
            class="button"
            onClick={() => {
              pauseAsked.current = true;
            }}
          >
            Pause after this batch
          </button>
        </div>
      ) : null}

      {openRun ? (
        <OpenRunNote
          run={openRun}
          kind={kind}
          disabled={disabled}
          onGoOn={goOn}
          onStop={setStopping}
        />
      ) : null}

      <div class="import-layout">
        <div class="stack import-main">
          <form class="card stack" onSubmit={runDryRun} noValidate>
            <h2>Source</h2>
            <DomainSelect
              domains={props.domains}
              value={domain.id}
              disabled={disabled}
              onChange={props.onDomain}
            />
            <SourceChoice
              value={kind}
              disabled={disabled}
              focus={props.sourceFocus}
              onChange={props.onSource}
            />
            <Field
              id="import-file"
              label={FILE_LABEL[kind]}
              hint="The file is read in this browser. It is not uploaded. It must be UTF-8 text with commas between the cells, at most 64 MB."
              error={fileError}
            >
              {(aria) => (
                <input
                  {...aria}
                  type="file"
                  class="input"
                  accept=".csv,text/csv,text/plain"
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
                {detected?.kind === "bitly"
                  ? ` · ${count(detected.bitly.rows, "row", "rows")} of a Bitly export`
                  : ""}
              </p>
            ) : null}

            <h2>Settings</h2>
            {kind === "csv" ? (
              <CsvSettingsFields
                detected={detected?.kind === "csv" ? detected.csv : null}
                form={form}
                defaultClicks={defaultClicks}
                zones={zones}
                timeZoneError={zoneError}
                disabled={disabled}
                onChange={update}
              />
            ) : (
              <BitlySettingsFields
                detected={detected?.kind === "bitly" ? detected.bitly : null}
                form={form}
                defaultClicks={defaultClicks}
                hostname={domain.hostname}
                hostError={hostError}
                disabled={disabled}
                onChange={update}
              />
            )}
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
                <strong>Only the columns that CLCK knows are read.</strong> The cells of other
                columns, such as an IP address, are never read and never leave this browser.
              </p>
            </div>
            <div class="cluster">
              <button
                type="submit"
                id="import-dry-run"
                class="button primary"
                aria-disabled={disabled ? "true" : undefined}
              >
                {dry ? "Run the dry run again" : "Run the dry run"}
              </button>
              <span class="muted small">The dry run writes nothing.</span>
            </div>
          </form>

          {dry ? (
            <LinksDryRunResult
              dry={dry}
              current={current}
              form={form}
              caseSensitive={domain.caseSensitive}
              safeBrowsing={me.safeBrowsing === true}
              freePlan={freePlan}
              disabled={disabled}
              onChange={update}
            />
          ) : null}
        </div>

        <aside class="stack import-side" aria-label="Next">
          <div class="card stack">
            <h2>Next</h2>
            <p>
              Import is safe to run again. Links are matched on the domain and the slug, and only
              links of an earlier {IMPORT_NAME[kind]} change: their click count and date.
            </p>
            {report ? (
              <p class="muted small">
                {count(dry?.linksTotal ?? 0, "link", "links")} to send, about{" "}
                {count(report.writes.rows, "row", "rows")} to write.
                {state?.budget.allowed !== null && state?.budget.allowed !== undefined
                  ? ` Today the import can write ${count(state.budget.allowed, "row", "rows")}; the limit resets at ${time(state.budget.resetsAt)} UTC.`
                  : " The write budget is off, so there is no daily limit."}
              </p>
            ) : null}
            <button
              type="button"
              class="button primary big"
              disabled={disabled || !dry}
              onClick={() => void runImport()}
            >
              {resumable ? "Resume the import" : "Start import"}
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
            <p class="muted small">{NOT_IMPORTED[kind]}</p>
          </div>
        </aside>
      </div>

      <TypedConfirmDialog
        open={askReset}
        title={`Set the click counts of this file to 0 on ${domain.hostname}?`}
        expected={domain.hostname}
        confirmLabel="Set to 0 and import"
        onConfirm={(typed) => {
          setAskReset(false);
          resetAnswer.current?.(typed);
          resetAnswer.current = null;
        }}
        onClose={() => {
          setAskReset(false);
          resetAnswer.current?.(null);
          resetAnswer.current = null;
        }}
      >
        <p>
          Only links that an earlier {IMPORT_NAME[kind]} made, and that are in this file, change,
          also a link whose destination you changed in CLCK. Links of other imports, and links made
          in CLCK, keep their numbers.
        </p>
        {resetList.length > 0 ? (
          <>
            <p>{count(dry?.report.offsets.total ?? 0, "link goes to 0:", "links go to 0:")}</p>
            <ul class="import-list">
              {resetList.map((o) => (
                <li key={o.slug}>
                  {o.slug}: {o.old === null ? "its count" : n(o.old)} → 0
                </li>
              ))}
            </ul>
            {(dry?.report.offsets.total ?? 0) > resetList.length ? (
              <p class="muted small">The dry-run report lists the others.</p>
            ) : null}
          </>
        ) : (
          <p>No link of this file has a click count to set to 0. New links start at 0.</p>
        )}
      </TypedConfirmDialog>
      <StopDialog
        run={stopping}
        hostname={domain.hostname}
        onConfirm={() => void stopRun()}
        onClose={() => setStopping(null)}
      />
    </>
  );
}

function OutcomeNote(props: { outcome: Outcome | null }) {
  const o = props.outcome;
  if (!o) return null;
  if (o.kind === "done") {
    const l = o.links;
    return (
      <div class="note ok stack-sm" role="status">
        <p>
          <strong>The import is done.</strong> {count(l.created, "link is new", "links are new")},{" "}
          {count(l.matched, "was already imported", "were already imported")}
          {l.kept > 0
            ? `, ${count(l.kept, "slug is another link", "slugs are other links")} (kept)`
            : ""}
          {l.refused > 0 ? `, ${count(l.refused, "link was refused", "links were refused")}` : ""}.
        </p>
        {o.tagsOverLimit > 0 ? (
          <p>
            {count(o.tagsOverLimit, "link keeps its tags", "links keep their tags")}: with the tags
            of the file, it would have more than 20.
          </p>
        ) : null}
        <p>
          Verify a few links in the <a href="/admin/links">links list</a>. Then point the domain to
          CLCK, as in docs/setup.md, "Add more domains".
        </p>
      </div>
    );
  }
  if (o.kind === "budget") {
    return (
      <div class="note warn" role="alert">
        <p>
          Today's limit is reached, and the import is paused.
          {o.retryAt ? ` The limit resets at ${time(o.retryAt)} UTC.` : ""} Come back then, choose
          the same file with the same settings, run the dry run, and select Resume the import.
        </p>
      </div>
    );
  }
  if (o.kind === "paused") {
    return (
      <p class="note warn" role="status">
        The import is paused. Select Resume the import to go on.
      </p>
    );
  }
  if (o.kind === "stopped") {
    return (
      <p class="note ok" role="status">
        The import is stopped. Its links stay.
      </p>
    );
  }
  return (
    <p class="error-text" role="alert">
      {o.message}
    </p>
  );
}
