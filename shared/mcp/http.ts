/**
 * The rules of the Streamable HTTP transport for one POST (docs/plan-phase-6.md, "The hosted
 * MCP endpoint", Q170, and the build notes of Tasks 9 and 10). Read on 2026-12-02 from the
 * source of the specification: 2026-07-28 `basic/transports/streamable-http`, `basic/versioning`,
 * and `basic/index`, and 2025-11-25 `basic/transports` and `basic/lifecycle`.
 *
 * The endpoint keeps nothing between requests. So the form of each request is decided from the
 * request alone:
 * - `initialize` is the legacy form. Its answer has no session ID, and it ignores the header.
 * - Every other request needs `MCP-Protocol-Version`. A modern version (2026-07-28) is the
 *   modern form: the header must be the version in `_meta`, `Mcp-Method` must be the method,
 *   and `Mcp-Name` the tool of a `tools/call` (its Base64 form is decoded first). A legacy
 *   version (2025-11-25, 2025-06-18) is the legacy form of that version, and the body must not
 *   have the modern `_meta` version. A missing header, a header that does not match, and a
 *   header with characters that are not allowed get `400` with -32020 (`HeaderMismatch`).
 *   Another version gets `400` with -32022 and the list `supported`.
 * - A notification and an answer of the client get `202` with no body. The header rules of a
 *   request do not apply to them (2026-07-28: "header requirements for notification POSTs are
 *   not defined"); only a header with a version that is not served is refused.
 * - A batch, a body that is not an object, and a bad ID get `400` with -32600 and no `id`.
 *
 * No runtime API: pure functions over the parsed body and a header reader.
 */

import {
  errorMessage,
  HEADER_MISMATCH,
  type Id,
  INVALID_PARAMS,
  INVALID_REQUEST,
  isId,
  LEGACY_VERSIONS,
  META_CAPABILITIES,
  META_VERSION,
  METHOD_NOT_FOUND,
  type Message,
  MODERN_VERSIONS,
  PARSE_ERROR,
  SERVED_VERSIONS,
  UNSUPPORTED_MESSAGE,
  UNSUPPORTED_PROTOCOL_VERSION,
} from "./protocol.ts";

/** What the rules read of the request headers. Names are compared without case. */
export interface HeaderReader {
  get(name: string): string | null;
}

export type Form = "modern" | "legacy";

/** The form of a request that passed the rules, or the answer to send. */
export type HttpForm =
  | { ok: true; kind: "request"; form: "modern"; id: Id; method: string }
  | {
      ok: true;
      kind: "request";
      form: "legacy";
      id: Id;
      method: string;
      /** The version of the header; null for `initialize`, whose version is in its body. */
      legacyVersion: string | null;
    }
  /** A notification, or an answer of the client: `202` with no body. */
  | { ok: true; kind: "notification" }
  | { ok: false; status: number; body: Message };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain header value: visible ASCII with spaces inside, as `Headers.get()` gives it. */
const PLAIN = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
/** The Base64 form of a header value: `=?base64?…?=` (case-sensitive markers). */
const SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

/**
 * A header value as the body has it: the Base64 form decoded (strict UTF-8), or the plain
 * value. Null for a value with characters that are not allowed, or a Base64 form that does
 * not decode. A value that looks like the Base64 form is always decoded: the client must
 * encode a plain value of that form.
 */
