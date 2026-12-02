/**
 * The MCP protocol of the CLCK server (docs/plan-phase-5.md, section 3, "MCP script", Q145,
 * and "The read of revision 2026-07-28" in section 6).
 *
 * A dual-era server:
 * - The modern form (revision 2026-07-28): no handshake. Each request has the protocol version
 *   and the client capabilities in `_meta`. Methods: `server/discover`, `tools/list`,
 *   `tools/call`. Every result has `resultType: "complete"` and the server's name and version
 *   in `_meta`. `server/discover` and `tools/list` have `ttlMs` and `cacheScope`.
 * - The legacy form (2025-11-25 and 2025-06-18): an `initialize` request selects it for the
 *   process. Then `notifications/initialized`, `ping`, `tools/list`, and `tools/call`. A
 *   transport with no state (the hosted endpoint, Phase 6) gives the legacy version of each
 *   request in `ReceiveOptions.legacyVersion` instead (docs/plan-phase-6.md, M3).
 * - A notification (a message without `id`) never gets an answer, not even an error.
 *   `notifications/cancelled` aborts a running tool call, and nothing is sent for it after.
 *
 * - A request ID is a string of at most 256 characters or a safe integer. Any other ID gets
 *   -32600 with no `id`, so an answer can never grow from the ID (Phase 5 review).
 *
 * No runtime API: the Node script (scripts/mcp.mjs) and the Worker (src/mcp/http.ts) load
 * this file. The transport gives parsed messages to a session and writes what it returns.
 */

import { DATA_NOTE, type ToolHost, type ToolResult, UnknownToolError } from "./tools.ts";

/** The revisions that are served. The official client runs each one in a test. */
export const MODERN_VERSIONS: readonly string[] = ["2026-07-28"];
export const LEGACY_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18"];
export const SERVED_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

/** The message of -32022. The legacy versions are in `supported`, and need `initialize`. */
export const UNSUPPORTED_MESSAGE = `Unsupported protocol version. A request with _meta can use ${MODERN_VERSIONS.join(" or ")}. ${LEGACY_VERSIONS.join(" and ")} are served after initialize.`;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** The HTTP headers of a request do not match its body, or one is missing (Streamable HTTP). */
export const HEADER_MISMATCH = -32020;

export const META_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** The longest request ID that is a string. A longer one, and a number that is not a safe
 * integer, gets -32600 (Phase 5 review, round B, open question 3). */
export const ID_MAX = 256;

/** How long a client may keep the answer of `server/discover` and `tools/list`. */
export const CACHE_TTL_MS = 300_000;

export interface Implementation {
  name: string;
  title?: string;
  version: string;
}

export const SERVER_INFO: Implementation = { name: "clck", title: "CLCK", version: "1.0.0" };

/** The `instructions` of the server (Q146). */
export const INSTRUCTIONS = `Tools for the links of one CLCK domain, through its REST API. The tools can read links and their clicks. With the switches of the owner, they can make links and change the title, note, and tags of a link. No tool deletes a link or changes where a link goes. ${DATA_NOTE}`;

export type Message = Record<string, unknown>;
export type Id = string | number;

export interface SessionOptions {
  host: ToolHost;
  info?: Implementation;
  instructions?: string;
}

/** What a transport knows about one message besides its body. */
export interface ReceiveOptions {
  /**
   * The legacy version of this request, for a transport with no state: the Streamable HTTP
   * endpoint takes it from the `MCP-Protocol-Version` header. A request without the modern
   * `_meta` is then served in the legacy form of this version, with nothing kept between
   * requests. A version that is not in `LEGACY_VERSIONS` is ignored. The stdio script never
   * sets it: there, `initialize` selects the legacy form of the process.
   */
  legacyVersion?: string;
}

