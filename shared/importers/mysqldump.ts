/**
 * A streaming reader for `mysqldump` files. It takes text chunks and gives rows. It never
 * holds the whole file: it keeps one value, one row, and one short statement (a
 * `CREATE TABLE` or a `SET`) at a time. A chunk may end anywhere, also inside a string, an
 * escape, or a comment.
 *
 * What it reads:
 * - `CREATE TABLE` for the column order.
 * - `INSERT` and `REPLACE` with one row or many rows (extended inserts), with and without a
 *   column list.
 * - Strings in '…' and "…" with every MySQL escape (`\0 \' \" \b \n \r \t \Z \\ \% \_`)
 *   and doubled quotes, `NULL`, numbers, `TRUE` and `FALSE`, hex values (`0x…`, `X'…'`),
 *   bit values (`b'…'`), and character set introducers (`_binary '…'`).
 * - Comments (`-- `, `#`, `/* … *\/`), and `/*! … *\/`, whose text MySQL runs. MariaDB's
 *   `/*M! … *\/` is a comment, and so is `/*!999999 … *\/` (the sandbox line at the top of a
 *   MariaDB dump, which no server runs).
 * - `SET TIME_ZONE = …`, because it changes what a `TIMESTAMP` value in the dump means.
 * - `USE` and names with a database in front (`db`.`table`). A table that is read may be in
 *   one database only: in a second database, its rows are not read and a `two_databases`
 *   problem is given, so two tables with the same name are never read as one.
 *
 * Privacy: the caller names the columns to read for each table, and the columns to skip
 * (the IP columns). The reader moves over every other value and does not copy it into a
 * string. Its values reach no event, no problem, and no error. Rows of other tables are
 * never decoded. When the column order of a table is not known, no value of it is read.
 *
 * Hostile input: limits on the line length, the length of a statement that is kept, the
 * value length, the columns of a row, and the rows. Broken SQL never throws. It gives a
 * `problem` event with a fixed code and the line number, and never any text of the dump.
 * The reader then goes on at the next statement.
 *
 * No runtime APIs and no parameter properties, so it runs in a browser, in Node.js (with
 * type stripping, Q57), and in tests.
 */

export type SqlValue = string | null;

export interface TableSpec {
  /** The columns to read, in lowercase. Every other column is skipped. */
  columns: readonly string[];
  /** Columns that are never read, also when `columns` names them: the IP columns. */
  skip?: readonly string[];
  /**
   * Rows whose value in this column is not in the list are not given out, and their later
   * values are not read. For example only some rows of `yourls_options`.
   */
  filter?: { column: string; values: readonly string[] };
}

export interface DumpLimits {
  /** Characters in one line. A longer line is read, but its rows are not given out. */
  maxLineLength: number;
  /** Characters of a statement that is kept as text: `CREATE TABLE`, `SET`, an INSERT head. */
  maxStatementLength: number;
  /** Characters of one value. A row with a longer value is not given out. */
  maxValueLength: number;
  /** Rows of the tables that are read. After that, reading stops. */
  maxRows: number;
  /** Columns of one row. */
  maxColumns: number;
}

export const DEFAULT_LIMITS: DumpLimits = {
  maxLineLength: 64 * 1024 * 1024,
  maxStatementLength: 1024 * 1024,
  // A MySQL TEXT column holds at most 65,535 bytes.
  maxValueLength: 65_535,
  maxRows: 20_000_000,
  maxColumns: 512,
};

export type DumpProblemCode =
  | "syntax"
  | "line_too_long"
  | "statement_too_long"
  | "value_too_long"
  | "too_many_columns"
  | "column_count"
  | "columns_unknown"
  | "name_too_long"
  | "too_many_rows"
  | "two_databases"
  | "unexpected_end";

export type DumpEvent =
  /** A `CREATE TABLE`. Column names are in lowercase. */
  | { type: "create"; table: string; columns: string[]; line: number }
  /** The start of an INSERT statement, for any table. */
  | { type: "insert"; table: string; line: number }
  /** One row of a table that is read. Only the columns that are read are keys. */
  | { type: "row"; table: string; row: Record<string, SqlValue>; line: number }
  /** `SET TIME_ZONE`. `value` is null when the zone is not a text (for example `@OLD_TIME_ZONE`). */
  | { type: "time_zone"; value: string | null; line: number }
  /** A problem. `table` is set only for a table that is read. */
  | { type: "problem"; code: DumpProblemCode; line: number; table: string | null };

interface PreparedSpec {
  columns: Set<string>;
  skip: Set<string>;
  filter: { column: string; values: Set<string> } | null;
}

