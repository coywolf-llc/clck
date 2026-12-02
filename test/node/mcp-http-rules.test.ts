import { describe, expect, it } from "vitest";
import {
  decodeHeaderValue,
  type HttpForm,
  httpStatus,
  parseErrorForm,
  requestForm,
} from "../../shared/mcp/http";
import {
  HEADER_MISMATCH,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  SERVED_VERSIONS,
  UNSUPPORTED_PROTOCOL_VERSION,
} from "../../shared/mcp/protocol";
import { type Json, META, modern } from "./mcp-helpers";

/**
 * The Streamable HTTP rules of the MCP core (shared/mcp/http.ts; docs/plan-phase-6.md, Task 9
 * and the build notes of Task 10): the form of each request from the request alone, the
 * header rules of the modern form, and the HTTP status of each answer.
 */

const b64 = (text: string) => `=?base64?${Buffer.from(text, "utf8").toString("base64")}?=`;

/** The headers of a modern request: the version, the method, and the tool name. */
function modernHeaders(method: string, name?: string): Headers {
  const h = new Headers({ "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method });
  if (name !== undefined) h.set("Mcp-Name", name);
  return h;
}

const legacy = (id: number, method: string, params?: Json) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params ? { params } : {}),
});

function refused(form: HttpForm): { status: number; code: unknown; id: unknown; data: unknown } {
  if (form.ok) throw new Error(`not refused: ${JSON.stringify(form)}`);
  const error = form.body.error as Json;
  return { status: form.status, code: error.code, id: form.body.id, data: error.data };
}