export interface Session {
  /**
   * Handles one parsed message. Resolves to the message to send, or null when nothing is sent:
   * for a notification, for an answer of the client, and for a cancelled call.
   */
  receive(message: unknown, options?: ReceiveOptions): Promise<Message | null>;
  /** Aborts every running tool call. Nothing is sent for them. */
  cancelAll(): void;
  /** The tool calls that are still running. */
  readonly running: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A request ID that is served: a string of at most `ID_MAX` characters, or a safe integer. */
export const isId = (value: unknown): value is Id =>
  (typeof value === "string" && value.length <= ID_MAX) ||
  (typeof value === "number" && Number.isSafeInteger(value));

/** A key of a request ID: `1` and `"1"` are two IDs. */
const idKey = (id: Id) => `${typeof id}:${id}`;

/** An error answer. `id` is left out when the request had no readable ID (MCP schema). */
export function errorMessage(
  id: Id | null,
  code: number,
  message: string,
  data?: unknown,
): Message {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return id === null ? { jsonrpc: "2.0", error } : { jsonrpc: "2.0", id, error };
}

const result = (id: Id, value: Record<string, unknown>): Message => ({
  jsonrpc: "2.0",
  id,
  result: value,
});

/** The answer of a line that is not JSON, or not UTF-8, or too long (no ID can be read). */
export const parseErrorMessage = (message: string): Message =>
  errorMessage(null, PARSE_ERROR, message);

/** A line of text as a message, or the parse error to send. */
export function parseMessage(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: Message } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: parseErrorMessage("Parse error: the message is not JSON.") };
  }
}

