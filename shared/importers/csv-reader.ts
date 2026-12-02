/**
 * The strict CSV reader of the importers (docs/plan-phase-5.md, section 3, Q134). It is the
 * only CSV reader of the project: shared/csv.ts is the only CSV writer. The admin runs it in
 * the browser's Web Worker, and the CLI in Node.js. It needs nothing but `TextDecoder`.
 *
 * RFC 4180, and strict:
 * - The file is UTF-8. A UTF-8 byte order mark at the start is removed. A UTF-16 byte order
 *   mark, a NUL character, or bytes that are not UTF-8 stop the reader (`decodeUtf8`).
 * - The separator is the comma. A first line `sep=…`, or a first line with `;` or a tab and
 *   no comma, stops the reader with the name of the separator.
 * - A line ends with CRLF, LF, or CR. A line break inside quotes is part of the cell.
 * - A cell in quotes has every `"` doubled. A `"` in a cell that does not start with a quote
 *   (also after a space: `a, "b,c"`), text after the closing quote, and a file that ends
 *   inside quotes stop the reader with the line. Nothing is guessed: after a broken quote,
 *   every later cell can be in the wrong column, and a destination could land on the wrong
 *   slug.
 * - Empty lines are skipped. The reader removes no space: a cell is given as it is in the
 *   file. The column mapping of each importer trims the values that it reads.
 * - A cell is data and never a formula: nothing is removed from its start.
 * - Limits: 64 columns, 65,536 characters in a cell, 200,000 data rows. The admin refuses a
 *   file over 64 MB before it reads it, and `decodeUtf8` stops past it too.
 * - A row with more or fewer cells than the header is not an error of the file: the importer
 *   skips and lists it.
 *
 * It reads chunks of text as they come and keeps only the record that it is in, so a file is
 * never held in memory as a whole. Every message is a fixed text with a line number or a
 * limit, never a piece of the file.
 */

/** The limits of a CSV file (Q134). */
export const CSV_LIMITS = Object.freeze({
  /** Columns of a row. */
  columns: 64,
  /** Characters (UTF-16 units) in one cell. */
  cellChars: 65_536,
  /** Data rows: the rows after the header. */
  dataRows: 200_000,
  /** The size of a file in the admin, in bytes. */
  fileBytes: 64 * 1024 * 1024,
});

export type CsvProblemCode =
  | "not_utf8"
  | "utf16"
  | "nul"
  | "file_too_large"
  | "separator"
  | "space_before_quote"
  | "quote_in_bare_cell"
  | "text_after_quote"
  | "unclosed_quote"
  | "too_many_columns"
  | "cell_too_long"
  | "too_many_rows";

const SAVE_AS_UTF8 =
  'Save it again as "CSV UTF-8 (comma delimited)" in your spreadsheet program, or as UTF-8 in a text editor, and choose it again.';

const SEPARATOR_NAMES: Record<string, string> = {
  ";": "a semicolon (;)",
  "\t": "a tab",
  ",": "a comma (,)",
  "|": "a vertical bar (|)",
};

/** The file breaks a rule. Nothing of it is imported. `line` is 1 for the first line. */
export class CsvError extends Error {
  readonly code: CsvProblemCode;
  readonly line: number | null;
  constructor(code: CsvProblemCode, line: number | null, detail?: string) {
    super(csvErrorText(code, line, detail));
    this.name = "CsvError";
    this.code = code;
    this.line = line;
  }
}

const n = (value: number) => value.toLocaleString("en-US");

/** The text of an error: fixed words, the line, and a limit or the name of a separator. */
function csvErrorText(code: CsvProblemCode, line: number | null, detail?: string): string {
  const at = line === null ? "The file" : `Line ${n(line)}`;
  switch (code) {
    case "not_utf8":
      return `${line === null ? "The file" : `Line ${n(line)} of the file`} has bytes that are not UTF-8. ${SAVE_AS_UTF8}`;
    case "utf16":
      return `The file is UTF-16, not UTF-8. ${SAVE_AS_UTF8}`;
    case "nul":
      return `${at} has a NUL character, so the file is not UTF-8 text. ${SAVE_AS_UTF8}`;
    case "file_too_large":
      return `The file is larger than ${n(CSV_LIMITS.fileBytes / 1024 / 1024)} MB. Split it into smaller files, or import it with the command line.`;
    case "separator":
      return detail === "sep"
        ? 'The first line of the file is "sep=…". Remove that line, and save the file with commas between the cells.'
        : `The cells of this file are separated by ${SEPARATOR_NAMES[detail ?? ""] ?? "another character"}, not by commas. Save it again as "CSV UTF-8 (comma delimited)".`;
    case "space_before_quote":
      return `${at} has a space before a quote. Remove the space, or put the whole cell in quotes.`;
    case "quote_in_bare_cell":
      return `${at} has a quote (") in a cell that does not start with a quote. Put the cell in quotes, and write each quote in it two times ("").`;
    case "text_after_quote":
      return `${at} has text after the closing quote of a cell. Write each quote in a cell two times (""), or put a comma after the closing quote.`;
    case "unclosed_quote":
      return `The quote that opens a cell on line ${n(line ?? 0)} is not closed before the end of the file.`;
    case "too_many_columns":
      return `${at} has more than ${n(CSV_LIMITS.columns)} columns. A file can have at most ${n(CSV_LIMITS.columns)}.`;
    case "cell_too_long":
      return `${at} has a cell with more than ${n(CSV_LIMITS.cellChars)} characters.`;
    case "too_many_rows":
      return `The file has more than ${n(Number(detail ?? CSV_LIMITS.dataRows))} rows. Split it into smaller files.`;
  }
}