describe("the form of a request", () => {
  it("takes a modern request whose headers match its body", () => {
    expect(requestForm(modern(1, "tools/list"), modernHeaders("tools/list"))).toEqual({
      ok: true,
      kind: "request",
      form: "modern",
      id: 1,
      method: "tools/list",
    });
    const call = modern("a", "tools/call", { name: "list_links", arguments: {} });
    expect(requestForm(call, modernHeaders("tools/call", "list_links"))).toMatchObject({
      ok: true,
      form: "modern",
    });
    // Header names are compared without case.
    const lower = new Headers({
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "list_links",
    });
    expect(requestForm(call, lower)).toMatchObject({ ok: true, form: "modern" });
  });

  it("refuses a modern request with each header missing or different with 400 and -32020", () => {
    const call = modern(7, "tools/call", { name: "get_link", arguments: { id: 1 } });
    const cases: [Headers, string][] = [
      [new Headers({ "Mcp-Method": "tools/call", "Mcp-Name": "get_link" }), "no version"],
      [new Headers({ "MCP-Protocol-Version": "2026-07-28", "Mcp-Name": "get_link" }), "no method"],
      [modernHeaders("tools/call"), "no name"],
      [modernHeaders("tools/list", "get_link"), "other method"],
      [modernHeaders("TOOLS/CALL", "get_link"), "method in another case"],
      [modernHeaders("tools/call", "list_links"), "other name"],
      [modernHeaders("tools/call", "Get_Link"), "name in another case"],
      [modernHeaders("tools/call", b64("list_links")), "other name in Base64"],
      [modernHeaders("tools/call", "=?base64?!!!?="), "a Base64 form that does not decode"],
      [modernHeaders("tools/call", `${b64("get_link").slice(0, -3)}?=`), "Base64 without padding"],
      [
        modernHeaders("tools/call", `=?base64?${Buffer.from([0xff, 0xfe]).toString("base64")}?=`),
        "not UTF-8",
      ],
    ];
    for (const [headers, label] of cases) {
      const r = refused(requestForm(call, headers));
      expect(r.status, label).toBe(400);
      expect(r.code, label).toBe(HEADER_MISMATCH);
      expect(r.id, label).toBe(7);
    }
    // The version in _meta must be the version of the header.
    const other = { ...modern(8, "tools/list") } as Json;
    (other.params as Json)._meta = {
      ...META,
      "io.modelcontextprotocol/protocolVersion": "2025-11-25",
    };
    expect(refused(requestForm(other, modernHeaders("tools/list"))).code).toBe(HEADER_MISMATCH);
    const noMeta = legacy(9, "tools/list");
    expect(refused(requestForm(noMeta, modernHeaders("tools/list"))).code).toBe(HEADER_MISMATCH);
  });

  it("decodes Mcp-Name in the Base64 form before it compares it", () => {
    for (const name of ["get_link", "ünïcode tool", " padded ", "=?base64?literal?="]) {
      const call = modern(1, "tools/call", { name, arguments: {} });
      expect(requestForm(call, modernHeaders("tools/call", b64(name))), name).toMatchObject({
        ok: true,
        form: "modern",
      });
    }
    expect(decodeHeaderValue(b64("Hello, 世界"))).toBe("Hello, 世界");
    expect(decodeHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?=")).toBe("Hello, 世界");
    expect(decodeHeaderValue("us-west1")).toBe("us-west1");
    // A plain value with characters that a header value cannot have plainly.
    expect(decodeHeaderValue("café")).toBeNull();
    expect(decodeHeaderValue("a\tb")).toBeNull();
    expect(decodeHeaderValue("")).toBeNull();
    // The markers are case-sensitive: this is a plain value.
    expect(decodeHeaderValue("=?BASE64?YQ==?=")).toBe("=?BASE64?YQ==?=");
  });

  it("refuses a modern request without its client capabilities with 400 and -32602", () => {
    const m = modern(1, "tools/list") as Json;
    (m.params as Json)._meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
    expect(refused(requestForm(m, modernHeaders("tools/list")))).toMatchObject({
      status: 400,
      code: INVALID_PARAMS,
      id: 1,
    });
  });

  it("serves a legacy request with the legacy header and no Mcp-Method, never with -32020", () => {
    for (const version of ["2025-11-25", "2025-06-18"]) {
      const h = new Headers({ "MCP-Protocol-Version": version });
      expect(requestForm(legacy(1, "tools/list"), h)).toEqual({
        ok: true,
        kind: "request",
        form: "legacy",
        id: 1,
        method: "tools/list",
        legacyVersion: version,
      });
      // A notification of the legacy form: 202, whatever its headers.
      expect(requestForm({ jsonrpc: "2.0", method: "notifications/initialized" }, h)).toEqual({
        ok: true,
        kind: "notification",
      });
    }
    // The modern headers on a legacy request are not read.
    const h = new Headers({ "MCP-Protocol-Version": "2025-11-25", "Mcp-Method": "other" });
    expect(requestForm(legacy(2, "tools/call", { name: "x" }), h)).toMatchObject({ ok: true });
    // A legacy request with the modern version in its body does not match its header.
    expect(
      refused(
        requestForm(modern(3, "tools/list"), new Headers({ "MCP-Protocol-Version": "2025-11-25" })),
      ).code,
    ).toBe(HEADER_MISMATCH);
  });

  it("takes initialize in the legacy form, with or without a header", () => {
    const init = legacy(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    for (const h of [new Headers(), new Headers({ "MCP-Protocol-Version": "1999-01-01" })]) {
      expect(requestForm(init, h)).toEqual({
        ok: true,
        kind: "request",
        form: "legacy",
        id: 1,
        method: "initialize",
        legacyVersion: null,
      });
    }
  });

  it("refuses a request with no version header that is not initialize, with the list supported", () => {
    for (const message of [legacy(1, "tools/list"), modern(1, "tools/list"), legacy(1, "ping")]) {
      const r = refused(requestForm(message, new Headers()));
      expect(r).toEqual({
        status: 400,
        code: HEADER_MISMATCH,
        id: 1,
        data: { supported: [...SERVED_VERSIONS] },
      });
    }
  });

  it("refuses a version that is not served with 400, -32022, and supported", () => {
    for (const version of ["2025-03-26", "2024-11-05", "1900-01-01", "2026-07-28 "]) {
      const h = new Headers({ "MCP-Protocol-Version": version, "Mcp-Method": "tools/list" });
      const r = refused(requestForm(legacy(4, "tools/list"), h));
      expect(r.status, version).toBe(400);
      if (version.trim() !== version) {
        // Headers.get() drops the space: this one is the modern version without _meta.
        expect(r.code).toBe(HEADER_MISMATCH);
        continue;
      }
      expect(r.code, version).toBe(UNSUPPORTED_PROTOCOL_VERSION);
      expect(r.data).toEqual({ supported: [...SERVED_VERSIONS], requested: version });
    }
    // A notification with a version that is not served: 400 and no id.
    const r = refused(
      requestForm(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        new Headers({ "MCP-Protocol-Version": "2025-03-26" }),
      ),
    );
    expect(r.status).toBe(400);
    expect(r.code).toBe(UNSUPPORTED_PROTOCOL_VERSION);
    expect(r.id).toBeUndefined();
  });

  it("shows a value of the client only as short printable ASCII", () => {
    const long = `${"x".repeat(500)}‮`;
    const h = new Headers({ "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call" });
    h.set("Mcp-Name", b64(long));
    const form = requestForm(modern(1, "tools/call", { name: "get_link" }), h);
    const message = ((form as { body: Json }).body.error as Json).message as string;
    expect(message.length).toBeLessThan(250);
    expect(/^[\x20-\x7e]*$/.test(message)).toBe(true);
  });

  it("refuses a batch, a body that is not an object, and a bad ID with 400 and -32600 and no id", () => {
    const cases: unknown[] = [
      [modern(1, "tools/list")],
      [],
      "text",
      5,
      null,
      { jsonrpc: "2.0", id: "x".repeat(257), method: "tools/list" },
      { jsonrpc: "2.0", id: 2 ** 53, method: "tools/list" },
      { jsonrpc: "2.0", id: null, method: "tools/list" },
    ];
    for (const message of cases) {
      const r = refused(requestForm(message, modernHeaders("tools/list")));
      expect(r.status).toBe(400);
      expect(r.code).toBe(INVALID_REQUEST);
      expect(r.id).toBeUndefined();
    }
    // A request without jsonrpc or method: -32600 with its id.
    expect(
      refused(requestForm({ id: 3, method: "tools/list" }, modernHeaders("tools/list"))),
    ).toMatchObject({
      status: 400,
      code: INVALID_REQUEST,
      id: 3,
    });
    expect(refused(parseErrorForm("Parse error."))).toMatchObject({ status: 400, code: -32700 });
  });

  it("takes an answer of the client as a message with nothing to answer", () => {
    const h = new Headers({ "MCP-Protocol-Version": "2025-11-25" });
    expect(requestForm({ jsonrpc: "2.0", id: 1, result: {} }, h)).toEqual({
      ok: true,
      kind: "notification",
    });
  });
});

describe("the HTTP status of an answer", () => {
  const error = (code: number) => ({ jsonrpc: "2.0", id: 1, error: { code, message: "m" } });

  it("maps each answer to its status", () => {
    expect(httpStatus(null, "legacy")).toBe(202);
    expect(httpStatus(null, "modern")).toBe(202);
    expect(httpStatus({ jsonrpc: "2.0", id: 1, result: {} }, "modern")).toBe(200);
    expect(httpStatus(error(METHOD_NOT_FOUND), "modern")).toBe(404);
    expect(httpStatus(error(METHOD_NOT_FOUND), "legacy")).toBe(200);
    for (const code of [-32700, INVALID_REQUEST, HEADER_MISMATCH, UNSUPPORTED_PROTOCOL_VERSION]) {
      expect(httpStatus(error(code), "modern")).toBe(400);
      expect(httpStatus(error(code), "legacy")).toBe(400);
    }
    // An unknown tool and a bad cursor are protocol errors of a well-formed request.
    expect(httpStatus(error(INVALID_PARAMS), "modern")).toBe(200);
    expect(httpStatus(error(-32603), "modern")).toBe(200);
  });
});
