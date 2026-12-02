// What the import commands share (docs/plan-phase-5.md, Task 7, Q147): `npm run import:yourls`,
// `npm run import:csv`, and `npm run import:stop`.
//
// - The arguments: one parser, no --yes, and the typed domain name before the first write.
// - The D1 connection: the D1 `query` API with the setup token in CLOUDFLARE_API_TOKEN, or
//   the local D1 of `wrangler dev` with --local (never a remote binding). The token is never
//   stored or printed, and never put in an error (`guardIo`, scripts/lib/d1-rest.mjs).
// - The checks before the first write: the schema, the binding of numbers, the rollback of a
//   batch, and the limit vars of wrangler.jsonc against the deployed Worker.
// - The budget lines, the one-open-run rule (Q131), and the stop at the write budget with the
//   exact command to run again.
// - Every text of an import file goes through `safe()` before it is printed.

import { randomBytes } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dayOf, formatDay } from "../../shared/day.ts";
import { checkImportLink } from "../../shared/importers/link-row.ts";
import {
  domainByHostnameStatement,
  existingLinksStatement,
  openRunStatement,
  openRunsStatement,
  usageReadStatement,
} from "../../shared/importers/sql.ts";
import { TAGS_MAX } from "../../shared/link-rules.ts";
import { readConfig } from "../../src/config.ts";
import {
  ImportStop,
  LinkBatchError,
  nextMidnight,
  pauseRun,
  readRunState,
  writeLinkBatch,
} from "../../src/importers/write.ts";
import { CfError, createCf, listAccounts } from "./cf-api.mjs";
import { checkBatchRollback, checkParamTypes, createD1Rest, D1RestError } from "./d1-rest.mjs";
import { normalizeHostname } from "./hostname.mjs";

/** The audit log shows this where it shows the browser of a sign-in. */
export const CLI_UA = "Command line";

export const READ_CHUNK = 1024 * 1024;
export const LIST_MAX = 10;
export const PROGRESS_EVERY = 10;
const EXISTING_PAGE = 1000;
const PLACEHOLDER_DATABASE = "00000000-0000-0000-0000-000000000000";

/** A problem with the command line. Nothing was read or written. */
export class UsageError extends Error {}

/** The command stops here, with this message and exit code. */
export class Stop extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------
// Texts

/**
 * A text from an import file (or from the database), safe to print: control characters,
 * format characters (bidirectional marks and overrides, zero-width characters), every other
 * character that Unicode says to draw as nothing (`Default_Ignorable_Code_Point`: the Hangul
 * fillers U+115F, U+1160, U+3164, and U+FFA0, the combining grapheme joiner U+034F, the Khmer
 * inherent vowels U+17B4 and U+17B5, variation selectors, and tag characters), the Braille
 * blank U+2800, and the line and paragraph separators become `?`. So a hostile file cannot
 * move the cursor, change the order of a line, or hide text in the terminal.
 */
export function safe(text) {
  return String(text ?? "").replace(
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu,
    "?",
  );
}