// ---------------------------------------------------------------------------------------
// Bytes to text

export interface DecodeOptions {
  /** Stop past this many bytes. Default 64 MB (the admin's limit). */
  maxBytes?: number;
}

/**
 * The first byte that starts a sequence that is not UTF-8, or -1. A sequence that the end of
 * `bytes` cuts is not counted: the next chunk can finish it.
 */
function firstInvalidUtf8(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i] as number;
    let size: number;
    let min: number;
    if (b < 0x80) {
      i += 1;
      continue;
    } else if (b >= 0xc2 && b <= 0xdf) {
      size = 2;
      min = 0x80;
    } else if (b >= 0xe0 && b <= 0xef) {
      size = 3;
      min = 0x800;
    } else if (b >= 0xf0 && b <= 0xf4) {
      size = 4;
      min = 0x10000;
    } else {
      return i;
    }
    if (i + size > bytes.length) {
      // Cut by the end of the chunk: valid so far?
      for (let k = i + 1; k < bytes.length; k++) {
        if (((bytes[k] as number) & 0xc0) !== 0x80) return i;
      }
      return -1;
    }
    let cp = b & (size === 2 ? 0x1f : size === 3 ? 0x0f : 0x07);
    for (let k = 1; k < size; k++) {
      const c = bytes[i + k] as number;
      if ((c & 0xc0) !== 0x80) return i;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return i;
    i += size;
  }
  return -1;
}

/** The last bytes of a chunk that start a character that the chunk does not finish. */
function unfinishedTail(bytes: Uint8Array): Uint8Array {
  for (let k = 1; k <= Math.min(3, bytes.length); k++) {
    const b = bytes[bytes.length - k] as number;
    if ((b & 0xc0) === 0x80) continue;
    const size = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return size > k ? bytes.subarray(bytes.length - k) : new Uint8Array(0);
  }
  return new Uint8Array(0);
}

/** Line breaks in a text: CRLF, LF, and CR each count one. `afterCr`: the text before ended in CR. */
function countLines(text: string, afterCr: boolean): { lines: number; endsInCr: boolean } {
  let lines = 0;
  let cr = afterCr;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      if (!cr) lines += 1;
      cr = false;
    } else if (c === 13) {
      lines += 1;
      cr = true;
    } else cr = false;
  }
  return { lines, endsInCr: cr };
}

/**
 * The text of a file of UTF-8 bytes, in chunks (`TextDecoder` with `fatal` and `stream`). A
 * UTF-8 byte order mark at the start is removed. A UTF-16 byte order mark, bytes that are not
 * UTF-8, a NUL character, or a file over `maxBytes` throw a CsvError.
 */
