import {
  type BitlyDetectResult,
  type BitlySettings,
  detect as bitlyDetect,
  dryRun as bitlyDryRun,
  fingerprintSettings as bitlyFingerprintSettings,
} from "../../../shared/importers/bitly/index";
import {
  type CsvDetectResult,
  type CsvSettings,
  detect as csvDetect,
  dryRun as csvDryRun,
  fingerprintSettings as csvFingerprintSettings,
  writeLinksImport,
} from "../../../shared/importers/csv/index";
import {
  type LinksDryRun,
  type LinksDryRunReport,
  LinksFileError,
  type LinksRunReport,
  linksDryRunCsv,
  linksRunReport,
  safetyHashesPerRun,
} from "../../../shared/importers/csv/report";
import { CSV_LIMITS, CsvError, decodeUtf8 } from "../../../shared/importers/csv-reader";
import { DayOrderConflict } from "../../../shared/importers/dates";
import { Fingerprint } from "../../../shared/importers/fingerprint";
import type { PlanCollision } from "../../../shared/importers/plan";
import type {
  DayTotal,
  DimTotal,
  ExistingLink,
  ImportContext,
  ImportLink,
  ImportSummary,
  LinkImportKind,
  LinkWriteResult,
} from "../../../shared/importers/types";
import { type CollisionGroup, collisionGroups } from "../../../shared/importers/yourls/collisions";
import { type DetectResult, detect } from "../../../shared/importers/yourls/detect";
import {
  dryRun,
  fingerprintSettings,
  writeImport,
  type YourlsDryRun,
  type YourlsSettings,
} from "../../../shared/importers/yourls/index";
import { type DryRunReport, dryRunCsv } from "../../../shared/importers/yourls/report";

/**
 * The imports in the browser (docs/plan-phase-2.md, Task 12, Q42, and docs/plan-phase-5.md,
 * Task 6): a YOURLS dump, a Bitly export, or a CSV file. This runs in the module Web Worker of
 * admin/src/import-worker.ts, so the tab stays usable with a large file. It reads the file in
 * chunks of 1 MiB (never the whole file at once), computes the fingerprint from the same
 * bytes, and keeps the dry run for the import. The messages carry the kind, and the engine
 * picks the importer.
 *
 * The file never leaves the computer. The worker makes no request itself: each batch goes to
 * the page, which sends it to the admin API. The importers read no IP column (a CSV or Bitly
 * importer reads only the cells of the columns that it knows), so no batch and no report has
 * an IP address.
 */

export const READ_CHUNK = 1024 * 1024;

export interface DryRunDone {
  report: DryRunReport;
  fingerprint: string;
  /** Every group, not only the first 200 of the report. */
  collisions: CollisionGroup[];
  /** Links that the import sends (create, rename, match), and the total rows of the dump. */
  linksTotal: number;
  totalsTotal: number;
  fileName: string;
  fileSize: number;
}

/** The header of a CSV file or of a Bitly export, for the settings. */
export type LinksDetected =
  | { kind: "csv"; csv: CsvDetectResult }
  | { kind: "bitly"; bitly: BitlyDetectResult };

/** The settings of a link-only kind. */
export type LinksSettings =
  | { kind: "csv"; settings: CsvSettings }
  | { kind: "bitly"; settings: BitlySettings };

/** The dry run of a CSV file or a Bitly export. */
export interface LinksDryRunDone {
  kind: LinkImportKind;
  report: LinksDryRunReport;
  /** What the run keeps of the dry run: numbers only (the start of a run sends it). */
  runReport: LinksRunReport;
  fingerprint: string;
  /** Every case collision group, not only the first 200 of the report. */
  collisions: PlanCollision[];
  /** Links that the import sends (create, rename, match). */
  linksTotal: number;
  fileName: string;
  fileSize: number;
}

/** YOURLS keyword numbers of the domain (Q54), as the admin API gives them. */
export interface ReservationText {
  nextId: string;
  convert: 36 | 62;
}

export type ToWorker =
  | { type: "detect"; file: Blob }
  | { type: "detectLinks"; kind: LinkImportKind; file: Blob }
  | {
      type: "dryRun";
      file: Blob;
      fileName: string;
      settings: YourlsSettings;
      caseSensitive: boolean;
      existing: [string, ExistingLink][];
      now: number;
    }
  | {
      type: "dryRunLinks";
      file: Blob;
      fileName: string;
      settings: LinksSettings;
      caseSensitive: boolean;
      existing: [string, ExistingLink][];
      now: number;
      /** The hostname of the domain: the default short domain of a Bitly file. */
      hostname: string;
      reservation: ReservationText | null;
      /**
       * The install has a write budget (`freePlanValues` of `GET /me`): the Safe Browsing
       * estimate uses the share of a checks run with the Free plan values, else the Paid one.
       */
      freePlanValues: boolean;
    }
  | { type: "csv" }
  | { type: "import"; skipTotalsRows: number }
  | { type: "reply"; call: number; value: LinkWriteResult[] | null }
  | { type: "replyError"; call: number; error: WriteFailure };

