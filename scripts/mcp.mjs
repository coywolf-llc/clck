// `npm run mcp`: the MCP server of CLCK for an AI tool on your computer (docs/plan-phase-5.md,
// section 3, "MCP script", Q143 to Q146, Q150). An MCP client (Claude Code, Claude Desktop, and
// others) starts it and talks to it over stdin and stdout. It talks to one CLCK domain over
// the REST API (`/api/v1`) with an API token of that domain. docs/setup.md, "Connect an AI
// tool (MCP)", has the steps.
//
// This file holds only the parts that need Node.js: the stdio framing, the settings from the
// environment, the token file and its checks, the call-limit state file, and the REST client
// over `fetch`. The protocol and the tools are in shared/mcp/, which has no runtime API, so
// a hosted endpoint on the Worker can use the same code.
//
// The settings are in the environment, never in the arguments:
//
// - CLCK_URL: the origin of one domain, https only (http for localhost, 127.0.0.1, and names
//   that end in .localhost). No path, no query, no user name.
// - CLCK_API_TOKEN_FILE: an absolute path to a file with the token and nothing else. Refused
//   when it is a symbolic link, belongs to another user, or the group or others can read it.
//   On Windows a token file is refused: the script cannot check who can read it.
// - CLCK_API_TOKEN: the token itself, for a client that fills it in from its secret store.
//   Setting both is an error. The script removes it from its own environment after it read it.
// - CLCK_MCP_WRITE=on: the tool create_link. CLCK_MCP_UPDATE=on: the tool update_link.
// - CLCK_MCP_CALLS_PER_MINUTE (1 to 60, default 10), CLCK_MCP_CALLS_PER_DAY (1 to 5,000,
//   default 200): a courtesy limit of the script, not of the server.
// - CLCK_MCP_STATE_DIR: the folder of the state file. Default ~/.clck-mcp.
//
// The script refuses to start when NODE_TLS_REJECT_UNAUTHORIZED is 0. It sends requests only
// to CLCK_URL, with redirect "error". The token is never written to stdout, stderr, the state
// file, or a tool result. Stdout has only MCP messages. Logs go to stderr, one line each, with
// a code and a fixed text.
//
// Node.js loads the TypeScript files of shared/ with type stripping (Q57):
// `npm run mcp` runs `node --experimental-strip-types scripts/mcp.mjs`.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ApiFailure,
  DEFAULT_LIMITS,
  LIMIT_RANGES,
  parseCallCount,
  takeCall,
} from "../shared/mcp/api.ts";
import { createLineReader, encodeMessage } from "../shared/mcp/lines.ts";
import { createSession, SERVER_INFO } from "../shared/mcp/protocol.ts";
import { createToolHost } from "../shared/mcp/tools.ts";

/** A setting that is wrong. The script ends with its code and text, and sends nothing. */
export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** An API token as the admin makes it (src/auth/api-tokens.ts). */
export const TOKEN_FORM = /^clck_[A-Za-z0-9]{40}$/;
const TOKEN_FILE_MAX = 1024;
const STATE_FILE_MAX = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const ANSWER_MAX_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 10_000;
const LOCK_TRIES = 60;

// O_NOFOLLOW: a symbolic link at the path is refused by the system (ELOOP), with no time
// between a check and the read. O_NONBLOCK: a FIFO at the path does not block the open.
// Both are 0 on Windows, where the token file is refused anyway.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;

const URL_PROBLEM =
  "CLCK_URL must be the origin of your CLCK domain: https:// and a host name, with no path, query, or user name, for example https://links.example.com. http:// works only for localhost, 127.0.0.1, and names that end in .localhost.";

/** The origin of CLCK_URL, or a ConfigError. */
export function checkUrl(value) {
  if (!value) {
    throw new ConfigError(
      "E_URL_MISSING",
      "Set CLCK_URL to the origin of your CLCK domain, for example https://links.example.com.",
    );
  }
  // Characters that a URL parser would drop or change without a word.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  if (/[\s\\?#@]/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConfigError("E_URL", URL_PROBLEM);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("E_URL", URL_PROBLEM);
  }
  const local =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname.endsWith(".localhost");
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.hostname === "" ||
    url.origin === "null"
  ) {
    throw new ConfigError("E_URL", URL_PROBLEM);
  }
  return url.origin;
}

function onOff(env, name) {
  const value = env[name];
  if (value === undefined || value === "" || value === "off") return false;
  if (value === "on") return true;
  throw new ConfigError("E_SWITCH", `${name} must be on or off.`);
}