export function decodeHeaderValue(value: string): string | null {
  if (value.startsWith("=?base64?") && value.endsWith("?=")) {
    const data = SENTINEL.exec(value)?.[1];
    if (data === undefined || data.length % 4 !== 0) return null;
    let binary: string;
    try {
      binary = atob(data);
    } catch {
      return null;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  return PLAIN.test(value) ? value : null;
}

/** A value of the client in a message: printable ASCII only, and short. */
function shown(value: unknown): string {
  const text =
    typeof value === "string" ? value : value === undefined ? "" : String(JSON.stringify(value));
  const clean = text.replace(/[^\x20-\x7e]/g, "?");
  return clean.length > 64 ? `${clean.slice(0, 64)}...` : clean;
}

const bad = (status: number, body: Message): HttpForm => ({ ok: false, status, body });

function mismatch(id: Id, header: string, sent: string, body: unknown): HttpForm {
  return bad(
    400,
    errorMessage(
      id,
      HEADER_MISMATCH,
      `Header mismatch: ${header} header value '${shown(sent)}' does not match body value '${shown(body)}'.`,
    ),
  );
}

function missing(id: Id, header: string, data?: unknown): HttpForm {
  return bad(
    400,
    errorMessage(id, HEADER_MISMATCH, `Header mismatch: the ${header} header is required.`, data),
  );
}

function notAllowed(id: Id, header: string): HttpForm {
  return bad(
    400,
    errorMessage(
      id,
      HEADER_MISMATCH,
      `Header mismatch: the ${header} header has characters that are not allowed.`,
    ),
  );
}

function unsupported(id: Id | null, version: string): HttpForm {
  return bad(
    400,
    errorMessage(id, UNSUPPORTED_PROTOCOL_VERSION, UNSUPPORTED_MESSAGE, {
      supported: [...SERVED_VERSIONS],
      requested: shown(version),
    }),
  );
}

/** The answer to a body that is not JSON, or not UTF-8: `400` with -32700 and no `id`. */
export function parseErrorForm(message: string): HttpForm {
  return bad(400, errorMessage(null, PARSE_ERROR, message));
}

/** True for a message that is an answer of the client (no method, a result or an error). */
const isAnswer = (m: Record<string, unknown>) =>
  m.method === undefined && (Object.hasOwn(m, "result") || Object.hasOwn(m, "error"));

/**
 * The form of one parsed POST body with its headers, or the answer to send (`400` for every
 * problem of the form or the headers). The endpoint then gives a request to the session with
 * `legacyVersion`, and turns its answer into a status with `httpStatus()`.
 */
export function requestForm(message: unknown, headers: HeaderReader): HttpForm {
  if (Array.isArray(message)) {
    return bad(
      400,
      errorMessage(null, INVALID_REQUEST, "Invalid request: batches are not supported."),
    );
  }
  if (!isObject(message)) return bad(400, errorMessage(null, INVALID_REQUEST, "Invalid request."));
  const header = headers.get("MCP-Protocol-Version");
  // A notification (no `id`) or an answer of the client: nothing to answer. Only a version
  // that is not served is refused.
  if (!Object.hasOwn(message, "id") || (isId(message.id) && isAnswer(message))) {
    if (header !== null && !SERVED_VERSIONS.includes(header)) return unsupported(null, header);
    return { ok: true, kind: "notification" };
  }
  const id = message.id;
  if (!isId(id)) return bad(400, errorMessage(null, INVALID_REQUEST, "Invalid request: bad id."));
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return bad(400, errorMessage(id, INVALID_REQUEST, "Invalid request."));
  }
  if (message.params !== undefined && !isObject(message.params)) {
    return bad(400, errorMessage(id, INVALID_PARAMS, "Invalid params: params must be an object."));
  }
  const method = message.method;
  // `initialize` selects the legacy form; its version is in its body.
  if (method === "initialize") {
    return { ok: true, kind: "request", form: "legacy", id, method, legacyVersion: null };
  }
  if (header === null) {
    return missing(id, "MCP-Protocol-Version", { supported: [...SERVED_VERSIONS] });
  }
  if (!PLAIN.test(header)) return notAllowed(id, "MCP-Protocol-Version");
  const params = (message.params ?? {}) as Record<string, unknown>;
  const meta = isObject(params._meta) ? params._meta : null;
  const bodyVersion = meta && Object.hasOwn(meta, META_VERSION) ? meta[META_VERSION] : undefined;
  if (MODERN_VERSIONS.includes(header)) {
    if (bodyVersion !== header) return mismatch(id, "MCP-Protocol-Version", header, bodyVersion);
    // A modern request without a required `_meta` field is malformed: -32602, HTTP 400.
    if (!isObject(meta?.[META_CAPABILITIES])) {
      return bad(
        400,
        errorMessage(
          id,
          INVALID_PARAMS,
          `Invalid params: _meta.${META_CAPABILITIES} must be an object.`,
        ),
      );
    }
    const sentMethod = headers.get("Mcp-Method");
    if (sentMethod === null) return missing(id, "Mcp-Method");
    if (!PLAIN.test(sentMethod)) return notAllowed(id, "Mcp-Method");
    if (sentMethod !== method) return mismatch(id, "Mcp-Method", sentMethod, method);
    if (method === "tools/call") {
      const raw = headers.get("Mcp-Name");
      if (raw === null) return missing(id, "Mcp-Name");
      const name = decodeHeaderValue(raw);
      if (name === null) return notAllowed(id, "Mcp-Name");
      if (name !== params.name) return mismatch(id, "Mcp-Name", name, params.name);
    }
    return { ok: true, kind: "request", form: "modern", id, method };
  }
  if (LEGACY_VERSIONS.includes(header)) {
    // A legacy request has no modern version in its body.
    if (bodyVersion !== undefined) return mismatch(id, "MCP-Protocol-Version", header, bodyVersion);
    return { ok: true, kind: "request", form: "legacy", id, method, legacyVersion: header };
  }
  return unsupported(id, header);
}

/**
 * The HTTP status of an answer of the session: `202` for no answer; `400` for a malformed
 * request, a header problem, and a version that is not served; `404` for an unknown method of
 * the modern form (the legacy form keeps `200`, as JSON-RPC over HTTP does); else `200`.
 */
export function httpStatus(answer: Message | null, form: Form): number {
  if (answer === null) return 202;
  const error = answer.error;
  if (!isObject(error)) return 200;
  switch (error.code) {
    case PARSE_ERROR:
    case INVALID_REQUEST:
    case HEADER_MISMATCH:
    case UNSUPPORTED_PROTOCOL_VERSION:
      return 400;
    case METHOD_NOT_FOUND:
      return form === "modern" ? 404 : 200;
    default:
      return 200;
  }
}