export const n = (value) => Number(value).toLocaleString("en-US");
export const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}...` : text);
/** A text that ends with a period. */
export const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);
/** "1 link", "2 links". */
export const count = (value, one, many) => `${n(value)} ${value === 1 ? one : many}`;

/** One argument for a shell command line. */
export function shellArg(arg) {
  return /^[A-Za-z0-9_\-.,:/=@%+]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * The command to run again: `npm run <script> --` and the same arguments, without --report
 * (its file exists now).
 */
export function againCommand(script, argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--report") {
      i++;
      continue;
    }
    if (a.startsWith("--report=") || a === "--") continue;
    out.push(shellArg(a));
  }
  return `npm run ${script} -- ${out.join(" ")}`;
}

/** The command that stops the open import of a domain. */
export function stopCommand(host, local) {
  return `npm run import:stop -- --domain ${shellArg(host)}${local ? " --local" : ""}`;
}

/** A table on the terminal. Every cell goes through `safe()`. */
export function table(io, header, rows) {
  const all = [header, ...rows].map((r) => r.map((c) => clip(safe(c ?? "-"), 40)));
  const widths = header.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  for (const r of all)
    io.print(
      `    ${r
        .map((c, i) => c.padEnd(widths[i]))
        .join("  ")
        .trimEnd()}`,
    );
}

/** A list of the report: its count, and its first entries. */
export function list(io, title, capped, line) {
  if (capped.total === 0) return;
  io.print(`${title}: ${n(capped.total)}`);
  for (const item of capped.items.slice(0, LIST_MAX)) io.print(`  - ${line(item)}`);
  if (capped.total > LIST_MAX) {
    io.print(
      `  ... and ${n(capped.total - LIST_MAX)} more. The CSV report (--report) lists every link.`,
    );
  }
}

// ---------------------------------------------------------------------------------------
// Arguments

const camel = (flag) => flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/**
 * The flags of a command line, by their camelCase names. `values` take a value, `booleans`
 * take none, and `repeat` (value flags) may be given more than once (a list). `refuse` gives
 * the text of a UsageError for a flag that the command does not take, or null. No import
 * command has --yes or --confirm.
 */
export function parseFlags(argv, { values, booleans, repeat = [], refuse = () => null }) {
  const out = {};
  for (const flag of repeat) out[camel(flag)] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (!arg.startsWith("--")) throw new UsageError(`Unexpected argument: ${safe(arg)}`);
    let flag = arg.slice(2);
    let value;
    const eq = flag.indexOf("=");
    if (eq !== -1) {
      value = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (flag === "yes" || flag === "y" || flag === "confirm") {
      throw new UsageError(
        "There is no --yes or --confirm. The import asks you to type the domain name before it writes.",
      );
    }
    const refused = refuse(flag);
    if (refused) throw new UsageError(refused);
    if (booleans.has(flag)) {
      if (value !== undefined) throw new UsageError(`--${flag} takes no value.`);
      out[camel(flag)] = true;
      continue;
    }
    if (!values.has(flag)) throw new UsageError(`Unknown option --${safe(flag)}.`);
    if (value === undefined) {
      value = argv[i + 1];
      i++;
      if (value === undefined || value.startsWith("--")) {
        throw new UsageError(`--${flag} needs a value.`);
      }
    }
    if (repeat.includes(flag)) out[camel(flag)].push(value);
    else if (out[camel(flag)] !== undefined) throw new UsageError(`--${flag} is given twice.`);
    else out[camel(flag)] = value;
  }
  return out;
}

/** `skip` (default) or `rename`. */
export function skipOrRename(value, flag) {
  if (value === undefined) return "skip";
  if (value !== "skip" && value !== "rename") throw new UsageError(`--${flag} is skip or rename.`);
  return value;
}

/** The hostname of --domain. `localhost` (one label) only with --local. */
export function checkDomain(domain, local, what = "the CLCK domain to import into") {
  if (!domain) throw new UsageError(`--domain is missing: ${what}.`);
  const raw = domain.trim().toLowerCase();
  // `localhost` has one label. It is a domain only in the local database of wrangler dev.
  const host =
    normalizeHostname(domain) ?? (local && /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(raw) ? raw : null);
  if (!host) throw new UsageError("--domain is a hostname, for example clck.io.");
  return host;
}

/** --max-rows: 0 (none) or a whole number of rows. */
export function checkMaxRows(value) {
  if (value === undefined) return 0;
  if (!/^\d{1,10}$/.test(value) || Number(value) < 1) {
    throw new UsageError("--max-rows is a whole number of rows, 1 or more.");
  }
  return Math.min(Number(value), 1_000_000_000);
}

// ---------------------------------------------------------------------------------------
// The file

/** The bytes of a file in chunks of 1 MiB. Each chunk goes to `onBytes` first (the fingerprint). */
export async function* readBytes(path, onBytes) {
  for await (const buffer of createReadStream(path, { highWaterMark: READ_CHUNK })) {
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (onBytes) await onBytes(bytes);
    yield bytes;
  }
}

/** The file as text chunks (UTF-8, not strict: a YOURLS dump). */
export async function* readChunks(path, onBytes) {
  const decoder = new TextDecoder("utf-8");
  for await (const bytes of readBytes(path, onBytes)) {
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

// ---------------------------------------------------------------------------------------
// The database

export const prep = (db, s) => db.prepare(s.sql).bind(...s.params);

/** The ID of the D1 database in wrangler.jsonc (binding DB). */
function databaseOf(config) {
  const entry = (config.d1_databases ?? []).find((d) => d.binding === "DB");
  return { id: String(entry?.database_id ?? ""), name: String(entry?.database_name ?? "") };
}

/**
 * True when the database has the schema that the import commands write: `write_usage.api_rows`
 * (migration 0008), `write_usage.attempt_rows` (migration 0016, read by the budget of every
 * batch), and `links.import_kind` (migration 0018). SQLite keeps the columns of a
 * table, also the added ones, in the table's SQL text. A database of an older CLCK would fail
 * later with a raw SQL error ("no such column"), so the command stops before its first
 * statement.
 */
async function schemaIsCurrent(db) {
  const rows = (
    await db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('write_usage', 'links')",
      )
      .all()
  ).results;
  const sql = (name) => String(rows.find((r) => r.name === name)?.sql ?? "");
  return (
    /\bapi_rows\b/.test(sql("write_usage")) &&
    /\battempt_rows\b/.test(sql("write_usage")) &&
    /\bimport_kind\b/.test(sql("links"))
  );
}

/** The local D1 database of `wrangler dev`, with wrangler's own local runtime. */
export async function openLocalD1({ configPath, persistPath }) {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({
    configPath,
    persist: persistPath ? { path: persistPath } : true,
    // Never a remote binding: --local writes only to the database on this computer.
    remoteBindings: false,
  });
  return { db: proxy.env.DB, close: () => proxy.dispose() };
}

/**
 * The database to read and write: the local D1 with `local`, the D1 `query` API with the
 * token, or null (a dry run without a token makes no API call).
 *
 * deps: { env, fetch?, configPath, openLocal?, localPersistPath?, d1? }
 */
export async function openDatabase({ local }, { deps, config, token }) {
  if (local) {
    const opened = await (deps.openLocal ?? openLocalD1)({
      configPath: deps.configPath,
      persistPath: deps.localPersistPath,
    });
    const tables = await opened.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'import_runs'")
      .first();
    if (!tables) {
      await opened.close();
      throw new Stop("The local database has no CLCK tables. Run npm run db:migrate:local first.");
    }
    if (!(await schemaIsCurrent(opened.db))) {
      await opened.close();
      throw new Stop(
        "The local database is from an older version of CLCK. Run npm run db:migrate:local first.",
      );
    }
    return { ...opened, remote: false, local: true, label: "the local database of wrangler dev" };
  }
  if (!token) return null;
  const database = databaseOf(config);
  if (!database.id || database.id === PLACEHOLDER_DATABASE) {
    throw new Stop(
      "wrangler.jsonc has no database ID (d1_databases, binding DB). Run npm run setup first.",
    );
  }
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  let accountId =
    text(config.account_id) ||
    text(config.vars?.CF_ACCOUNT_ID) ||
    text(deps.env.CLOUDFLARE_ACCOUNT_ID);
  if (!accountId) {
    const accounts = await listAccounts(createCf(token, { fetch: deps.fetch }));
    if (accounts.length !== 1) {
      throw new Stop(
        "The token can see more than one account. Set account_id in wrangler.jsonc, or run npm run setup.",
      );
    }
    accountId = accounts[0].id;
  }
  const db = createD1Rest(token, {
    accountId,
    databaseId: database.id,
    fetch: deps.fetch,
    ...(deps.d1 ?? {}),
  });
  if (!(await checkParamTypes(db))) {
    throw new Stop(
      "The D1 API did not bind a number as a number. The import compares numbers in its statements, so it stops here. Nothing was written. Please open an issue.",
    );
  }
  if (!(await schemaIsCurrent(db))) {
    throw new Stop(
      "The database in Cloudflare is from an older version of CLCK. Run npm run deploy first. It applies the database migrations. Nothing was written.",
    );
  }
  return {
    db,
    close: async () => {},
    remote: true,
    local: false,
    accountId,
    label: `the D1 database ${safe(database.name || database.id)} in Cloudflare`,
  };
}

export async function readDomain(db, host) {
  const domain = await prep(db, domainByHostnameStatement(host)).first();
  if (!domain) {
    throw new Stop(
      `${host} is not a domain in CLCK. Add it in the admin first: Domains and API > Add a domain.`,
    );
  }
  return {
    id: Number(domain.id),
    hostname: String(domain.hostname),
    caseSensitive: domain.case_sensitive === 1,
  };
}

/**
 * The links of the domain, for the dry run, as the admin reads them (`GET …/import/links`):
 * the ID, slug, destination, source, deleted, the import kind, the offset, and `created_at`.
 * `tags`: also the tags of a link with an import kind, only for a CSV dry run with
 * --add-tags (each tag is one more row read).
 */
export async function readExisting(db, domainId, { tags: withTags = false } = {}) {
  const out = new Map();
  let after = "";
  for (;;) {
    const page = (
      await prep(
        db,
        existingLinksStatement(domainId, after, EXISTING_PAGE, { tags: withTags }),
      ).all()
    ).results;
    for (const l of page) {
      let tags = null;
      if (typeof l.tags === "string") {
        try {
          const parsed = JSON.parse(l.tags);
          if (Array.isArray(parsed)) tags = parsed.map(String);
        } catch {
          tags = null;
        }
      }
      out.set(String(l.slug), {
        id: Number(l.id),
        destination: String(l.destination),
        source: String(l.source),
        deleted: l.deleted === 1,
        importKind: l.import_kind ?? null,
        offset: Number(l.offset),
        createdAt: Number(l.created_at),
        ...(tags ? { tags } : {}),
      });
    }
    if (page.length < EXISTING_PAGE) return out;
    after = String(page[page.length - 1].slug);
  }
}

/**
 * The YOURLS keyword numbers that an import stored for the domain (Q54), as the admin reads
 * them for a CSV or Bitly dry run, or null.
 */
export async function readReservation(db, domainId) {
  const rows = (
    await db
      .prepare(
        `SELECT key, value FROM settings
         WHERE domain_id = ?1 AND key IN ('yourls_next_id', 'yourls_convert')`,
      )
      .bind(domainId)
      .all()
  ).results;
  const next = String(rows.find((r) => r.key === "yourls_next_id")?.value ?? "");
  const convert = String(rows.find((r) => r.key === "yourls_convert")?.value ?? "");
  if (!/^\d{1,30}$/.test(next)) return null;
  return { nextId: BigInt(next), convert: convert === "62" ? 62 : 36 };
}

/** The import batches need D1 to roll back a failed batch. Checked once, before the first write. */
export async function ensureRollback(db) {
  if (!(await checkBatchRollback(db, randomBytes(8).toString("hex")))) {
    throw new Stop(
      "The D1 API did not roll back a batch whose second statement failed. The budget check of the import needs that, so it writes nothing. Please open an issue.",
    );
  }
}

// ---------------------------------------------------------------------------------------
// Open runs (Q131)

const SOURCE_TEXT = { admin: "in the admin", cli: "on the command line" };

/** A run, in one line: its kind, its progress, its state, and where it started. */
export function runLine(run) {
  const links = `${n(run.links_done)} of ${n(run.links_total)} links`;
  const totals =
    run.kind === "yourls"
      ? `, ${n(run.totals_done)} of ${n(run.totals_total)} click total rows`
      : "";
  const at = new Date(Number(run.created_at));
  const started = Number.isNaN(at.getTime())
    ? "at an unknown time"
    : `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `run ${n(run.id)}, ${safe(run.kind)}, ${links}${totals}, ${safe(run.status)}, started ${started} ${SOURCE_TEXT[run.source] ?? safe(run.source)}`;
}