function whole(env, name, range, fallback) {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  const n = /^\d{1,5}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < range.min || n > range.max) {
    throw new ConfigError(
      "E_LIMIT",
      `${name} must be a whole number from ${range.min} to ${range.max.toLocaleString("en-US")}.`,
    );
  }
  return n;
}

function tokenText(text) {
  const token = text.trim();
  if (!TOKEN_FORM.test(token)) {
    throw new ConfigError(
      "E_TOKEN_FORM",
      "The API token must be clck_ and 40 letters and digits, as the admin shows it when it makes the token.",
    );
  }
  return token;
}

/**
 * Reads the token file: a regular file of this user that the group and others cannot read,
 * and not a symbolic link. The checks are made on the open file, so the file cannot change
 * between the check and the read.
 */
export function readTokenFile(
  path,
  { platform = process.platform, uid = process.getuid?.() } = {},
) {
  if (platform === "win32") {
    throw new ConfigError(
      "E_TOKEN_FILE_WINDOWS",
      "On Windows the script cannot check who can read a token file, so it does not read one. Set CLCK_API_TOKEN from the secret store of your MCP client, or run the script in WSL.",
    );
  }
  if (!isAbsolute(path)) {
    throw new ConfigError("E_TOKEN_FILE_PATH", "CLCK_API_TOKEN_FILE must be an absolute path.");
  }
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  } catch (err) {
    if (err?.code === "ELOOP" || err?.code === "EMLINK") {
      throw new ConfigError(
        "E_TOKEN_FILE_LINK",
        "The token file is a symbolic link. Use the path of the file itself.",
      );
    }
    throw new ConfigError(
      "E_TOKEN_FILE_OPEN",
      "The token file cannot be read. Check CLCK_API_TOKEN_FILE.",
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ConfigError("E_TOKEN_FILE_KIND", "The token file is not a regular file.");
    }
    if (uid !== undefined && st.uid !== uid) {
      throw new ConfigError(
        "E_TOKEN_FILE_OWNER",
        "The token file belongs to another user. Make it with your own user.",
      );
    }
    if ((st.mode & 0o077) !== 0) {
      throw new ConfigError(
        "E_TOKEN_FILE_MODE",
        "The group or other users can read the token file. Run chmod 600 on it, then start again.",
      );
    }
    if (st.size > TOKEN_FILE_MAX) {
      throw new ConfigError("E_TOKEN_FILE_SIZE", "The token file must hold only the token.");
    }
    const buf = Buffer.alloc(TOKEN_FILE_MAX + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return tokenText(buf.subarray(0, n).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/**
 * The settings from the environment, checked in this order: TLS checks, CLCK_URL, the
 * switches and limits, the state folder, then the token. Throws a ConfigError with a fixed
 * text: no value of a variable is ever in it.
 */
export function readConfig(env, options = {}) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new ConfigError(
      "E_TLS",
      "NODE_TLS_REJECT_UNAUTHORIZED is 0, so the certificate of the server would not be checked and the token could go to another server. Remove that variable.",
    );
  }
  const origin = checkUrl(env.CLCK_URL);
  const switches = { write: onOff(env, "CLCK_MCP_WRITE"), update: onOff(env, "CLCK_MCP_UPDATE") };
  const limits = {
    perMinute: whole(
      env,
      "CLCK_MCP_CALLS_PER_MINUTE",
      LIMIT_RANGES.perMinute,
      DEFAULT_LIMITS.perMinute,
    ),
    perDay: whole(env, "CLCK_MCP_CALLS_PER_DAY", LIMIT_RANGES.perDay, DEFAULT_LIMITS.perDay),
  };
  const stateDir = env.CLCK_MCP_STATE_DIR || join(options.home ?? homedir(), ".clck-mcp");
  if (!isAbsolute(stateDir)) {
    throw new ConfigError("E_STATE_DIR", "CLCK_MCP_STATE_DIR must be an absolute path.");
  }
  const file = env.CLCK_API_TOKEN_FILE || "";
  const inline = env.CLCK_API_TOKEN || "";
  if (file && inline) {
    throw new ConfigError("E_TOKEN_BOTH", "Set CLCK_API_TOKEN_FILE or CLCK_API_TOKEN, not both.");
  }
  if (!file && !inline) {
    throw new ConfigError(
      "E_TOKEN_MISSING",
      "Set CLCK_API_TOKEN_FILE to the path of a file that holds an API token of the domain. docs/setup.md, Connect an AI tool (MCP), has the steps.",
    );
  }
  const token = file ? readTokenFile(file, options) : tokenText(inline);
  return { origin, token, switches, limits, stateDir };
}

/** Why the state file cannot be used. The tool result says it, and no call runs. */
class StateFailure extends Error {}

const STATE_HELP =
  "The MCP script keeps its call count in CLCK_MCP_STATE_DIR (default ~/.clck-mcp). No call runs until it can.";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The call limit in a state file that a restart and other sessions with the same CLCK_URL
 * share (Q150): `<state dir>/<16 hex characters of SHA-256 of the origin>.json`, mode 600, in a
 * folder with mode 700. It holds the UTC day, the calls of the day, and the times of the calls
 * of the last minute: no token, no URL. It is read and written under a lock file (`open` with
 * `wx`), and replaced with a rename. A lock older than 10 seconds is taken over. In the rare
 * race of two processes that take over the same old lock, one call can go uncounted: this is
 * a courtesy limit.
 */
export function createStateLimiter({
  dir,
  origin,
  limits,
  now = Date.now,
  platform = process.platform,
  uid = process.getuid?.(),
}) {
  const posix = platform !== "win32";
  const name = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  const file = join(dir, `${name}.json`);
  const lockFile = `${file}.lock`;

  function checkOwn(st, what) {
    if (!posix) return;
    if (uid !== undefined && st.uid !== uid) {
      throw new StateFailure(`The ${what} belongs to another user.`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new StateFailure(
        `The group or other users can use the ${what}. Run chmod ${what === "state folder" ? "700" : "600"} on it.`,
      );
    }
  }

  function ensureDir() {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      throw new StateFailure("The state folder cannot be made.");
    }
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new StateFailure("The state folder is not a folder, or it is a symbolic link.");
    }
    checkOwn(st, "state folder");
  }

  async function lock() {
    for (let i = 0; i < LOCK_TRIES; i++) {
      try {
        closeSync(openSync(lockFile, "wx", 0o600));
        return;
      } catch (err) {
        if (err?.code !== "EEXIST") throw new StateFailure("The lock file cannot be made.");
      }
      try {
        if (Date.now() - lstatSync(lockFile).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockFile);
          continue;
        }
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw new StateFailure("The lock file cannot be read.");
      }
      await sleep(10 + Math.floor(Math.random() * 30));
    }
    throw new StateFailure("Another session holds the lock of the state file.");
  }

  function read() {
    let fd;
    try {
      fd = openSync(file, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw new StateFailure("The state file cannot be read, or it is a symbolic link.");
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > STATE_FILE_MAX) {
        throw new StateFailure("The state file is not a regular file of the script.");
      }
      checkOwn(st, "state file");
      const buf = Buffer.alloc(STATE_FILE_MAX + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      let value;
      try {
        value = JSON.parse(buf.subarray(0, n).toString("utf8"));
      } catch {
        value = null;
      }
      const count = parseCallCount(value);
      if (!count) {
        throw new StateFailure("The state file is not valid. Delete it to start the count again.");
      }
      return count;
    } finally {
      closeSync(fd);
    }
  }

  function write(count) {
    const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    let fd;
    try {
      fd = openSync(tmp, "wx", 0o600);
      writeSync(fd, JSON.stringify(count));
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, file);
    } catch {
      if (fd !== undefined) closeSync(fd);
      try {
        unlinkSync(tmp);
      } catch {}
      throw new StateFailure("The state file cannot be written.");
    }
  }

  return {
    async take() {
      let locked = false;
      try {
        ensureDir();
        await lock();
        locked = true;
        const answer = takeCall(read(), now(), limits);
        if (!answer.ok) {
          // The clock went back: the stored times are now those of this refusal, so the
          // calls count for one minute from here, not until the old time is reached.
          const { store, ...refusal } = answer;
          if (store) write(store);
          return refusal;
        }
        write(answer.count);
        return { ok: true };
      } catch (err) {
        const reason = err instanceof StateFailure ? err.message : "The state file cannot be used.";
        return { ok: false, code: "state_error", message: `${reason} ${STATE_HELP}` };
      } finally {
        if (locked) {
          try {
            unlinkSync(lockFile);
          } catch {}
        }
      }
    },
  };
}