/**
 * A step that did not end well. `code` `file` is a file that breaks a rule of its format (a
 * CsvError, a LinksFileError, or a DayOrderConflict): the screen shows it at the file field.
 */
export interface WriteFailure {
  status: number;
  code: string;
  message: string;
  retryAt?: string;
}

export type WriteRequest =
  | { kind: "links"; start: number; links: ImportLink[] }
  | { kind: "totals"; start: number; end: number; days: DayTotal[]; dims: DimTotal[] };

export type FromWorker =
  | { type: "progress"; read: number; total: number }
  | { type: "detected"; result: DetectResult }
  | { type: "detectedLinks"; result: LinksDetected }
  | { type: "dryRunDone"; result: DryRunDone }
  | { type: "linksDryRunDone"; result: LinksDryRunDone }
  | { type: "csv"; text: string }
  | { type: "write"; call: number; request: WriteRequest }
  | { type: "imported"; summary: ImportSummary }
  | { type: "failed"; error: WriteFailure };

/** Reads a file in chunks of bytes, and gives each chunk to `onBytes` first. */
export async function* readBytes(
  file: Blob,
  onBytes: (bytes: Uint8Array, read: number) => Promise<void> | void,
): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < file.size; offset += READ_CHUNK) {
    const bytes = new Uint8Array(await file.slice(offset, offset + READ_CHUNK).arrayBuffer());
    await onBytes(bytes, offset + bytes.length);
    yield bytes;
  }
}

