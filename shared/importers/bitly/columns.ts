import { cut, LinksFileError } from "../csv/report.ts";
import type { CsvRecord } from "../csv-reader.ts";

/**
 * The columns of Bitly's "Export all links" file (Links > Export), and how a cell with a short
 * link is read (docs/plan-phase-5.md, section 3, "The Bitly importer", Q135).
 *
 * NOT VERIFIED against a real export. Bitly's help pages list the fields, not the header row.
 * The names below come from those pages and from a bug report of another project (plan,
 * section 6, "Not verified"). When the owner sends the header line of a real export (not the
 * file: `docs/setup.md`, "Check the Bitly columns"), change the names in `BITLY_FIELDS` and
 * the two lines of `BITLY_HEADERS`, and nothing else: every other part of the importer reads
 * the columns through this file.
 *
 * Header names are compared without case, with spaces at the ends removed. A header cell with
 * no name is ignored. The cells of a column that is not named here are never read.
 */

export type BitlyField =
  | "link"
  | "custom"
  | "created"
  | "title"
  | "destination"
  | "clicks"
  | "status";

export interface BitlyFieldNames {
  /** The name that the texts show. */
  label: string;
  /** Header names that are this field, in lowercase. */
  names: readonly string[];
  /**
   * Header names that start with one of these (lowercase) are this field too. The first such
   * column of the header is read; a later one is not read (the older export has "Clicks for
   * all time" and then "Clicks for date range").
   */
  prefixes?: readonly string[];
  /** A header row must have this column. */
  needed: boolean;
}

/** The accepted header names of each field: the current export first, then the older one. */
export const BITLY_FIELDS: Readonly<Record<BitlyField, BitlyFieldNames>> = Object.freeze({
  link: { label: "Link", names: ["link", "bitlink"], needed: true },
  custom: { label: "Custom Link", names: ["custom link", "custom bitlink"], needed: false },
  created: { label: "Date Created", names: ["date created"], needed: false },
  title: { label: "Title", names: ["title"], needed: false },
  destination: { label: "Destination URL", names: ["destination url", "long url"], needed: true },
  clicks: {
    label: "Engagements",
    names: [],
    prefixes: ["engagements", "clicks for all time", "clicks"],
    needed: false,
  },
  status: { label: "Status", names: ["status"], needed: false },
});

export const BITLY_FIELD_ORDER: readonly BitlyField[] = [
  "link",
  "custom",
  "created",
  "title",
  "destination",
  "clicks",
  "status",
];

/** The header rows that the importer expects, as the error text names them. */
export const BITLY_HEADERS = Object.freeze({
  current: "Link, Custom Link, Date Created, Title, Destination URL, Engagements, Status",
  older: "Bitlink, Custom Bitlink, Date Created, Title, Long URL, Clicks for all time, Status",
});

/** The header row is one of the first 10 lines (records) of the file. */
export const HEADER_SEARCH_LINES = 10;

/** The text of a file whose first lines have no Bitly header row. */
export const NOT_BITLY_TEXT = `This file is not a Bitly export: none of its first ${HEADER_SEARCH_LINES} lines is a header row with a link column and a destination column. The importer expects the columns of Bitly's "Export all links" file: ${BITLY_HEADERS.current} (or the older names ${BITLY_HEADERS.older}). Link and Destination URL are needed. If your export has other column names, send the header line (not the file) to the CLCK project, so that the names can be added.`;

export interface BitlyHeader {
  line: number;
  width: number;
  columns: Partial<Record<BitlyField, number>>;
  /** The names of the columns that are not read, trimmed and cut to 100 characters. */
  ignored: string[];
}

function fieldOf(name: string): BitlyField | null {
  for (const field of BITLY_FIELD_ORDER) {
    const f = BITLY_FIELDS[field];
    if (f.names.includes(name)) return field;
    if (f.prefixes?.some((p) => name.startsWith(p))) return field;
  }
  return null;
}

/**
 * The header of a record, or null when the record is not a Bitly header row (it has no link
 * column or no destination column). Two columns of one field (other than the click count)
 * stop the dry run: which one holds the value would be a guess.
 */
export function readBitlyHeader(record: CsvRecord): BitlyHeader | null {
  const columns: Partial<Record<BitlyField, number>> = {};
  const used = new Set<number>();
  let twice: { field: BitlyField; first: number; second: number } | null = null;
  for (const [i, cell] of record.cells.entries()) {
    const name = cell.trim().toLowerCase();
    const field = name === "" ? null : fieldOf(name);
    if (field === null) continue;
    const at = columns[field];
    if (at === undefined) {
      columns[field] = i;
      used.add(i);
    } else if (field !== "clicks") {
      // The first click column is read, and a later one is not. Any other field two times:
      twice ??= { field, first: at, second: i };
    }
  }
  if (columns.link === undefined || columns.destination === undefined) return null;
  if (twice !== null) {
    throw new LinksFileError(
      "duplicate_column",
      record.line,
      `Columns ${twice.first + 1} and ${twice.second + 1} of the header are both the ${BITLY_FIELDS[twice.field].label} column. Remove one of them.`,
    );
  }
  const ignored = record.cells
    .map((c, i) => ({ name: c.trim(), i }))
    .filter((c) => !used.has(c.i) && c.name !== "")
    .map((c) => cut(c.name, 100));
  return { line: record.line, width: record.cells.length, columns, ignored };
}

/** A short link of a cell: its host (lowercase) and its back-half (as it is). */
export interface ShortLink {
  host: string;
  backHalf: string;
}

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A short domain as `readShortLink` gives it: lowercase, at most 253 characters. */
export function isShortHost(host: string): boolean {
  return host.length <= 253 && HOST.test(host);
}

/**
 * A short link of a Bitly cell: `https://bit.ly/3xYzAbC`, `http://…`, or `bit.ly/3xYzAbC`
 * without a scheme (the host is the text before the first `/`). Null for anything else: no
 * host, another scheme, a port, a path of more than one part (also a `/` at the end), a query,
 * or a fragment. The back-half is not changed: the slug plan checks its characters.
 */
export function readShortLink(text: string): ShortLink | null {
  let t = text.trim();
  const scheme = /^https?:\/\//i.exec(t);
  if (scheme) t = t.slice(scheme[0].length);
  const slash = t.indexOf("/");
  if (slash <= 0) return null;
  const host = t.slice(0, slash).toLowerCase();
  const backHalf = t.slice(slash + 1);
  if (!isShortHost(host)) return null;
  if (backHalf === "" || /[/?#]/.test(backHalf)) return null;
  return { host, backHalf };
}