const ALLOWED_METHODS = new Set(["GET", "POST", "PATCH"]);

/** True for the error of `fetch` with `redirect: "error"` when the answer was a redirect. */
function isRedirectError(err) {
  const texts = [err?.message, err?.cause?.message].map((t) => String(t ?? "").toLowerCase());
  return texts.some((t) => t.includes("redirect"));
}

async function readCapped(res, maxBytes) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ApiFailure("too_large", "The API answer is larger than 1 MB.");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * The REST client of the tools: requests to `<origin>/api/v1` only, with the token, with
 * redirect "error", a time limit of 15 seconds, and an answer of at most 1 MB. `signal` is the
 * cancel of the tool call.
 */
export function createRestClient({
  origin,
  token,
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = ANSWER_MAX_BYTES,
}) {
  return {
    async request(req, signal) {
      if (!ALLOWED_METHODS.has(req.method) || !/^\/[a-z0-9/_-]*$/.test(req.path)) {
        throw new Error("This request is not one of a tool.");
      }
      const url = new URL(`${origin}/api/v1${req.path}`);
      for (const [key, value] of Object.entries(req.query ?? {})) url.searchParams.set(key, value);
      if (url.origin !== origin) throw new Error("This request is not one of a tool.");
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": `clck-mcp/${SERVER_INFO.version}`,
      };
      let body;
      if (req.body !== undefined) {
        headers["Content-Type"] = "application/json";
        // A link that a tool makes is held from the link health check until a person saves it
        // in the admin (AGENTS.md: a tool must not be able to make the Worker send a request
        // to a host of its choice). The client sets it, last, on every create. It is no field
        // of a tool, so a model cannot leave it out or change it.
        body = JSON.stringify(
          req.method === "POST" && req.path === "/links" ? { ...req.body, hold: true } : req.body,
        );
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const both = AbortSignal.any([signal, timeout]);
      const failed = (err) => {
        if (signal.aborted) return signal.reason;
        if (timeout.aborted) {
          return new ApiFailure("timeout", "The API did not answer in 15 seconds.");
        }
        if (err instanceof ApiFailure) return err;
        if (isRedirectError(err)) {
          return new ApiFailure(
            "redirect",
            "The API answered with a redirect. The script does not follow redirects: the token goes to CLCK_URL only. Check CLCK_URL.",
          );
        }
        return new ApiFailure("network", "The API could not be reached. Check CLCK_URL.");
      };
      let res;
      let text;
      try {
        res = await fetchImpl(url, {
          method: req.method,
          headers,
          body,
          redirect: "error",
          signal: both,
        });
        text = await readCapped(res, maxBytes);
      } catch (err) {
        throw failed(err);
      }
      let value = null;
      if (text.trim() !== "") {
        try {
          value = JSON.parse(text);
        } catch {
          value = undefined;
        }
      }
      const ok = res.status >= 200 && res.status <= 299;
      if (value === undefined || (ok && value === null)) {
        if (ok) throw new ApiFailure("not_json", "The API answer is not JSON.");
        value = null;
      }
      return { status: res.status, body: value };
    },
  };
}

