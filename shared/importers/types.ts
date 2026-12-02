import type { Utm } from "../utm.ts";

/**
 * The importer interface (spec section 15): `detect`, `dryRun`, `import`, and `sync`. The
 * admin (in a module Web Worker in the browser) and the CLI (Node.js) use it the same way.
 * Only the writer differs: the admin sends batches to the Worker, the CLI sends the
 * statements of shared/importers/sql.ts (Task 12) to D1.
 *
 * Nothing here holds an IP address or a user agent: not the links, not the totals, not the
 * report.
 */

/** The dump file as text chunks. A function, because each step reads the file again. */
export type DumpInput = () => AsyncIterable<string> | Iterable<string>;

/** A link that exists on the domain, for the dry run. */
export interface ExistingLink {
  destination: string;
  source: string;
  deleted: boolean;
}

/** The links of the domain by stored slug. A `Map` fits this type. */
export interface ExistingLinks {
  get(slug: string): ExistingLink | undefined;
}

/** What the importer needs to know about the domain and the run. */
export interface ImportContext {
  /** The domain's `case_sensitive` setting. */
  caseSensitive: boolean;
  /** The links that exist on the domain. Renamed slugs avoid them. */
  existing?: ExistingLinks;
  /** The time of the run, for a link whose time cannot be read and that has no clicks. */
  now: number;
}

/** A link for the writer. Its source is `yourls-import`. */
export interface ImportLink {
  /** As stored: lowercase on a domain that is not case-sensitive. */
  slug: string;
  destination: string;
  title: string | null;
  utm: Utm;
  created_at: number;
  imported_click_offset: number;
}

/**
 * What the database did with a link:
 * - `created`: a new link.
 * - `matched`: the link exists, has the source `yourls-import`, and the same destination.
 *   Only its offset is set.
 * - `kept`: the slug is another link. Nothing changes, and it gets no totals.
 * - `refused`: the link breaks a rule. Nothing is written.
 */
export type LinkWriteStatus = "created" | "matched" | "kept" | "refused";

export interface LinkWriteResult {
  slug: string;
  id: number | null;
  status: LinkWriteStatus;
}

export type ImportDim = "referrer_host" | "country" | "device" | "browser" | "os";

/** A row of `daily_link_stats`: only the `imported` columns. */
export interface DayTotal<L = number> {
  link: L;
  day: number;
  imported: number;
  imported_bots: number;
}

/** A row of `daily_dim_stats`: only the `imported` column. */
export interface DimTotal<L = number> {
  link: L;
  day: number;
  dim: ImportDim;
  value: string;
  imported: number;
}

export interface LinkBatch {
  index: number;
  /** The position of the first link of the batch among all links that are sent. */
  start: number;
  links: ImportLink[];
}

/** Totals by link ID. Only for links that are `created` or `matched`. */
export interface TotalsBatch {
  index: number;
  /**
   * The position of the first row of the batch among the total rows of all links of the
   * dump. The rows of a link that got no ID are counted, and they are not in the batch.
   */
  start: number;
  /** The position after the last row of the batch. The run's `totals_done` after the batch. */
  end: number;
  days: DayTotal[];
  dims: DimTotal[];
}

export interface ImportWriter {
  /** Writes one batch of links. Returns one result for each link, in the same order. */
  writeLinks(batch: LinkBatch): Promise<LinkWriteResult[]>;
  /** Writes one batch of totals. */
  writeTotals(batch: TotalsBatch): Promise<void>;
}

export interface ImportOptions {
  /** Totals batches that a run already wrote (resume). They are not sent again. */
  skipTotalsBatches?: number;
  /**
   * Total rows that a run is past (resume, the run's `totals_done`). A batch that ends at or
   * before this position is not sent again.
   */
  skipTotalsRows?: number;
}

export interface ImportSummary {
  links: Record<LinkWriteStatus, number>;
  linkBatches: number;
  totalsBatches: number;
  /** Totals batches that were sent in this call. */
  totalsBatchesSent: number;
  totalsRows: number;
}

/** The import cannot start until the owner decides or fixes something. */
export class ImportBlockedError extends Error {
  readonly blockers: readonly string[];
  constructor(blockers: readonly string[]) {
    super(`The import cannot start: ${blockers.join(", ")}.`);
    this.blockers = blockers;
  }
}

export interface Importer<Settings, DryRun, Detect> {
  /** Finds the tables and the table prefix. */
  detect(input: DumpInput): Promise<Detect>;
  /** Reads the dump and plans the import. Writes nothing. */
  dryRun(input: DumpInput, settings: Settings, context: ImportContext): Promise<DryRun>;
  /** Reads the dump again and gives batches to the writer. */
  import(
    input: DumpInput,
    settings: Settings,
    context: ImportContext,
    writer: ImportWriter,
    options?: ImportOptions,
  ): Promise<ImportSummary>;
  /** The same as `import`, for a newer dump of the same install. Links match on slug. */
  sync(
    input: DumpInput,
    settings: Settings,
    context: ImportContext,
    writer: ImportWriter,
    options?: ImportOptions,
  ): Promise<ImportSummary>;
}