/** The open run of the domain with this fingerprint and kind (the run to resume), or null. */
export async function readOpenRun(db, domainId, fingerprint, kind) {
  const open = await prep(db, openRunStatement(domainId, fingerprint)).first();
  return open && open.kind === kind ? open : null;
}

/**
 * Throws a Stop when another run of the domain is open (Q131): another file, other settings,
 * or another kind. A domain has one open run that writes, in the admin and on the command
 * line. Nothing is written.
 */
export async function refuseOtherOpenRun(db, domain, fingerprint, kind, local) {
  const runs = (await prep(db, openRunsStatement(domain.id)).all()).results;
  const other = runs.find((r) => r.fingerprint !== fingerprint || r.kind !== kind);
  if (!other) return;
  throw new Stop(
    `Another import of ${domain.hostname} is open (${runLine(other)}). Nothing was written. A domain has one open import at a time. Finish that import: run it again with the same file and settings (in the admin: choose its file, run the dry run, and select Resume the import). Or stop it (its links stay):\n  ${stopCommand(domain.hostname, local)}`,
  );
}

/** The text of an ImportStop of a batch. */
export function stopMessage(stop, { host, kindName, local }) {
  switch (stop.problem) {
    case "clear_needed":
      return "This domain now holds the clicks of another import. Run the command again to see what it does.";
    case "not_open":
      return "This import is not open any more: it was stopped (in the admin, or with npm run import:stop), or a newer run of the same file and settings replaced it. Run the command again to start a new one.";
    case "no_run":
      return "The import run is gone. Run the command again.";
    case "import_open":
      return `Another import of this domain is open (in the admin or on the command line). Nothing of this batch was written. Finish that import first, or stop it:\n  ${stopCommand(host, local)}\nThen run this command again.`;
    case "clearing":
      return "The imported clicks of the YOURLS import of this domain are being removed. Nothing of this batch was written. Run the same command again when that is done: the import goes on where it stopped.";
    case "wrong_kind":
      return `This run is not a ${kindName} import. Nothing was written. Run the command again to start a new one.`;
    default:
      return `The import stopped (${stop.problem}).`;
  }
}