/**
 * Serves a session over a byte stream: one message on each line. It ends (onEnd) when the
 * input ends and every running call has its answer.
 */
export function serveStdio(session, { input, output, secrets, onEnd }) {
  const pending = new Set();
  let ended = false;
  const write = (message) => {
    if (message) output.write(`${encodeMessage(message, secrets)}\n`);
  };
  const done = () => {
    if (ended && pending.size === 0) onEnd();
  };
  const reader = createLineReader((event) => {
    if (!event.ok) {
      write(event.error);
      return;
    }
    const p = session.receive(event.value).then(write, () => {});
    pending.add(p);
    p.finally(() => {
      pending.delete(p);
      done();
    });
  });
  input.on("data", (chunk) => reader.push(chunk));
  const finish = () => {
    if (ended) return;
    reader.end();
    ended = true;
    done();
  };
  input.on("end", finish);
  input.on("error", finish);
}

function fail(code, text) {
  process.stderr.write(`clck-mcp: ${code}: ${text}\n`);
  process.exitCode = 1;
}

export function main(env = process.env) {
  let config;
  try {
    config = readConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) fail(err.code, err.message);
    else fail("E_START", "The MCP script could not start.");
    return;
  }
  // The token is kept in this closure only.
  delete env.CLCK_API_TOKEN;
  const secrets = [config.token];
  const host = createToolHost({
    api: createRestClient({ origin: config.origin, token: config.token }),
    limiter: createStateLimiter({
      dir: config.stateDir,
      origin: config.origin,
      limits: config.limits,
    }),
    switches: config.switches,
    secrets,
  });
  const session = createSession({ host });
  process.stdout.on("error", () => process.exit(0));
  serveStdio(session, {
    input: process.stdin,
    output: process.stdout,
    secrets,
    // Ends after the last answer is written.
    onEnd: () => process.stdout.write("", () => process.exit(0)),
  });
}

function isMain(metaUrl) {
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

if (isMain(import.meta.url)) main();