export async function* decodeUtf8(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options: DecodeOptions = {},
): AsyncGenerator<string> {
  const maxBytes = options.maxBytes ?? CSV_LIMITS.fileBytes;
  // ignoreBOM: false removes a UTF-8 byte order mark at the start, also over two chunks.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let bytesRead = 0;
  let head: Uint8Array = new Uint8Array(0);
  let line = 1;
  let afterCr = false;
  // The bytes of an unfinished character at the end of the chunk before.
  let carry: Uint8Array = new Uint8Array(0);
  const emit = (text: string): string => {
    const nul = text.indexOf("\u0000");
    if (nul !== -1) {
      throw new CsvError("nul", line + countLines(text.slice(0, nul), afterCr).lines);
    }
    const counted = countLines(text, afterCr);
    line += counted.lines;
    afterCr = counted.endsInCr;
    return text;
  };
  const decode = (bytes: Uint8Array, stream: boolean): string => {
    try {
      return decoder.decode(bytes, { stream });
    } catch {
      // Find the line of the first byte that is not UTF-8.
      const joined = new Uint8Array(carry.length + bytes.length);
      joined.set(carry);
      joined.set(bytes, carry.length);
      const bad = firstInvalidUtf8(joined);
      const start = bad === -1 ? joined.length : bad;
      // The carried bytes were not text yet, so no line is counted two times.
      const valid = new TextDecoder("utf-8").decode(joined.subarray(0, start));
      throw new CsvError("not_utf8", line + countLines(valid, afterCr).lines);
    }
  };
  for await (const chunk of chunks) {
    bytesRead += chunk.length;
    if (bytesRead > maxBytes) throw new CsvError("file_too_large", null);
    let bytes: Uint8Array = chunk;
    if (head.length < 2) {
      // The first two bytes decide UTF-16: FF FE or FE FF.
      const joined = new Uint8Array(head.length + bytes.length);
      joined.set(head);
      joined.set(bytes, head.length);
      if (joined.length < 2) {
        head = joined;
        continue;
      }
      if (
        (joined[0] === 0xff && joined[1] === 0xfe) ||
        (joined[0] === 0xfe && joined[1] === 0xff)
      ) {
        throw new CsvError("utf16", null);
      }
      bytes = joined;
      head = new Uint8Array(2);
    }
    const text = decode(bytes, true);
    carry = unfinishedTail(bytes);
    if (text) yield emit(text);
  }
  if (head.length === 1) {
    // A file of one byte.
    const text = decode(head, true);
    if (text) yield emit(text);
  }
  const rest = decode(new Uint8Array(0), false);
  if (rest) yield emit(rest);
}

// ---------------------------------------------------------------------------------------
// Text to records

/** One record of the file: its cells, as they are, and the line where it starts. */
export interface CsvRecord {
  line: number;
  cells: string[];
}

export interface ReadOptions {
  /**
   * The records that the reader gives at most: the header and the data rows. Default
   * 200,001 (a header and 200,000 data rows). An importer that finds its header after some
   * lines (Bitly) passes more.
   */
  maxRecords?: number;
  /** Check the first record for another separator. Default true. */
  checkSeparator?: boolean;
}

const COMMA = 44;
const QUOTE = 34;
const CR = 13;
const LF = 10;

const FIELD_START = 0;
const UNQUOTED = 1;
const QUOTED = 2;
const QUOTE_SEEN = 3;

/**
 * The separator that a first record shows, or null when it is a comma file: `sep=…` (any
 * separator), or one cell with a `;` or a tab (a line with no comma).
 */
export function otherSeparator(cells: readonly string[]): string | null {
  const first = cells[0] ?? "";
  if (/^sep=/i.test(first) && (cells.length === 1 ? first.length <= 5 : first === "sep=")) {
    return "sep";
  }
  if (cells.length === 1) {
    if (first.includes(";")) return ";";
    if (first.includes("\t")) return "\t";
  }
  return null;
}

/**
 * The state machine of the reader. `push` takes the next text of the file and gives the
 * records that it finished; `end` gives the last one. Usually used through `readCsv`.
 */
export class CsvParser {
  private readonly maxRecords: number;
  private readonly checkSeparator: boolean;
  private state = FIELD_START;
  private cells: string[] = [];
  /** The part of the current cell from earlier chunks. */
  private field = "";
  /** The current physical line. */
  private line = 1;
  /** The line where the current record starts. */
  private recordLine = 1;
  /** The line where the open quote of the current cell is. */
  private quoteLine = 1;
  /** The character before was a CR: an LF now ends nothing more. */
  private afterCr = false;
  /** The current line has a character (an empty line is skipped). */
  private content = false;
  private records = 0;

  constructor(options: ReadOptions = {}) {
    this.maxRecords = options.maxRecords ?? CSV_LIMITS.dataRows + 1;
    this.checkSeparator = options.checkSeparator ?? true;
  }