// ---------------------------------------------------------------------------------------
// Writing

/**
 * Writes one batch of links of the importer core, as the admin import route does: each link
 * goes through the link rules (shared/importers/link-row.ts), and the links that pass are
 * written by writeLinkBatch() of src/importers/write.ts. Returns one result for each link, in
 * order, with the slug as it was sent.
 *
 * `linkOnly` (a CSV or Bitly run): `created_at` and the offset can be null ("keep"), as the
 * admin route takes them. Tags (at most 20) and tombstones are checked by the link rules and
 * by the writer, which refuses both for a YOURLS run.
 */
export async function writeCheckedLinks(
  step,
  links,
  linksEnd,
  caseSensitive,
  { linkOnly = false } = {},
) {
  // The ranges that the admin route accepts for a batch (src/routes/admin-api/import.ts).
  const valid = (v, max) =>
    (linkOnly && v === null) || (Number.isSafeInteger(v) && v >= 0 && v <= max);
  for (const link of links) {
    if (!valid(link.created_at, step.now + 86_400_000)) {
      throw new Stop(
        `The date of the link ${safe(link.slug)} is not valid, or later than tomorrow. Check the time zones. Nothing of this batch was written.`,
      );
    }
    if (!valid(link.imported_click_offset, 1e15)) {
      throw new Stop(
        `The click counter of the link ${safe(link.slug)} is not valid. Nothing of this batch was written.`,
      );
    }
    if (link.tags !== undefined && (!Array.isArray(link.tags) || link.tags.length > TAGS_MAX)) {
      throw new Stop(
        `The link ${safe(link.slug)} has more than ${TAGS_MAX} tags. Nothing of this batch was written.`,
      );
    }
  }
  const checked = links.map((link) => ({
    sent: link.slug,
    check: checkImportLink(link, caseSensitive),
  }));
  const slugs = new Set();
  for (const { check } of checked) {
    if (!check.ok) continue;
    if (slugs.has(check.link.slug))
      throw new Stop("A slug is twice in a batch. Nothing of it was written.");
    slugs.add(check.link.slug);
  }
  const ok = checked.flatMap(({ check }) => (check.ok ? [check.link] : []));
  let written = [];
  try {
    written = ok.length > 0 ? await writeLinkBatch(step, ok, linksEnd, null) : [];
  } catch (error) {
    if (error instanceof LinkBatchError) throw new Stop(error.message);
    throw error;
  }
  const bySlug = new Map(written.map((r) => [r.slug, r]));
  return checked.map(({ sent, check }) => {
    if (!check.ok) {
      return {
        slug: sent,
        id: null,
        status: "refused",
        code: check.code,
        field: check.field,
        message: check.message,
      };
    }
    const r = bySlug.get(check.link.slug);
    return {
      slug: sent,
      id: r?.id ?? null,
      status: r?.status ?? "kept",
      ...(r?.tagsOverLimit ? { tagsOverLimit: true } : {}),
    };
  });
}

