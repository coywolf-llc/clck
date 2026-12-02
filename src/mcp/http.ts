import type { LimitAnswer } from "../../shared/mcp/api";
import { type HttpForm, httpStatus, parseErrorForm, requestForm } from "../../shared/mcp/http";
import { encodeMessage } from "../../shared/mcp/lines";
import {
  createSession,
  errorMessage,
  INTERNAL_ERROR,
  INVALID_REQUEST,
  type Message,
} from "../../shared/mcp/protocol";
import { createToolHost, type ToolAccess, toolAccess } from "../../shared/mcp/tools";
import type { OAuthScope } from "../../shared/oauth";
import { resourceMetadataUrl } from "../../shared/oauth";
import { bearerToken } from "../auth/api-tokens";
import { uaSummary } from "../auth/ua-summary";
import { readConfig } from "../config";
import { meterRows } from "../db/meter";
import { type McpHost, mcpHost } from "../db/oauth-settings";
import { callLimits } from "../db/oauth-usage";
import type { AppEnv } from "../env";
import { domainBaseUrl } from "../http/context";
import { jsonError, methodNotAllowed, plainNotFound } from "../http/errors";
import { ServiceError } from "../links/service";
import {
  allowedScopes,
  type CallCheck,
  type CallNeeds,
  checkAccessToken,
  type RefusedCall,
  settleCall,
} from "../oauth/bearer";
import { bearerChallenge } from "../oauth/errors";
import { resourceScopes } from "../oauth/metadata";
import { tokenKind } from "../oauth/tokens";
import { readLimitedBytes } from "../routes/admin-api/index";
import { toolClient } from "./tools";

/**
 * The hosted MCP endpoint, `POST https://<domain>/api/mcp` (docs/plan-phase-6.md, "The hosted
 * MCP endpoint", Q166, Q170, Q171, Tasks 10 and 11). Streamable HTTP with no state: one POST is
 * one JSON-RPC message, and the answer is one JSON object (never a stream), `202` with no body,
 * or an HTTP error. No session ID is made, and one in a request is ignored. No cookie is read
 * or set. There is no CORS header.
 *
 * The order of the checks (each step answers before the next one runs):
 * 1. The domain of the host with the switches (one D1 call). An unknown host, `oauth` off, or
 *    the domain's `mcp` off: `404`, for every method.
 * 2. `POST` only: `405` with `Allow: POST`.
 * 3. An `Origin` that is not the origin of this domain: `403` (Q171). Server-side clients send
 *    none.
 * 4. The form of the token: no bearer token gets the `401` that starts sign-in, whatever the
 *    body. A text that is not an access token (an API token too, Q166) gets `401` with
 *    `invalid_token`, with no D1 call.
 * 5. The body: `application/json` (`415`), at most 256 KB (`413`), strict UTF-8 and JSON
 *    (`400`, -32700), one message, and the form and the headers of `shared/mcp/http.ts` (`400`).
 * 6. The one D1 batch that checks the token. `tools/call` of a tool that exists is counted
 *    (Q167); every other message reads the grant only and writes nothing. A token of another
 *    domain or of the REST resource, an ended token, a user without a role, and an app that is
 *    closed to members get `401` with `invalid_token` (Q160: the MCP spec's "MUST receive an
 *    HTTP 401").
 * 7. The session of the core (`shared/mcp/protocol.ts`), with the tools that this token can call
 *    now: the domain's switch, the grant's scope, and the user's role (Q168). Every answer goes
 *    through the escape of the core and never holds the token.
 */

/** The largest body of a request. */
export const MCP_BODY_MAX = 256 * 1024;

/** What the endpoint needs to run a tool for its caller (src/mcp/tools.ts). */
export interface ToolContext {
  env: AppEnv;
  ctx: ExecutionContext;
  /** The D1 binding of the tool's own statements: it counts the rows that they read. */
  db: D1Database;
  domain: McpHost;
  /** The origin of the domain, for the short URLs of the answers. */
  origin: string;
  /** The user of the grant: `created_by` of a link that a tool makes (Q175). */
  userId: number;
  ua: string | null;
  now: number;
}

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

/** An answer with a JSON-RPC message, escaped by the core, without the token. */
function messageAnswer(status: number, message: Message, token: string | null): Response {
  return new Response(encodeMessage(message, token ? [token] : []), {
    status,
    headers: JSON_HEADERS,
  });
}

/** A transport error before the message is read: a JSON-RPC error with no `id`. */
function transportError(status: number, message: string): Response {
  return messageAnswer(status, errorMessage(null, INVALID_REQUEST, message), null);
}

/** `202 Accepted` with no body: a notification, or an answer of the client. */
const accepted = () =>
  new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });

/** The `401` of the endpoint: `resource_metadata` and `scope`, and `invalid_token` for a token. */
function unauthorized(host: McpHost, origin: string, invalidToken: boolean): Response {
  const scope = resourceScopes("mcp", host.mcp_create === 1 || host.mcp_update === 1).join(" ");
  return jsonError(
    401,
    "unauthorized",
    "Send a valid access token for the AI tools endpoint (MCP) of this domain.",
    {
      "WWW-Authenticate": bearerChallenge({
        resourceMetadata: resourceMetadataUrl(origin, "mcp"),
        error: invalidToken ? "invalid_token" : undefined,
        scope,
      }),
    },
  );
}

/** True for a refusal that is a `401` on this endpoint (section 3, the table). */
const isUnauthorized = (call: RefusedCall) =>
  call.refusal === "invalid_token" ||
  call.refusal === "wrong_domain" ||
  call.refusal === "wrong_resource" ||
  call.refusal === "no_role";

/** The filters of `list_links`: a list with one of them is a heavy call (Phase 6 review, C3). */
const LIST_FILTERS = ["q", "tag", "source", "campaign", "state", "health"] as const;

/**
 * True for a heavy tool call (C3): a stats tool, and `list_links` with a search or a filter.
 * The arguments are read as they were sent, before the core checks them: a filter of any value
 * makes the call heavy, which is the careful side.
 */
export function heavyTool(name: string, args: unknown): boolean {
  if (name === "get_link_stats" || name === "get_domain_stats") return true;
  if (name !== "list_links" || typeof args !== "object" || args === null) return false;
  const sent = args as Record<string, unknown>;
  return LIST_FILTERS.some((key) => sent[key] !== undefined && sent[key] !== null);
}