  push(text: string): CsvRecord[] {
    const out: CsvRecord[] = [];
    let start = 0;
    let i = 0;
    const len = text.length;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (this.afterCr) {
        this.afterCr = false;
        if (c === LF) {
          if (this.state === QUOTED) {
            // CRLF inside quotes: the LF is part of the cell, and one line.
            i += 1;
            continue;
          }
          i += 1;
          start = i;
          continue;
        }
      }
      switch (this.state) {
        case FIELD_START: {
          if (c === QUOTE) {
            this.state = QUOTED;
            this.quoteLine = this.line;
            this.content = true;
            i += 1;
            start = i;
          } else if (c === COMMA) {
            this.content = true;
            this.addCell("");
            i += 1;
            start = i;
          } else if (c === CR || c === LF) {
            this.endLine(c, out, "");
            i += 1;
            start = i;
          } else {
            this.state = UNQUOTED;
            this.content = true;
            start = i;
            i += 1;
          }
          break;
        }
        case UNQUOTED: {
          // To the next special character.
          while (i < len) {
            const d = text.charCodeAt(i);
            if (d === COMMA || d === QUOTE || d === CR || d === LF) break;
            i += 1;
          }
          if (i >= len) break;
          const d = text.charCodeAt(i);
          const value = this.field + text.slice(start, i);
          if (d === QUOTE) {
            throw new CsvError(
              /^[ \t]+$/.test(value) ? "space_before_quote" : "quote_in_bare_cell",
              this.line,
            );
          }
          this.field = "";
          if (d === COMMA) {
            this.addCell(value);
            this.state = FIELD_START;
          } else {
            this.endLine(d, out, value);
          }
          i += 1;
          start = i;
          break;
        }
        case QUOTED: {
          while (i < len) {
            const d = text.charCodeAt(i);
            if (d === QUOTE) break;
            if (d === LF) this.line += 1;
            else if (d === CR) {
              this.line += 1;
              if (i + 1 < len) {
                if (text.charCodeAt(i + 1) === LF) i += 1;
              } else {
                this.afterCr = true;
              }
            }
            i += 1;
          }
          if (i >= len) break;
          // The quote: the end of the cell, or the first of two.
          this.field += text.slice(start, i);
          this.checkLength(this.field.length);
          this.state = QUOTE_SEEN;
          i += 1;
          start = i;
          break;
        }
        case QUOTE_SEEN: {
          if (c === QUOTE) {
            this.field += '"';
            this.state = QUOTED;
            i += 1;
            start = i;
          } else if (c === COMMA) {
            const value = this.field;
            this.field = "";
            this.addCell(value);
            this.state = FIELD_START;
            i += 1;
            start = i;
          } else if (c === CR || c === LF) {
            const value = this.field;
            this.field = "";
            this.endLine(c, out, value);
            i += 1;
            start = i;
          } else {
            throw new CsvError("text_after_quote", this.line);
          }
          break;
        }
      }
    }
    // The end of the chunk: keep the part of the cell that is open.
    if (this.state === UNQUOTED || this.state === QUOTED) {
      this.field += text.slice(start, len);
      this.checkLength(this.field.length);
    }
    return out;
  }

  /** The end of the file: the last record, or an error for an open quote. */
  end(): CsvRecord[] {
    const out: CsvRecord[] = [];
    if (this.state === QUOTED) throw new CsvError("unclosed_quote", this.quoteLine);
    if (this.content) {
      const value = this.field;
      this.field = "";
      this.addCell(value);
      this.finishRecord(out);
    }
    this.state = FIELD_START;
    return out;
  }

  private checkLength(length: number): void {
    if (length > CSV_LIMITS.cellChars) throw new CsvError("cell_too_long", this.line);
  }

  private addCell(value: string): void {
    this.checkLength(value.length);
    if (this.cells.length >= CSV_LIMITS.columns) {
      throw new CsvError("too_many_columns", this.recordLine);
    }
    this.cells.push(value);
  }

  /** A line break outside quotes: the record ends when the line has a character. */
  private endLine(c: number, out: CsvRecord[], value: string): void {
    if (this.content) {
      this.addCell(value);
      this.finishRecord(out);
    }
    this.state = FIELD_START;
    this.line += 1;
    this.recordLine = this.line;
    this.afterCr = c === CR;
  }

  private finishRecord(out: CsvRecord[]): void {
    const record = { line: this.recordLine, cells: this.cells };
    this.cells = [];
    this.content = false;
    if (this.records === 0 && this.checkSeparator) {
      const separator = otherSeparator(record.cells);
      if (separator) throw new CsvError("separator", record.line, separator);
    }
    this.records += 1;
    if (this.records > this.maxRecords) {
      throw new CsvError("too_many_rows", null, String(this.maxRecords - 1));
    }
    out.push(record);
  }
}

/** The records of a file, from its text chunks (`decodeUtf8`). Throws a CsvError. */
export async function* readCsv(
  chunks: AsyncIterable<string> | Iterable<string>,
  options: ReadOptions = {},
): AsyncGenerator<CsvRecord> {
  const parser = new CsvParser(options);
  for await (const text of chunks) {
    for (const record of parser.push(text)) yield record;
  }
  for (const record of parser.end()) yield record;
}