/**
 * The Stop of a run that the write budget of the day stopped, with the exact command to run
 * again. `wrote`: the run wrote a batch, so it is marked as paused (as the admin does).
 */
export async function budgetStop(step, error, wrote, command) {
  if (wrote) await pauseRun(step);
  return new Stop(
    `Today's limit is reached. The import wrote what fits today and stopped.\nRun the same command again after ${new Date(error.retryAt ?? nextMidnight(step.now)).toISOString()} (00:00 UTC). It goes on where it stopped:\n  ${command}`,
    2,
  );
}

/**
 * The typed domain name before a write. It needs a terminal: there is no --yes. `what` is
 * printed before the question. Throws a Stop when the name does not match (an empty name
 * never does).
 */
export async function askDomainName(io, host, what, nothing = "Nothing was written.") {
  if (!io.interactive) {
    throw new Stop(
      `Run this command in a terminal: it asks you to type the domain name before it writes. There is no --yes. ${nothing}`,
    );
  }
  io.print(what);
  if (!(await io.typed(host))) {
    throw new Stop(`The name did not match. ${nothing}`);
  }
}

// ---------------------------------------------------------------------------------------
// The budget

/** What the budget lines need: the run state, today's usage, and the open run (or null). */
export async function readBudget(step, open) {
  const state = await readRunState(step);
  const usage = await prep(step.db, usageReadStatement(dayOf(step.now))).first();
  return { state, usage, open };
}

