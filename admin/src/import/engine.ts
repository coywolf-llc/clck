import { Fingerprint } from "../../../shared/importers/fingerprint";
import type {
  DayTotal,
  DimTotal,
  ExistingLink,
  ImportContext,
  ImportLink,
  ImportSummary,
  LinkWriteResult,
} from "../../../shared/importers/types";
import { type DetectResult, detect } from "../../../shared/importers/yourls/detect";
import {
  dryRun,
  fingerprintSettings,
  writeImport,
  type YourlsDryRun,
  type YourlsSettings,
} from "../../../shared/importers/yourls/index";
import { type DryRunReport, dryRunCsv } from "../../../shared/importers/yourls/report";
import { slugProblem } from "../../../shared/slug";

/**
 * The YOURLS import in the browser (docs/plan-phase-2.md, Task 12, Q42). This runs in the
 * module Web Worker of admin/src/import-worker.ts, so the tab stays usable with a large
 * dump. It reads the file in chunks of 1 MiB (never the whole file at once), computes the
 * fingerprint from the same bytes, and keeps the dry run for the import.
 *
 * The file never leaves the computer. The worker makes no request itself: each batch goes to
 * the page, which sends it to the admin API. The importer core reads no IP column, and the
 * user agent only for the bot flag, so no batch and no report has an IP address.
 */

export const READ_CHUNK = 1024 * 1024;

/** A case collision group: keywords that are the same in lowercase. */
export interface CollisionGroup {
  slug: string;
  keywords: string[];
}

export interface DryRunDone {
  report: DryRunReport;
  fingerprint: string;
  /** Every group, not only the first 200 of the report. */
  collisions: CollisionGroup[];
  /** Links that the import sends (create, rename, match), and their total rows. */
  linksTotal: number;
  totalsTotal: number;
  fileName: string;
  fileSize: number;
}

export type ToWorker =
  | { type: "detect"; file: Blob }
  | {
      type: "dryRun";
      file: Blob;
      fileName: string;
      settings: YourlsSettings;
      caseSensitive: boolean;
      existing: [string, ExistingLink][];
      now: number;
    }
  | { type: "csv" }
  | { type: "import"; skipTotalsRows: number }
  | { type: "reply"; call: number; value: LinkWriteResult[] | null }
  | { type: "replyError"; call: number; error: WriteFailure };

/** A batch that the API did not take. */
export interface WriteFailure {
  status: number;
  code: string;
  message: string;
  retryAt?: string;
}

export type WriteRequest =
  | { kind: "links"; start: number; links: ImportLink[] }
  | { kind: "totals"; start: number; days: DayTotal[]; dims: DimTotal[] };

export type FromWorker =
  | { type: "progress"; read: number; total: number }
  | { type: "detected"; result: DetectResult }
  | { type: "dryRunDone"; result: DryRunDone }
  | { type: "csv"; text: string }
  | { type: "write"; call: number; request: WriteRequest }
  | { type: "imported"; summary: ImportSummary }
  | { type: "failed"; error: WriteFailure };

/** Reads a file as text in chunks, and gives each chunk's bytes to `onBytes` first. */
export async function* readChunks(
  file: Blob,
  onBytes: (bytes: Uint8Array, read: number) => Promise<void> | void,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  for (let offset = 0; offset < file.size; offset += READ_CHUNK) {
    const bytes = new Uint8Array(await file.slice(offset, offset + READ_CHUNK).arrayBuffer());
    await onBytes(bytes, offset + bytes.length);
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

/** Every case collision group of a dry run, in the order of the dump. */
export function collisionGroups(dry: YourlsDryRun, caseSensitive: boolean): CollisionGroup[] {
  if (caseSensitive) return [];
  const groups = new Map<string, string[]>();
  for (const l of dry.links) {
    if (l.reason === "duplicate" || l.destination === null || slugProblem(l.keyword) !== null) {
      continue;
    }
    const key = l.keyword.toLowerCase();
    const list = groups.get(key);
    if (list) list.push(l.keyword);
    else groups.set(key, [l.keyword]);
  }
  return [...groups]
    .filter(([, keywords]) => keywords.length > 1)
    .map(([slug, keywords]) => ({ slug, keywords }));
}

/**
 * The message handler of the worker. `post` sends a message to the page. One operation runs
 * at a time; the page waits for its answer.
 */
export function createEngine(post: (message: FromWorker) => void) {
  let dry: YourlsDryRun | null = null;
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
    const failure: WriteFailure =
      error instanceof Failure
        ? error.failure
        : {
            status: 0,
            code: "worker",
            message: error instanceof Error ? error.message : "The import stopped.",
          };
    post({ type: "failed", error: failure });
  };

  return async (message: ToWorker): Promise<void> => {
    switch (message.type) {
      case "detect": {
        try {
          const file = message.file;
          const result = await detect(() =>
            readChunks(file, (_b, read) => post({ type: "progress", read, total: file.size })),
          );
          post({ type: "detected", result });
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
          dry = result;
          const c = result.report.counts;
          post({
            type: "dryRunDone",
            result: {
              report: result.report,
              fingerprint,
              collisions: collisionGroups(result, message.caseSensitive),
              linksTotal: c.create + c.rename + c.match,
              totalsTotal: c.dayRows + c.dimRows,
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
        post({ type: "csv", text: dryRunCsv(dry.report, dry.links) });
        return;
      }
      case "import": {
        if (!dry) return fail(new Error("Run the dry run first."));
        try {
          const summary = await writeImport(
            dry,
            {
              writeLinks: async (batch) =>
                (await write({ kind: "links", start: batch.start, links: batch.links })) ?? [],
              writeTotals: async (batch) => {
                await write({
                  kind: "totals",
                  start: batch.start,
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