export function createSession(options: SessionOptions): Session {
  const info = options.info ?? SERVER_INFO;
  const instructions = options.instructions ?? INSTRUCTIONS;
  const host = options.host;
  /** The version of `initialize`, or null before it. It is the legacy form of the process. */
  let legacy: string | null = null;
  const running = new Map<string, AbortController>();

  const modern = (id: Id, value: Record<string, unknown>) =>
    result(id, { resultType: "complete", ...value, _meta: { [META_SERVER_INFO]: info } });

  const toolList = () => ({ tools: host.tools });

  function callParams(id: Id, params: Record<string, unknown>) {
    if (typeof params.name !== "string") {
      return errorMessage(
        id,
        INVALID_PARAMS,
        "Invalid params for tools/call: 'name' must be a string.",
      );
    }
    if (params.arguments !== undefined && !isObject(params.arguments)) {
      return errorMessage(
        id,
        INVALID_PARAMS,
        "Invalid params for tools/call: 'arguments' must be an object.",
      );
    }
    if (!host.tools.some((t) => t.name === params.name)) {
      const name = params.name.replace(/[^\w.-]/g, "?").slice(0, 64);
      return errorMessage(id, INVALID_PARAMS, `Unknown tool: ${name}`);
    }
    return null;
  }

  /** Starts a tool call. The controller is set before the first await, so a cancel finds it. */
  function call(
    id: Id,
    params: Record<string, unknown>,
    wrap: (value: ToolResult) => Message,
  ): Promise<Message | null> {
    const problem = callParams(id, params);
    if (problem) return Promise.resolve(problem);
    const key = idKey(id);
    if (running.has(key)) {
      return Promise.resolve(
        errorMessage(id, INVALID_REQUEST, "A request with this ID is still running."),
      );
    }
    const controller = new AbortController();
    running.set(key, controller);
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    return host
      .call(params.name as string, args, controller.signal)
      .then(
        (value) => (controller.signal.aborted ? null : wrap(value)),
        (err: unknown) => {
          if (controller.signal.aborted) return null;
          if (err instanceof UnknownToolError) {
            return errorMessage(id, INVALID_PARAMS, "Unknown tool.");
          }
          return errorMessage(id, INTERNAL_ERROR, "The tool call failed in the server.");
        },
      )
      .finally(() => {
        if (running.get(key) === controller) running.delete(key);
      });
  }

  function cancel(params: unknown): void {
    if (!isObject(params) || !isId(params.requestId)) return;
    const controller = running.get(idKey(params.requestId));
    if (!controller) return;
    running.delete(idKey(params.requestId));
    controller.abort(new Error("cancelled"));
  }

  function modernRequest(
    id: Id,
    method: string,
    params: Record<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<Message | null> | Message {
    const version = meta[META_VERSION];
    if (typeof version !== "string") {
      return errorMessage(
        id,
        INVALID_PARAMS,
        `Invalid params: _meta.${META_VERSION} must be a string.`,
      );
    }
    if (!MODERN_VERSIONS.includes(version)) {
      // `supported` names the legacy versions too, as the versioning page shows. A request in
      // this form can use only a modern one, so the message says how the others are served.
      return errorMessage(id, UNSUPPORTED_PROTOCOL_VERSION, UNSUPPORTED_MESSAGE, {
        supported: [...SERVED_VERSIONS],
        requested: version.slice(0, 64),
      });
    }
    if (!isObject(meta[META_CAPABILITIES])) {
      return errorMessage(
        id,
        INVALID_PARAMS,
        `Invalid params: _meta.${META_CAPABILITIES} must be an object.`,
      );
    }
    switch (method) {
      case "server/discover":
        return modern(id, {
          supportedVersions: [...SERVED_VERSIONS],
          capabilities: { tools: {} },
          instructions,
          ttlMs: CACHE_TTL_MS,
          cacheScope: "public",
        });
      case "tools/list":
        if (params.cursor !== undefined) return errorMessage(id, INVALID_PARAMS, "Invalid cursor.");
        // Private: the list depends on the switches of this install.
        return modern(id, { ...toolList(), ttlMs: CACHE_TTL_MS, cacheScope: "private" });
      case "tools/call":
        return call(id, params, (value) => modern(id, { ...value }));
      default:
        return errorMessage(id, METHOD_NOT_FOUND, "Method not found.");
    }
  }

  function legacyRequest(id: Id, method: string, params: Record<string, unknown>) {
    switch (method) {
      case "ping":
        return result(id, {});
      case "tools/list":
        if (params.cursor !== undefined) return errorMessage(id, INVALID_PARAMS, "Invalid cursor.");
        return result(id, toolList());
      case "tools/call":
        return call(id, params, (value) => result(id, { ...value }));
      default:
        return errorMessage(id, METHOD_NOT_FOUND, "Method not found.");
    }
  }

  function initialize(id: Id, params: Record<string, unknown>): Message {
    if (typeof params.protocolVersion !== "string") {
      return errorMessage(id, INVALID_PARAMS, "Invalid params: protocolVersion must be a string.");
    }
    // The version of the client when it is served, else the newest legacy version. Never
    // -32022: the client decides whether it goes on (Q145).
    const version = LEGACY_VERSIONS.includes(params.protocolVersion)
      ? params.protocolVersion
      : (LEGACY_VERSIONS[0] as string);
    legacy = version;
    return result(id, {
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: info,
      instructions,
    });
  }

  function receive(message: unknown, options: ReceiveOptions = {}): Promise<Message | null> {
    if (Array.isArray(message)) {
      return Promise.resolve(
        errorMessage(null, INVALID_REQUEST, "Invalid request: batches are not supported."),
      );
    }
    if (!isObject(message)) {
      return Promise.resolve(errorMessage(null, INVALID_REQUEST, "Invalid request."));
    }
    // A notification: never an answer, whatever its form.
    if (!Object.hasOwn(message, "id")) {
      if (message.method === "notifications/cancelled") cancel(message.params);
      return Promise.resolve(null);
    }
    const id = message.id;
    if (!isId(id)) {
      return Promise.resolve(errorMessage(null, INVALID_REQUEST, "Invalid request: bad id."));
    }
    // An answer of the client: this server sends no requests, so there is nothing to match.
    if (
      message.method === undefined &&
      (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))
    ) {
      return Promise.resolve(null);
    }
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return Promise.resolve(errorMessage(id, INVALID_REQUEST, "Invalid request."));
    }
    if (message.params !== undefined && !isObject(message.params)) {
      return Promise.resolve(
        errorMessage(id, INVALID_PARAMS, "Invalid params: params must be an object."),
      );
    }
    const method = message.method;
    const params = (message.params ?? {}) as Record<string, unknown>;
    const meta = isObject(params._meta) ? params._meta : null;

    if (method === "initialize") return Promise.resolve(initialize(id, params));
    if (meta && Object.hasOwn(meta, META_VERSION)) {
      return Promise.resolve(modernRequest(id, method, params, meta));
    }
    // Without the modern `_meta`: the legacy form. A ping may come before `initialize`.
    if (method === "ping") return Promise.resolve(result(id, {}));
    // The version of `initialize` in this session, or the one that the transport gives for
    // this request alone (M3).
    const given = options.legacyVersion;
    const version =
      legacy ?? (given !== undefined && LEGACY_VERSIONS.includes(given) ? given : null);
    if (version !== null) return Promise.resolve(legacyRequest(id, method, params));
    if (method === "server/discover" || method === "tools/list" || method === "tools/call") {
      return Promise.resolve(
        errorMessage(id, INVALID_PARAMS, `Invalid params: _meta.${META_VERSION} is required.`),
      );
    }
    return Promise.resolve(errorMessage(id, METHOD_NOT_FOUND, "Method not found."));
  }

  return {
    receive,
    cancelAll() {
      for (const controller of running.values()) controller.abort(new Error("cancelled"));
      running.clear();
    },
    get running() {
      return running.size;
    },
  };
}
