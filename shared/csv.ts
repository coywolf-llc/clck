/**
 * CSV text for every CSV that the app makes: the reports, and the dry-run report of the
 * importer (in the browser and in the CLI). No runtime APIs, so it runs everywhere.
 *
 * A referrer, a title, or a value from a YOURLS dump is text from a stranger. A spreadsheet
 * runs a cell that starts with `=`, `+`, `-`, or `@` as a formula, and a tab or a line
 * break at the start can hide one. So such a text cell gets a `'` in front, and a
 * spreadsheet shows it as text. The check also looks past leading spaces and at the
 * full-width forms of these signs, which some spreadsheets read as the same signs.
 *
 * Text cells are always in quotes, with every `"` doubled. Numbers are written as they
 * are: a number cannot be a formula. Lines end with CRLF (RFC 4180).
 */

export type CsvValue = string | number | null | undefined;

/** A text that a spreadsheet could read as a formula. */
const FORMULA_START = /^[\s 　]*[=+\-@＝＋－＠]|^[\t\r\n]/;

/** True when a text cell needs the `'` guard. */
export function looksLikeFormula(text: string): boolean {
  return FORMULA_START.test(text);
}

/** One cell. `null` and `undefined` are an empty cell. */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const text = looksLikeFormula(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

/** One line, without the line end. */
export function csvLine(values: readonly CsvValue[]): string {
  return values.map(csvCell).join(",");
}

/** A CSV document: a header line and the rows. Every line ends with CRLF. */
export function toCsv(header: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  return [header, ...rows].map((row) => `${csvLine(row)}\r\n`).join("");
}