/** Reads a file as text in chunks, and gives each chunk's bytes to `onBytes` first. */
export async function* readChunks(
  file: Blob,
  onBytes: (bytes: Uint8Array, read: number) => Promise<void> | void,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  for await (const bytes of readBytes(file, onBytes)) {
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

/**
 * The text of a CSV file or a Bitly export: strict UTF-8 (`decodeUtf8`, Q134). The admin
 * refuses a file over 64 MB before it reads a byte of it.
 */
function readUtf8(
  file: Blob,
  onBytes: (bytes: Uint8Array, read: number) => Promise<void> | void,
): () => AsyncIterable<string> {
  if (file.size > CSV_LIMITS.fileBytes) throw new CsvError("file_too_large", null);
  return () => decodeUtf8(readBytes(file, onBytes));
}

/** The message handler of the worker. `post` sends a message to the page. */
export function createEngine(post: (message: FromWorker) => void) {
  let dry: { kind: "yourls"; dry: YourlsDryRun } | { kind: "links"; dry: LinksDryRun } | null =
    null;
  let nextCall = 1;
  const pending = new Map<
    number,
    { resolve: (v: LinkWriteResult[] | null) => void; reject: (e: unknown) => void }
  >();

  class Failure extends Error {
    readonly failure: WriteFailure;
    constructor(failure: WriteFailure) {
      super(failure.message);
      this.failure = failure;
    }
  }

  /** Asks the page to send a batch, and waits for the answer. */
  const write = (request: WriteRequest) =>
    new Promise<LinkWriteResult[] | null>((resolve, reject) => {
      const call = nextCall++;
      pending.set(call, { resolve, reject });
      post({ type: "write", call, request });
    });

  const fail = (error: unknown) => {
    let failure: WriteFailure;
    if (error instanceof Failure) failure = error.failure;
    else if (
      error instanceof CsvError ||
      error instanceof LinksFileError ||
      error instanceof DayOrderConflict
    ) {
      // A fixed text with a line number or a limit, never a piece of the file.
      failure = { status: 0, code: "file", message: error.message };
    } else {
      failure = {
        status: 0,
        code: "worker",
        message: error instanceof Error ? error.message : "The import stopped.",
      };
    }
    post({ type: "failed", error: failure });
  };

  const progress = (file: Blob) => (_bytes: Uint8Array, read: number) =>
    post({ type: "progress", read, total: file.size });

  return async (message: ToWorker): Promise<void> => {
    switch (message.type) {
      case "detect": {
        try {
          const file = message.file;
          const result = await detect(() => readChunks(file, progress(file)));
          post({ type: "detected", result });
        } catch (error) {
          fail(error);
        }
        return;
      }
      case "detectLinks": {
        try {
          const input = readUtf8(message.file, progress(message.file));
          const result: LinksDetected =
            message.kind === "csv"
              ? { kind: "csv", csv: await csvDetect(input) }
              : { kind: "bitly", bitly: await bitlyDetect(input) };
          post({ type: "detectedLinks", result });
        } catch (error) {
          fail(error);
        }
        return;
      }
      case "dryRun": {
        try {
          dry = null;
          const { file, settings } = message;
          const context: ImportContext = {
            caseSensitive: message.caseSensitive,
            existing: new Map(message.existing),
            now: message.now,
          };
          const fp = new Fingerprint();
          const result = await dryRun(
            () =>
              readChunks(file, async (bytes, read) => {
                await fp.update(bytes);
                post({ type: "progress", read, total: file.size });
              }),
            settings,
            context,
          );
          const fingerprint = await fp.digest(fingerprintSettings(settings, context));
          dry = { kind: "yourls", dry: result };
          const c = result.report.counts;
          post({
            type: "dryRunDone",
            result: {
              report: result.report,
              fingerprint,
              collisions: collisionGroups(result, message.caseSensitive),
              linksTotal: c.create + c.rename + c.match,
              totalsTotal: result.totalsTotal,
              fileName: message.fileName,
              fileSize: file.size,
            },
          });
        } catch (error) {
          fail(error);
        }
        return;
      }
      case "dryRunLinks": {
        try {
          dry = null;
          const { file, settings } = message;
          const r = message.reservation;
          const context: ImportContext = {
            caseSensitive: message.caseSensitive,
            existing: new Map(message.existing),
            now: message.now,
            hostname: message.hostname,
            reservation:
              r && /^\d{1,30}$/.test(r.nextId)
                ? { nextId: BigInt(r.nextId), convert: r.convert }
                : null,
          };
          const fp = new Fingerprint();
          const input = readUtf8(file, async (bytes, read) => {
            await fp.update(bytes);
            post({ type: "progress", read, total: file.size });
          });
          // The fingerprint is the chain over the bytes of this one read, and the settings.
          let result: LinksDryRun;
          let fpSettings: unknown;
          // The estimate of the Safe Browsing checks, with the plan values of this install.
          const limits = { safetyHashesPerRun: safetyHashesPerRun(message.freePlanValues) };
          if (settings.kind === "csv") {
            result = await csvDryRun(input, settings.settings, context, limits);
            fpSettings = csvFingerprintSettings(settings.settings, context);
          } else {
            result = await bitlyDryRun(input, settings.settings, context, limits);
            fpSettings = bitlyFingerprintSettings(settings.settings, context);
          }
          const fingerprint = await fp.digest(fpSettings);
          dry = { kind: "links", dry: result };
          post({
            type: "linksDryRunDone",
            result: {
              kind: settings.kind,
              report: result.report,
              runReport: linksRunReport(result.report),
              fingerprint,
              collisions: result.collisions,
              linksTotal: result.links.length,
              fileName: message.fileName,
              fileSize: file.size,
            },
          });
        } catch (error) {
          fail(error);
        }
        return;
      }
      case "csv": {
        if (!dry) return fail(new Error("Run the dry run first."));
        post({
          type: "csv",
          text:
            dry.kind === "yourls"
              ? dryRunCsv(dry.dry.report, dry.dry.links)
              : linksDryRunCsv(dry.dry),
        });
        return;
      }
      case "import": {
        if (!dry) return fail(new Error("Run the dry run first."));
        try {
          const writeLinks = async (batch: { start: number; links: ImportLink[] }) =>
            (await write({ kind: "links", start: batch.start, links: batch.links })) ?? [];
          const summary =
            dry.kind === "links"
              ? await writeLinksImport(dry.dry, {
                  writeLinks,
                  writeTotals: async () => {
                    throw new Error("A CSV or Bitly import has no click totals.");
                  },
                })
              : await writeImport(
                  dry.dry,
                  {
                    writeLinks,
                    writeTotals: async (batch) => {
                      await write({
                        kind: "totals",
                        start: batch.start,
                        end: batch.end,
                        days: batch.days,
                        dims: batch.dims,
                      });
                    },
                  },
                  { skipTotalsRows: message.skipTotalsRows },
                );
          post({ type: "imported", summary });
        } catch (error) {
          fail(error);
        }
        return;
      }
      case "reply": {
        pending.get(message.call)?.resolve(message.value);
        pending.delete(message.call);
        return;
      }
      case "replyError": {
        pending.get(message.call)?.reject(new Failure(message.error));
        pending.delete(message.call);
        return;
      }
    }
  };
}