export const sameLimits = (a, b) =>
  a.d1WriteBudget === b.d1WriteBudget && a.maxClicksPerDay === b.maxClicksPerDay;

/**
 * The limit vars of the deployed Worker, or null when they cannot be read. One GET of the
 * Worker's settings with the setup token (its documented permission Workers Scripts Edit
 * covers the read). A var that the Worker does not have is its default, as in the Worker.
 * It only reads, and any problem gives null: the caller then says that it could not compare.
 */
export async function readDeployedLimits(token, accountId, config, fetchImpl) {
  const name = String(config.vars?.WORKER_NAME || config.name || "").trim();
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(name) || !/^[0-9a-f]{32}$/i.test(String(accountId))) {
    return null;
  }
  try {
    const cf = createCf(token, { fetch: fetchImpl });
    const { result } = await cf.get(`/accounts/${accountId}/workers/scripts/${name}/settings`);
    if (!Array.isArray(result?.bindings)) return null;
    const vars = {};
    for (const b of result.bindings) {
      if (b?.type === "plain_text" && typeof b.name === "string" && typeof b.text === "string") {
        vars[b.name] = b.text;
      }
    }
    const read = readConfig(vars);
    return { d1WriteBudget: read.d1WriteBudget, maxClicksPerDay: read.maxClicksPerDay };
  } catch {
    return null;
  }
}

/** Stops before the typed name when wrangler.jsonc and the deployed Worker have other limits. */
export function checkDeployedLimits(limits, deployed) {
  if (deployed && !sameLimits(limits, deployed)) {
    throw new Stop(
      "Nothing was written. The import checks its limit with the numbers of wrangler.jsonc, so they must be the numbers of the Worker. Make them the same: run npm run deploy, or change the vars in wrangler.jsonc. Then run the command again.",
    );
  }
}

/** Stops with the command for tomorrow when the import can write nothing today. */
export function checkLeft(left, now, command) {
  if (left <= 0) {
    throw new Stop(
      `Today's limit is reached. Nothing was written. Run the same command again after ${new Date(nextMidnight(now)).toISOString()} (00:00 UTC):\n  ${command}`,
      2,
    );
  }
}

/**
 * Prints what the import can write today, and where its limits come from. Returns the rows
 * that it can write (Infinity for no limit).
 */