// Modes.
const TOP = 0;
const LINE_COMMENT = 1;
const BLOCK_COMMENT = 2;
const STATEMENT = 3;
const SKIP = 4;
const VALUES = 5;

// States inside VALUES.
const EXPECT_TUPLE = 0;
const EXPECT_VALUE = 1;
const STRING = 2;
const STRING_QUOTE = 3;
const BARE = 4;
const AFTER_VALUE = 5;
const AFTER_TUPLE = 6;

// Kinds of a quoted value.
const TEXT = 0;
const HEX = 1;
const BIT = 2;

// Character codes.
const NL = 10;
const SQ = 39; // '
const DQ = 34; // "
const BT = 96; // `
const BS = 92; // \
const SEMI = 59;
const LP = 40;
const RP = 41;
const COMMA = 44;
const STAR = 42;
const SLASH = 47;
const DASH = 45;
const HASH = 35;
const BANG = 33;

/** A bare token in a VALUES list is at most this long, except a hex value. */
const BARE_KEEP = 64;
/** An INSERT head (up to VALUES) is at most this long. */
const HEAD_MAX = 64 * 1024;
/** MySQL names have at most 64 characters. */
const NAME_MAX = 64;

const KEY_WORDS = new Set([
  "PRIMARY",
  "KEY",
  "INDEX",
  "UNIQUE",
  "CONSTRAINT",
  "FOREIGN",
  "FULLTEXT",
  "SPATIAL",
  "CHECK",
  "PERIOD",
]);

/** White space, and a byte order mark. */
function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === NL || c === 13 || c === 11 || c === 12 || c === 0xfeff;
}

/** Letters, digits, and `_ . + -`: the characters of a bare value. */
function isBareChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 46 ||
    c === 43 ||
    c === DASH ||
    c === 36
  );
}

/** The decoded text of one MySQL escape (the character after the backslash). */
function unescapeChar(c: string): string {
  switch (c) {
    case "0":
      return "\0";
    case "b":
      return "\b";
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "Z":
      return "\x1a";
    // MySQL keeps the backslash for \% and \_ (they are LIKE escapes).
    case "%":
      return "\\%";
    case "_":
      return "\\_";
    default:
      return c;
  }
}

const utf8 = new TextDecoder("utf-8");

/** Hex digits as UTF-8 text, or null when a character is not a hex digit. */
function decodeHex(hex: string): string | null {
  if (!/^[0-9A-Fa-f]*$/.test(hex)) return null;
  const even = hex.length % 2 === 1 ? `0${hex}` : hex;
  const bytes = new Uint8Array(even.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(even.slice(i * 2, i * 2 + 2), 16);
  return utf8.decode(bytes);
}

/** A bit value as a decimal number, or null. */
function decodeBits(bits: string): string | null {
  if (!/^[01]*$/.test(bits)) return null;
  return bits === "" ? "0" : BigInt(`0b${bits}`).toString();
}

/** A name in backticks, in double quotes, or bare, from `pos`. Null when there is none. */
function readName(text: string, pos: number): { name: string; end: number } | null {
  const q = text[pos];
  if (q === "`" || q === '"') {
    let name = "";
    let i = pos + 1;
    while (i < text.length) {
      const ch = text[i] as string;
      if (ch === q) {
        if (text[i + 1] === q) {
          name += q;
          i += 2;
          continue;
        }
        return { name, end: i + 1 };
      }
      name += ch;
      i += 1;
    }
    return null;
  }
  const m = /^[A-Za-z0-9_$]+/.exec(text.slice(pos, pos + NAME_MAX + 1));
  return m ? { name: m[0], end: pos + m[0].length } : null;
}

/**
 * A name that may have a database in front (`db`.`table`). The last part is the name, and
 * `database` is the part in front of it, or null.
 */
function readQualifiedName(
  text: string,
  pos: number,
): { name: string; end: number; database: string | null } | null {
  const part = readName(text, pos);
  if (!part) return null;
  const dot = /^\s*\.\s*/.exec(text.slice(part.end, part.end + 8));
  if (dot) {
    const next = readName(text, part.end + dot[0].length);
    if (next) return { ...next, database: part.name };
  }
  return { ...part, database: null };
}

/** The column names of a list such as `(`a`, `b`)`, in lowercase, or null. */
function readNameList(text: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
    if (i >= text.length) return out.length > 0 ? out : null;
    const name = readName(text, i);
    if (!name) return null;
    out.push(name.name.toLowerCase());
    i = name.end;
    while (i < text.length && /\s/.test(text[i] as string)) i++;
    if (i >= text.length) return out;
    if (text[i] !== ",") return null;
    i += 1;
  }
}