/** The answer of the call limit for a refused `tools/call` (a tool result with `isError`). */
function limitAnswer(call: RefusedCall, budget: number): LimitAnswer {
  const seconds = Math.max(1, call.retryAfter ?? 1);
  const limits = callLimits(budget, "mcp");
  switch (call.refusal) {
    case "role_too_low":
      return {
        ok: false,
        code: "forbidden",
        message: "Your role on this domain does not allow this tool now.",
      };
    case "minute_limit":
      return {
        ok: false,
        code: "call_limit",
        message: `This app may make ${limits.perMinute} tool calls in a minute for this user and domain, and they are used. The next call can run in ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    case "day_limit":
      return {
        ok: false,
        code: "call_limit",
        message: `This app may use ${limits.perDay} units in a day (UTC) for this user and domain, and they are used. The next call can run after 00:00 UTC, in ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    case "install_limit":
      return {
        ok: false,
        code: "install_limit",
        message: `The apps of this install used the ${limits.install} units of today (UTC). The next call can run after 00:00 UTC, in ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    case "heavy_open":
      return {
        ok: false,
        code: "call_limit",
        message: `This app has a search or a report open for this user and domain. The next one can run when it is done, in about ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    case "install_heavy":
      return {
        ok: false,
        code: "install_limit",
        message: `The apps of this install have too many searches and reports open. The next one can run in about ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    case "budget":
      return {
        ok: false,
        code: "budget_reached",
        message: `Today's write budget of this install is used up. The next call can run after 00:00 UTC, in ${seconds} seconds.`,
        retryAfterSeconds: seconds,
      };
    default:
      return {
        ok: false,
        code: "try_again",
        message: "Try again in a second.",
        retryAfterSeconds: seconds,
      };
  }
}

/** The write switch of an MCP tool, as the limit statement names it. */
function writeSwitchOf(access: ToolAccess): CallNeeds["writeSwitch"] {
  if (access.needs === "write") return "mcp_create";
  if (access.needs === "update") return "mcp_update";
  return null;
}

/** The body of a request: strict UTF-8 JSON, or the answer to send. */
async function readMessage(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let bytes: Uint8Array;
  try {
    bytes = await readLimitedBytes(request, MCP_BODY_MAX);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 413) {
      return {
        ok: false,
        response: transportError(413, "The request body is larger than 256 KB."),
      };
    }
    throw e;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return {
      ok: false,
      response: formAnswer(parseErrorForm("Parse error: the message is not UTF-8.")),
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: formAnswer(parseErrorForm("Parse error: the message is not JSON.")),
    };
  }
}

/** The answer of a form or header problem (`400`, with the JSON-RPC error of the core). */
function formAnswer(form: HttpForm): Response {
  if (form.ok) throw new Error("not a problem");
  return messageAnswer(form.status, form.body, null);
}

/** `/api/mcp` of the domain of the host. */
export async function mcpEndpoint(
  request: Request,
  env: AppEnv,
  ctx: ExecutionContext,
  url: URL,
  hostname: string,
): Promise<Response> {
  const db = env.DB;
  // 1. The domain and the switches. Off: the path does not exist.
  const host = await mcpHost(db, hostname);
  if (!host) return plainNotFound();
  if (host.oauth !== 1 || host.mcp !== 1) return jsonError(404, "not_found", "Not found.");
  // 2. POST only. No GET stream, and no DELETE of a session.
  if (request.method !== "POST") return methodNotAllowed("POST");
  const origin = domainBaseUrl(env, url, host);
  // 3. A browser page of another site gets nothing (Q171).
  const sentOrigin = request.headers.get("Origin");
  if (sentOrigin !== null && sentOrigin !== origin) {
    return transportError(403, "Requests from a web page of another site are refused.");
  }
  // 4. The form of the token, before the body is read.
  const token = bearerToken(request);
  if (token === null) return unauthorized(host, origin, false);
  if (tokenKind(token) !== "access") return unauthorized(host, origin, true);
  // 5. The body, its form, and its headers.
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return transportError(415, "Send the body as application/json.");
  const read = await readMessage(request);
  if (!read.ok) return read.response;
  const message = read.value;
  const form = requestForm(message, request.headers);
  if (!form.ok) return formAnswer(form);
  try {
    return await dispatch({ request, env, ctx, host, origin, token, message, form });
  } catch {
    // A failed D1 call: no detail of the request or the token.
    const id = form.kind === "request" ? form.id : null;
    return messageAnswer(
      500,
      errorMessage(id, INTERNAL_ERROR, "The server could not answer. Try again."),
      token,
    );
  }
}

interface Dispatch {
  request: Request;
  env: AppEnv;
  ctx: ExecutionContext;
  host: McpHost;
  origin: string;
  token: string;
  message: unknown;
  form: Extract<HttpForm, { ok: true }>;
}

/** 6 and 7: the check of the token, then the session of the core. */
async function dispatch(d: Dispatch): Promise<Response> {
  const { env, host, token, form } = d;
  const db = env.DB;
  const now = Date.now();
  const budget = readConfig(env).d1WriteBudget;
  const needs = (
    scope: OAuthScope | null,
    writeSwitch: CallNeeds["writeSwitch"],
    heavy = false,
  ): CallNeeds => ({
    domainId: host.id,
    resource: "mcp",
    scope,
    writeSwitch,
    d1WriteBudget: budget,
    heavy,
    now,
  });
  // A tools/call of a tool that exists is counted. Its scope and switch come from the core.
  const params =
    form.kind === "request" && typeof d.message === "object" && d.message !== null
      ? ((d.message as { params?: unknown }).params as Record<string, unknown> | undefined)
      : undefined;
  const access =
    form.kind === "request" && form.method === "tools/call" && typeof params?.name === "string"
      ? toolAccess(params.name)
      : null;
  const call: CallCheck = access
    ? await checkAccessToken(
        db,
        token,
        needs(access.scope, writeSwitchOf(access), heavyTool(access.name, params?.arguments)),
        { count: true },
      )
    : await checkAccessToken(db, token, needs(null, null), { count: false });
  if (!call.ok && isUnauthorized(call)) return unauthorized(host, d.origin, true);
  // A notification, or an answer of the client: nothing to answer.
  if (form.kind === "notification") return accepted();

  // The tools of this token now: the switches, the scopes of the grant that the role allows.
  const grant = call.grant;
  if (!grant) return unauthorized(host, d.origin, true);
  const scopes = allowedScopes(grant);
  // A role that no longer allows the scope of the called tool: the tool stays in this answer's
  // list, and the call is a tool error (section 3, the table). A missing scope or a switch that
  // is off: the tool is not there, so it is an unknown tool.
  const roleRefused = !call.ok && call.refusal === "role_too_low" ? access?.name : undefined;
  const limit: LimitAnswer = call.ok ? { ok: true } : limitAnswer(call, budget);
  const meter = meterRows(db);
  const tools = createToolHost({
    api: toolClient({
      env,
      ctx: d.ctx,
      db: meter.db,
      domain: host,
      origin: d.origin,
      userId: grant.user_id,
      ua: uaSummary(d.request.headers.get("User-Agent")),
      now,
    }),
    limiter: { take: async () => limit },
    switches: { write: grant.mcp_create_on === 1, update: grant.mcp_update_on === 1 },
    allow: (t) => scopes.includes(t.scope) || t.name === roleRefused,
    secrets: [token],
  });
  const session = createSession({ host: tools });
  let answer: Awaited<ReturnType<typeof session.receive>>;
  try {
    answer = await session.receive(d.message, {
      legacyVersion:
        form.form === "legacy" && form.legacyVersion !== null ? form.legacyVersion : undefined,
    });
  } finally {
    // Also for a call that failed: the room of a write and the open heavy call are given back.
    if (call.ok && call.counted) {
      await settleCall(db, d.ctx, call, {
        rowsRead: meter.rowsRead(),
        rowsWritten: meter.rowsWritten(),
        rowsUncounted: meter.rowsUncounted(),
      });
    }
  }
  if (answer === null) return accepted();
  return messageAnswer(httpStatus(answer, form.form), answer, token);
}