export function printBudget(io, limits, budget, maxRows, rows, at, source) {
  const { state, usage, open } = budget;
  const today = formatDay(dayOf(at));
  let runMax = maxRows;
  if (open) {
    let stored = 0;
    try {
      stored = Number(JSON.parse(open.settings)?.maxRowsPerDay) || 0;
    } catch {
      stored = 0;
    }
    if (stored !== maxRows) {
      io.print(
        stored > 0
          ? `This import started with --max-rows ${n(stored)}. That limit stays for it.`
          : "This import started without --max-rows. It stays without one.",
      );
    }
    runMax = stored;
  }
  const imported = Number(usage?.import_rows ?? 0);
  const used =
    Number(usage?.click_rows ?? 0) +
    imported +
    Number(usage?.cron_rows ?? 0) +
    Number(usage?.api_rows ?? 0);
  let left =
    limits.d1WriteBudget === 0 ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(state.allowed));
  if (runMax > 0) left = Math.min(left, Math.max(0, runMax - imported));
  if (limits.d1WriteBudget === 0) {
    io.print("D1_WRITE_BUDGET is 0 (Workers Paid plan): the import has no daily limit of its own.");
  } else {
    io.print(
      `Today (${today} UTC): the write budget is ${n(limits.d1WriteBudget)} rows. Clicks, imports, the daily job, and the APIs used ${n(used)}.`,
    );
  }
  io.print(
    `These limits come from wrangler.jsonc on this computer: D1_WRITE_BUDGET=${limits.d1WriteBudget}, MAX_CLICKS_PER_DAY=${limits.maxClicksPerDay}.`,
  );
  if (source.local) {
    io.print("With --local, they are not compared with a deployed Worker.");
  } else if (!source.deployed) {
    io.warn(
      "The command could not read the vars of the deployed Worker, so it cannot compare them. If the Worker runs with other numbers, the import uses the wrong limit. If you changed wrangler.jsonc, run npm run deploy first.",
    );
  } else if (sameLimits(limits, source.deployed)) {
    io.print("The deployed Worker has the same limits.");
  } else {
    io.warn(
      `The deployed Worker has D1_WRITE_BUDGET=${source.deployed.d1WriteBudget}, MAX_CLICKS_PER_DAY=${source.deployed.maxClicksPerDay}. wrangler.jsonc on this computer has other numbers.`,
    );
  }
  if (runMax > 0) io.print(`This import writes at most ${n(runMax)} rows a day.`);
  if (Number.isFinite(left)) {
    io.print(
      `The import can write about ${n(left)} rows today (after the reserve for the admin, the clicks and the link password checks that can still come today, and the daily job).`,
    );
    if (left < rows) {
      io.print(
        "That is less than the import needs. It stops at the limit. Then run the same command again after 00:00 UTC. It goes on where it stopped.",
      );
    }
  }
  return left;
}

// ---------------------------------------------------------------------------------------
// The command

/** Prints only texts without the token. */
export function guardIo(io, token) {
  if (!token) return io;
  const clean = (text) => String(text).split(token).join("[token]");
  return {
    ...io,
    print: (text = "") => io.print(clean(text)),
    warn: (text) => io.warn(clean(text)),
  };
}

export function d1Message(error) {
  switch (error.kind) {
    case "timeout":
    case "network":
      return `${error.message} The last batch may or may not be written. Run the same command again: the import goes on where it stopped, and it never adds a link or a click twice.`;
    case "query":
      return `D1 refused a statement: ${sentence(error.message)} Nothing of that batch was written. The import stopped. Run the same command again to go on.`;
    case "invalid_token":
      return "Cloudflare does not accept the token in CLOUDFLARE_API_TOKEN. Use your setup token (docs/setup.md, The setup token).";
    case "permission":
      return `Cloudflare refused: ${sentence(error.message)} The setup token needs the permission D1 Edit (docs/setup.md, The setup token).`;
    default:
      return `${sentence(error.message)} Nothing more was sent. Run the same command again later.`;
  }
}

/**
 * The exit code of an error, with its text on the terminal. `script` names the command in the
 * help line. `stopText` gives the text of an ImportStop.
 */
export function errorExit(io, error, { script, stopText }) {
  if (error instanceof UsageError) {
    io.warn(error.message);
    io.warn(`Run npm run ${script} -- --help to see the options.`);
    return 1;
  }
  if (error instanceof Stop) {
    io.warn(error.message);
    return error.code;
  }
  if (error instanceof D1RestError) {
    io.warn(d1Message(error));
    return 1;
  }
  if (error instanceof ImportStop) {
    io.warn(stopText(error));
    return 1;
  }
  if (error instanceof CfError) {
    io.warn(
      error.kind === "invalid_token"
        ? "Cloudflare does not accept the token in CLOUDFLARE_API_TOKEN."
        : `Cloudflare refused: ${error.message}`,
    );
    return 1;
  }
  io.warn(error instanceof Error ? error.message : String(error));
  return 1;
}

/** True when the module of `metaUrl` is the script that Node.js runs. */
export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(metaUrl))).href
    );
  } catch {
    return false;
  }
}