/** Splits a text at commas outside parentheses and quotes. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === "\\" && quote !== "`") i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** The table and its columns from a `CREATE TABLE` statement, or null. */
export function parseCreateTable(sql: string): { table: string; columns: string[] } | null {
  const parsed = parseCreate(sql);
  return parsed ? { table: parsed.table, columns: parsed.columns } : null;
}

function parseCreate(
  sql: string,
): { table: string; columns: string[]; database: string | null } | null {
  const head =
    /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i.exec(
      sql,
    );
  if (!head) return null;
  const name = readQualifiedName(sql, head[0].length);
  if (!name) return null;
  let i = name.end;
  while (i < sql.length && /\s/.test(sql[i] as string)) i++;
  if (sql[i] !== "(") return null;
  // The body runs to the matching parenthesis.
  let depth = 0;
  let quote = "";
  let end = -1;
  for (let j = i; j < sql.length; j++) {
    const ch = sql[j] as string;
    if (quote) {
      if (ch === "\\" && quote !== "`") j += 1;
      else if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        end = j;
        break;
      }
    }
  }
  if (end < 0) return null;
  const columns: string[] = [];
  for (const raw of splitTopLevel(sql.slice(i + 1, end))) {
    const item = raw.trim();
    if (!item) continue;
    if (item[0] !== "`" && item[0] !== '"') {
      const word = /^[A-Za-z_]+/.exec(item)?.[0]?.toUpperCase();
      if (word && KEY_WORDS.has(word)) continue;
    }
    const col = readName(item, 0);
    if (!col) return null;
    columns.push(col.name.toLowerCase());
  }
  return columns.length > 0 ? { table: name.name, columns, database: name.database } : null;
}

/** The value of `SET TIME_ZONE = …`, or undefined when the statement is not one. */
export function parseSetTimeZone(sql: string): string | null | undefined {
  const m =
    /^\s*SET\s+(?:SESSION\s+|LOCAL\s+|@@(?:SESSION\.|LOCAL\.)?)?TIME_ZONE\s*(?::=|=)\s*(?:'([^'\\]*)'|"([^"\\]*)"|(\S+))\s*$/i.exec(
      sql,
    );
  if (!m) return undefined;
  const text = m[1] ?? m[2];
  return text === undefined ? null : text;
}

const INSERT_HEAD =
  /^\s*(?:INSERT|REPLACE)\s+(?:(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE)\s+)*(?:INTO\s+)?/i;

/** The table and the column list of an INSERT head (the text before VALUES), or null. */
export function parseInsertHead(
  head: string,
): { table: string; columns: string[] | null; tooLong: boolean; database: string | null } | null {
  const m = INSERT_HEAD.exec(head);
  if (!m) return null;
  const name = readQualifiedName(head, m[0].length);
  if (!name) return null;
  const rest = head.slice(name.end);
  const tail = /^\s*(?:\(([\s\S]*)\))?\s*VALUES?\s*$/i.exec(rest);
  if (!tail) return null;
  let columns: string[] | null = null;
  if (tail[1] !== undefined) {
    columns = readNameList(tail[1]);
    if (!columns) return null;
  }
  return {
    table: name.name,
    columns,
    tooLong: name.name.length > NAME_MAX,
    database: name.database,
  };
}

export class DumpReader {
  private readonly specs: Map<string, PreparedSpec>;
  private readonly limits: DumpLimits;
  private readonly emit: (event: DumpEvent) => void;
  private readonly created = new Map<string, string[]>();
  /** The database of the last `USE`. '' before the first one. */
  private database = "";
  /** The database in which each table that is read was seen first. */
  private readonly databaseOf = new Map<string, string>();
  private readonly twoReported = new Set<string>();

  private carry = "";
  private mode = TOP;
  private line = 1;
  private lineLength = 0;
  private lineTooLong = false;
  private execDepth = 0;
  private commentReturn = TOP;
  private stopped = false;
  private rows = 0;

  // A statement that is kept as text (STATEMENT), or skipped (SKIP).
  private stmt = "";
  private stmtLine = 0;
  private quote = 0;
  private escape = false;
  private kind: "unknown" | "insert" | "other" = "unknown";
  private parenDepth = 0;

  // An INSERT (VALUES).
  private vs = EXPECT_TUPLE;
  private table = "";
  private spec: PreparedSpec | null = null;
  private plan: (string | null)[] = [];
  private discard = false;
  private countReported = false;
  private col = 0;
  private row: Record<string, SqlValue> = {};
  private rowLine = 0;
  private rowDiscard = false;
  private rowTooLong = false;
  private keep = false;
  private value = "";
  private valueKind = TEXT;
  private tooLong = false;
  private bare = "";
  private introduced = false;

