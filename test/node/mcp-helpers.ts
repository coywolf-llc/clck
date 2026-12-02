import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Helpers of the MCP script tests: a made-up REST API on 127.0.0.1, a temporary home with a
 * token file, and the script as a child process with hand-written lines.
 */

export const SCRIPT = resolve("scripts", "mcp.mjs");
export const scriptArgs = () => ["--experimental-strip-types", SCRIPT];

/** A token of the right form. Tests look for it in every byte that the script writes. */
export const TOKEN = `clck_${"Tk9".repeat(13)}Z`;

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
  /** True when the client closed the connection before the answer. */
  aborted: boolean;
}

export interface Reply {
  status?: number;
  body?: unknown;
  /** Raw text in place of the JSON of `body`. */
  text?: string;
  headers?: Record<string, string>;
  /** Waits this long before the answer. */
  delayMs?: number;
}

export interface FakeApi {
  origin: string;
  requests: SeenRequest[];
  /** Replaces the answer of later requests. */
  reply: (fn: (req: SeenRequest) => Reply | Promise<Reply>) => void;
  /** Resolves when the API has seen `n` requests. */
  seen: (n: number) => Promise<void>;
  close: () => Promise<void>;
}

export async function fakeApi(fn: (req: SeenRequest) => Reply | Promise<Reply>): Promise<FakeApi> {
  let answer = fn;
  const requests: SeenRequest[] = [];
  const waiters: { n: number; resolve: () => void }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const seen: SeenRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        aborted: false,
      };
      res.on("close", () => {
        if (!res.writableFinished) seen.aborted = true;
      });
      requests.push(seen);
      for (const w of waiters.filter((x) => requests.length >= x.n)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
      const r = await answer(seen);
      if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
      if (res.destroyed) return;
      res.writeHead(r.status ?? 200, {
        "Content-Type": "application/json",
        ...(r.headers ?? {}),
      });
      res.end(r.text ?? (r.body === undefined ? "" : JSON.stringify(r.body)));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    reply: (f) => {
      answer = f;
    },
    seen: (n) =>
      requests.length >= n
        ? Promise.resolve()
        : new Promise((ok) => waiters.push({ n, resolve: ok })),
    close: () =>
      new Promise((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

/** A temporary home with a token file (mode 600) and a path for the state folder. */
export function tempSetup() {
  const home = mkdtempSync(join(tmpdir(), "clck-mcp-test-"));
  const tokenDir = join(home, "secret");
  mkdirSync(tokenDir, { mode: 0o700 });
  const tokenFile = join(tokenDir, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const stateDir = join(home, "state");
  return {
    home,
    tokenFile,
    stateDir,
    /** The environment of the script: nothing of the parent, so no real setting leaks in. */
    env: (origin: string, more: Record<string, string> = {}): Record<string, string> => ({
      HOME: home,
      CLCK_URL: origin,
      CLCK_API_TOKEN_FILE: tokenFile,
      CLCK_MCP_STATE_DIR: stateDir,
      ...more,
    }),
    remove: () => rmSync(home, { recursive: true, force: true }),
  };
}

export type Json = Record<string, unknown>;

export interface Running {
  child: ChildProcessWithoutNullStreams;
  /** Writes one message (an object is written as JSON) and a newline. */
  send: (message: unknown) => void;
  /** Writes raw text, as it is. */
  raw: (text: string | Buffer) => void;
  /** The next message whose `id` is this one. */
  answer: (id: string | number, timeoutMs?: number) => Promise<Json>;
  /** Every byte of stdout and stderr so far. */
  stdout: () => Buffer;
  stderr: () => string;
  /** Closes stdin and resolves with the exit code when the process ends. */
  end: () => Promise<number | null>;
  exited: Promise<number | null>;
}

/**
 * Node.js 22.12 to 22.17 write a warning about type stripping to stderr before the script
 * runs (docs/setup.md, "Connect an AI tool (MCP)", says so). Only these two lines of Node.js
 * itself are taken out, at the start, so the tests still see every byte that the script writes.
 * The pattern names every character of the two lines but the process ID, so it never takes out
 * text that the script wrote, such as the token.
 */
const NODE_TYPE_STRIPPING_WARNING =
  /^\(node:\d+\) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n)?/;

export function withoutNodeWarning(text: string): string {
  return text.replace(NODE_TYPE_STRIPPING_WARNING, "");
}

/** Starts the script with this environment only (no variable of the parent). */
export function start(env: Record<string, string>): Running {
  const child = spawn(process.execPath, scriptArgs(), { env, stdio: "pipe" });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const messages: Json[] = [];
  const waiters: { id: string | number; resolve: (m: Json) => void }[] = [];
  let partial = "";
  child.stdout.on("data", (c: Buffer) => {
    out.push(c);
    partial += c.toString("utf8");
    let nl = partial.indexOf("\n");
    while (nl !== -1) {
      const line = partial.slice(0, nl);
      partial = partial.slice(nl + 1);
      const msg = JSON.parse(line) as Json;
      messages.push(msg);
      for (const w of waiters.filter((x) => x.id === msg.id)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
      nl = partial.indexOf("\n");
    }
  });
  child.stderr.on("data", (c: Buffer) => err.push(c));
  const exited = new Promise<number | null>((ok) => child.on("close", (code) => ok(code)));
  return {
    child,
    send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`),
    raw: (t) => child.stdin.write(t),
    answer: (id, timeoutMs = 10_000) => {
      const found = messages.find((m) => m.id === id);
      if (found) return Promise.resolve(found);
      return new Promise((ok, fail) => {
        const timer = setTimeout(
          () => fail(new Error(`no answer for ${id}: ${Buffer.concat(err).toString()}`)),
          timeoutMs,
        );
        waiters.push({
          id,
          resolve: (m) => {
            clearTimeout(timer);
            ok(m);
          },
        });
      });
    },
    stdout: () => Buffer.concat(out),
    stderr: () => withoutNodeWarning(Buffer.concat(err).toString("utf8")),
    end: () => {
      child.stdin.end();
      return exited;
    },
    exited,
  };
}

/** The messages of all of stdout. Throws when a line is not JSON. */
export function lines(stdout: Buffer): Json[] {
  const text = stdout.toString("utf8");
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Error("stdout does not end with a newline");
  return text
    .slice(0, -1)
    .split("\n")
    .map((l) => JSON.parse(l) as Json);
}

export const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** A modern request: the version and the capabilities in `_meta`. */
export function modern(id: number | string, method: string, params: Json = {}): Json {
  return { jsonrpc: "2.0", id, method, params: { ...params, _meta: META } };
}

/** A modern tools/call. */
export const call = (id: number | string, name: string, args: Json = {}) =>
  modern(id, "tools/call", { name, arguments: args });

/** The JSON of the text block of a tool result. */
export function textJson(answer: Json): Json {
  const result = answer.result as { content: { text: string }[] };
  return JSON.parse(result.content[0]?.text ?? "null") as Json;
}
