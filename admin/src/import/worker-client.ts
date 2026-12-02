import type { ExistingLink, ImportSummary, LinkWriteResult } from "../../../shared/importers/types";
import type { DetectResult } from "../../../shared/importers/yourls/detect";
import type { YourlsSettings } from "../../../shared/importers/yourls/index";
import type {
  DryRunDone,
  FromWorker,
  LinksDetected,
  LinksDryRunDone,
  LinksSettings,
  ReservationText,
  ToWorker,
  WriteFailure,
  WriteRequest,
} from "./engine";

/**
 * The page side of the import worker: one method for each operation of each kind (a YOURLS
 * dump, or a CSV file or Bitly export), and the batches that the worker asks the page to send. The worker is a module Web Worker from the same origin
 * (`new Worker(new URL(…, import.meta.url), { type: "module" })`), which Vite builds to a file
 * of /admin/workers/, served by the Worker with its own CSP (src/routes/admin-shell.ts).
 */

export function createImportWorker(): Worker {
  return new Worker(new URL("../import-worker.ts", import.meta.url), { type: "module" });
}

/** An operation of the worker that did not end well. */
export class ImportFailure extends Error {
  readonly failure: WriteFailure;
  constructor(failure: WriteFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

type Waiter = (message: FromWorker) => void;

/** The worker itself failed (its file did not load, or it threw outside a step). */
const WORKER_FAILURE: WriteFailure = {
  status: 0,
  code: "worker",
  message: "The file could not be read. Try again.",
};

export class ImportSession {
  private readonly worker: Worker;
  private waiter: Waiter | null = null;
  private sender: ((request: WriteRequest) => Promise<LinkWriteResult[] | null>) | null = null;
  /** Bytes read of the file, while a step reads it. */
  onProgress: ((read: number, total: number) => void) | null = null;
  /** Each batch that is sent, for the progress of the import. */
  onBatch: ((request: WriteRequest) => void) | null = null;
  private failed = false;

  constructor(worker: Worker = createImportWorker()) {
    this.worker = worker;
    this.worker.onmessage = (event: MessageEvent<FromWorker>) => this.dispatch(event.data);
    this.worker.onerror = () => {
      // A worker whose file did not load (an old tab after a deploy, a dropped connection)
      // fires `error` one time and then answers nothing. The session is dead from here: the
      // step that waits gets the failure, and every later step fails at once instead of
      // waiting for an answer that never comes. The screen makes a new session.
      this.failed = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.({ type: "failed", error: WORKER_FAILURE });
    };
  }

  /** True after the worker failed. A dead session answers no step: make a new one. */
  get dead(): boolean {
    return this.failed;
  }

  private dispatch(message: FromWorker): void {
    if (message.type === "progress") {
      this.onProgress?.(message.read, message.total);
      return;
    }
    if (message.type === "write") {
      void this.send(message.call, message.request);
      return;
    }
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.(message);
  }

  private async send(call: number, request: WriteRequest): Promise<void> {
    try {
      if (!this.sender) throw new ImportFailure({ status: 0, code: "idle", message: "No import." });
      this.onBatch?.(request);
      const value = await this.sender(request);
      this.post({ type: "reply", call, value });
    } catch (error) {
      const failure: WriteFailure =
        error instanceof ImportFailure
          ? error.failure
          : {
              status: 0,
              code: "network",
              message: "Something went wrong. Check your connection and select Resume.",
            };
      this.post({ type: "replyError", call, error: failure });
    }
  }

  private post(message: ToWorker): void {
    this.worker.postMessage(message);
  }

  private run<T extends FromWorker["type"]>(
    message: ToWorker,
    expected: T,
  ): Promise<Extract<FromWorker, { type: T }>> {
    return new Promise((resolve, reject) => {
      if (this.failed) {
        reject(new ImportFailure(WORKER_FAILURE));
        return;
      }
      this.waiter = (answer) => {
        if (answer.type === expected) resolve(answer as Extract<FromWorker, { type: T }>);
        else if (answer.type === "failed") reject(new ImportFailure(answer.error));
        else reject(new Error("The import worker gave an answer out of order."));
      };
      this.post(message);
    });
  }

  async detect(file: Blob): Promise<DetectResult> {
    return (await this.run({ type: "detect", file }, "detected")).result;
  }

  async dryRun(o: {
    file: File;
    settings: YourlsSettings;
    caseSensitive: boolean;
    existing: Map<string, ExistingLink>;
  }): Promise<DryRunDone> {
    const answer = await this.run(
      {
        type: "dryRun",
        file: o.file,
        fileName: o.file.name,
        settings: o.settings,
        caseSensitive: o.caseSensitive,
        existing: [...o.existing],
        now: Date.now(),
      },
      "dryRunDone",
    );
    return answer.result;
  }

  /** The header of a CSV file or of a Bitly export. Throws ImportFailure (code `file`). */
  async detectLinks(kind: LinksSettings["kind"], file: Blob): Promise<LinksDetected> {
    return (await this.run({ type: "detectLinks", kind, file }, "detectedLinks")).result;
  }

  /** The dry run of a CSV file or a Bitly export. Throws ImportFailure (code `file`). */
  async dryRunLinks(o: {
    file: File;
    settings: LinksSettings;
    caseSensitive: boolean;
    existing: Map<string, ExistingLink>;
    hostname: string;
    reservation: ReservationText | null;
    freePlanValues: boolean;
  }): Promise<LinksDryRunDone> {
    const answer = await this.run(
      {
        type: "dryRunLinks",
        file: o.file,
        fileName: o.file.name,
        settings: o.settings,
        caseSensitive: o.caseSensitive,
        existing: [...o.existing],
        now: Date.now(),
        hostname: o.hostname,
        reservation: o.reservation,
        freePlanValues: o.freePlanValues,
      },
      "linksDryRunDone",
    );
    return answer.result;
  }

  async csv(): Promise<string> {
    return (await this.run({ type: "csv" }, "csv")).text;
  }

  /** Sends the batches of the last dry run with `send`. Throws ImportFailure when one fails. */
  async import(
    skipTotalsRows: number,
    send: (request: WriteRequest) => Promise<LinkWriteResult[] | null>,
  ): Promise<ImportSummary> {
    this.sender = send;
    try {
      return (await this.run({ type: "import", skipTotalsRows }, "imported")).summary;
    } finally {
      this.sender = null;
    }
  }

  terminate(): void {
    this.worker.terminate();
  }
}