  constructor(options: {
    tables: Readonly<Record<string, TableSpec>>;
    limits?: Partial<DumpLimits>;
    onEvent: (event: DumpEvent) => void;
  }) {
    this.specs = new Map();
    for (const [table, spec] of Object.entries(options.tables)) {
      this.specs.set(table, {
        columns: new Set(spec.columns.map((c) => c.toLowerCase())),
        skip: new Set((spec.skip ?? []).map((c) => c.toLowerCase())),
        filter: spec.filter
          ? { column: spec.filter.column.toLowerCase(), values: new Set(spec.filter.values) }
          : null,
      });
    }
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.emit = options.onEvent;
  }

  /** Reads one chunk. A chunk may end anywhere. */
  push(chunk: string): void {
    if (this.stopped) return;
    const text = this.carry + chunk;
    this.carry = "";
    this.run(text, false);
  }

  /** Ends the input. Reports a statement that the file cuts off. */
  end(): void {
    if (this.stopped) return;
    const text = this.carry;
    this.carry = "";
    this.run(text, true);
    if (this.stopped) return;
    switch (this.mode) {
      case TOP:
      case LINE_COMMENT:
        break;
      case STATEMENT:
        // A last statement without `;`, outside a string, is complete.
        if (this.quote === 0) this.finishStatement();
        else this.problem("unexpected_end", this.stmtLine);
        break;
      case VALUES:
        // mysqldump ends every INSERT with `;`. Without it, the file is cut off, also when it
        // ends right after a row: more rows may be missing.
        this.problem("unexpected_end", this.rowLine || this.stmtLine);
        break;
      default:
        this.problem("unexpected_end", this.stmtLine || this.line);
    }
    this.mode = TOP;
    this.stopped = true;
  }

  private problem(code: DumpProblemCode, line: number): void {
    this.emit({ type: "problem", code, line, table: this.spec ? this.table : null });
  }

  /**
   * False when a table that is read was seen in another database before. The problem is
   * given one time for each table. A name without a database, before the first `USE`, is in
   * a database that the dump does not name: it fits any one database.
   */
  private oneDatabase(table: string, database: string | null, line: number): boolean {
    if (!this.specs.has(table)) return true;
    const now = database ?? this.database;
    if (now === "") return true;
    const first = this.databaseOf.get(table);
    if (first === undefined) {
      this.databaseOf.set(table, now);
      return true;
    }
    if (first === now) return true;
    if (!this.twoReported.has(table)) {
      this.twoReported.add(table);
      this.emit({ type: "problem", code: "two_databases", line, table });
    }
    return false;
  }

  /** Counts one character that was read. */
  private count(c: number): void {
    if (c === NL) {
      this.line += 1;
      this.lineLength = 0;
      this.lineTooLong = false;
    } else if (++this.lineLength > this.limits.maxLineLength && !this.lineTooLong) {
      this.lineTooLong = true;
      this.problem("line_too_long", this.line);
      if (this.mode === VALUES) this.rowDiscard = true;
    }
  }

  private run(text: string, final: boolean): void {
    const n = text.length;
    let i = 0;
    while (i < n && !this.stopped) {
      const c = text.charCodeAt(i);
      switch (this.mode) {
        case TOP: {
          if (isSpace(c) || c === SEMI) {
            this.count(c);
            i += 1;
            break;
          }
          const opened = this.commentStart(text, i, final, TOP);
          if (opened === -1) {
            this.carry = text.slice(i);
            return;
          }
          if (opened > 0) {
            i += opened;
            break;
          }
          if (c === STAR && this.execDepth > 0) {
            if (i + 1 >= n && !final) {
              this.carry = text.slice(i);
              return;
            }
            if (text.charCodeAt(i + 1) === SLASH) {
              this.execDepth -= 1;
              this.count(c);
              this.count(SLASH);
              i += 2;
              break;
            }
          }
          // A statement starts here.
          this.mode = STATEMENT;
          this.stmt = "";
          this.stmtLine = this.line;
          this.quote = 0;
          this.escape = false;
          this.kind = "unknown";
          this.parenDepth = 0;
          break;
        }
        case LINE_COMMENT: {
          const nl = text.indexOf("\n", i);
          const stop = nl === -1 ? n : nl;
          for (; i < stop; i++) this.count(text.charCodeAt(i));
          if (nl !== -1) {
            this.count(NL);
            i += 1;
            this.mode = this.commentReturn;
          }
          break;
        }
        case BLOCK_COMMENT: {
          if (c === STAR) {
            if (i + 1 >= n && !final) {
              this.carry = text.slice(i);
              return;
            }
            if (text.charCodeAt(i + 1) === SLASH) {
              this.count(c);
              this.count(SLASH);
              i += 2;
              this.mode = this.commentReturn;
              break;
            }
          }
          this.count(c);
          i += 1;
          break;
        }
        case STATEMENT: {
          const used = this.statementChar(text, i, final);
          if (used === -1) {
            this.carry = text.slice(i);
            return;
          }
          i += used;
          break;
        }
        case SKIP: {
          this.count(c);
          i += 1;
          if (this.quote !== 0) {
            if (this.escape) this.escape = false;
            else if (c === BS && this.quote !== BT) this.escape = true;
            else if (c === this.quote) this.quote = 0;
          } else if (c === SQ || c === DQ || c === BT) this.quote = c;
          else if (c === SEMI) this.endStatement();
          break;
        }
        case VALUES: {
          const used = this.valuesChars(text, i, final);
          if (used === -1) {
            this.carry = text.slice(i);
            return;
          }
          i += used;
          break;
        }
      }
    }
  }

