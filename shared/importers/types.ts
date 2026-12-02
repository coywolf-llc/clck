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

/**
 * The importer of a run (`import_runs.kind`): a YOURLS dump, a Bitly export, or a CSV file.
 * `bitly` and `csv` are link-only kinds: they write links, tags, and click offsets, and no
 * daily click totals (docs/plan-phase-5.md, section 3).
 */
export type ImportKind = "yourls" | "bitly" | "csv";

/** The `links.source` of an imported link. A Bitly link has `csv-import` too (Q130). */
export type ImportSource = "yourls-import" | "csv-import";

/** `links.import_kind`: the link-only kind of the run that made a link, or null (Q130). */
export type LinkImportKind = "bitly" | "csv";

/** A link that exists on the domain, for the dry run. */
export interface ExistingLink {
  /**
   * `links.id`, when the reader has it. A YOURLS run needs it for a link whose batch is not
   * sent again (a resumed run): the click totals go to the link by its ID.
   */
  id?: number;
  destination: string;
  source: string;
  deleted: boolean;
  /**
   * `links.import_kind`: `csv` or `bitly` for a link of a link-only run, else null. A link
   * without it (an older reader) is read as null, so a link-only run never matches it.
   */
  importKind?: string | null;
  /** `links.imported_click_offset`, when the reader has it. */
  offset?: number;
  /**
   * `links.created_at`, when the reader has it. A CSV or Bitly dry run uses it to count the
   * rows of a date that changes; without it, every matched link with a date is counted.
   */
  createdAt?: number;
  /**
   * The tags of the link, when the reader has them. A CSV dry run with "Add tags to links that
   * exist" uses them to count the new tag rows and to list the links that would go over 20
   * tags; without them, every tag of the file is counted and no link is listed. The reader
   * asks for them only for such a dry run (Phase 5 review, I7): they are one read for each
   * tag of the domain.
   */
  tags?: readonly string[];
}

/** The links of the domain by stored slug. A `Map` fits this type. */
export interface ExistingLinks {
  get(slug: string): ExistingLink | undefined;
}

/** YOURLS keyword numbers that an import stored for the domain (Q54). */
export interface YourlsReservation {
  nextId: bigint;
  convert: 36 | 62;
}

/** What the importer needs to know about the domain and the run. */
export interface ImportContext {
  /** The domain's `case_sensitive` setting. */
  caseSensitive: boolean;
  /** The links that exist on the domain. Renamed slugs avoid them. */
  existing?: ExistingLinks;
  /** The time of the run, for a link whose time cannot be read and that has no clicks. */
  now: number;
  /**
   * The hostname of the domain. A Bitly import with no host in its settings imports the links
   * of this host (docs/plan-phase-5.md, section 3).
   */
  hostname?: string;
  /**
   * The YOURLS keyword numbers of the domain (Q54), for a link-only run: a slug that YOURLS
   * gave out and that is not a link is skipped. The YOURLS importer does not read it.
   */
  reservation?: YourlsReservation | null;
}

/**
 * A link for the writer. Its source and import kind come from the kind of the run
 * (shared/importers/sql.ts), never from the link.
 */
export interface ImportLink {
  /** As stored: lowercase on a domain that is not case-sensitive. */
  slug: string;
  destination: string;
  title: string | null;
  utm: Utm;
  /**
   * The time of the link. Null (a link-only run, a file without a readable date): a new link
   * gets the `created_at` of its run row, and a matched link keeps its date.
   */
  created_at: number | null;
  /**
   * `imported_click_offset`. Null (a link-only run, an empty or bad click count): a new link
   * gets 0, and a matched link keeps its number.
   */
  imported_click_offset: number | null;
  /** A link-only run: the note of the link. */
  note?: string | null;
  /** A link-only run: the tags of the link (at most 20, the rules of every link). */
  tags?: readonly string[];
  /**
   * A link-only run: a tombstone (a Bitly link that is deleted at Bitly). It is made as a
   * deleted link, only when the slug is free, so the slug stays taken and never redirects.
   */
  deleted?: boolean;
}

/**
 * What the database did with a link:
 * - `created`: a new link (or a new tombstone).
 * - `matched`: the link exists, has the source and the import kind of the run, and the same
 *   destination. Only its offset and its date are set (and its tags, with the setting "Add
 *   tags to links that exist"). For a tombstone: the slug is a tombstone of the run's kind
 *   with the same destination, and nothing changes.
 * - `kept`: the slug is another link. Nothing changes, and it gets no totals.
 * - `refused`: the link breaks a rule. Nothing is written.
 */
export type LinkWriteStatus = "created" | "matched" | "kept" | "refused";

export interface LinkWriteResult {
  slug: string;
  id: number | null;
  status: LinkWriteStatus;
  /**
   * A matched link that keeps its tags: the tags of the file and the tags that it has are more
   * than 20 together (Q138). Only with the setting "Add tags to links that exist".
   */
  tagsOverLimit?: true;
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
  /**
   * What happened to each link. A link of a batch that was not sent again (`linkBatchesSent`)
   * is counted as `matched`: the dry run found it as imported, with nothing to change.
   */
  links: Record<LinkWriteStatus, number>;
  linkBatches: number;
  /**
   * Links batches that were sent in this call. A batch is not sent when the dry run planned
   * every link of it as `match` with nothing to change (the same offset, the same date, and no
   * tag to add): a run that goes on does not write, or read, what it already wrote. The last
   * batch is always sent, so the run row has its progress and its status.
   */
  linkBatchesSent: number;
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