  /**
   * A comment that starts at `i`: the characters it used (the comment is entered), 0 when
   * there is none, or -1 when the chunk ends too early to tell.
   */
  private commentStart(text: string, i: number, final: boolean, back: number): number {
    const c = text.charCodeAt(i);
    const n = text.length;
    if (c === HASH) {
      this.count(c);
      this.commentReturn = back;
      this.mode = LINE_COMMENT;
      return 1;
    }
    if (c === DASH) {
      if (i + 2 >= n && !final) return -1;
      if (text.charCodeAt(i + 1) === DASH) {
        const after = i + 2 < n ? text.charCodeAt(i + 2) : NL;
        if (isSpace(after) || i + 2 >= n) {
          this.count(c);
          this.count(DASH);
          this.commentReturn = back;
          this.mode = LINE_COMMENT;
          return 2;
        }
      }
      return 0;
    }
    if (c === SLASH) {
      if (i + 2 >= n && !final) return -1;
      if (text.charCodeAt(i + 1) !== STAR) return 0;
      const third = i + 2 < n ? text.charCodeAt(i + 2) : 0;
      if (third === BANG) {
        // `/*!` and up to 6 digits: MySQL runs the text inside.
        let j = i + 3;
        while (j < n && j < i + 9 && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
        if (j === n && !final && j < i + 9) return -1;
        for (let k = i; k < j; k++) this.count(text.charCodeAt(k));
        if (j === i + 9 && text.slice(i + 3, j) === "999999") {
          // No server has this version, so no server runs the text: a comment. MariaDB starts
          // a dump with `/*!999999\- enable the sandbox mode *\/`, which has no `;`.
          this.commentReturn = back;
          this.mode = BLOCK_COMMENT;
          return j - i;
        }
        this.execDepth += 1;
        return j - i;
      }
      this.count(c);
      this.count(STAR);
      this.commentReturn = back;
      this.mode = BLOCK_COMMENT;
      return 2;
    }
    return 0;
  }

  /** One step of a statement that is kept as text. Returns the characters used, or -1. */
  private statementChar(text: string, i: number, final: boolean): number {
    const c = text.charCodeAt(i);
    if (this.quote !== 0) {
      this.count(c);
      this.append(c, text, i);
      if (this.escape) this.escape = false;
      else if (c === BS && this.quote !== BT) this.escape = true;
      else if (c === this.quote) this.quote = 0;
      return 1;
    }
    if (c === SQ || c === DQ || c === BT) {
      this.count(c);
      this.quote = c;
      this.append(c, text, i);
      return 1;
    }
    if (c === SEMI) {
      this.count(c);
      this.finishStatement();
      return 1;
    }
    const opened = this.commentStart(text, i, final, STATEMENT);
    if (opened !== 0) {
      if (opened > 0) this.stmt += " ";
      return opened;
    }
    if (c === STAR && this.execDepth > 0) {
      if (i + 1 >= text.length && !final) return -1;
      if (text.charCodeAt(i + 1) === SLASH) {
        this.execDepth -= 1;
        this.count(c);
        this.count(SLASH);
        this.stmt += " ";
        return 2;
      }
    }
    if (this.kind === "unknown" && !((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) {
      this.kind = /^\s*(?:INSERT|REPLACE)\b/i.test(this.stmt) ? "insert" : "other";
    }
    if (this.kind === "insert") {
      if (c === LP && this.parenDepth === 0 && /\bVALUES?\s*$/i.test(this.stmt)) {
        // The head ends here. The `(` is read again as the first row.
        this.startValues();
        return 0;
      }
      if (c === LP) this.parenDepth += 1;
      else if (c === RP) this.parenDepth -= 1;
    }
    this.count(c);
    this.append(c, text, i);
    return 1;
  }

  private append(c: number, text: string, i: number): void {
    const max = this.kind === "insert" ? HEAD_MAX : this.limits.maxStatementLength;
    if (this.stmt.length >= max) {
      this.problem("statement_too_long", this.stmtLine);
      // Skip the rest of the statement, with the open string (if any) still open.
      this.mode = SKIP;
      this.stmt = "";
      return;
    }
    this.stmt += c < 0x80 ? String.fromCharCode(c) : (text[i] as string);
  }

  /** A statement that was kept as text ended with `;`. */
  private finishStatement(): void {
    const sql = this.stmt;
    this.stmt = "";
    this.mode = TOP;
    const word = /^\s*([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase();
    if (
      word === "CREATE" &&
      /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?TABLE\b/i.test(sql)
    ) {
      const table = parseCreate(sql);
      if (!table) {
        this.problem("syntax", this.stmtLine);
        return;
      }
      if (table.table.length > NAME_MAX) {
        this.problem("name_too_long", this.stmtLine);
        return;
      }
      if (!this.oneDatabase(table.table, table.database, this.stmtLine)) return;
      this.created.set(table.table, table.columns);
      this.emit({
        type: "create",
        table: table.table,
        columns: table.columns,
        line: this.stmtLine,
      });
    } else if (word === "SET") {
      const zone = parseSetTimeZone(sql);
      if (zone !== undefined) this.emit({ type: "time_zone", value: zone, line: this.stmtLine });
    } else if (word === "USE") {
      const head = /^\s*USE\s+/i.exec(sql);
      const name = head ? readName(sql, head[0].length) : null;
      if (name) this.database = name.name;
    } else if (word === "INSERT" || word === "REPLACE") {
      // An INSERT without VALUES (for example INSERT … SELECT) is not a dump row.
      this.problem("syntax", this.stmtLine);
    }
  }

  /** The INSERT head is complete. Prepares the column plan. */
  private startValues(): void {
    const head = parseInsertHead(this.stmt);
    this.stmt = "";
    this.mode = VALUES;
    this.vs = EXPECT_TUPLE;
    this.spec = null;
    this.table = "";
    this.plan = [];
    this.discard = true;
    this.countReported = false;
    this.rowLine = 0;
    if (!head) {
      this.problem("syntax", this.stmtLine);
      this.mode = SKIP;
      this.quote = 0;
      this.escape = false;
      return;
    }
    if (head.tooLong) {
      this.problem("name_too_long", this.stmtLine);
      return;
    }
    // A second database with a table of the same name: its rows are not read.
    if (!this.oneDatabase(head.table, head.database, this.stmtLine)) return;
    this.emit({ type: "insert", table: head.table, line: this.stmtLine });
    const spec = this.specs.get(head.table);
    if (!spec) return;
    this.table = head.table;
    this.spec = spec;
    const columns = head.columns ?? this.created.get(head.table) ?? null;
    if (!columns) {
      // Without the column order, no value can be read safely.
      this.problem("columns_unknown", this.stmtLine);
      return;
    }
    if (columns.length > this.limits.maxColumns) {
      this.problem("too_many_columns", this.stmtLine);
      return;
    }
    this.plan = columns.map((col) => (spec.columns.has(col) && !spec.skip.has(col) ? col : null));
    this.discard = false;
  }

  /** The statement ended (`;`), or was given up. */
  private endStatement(): void {
    this.mode = TOP;
    this.spec = null;
    this.table = "";
    this.stmt = "";
    this.quote = 0;
    this.escape = false;
  }

  /** A syntax error inside VALUES: skip to the end of the statement. */
  private valuesSyntax(): void {
    this.problem("syntax", this.line);
    this.mode = SKIP;
    this.quote = 0;
    this.escape = false;
  }

  private startValue(): void {
    if (this.col >= this.limits.maxColumns) {
      if (!this.discard) this.problem("too_many_columns", this.rowLine);
      this.discard = true;
    }
    this.keep = !this.discard && !this.rowDiscard && this.plan[this.col] != null;
    this.value = "";
    this.tooLong = false;
    this.valueKind = TEXT;
  }

  private addText(text: string): void {
    if (!this.keep || this.tooLong) return;
    if (this.value.length + text.length > this.limits.maxValueLength) {
      this.tooLong = true;
      this.value = "";
      return;
    }
    this.value += text;
  }

  /** A value is complete. `decoded` is undefined for a value whose text is in `this.value`. */
  private finishValue(decoded?: SqlValue): void {
    if (!this.keep) return;
    const key = this.plan[this.col] as string;
    if (this.tooLong) {
      this.rowTooLong = true;
      return;
    }
    let value: SqlValue;
    if (decoded !== undefined) value = decoded;
    else if (this.valueKind === HEX) value = decodeHex(this.value);
    else if (this.valueKind === BIT) value = decodeBits(this.value);
    else value = this.value;
    if (value === null && this.valueKind !== TEXT) {
      // X'zz' or b'2': not a value.
      this.problem("syntax", this.rowLine);
      this.rowDiscard = true;
      return;
    }
    if (value !== null && value.length > this.limits.maxValueLength) {
      this.rowTooLong = true;
      return;
    }
    const filter = this.spec?.filter;
    if (filter && filter.column === key && (value === null || !filter.values.has(value))) {
      // Not a row that the caller wants: its later values are not read.
      this.rowDiscard = true;
      return;
    }
    this.row[key] = value;
  }

  private finishRow(): void {
    const values = this.col + 1;
    if (this.discard) return;
    if (values !== this.plan.length) {
      if (!this.countReported) this.problem("column_count", this.rowLine);
      this.countReported = true;
      return;
    }
    if (this.rowTooLong) {
      this.problem("value_too_long", this.rowLine);
      return;
    }
    if (this.rowDiscard) return;
    this.rows += 1;
    if (this.rows > this.limits.maxRows) {
      this.problem("too_many_rows", this.rowLine);
      this.stopped = true;
      return;
    }
    this.emit({ type: "row", table: this.table, row: this.row, line: this.rowLine });
  }

  /** The bare token in `this.bare` ended before the character `c`. */
  private finishBare(c: number): "value" | "quote" | "intro" | "error" {
    const token = this.bare;
    this.bare = "";
    if (c === SQ && /^[xXbB]$/.test(token)) {
      this.valueKind = token === "x" || token === "X" ? HEX : BIT;
      return "quote";
    }
    if (token.startsWith("_") && /^_[A-Za-z0-9]+$/.test(token) && !this.introduced) {
      // A character set introducer, for example _binary '…'.
      this.introduced = true;
      return "intro";
    }
    const upper = token.toUpperCase();
    if (upper === "NULL") this.finishValue(null);
    else if (upper === "TRUE") this.finishValue("1");
    else if (upper === "FALSE") this.finishValue("0");
    else if (/^0x[0-9A-Fa-f]+$/.test(token)) {
      this.valueKind = HEX;
      this.value = token.slice(2);
      this.finishValue();
    } else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) this.finishValue(token);
    else return "error";
    return "value";
  }

  /**
   * A comment, or the end of a `/*!` comment, between two tokens of a VALUES list: the
   * characters used (a comment is entered), 0 when there is none, or -1 when the chunk ends
   * too early to tell.
   */
  private betweenTokens(text: string, i: number, final: boolean): number {
    const c = text.charCodeAt(i);
    if (c === STAR && this.execDepth > 0) {
      if (i + 1 >= text.length && !final) return -1;
      if (text.charCodeAt(i + 1) !== SLASH) return 0;
      this.execDepth -= 1;
      this.count(c);
      this.count(SLASH);
      return 2;
    }
    if (c !== SLASH && c !== HASH && c !== DASH) return 0;
    return this.commentStart(text, i, final, VALUES);
  }

  /** Steps of an INSERT's VALUES list. Returns the characters used, or -1. */
  private valuesChars(text: string, start: number, final: boolean): number {
    let i = start;
    const n = text.length;
    while (i < n && this.mode === VALUES && !this.stopped) {
      const c = text.charCodeAt(i);
      switch (this.vs) {
        case EXPECT_TUPLE: {
          const used = this.betweenTokens(text, i, final);
          if (used === -1) return i === start ? -1 : i - start;
          if (used > 0) {
            i += used;
            if (this.mode !== VALUES) return i - start;
            break;
          }
          if (isSpace(c)) {
            this.count(c);
            i += 1;
            break;
          }
          // A syntax error leaves the character to SKIP, so a quote there opens a string.
          if (c !== LP) {
            this.valuesSyntax();
            return i - start;
          }
          this.count(c);
          i += 1;
          this.col = 0;
          this.row = {};
          this.rowLine = this.line;
          this.rowDiscard = this.lineTooLong;
          this.rowTooLong = false;
          this.introduced = false;
          this.vs = EXPECT_VALUE;
          break;
        }
        case EXPECT_VALUE: {
          const used = this.betweenTokens(text, i, final);
          if (used === -1) return i === start ? -1 : i - start;
          if (used > 0) {
            i += used;
            if (this.mode !== VALUES) return i - start;
            break;
          }
          if (isSpace(c)) {
            this.count(c);
            i += 1;
            break;
          }
          if (!this.introduced) this.startValue();
          if (c === SQ || c === DQ) {
            this.count(c);
            i += 1;
            this.quote = c;
            this.escape = false;
            this.vs = STRING;
            break;
          }
          if (c === RP && this.col === 0 && !this.introduced) {
            // `()`: a row with no values.
            this.count(c);
            i += 1;
            this.col = -1;
            this.finishRow();
            this.vs = AFTER_TUPLE;
            break;
          }
          if (isBareChar(c)) {
            this.bare = "";
            this.vs = BARE;
            break;
          }
          this.valuesSyntax();
          return i - start;
        }
        case STRING: {
          // The fast part: a run of plain characters.
          const quote = this.quote;
          let j = i;
          if (!this.escape) {
            while (j < n) {
              const d = text.charCodeAt(j);
              if (d === quote || d === BS) break;
              this.count(d);
              j += 1;
            }
            if (j > i) this.addText(text.slice(i, j));
            i = j;
            if (i >= n) break;
          }
          const d = text.charCodeAt(i);
          if (this.escape) {
            this.escape = false;
            this.count(d);
            i += 1;
            if (this.valueKind === TEXT) this.addText(unescapeChar(text[i - 1] as string));
            else this.addText(text[i - 1] as string);
          } else if (d === BS) {
            this.count(d);
            i += 1;
            this.escape = true;
          } else {
            // The quote: the end, or the first half of a doubled quote.
            this.count(d);
            i += 1;
            this.vs = STRING_QUOTE;
          }
          break;
        }
        case STRING_QUOTE:
          if (c === this.quote) {
            this.count(c);
            i += 1;
            this.addText(String.fromCharCode(c));
            this.vs = STRING;
            break;
          }
          this.finishValue();
          this.introduced = false;
          this.vs = AFTER_VALUE;
          break;
        case BARE: {
          if (isBareChar(c)) {
            this.count(c);
            i += 1;
            // A kept value may be a long hex value. Of a skipped value, the start is enough.
            const limit = this.keep ? this.limits.maxValueLength * 2 + 2 : BARE_KEEP;
            if (this.bare.length < limit) this.bare += text[i - 1];
            else this.tooLong = true;
            break;
          }
          const kind = this.finishBare(c);
          if (kind === "error") {
            this.valuesSyntax();
            return i - start;
          }
          if (kind === "quote") {
            this.count(c);
            i += 1;
            this.quote = SQ;
            this.escape = false;
            this.vs = STRING;
            break;
          }
          if (kind === "intro") {
            this.vs = EXPECT_VALUE;
            break;
          }
          this.introduced = false;
          this.vs = AFTER_VALUE;
          break;
        }
        case AFTER_VALUE: {
          const used = this.betweenTokens(text, i, final);
          if (used === -1) return i === start ? -1 : i - start;
          if (used > 0) {
            i += used;
            if (this.mode !== VALUES) return i - start;
            break;
          }
          if (isSpace(c) || c === COMMA || c === RP) {
            this.count(c);
            i += 1;
          }
          if (isSpace(c)) break;
          if (c === COMMA) {
            this.col += 1;
            this.vs = EXPECT_VALUE;
            break;
          }
          if (c === RP) {
            this.finishRow();
            this.vs = AFTER_TUPLE;
            break;
          }
          this.valuesSyntax();
          return i - start;
        }
        case AFTER_TUPLE: {
          const used = this.betweenTokens(text, i, final);
          if (used === -1) return i === start ? -1 : i - start;
          if (used > 0) {
            i += used;
            if (this.mode !== VALUES) return i - start;
            break;
          }
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
            // For example ON DUPLICATE KEY UPDATE: the rows were read. Skip the rest.
            this.mode = SKIP;
            this.quote = 0;
            this.escape = false;
            return i - start;
          }
          if (!isSpace(c) && c !== COMMA && c !== SEMI) {
            this.valuesSyntax();
            return i - start;
          }
          this.count(c);
          i += 1;
          if (c === COMMA) this.vs = EXPECT_TUPLE;
          else if (c === SEMI) {
            this.endStatement();
            return i - start;
          }
          break;
        }
      }
    }
    return i - start;
  }
}

/** Reads a whole dump from text chunks. Resolves when the input ends. */
export async function readDump(
  chunks: AsyncIterable<string> | Iterable<string>,
  options: {
    tables: Readonly<Record<string, TableSpec>>;
    limits?: Partial<DumpLimits>;
    onEvent: (event: DumpEvent) => void;
  },
): Promise<void> {
  const reader = new DumpReader(options);
  for await (const chunk of chunks) reader.push(chunk);
  reader.end();
}
