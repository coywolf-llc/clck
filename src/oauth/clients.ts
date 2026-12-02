import {
  appNameProblem,
  MAX_REDIRECT_URI_LENGTH,
  MAX_REDIRECT_URIS,
  redirectUriProblem,
} from "../../shared/oauth";
import { publicHostProblem } from "../../shared/public-host";
import { timingSafeEqualText } from "../auth/crypto";
import { oauthHash } from "./tokens";

/**
 * Apps (OAuth clients), without D1 (docs/plan-phase-6.md, Task 3, Q154 to Q156): the rules of a
 * document app's client ID URL and of its Client ID Metadata Document (draft 03, read on
 * 2026-12-02), and client authentication at the token endpoint (RFC 6749 section 2.3.1, OAuth
 * 2.1 draft 17 section 2.4).
 */

/** The most bytes of a metadata document that are read ("The recommended maximum size to read is 5 kilobytes"). */
export const MAX_DOCUMENT_BYTES = 5 * 1024;

/** Why a client ID URL cannot be an app's address. */
export type ClientIdUrlProblem =
  | "too_long"
  | "not_url"
  | "scheme"
  | "user_info"
  | "port"
  | "fragment"
  | "query"
  | "path"
  | "dot_segment"
  | "not_canonical"
  | "host";

export const CLIENT_ID_URL_TEXT: Readonly<Record<ClientIdUrlProblem, string>> = {
  too_long: `An address can have at most ${MAX_REDIRECT_URI_LENGTH} characters.`,
  not_url: "Type the full address of the app's metadata document, starting with https://.",
  scheme: "The address must start with https://.",
  user_info: "The address cannot have a user name or a password.",
  port: "The address cannot have a port.",
  fragment: "The address cannot have a # part.",
  query: "The address cannot have a ? part.",
  path: "The address needs a path after the host, for example https://app.example.com/client.json.",
  dot_segment: "The address cannot have . or .. in its path.",
  not_canonical:
    "Type the address exactly as the app's docs give it: a lowercase host and no characters that need escapes.",
  host: "The address must have a public host name: not an IP address, a local name, or a domain of this install.",
};

/**
 * Why a URL cannot be the client ID of a document app, or null (Client ID Metadata Document
 * draft 03 section 3, and the host rules of shared/public-host.ts). The draft: `https`, no user
 * info, a path other than `/`, no `.` or `..` segment, no fragment, and no query ("SHOULD NOT":
 * refused here). It also allows a port, which is refused here: the read uses the default port
 * only. The URL is compared as a string and never normalized (draft: "MUST NOT normalize"), so a
 * text that the URL parser would change is refused instead.
 */
export function clientIdUrlProblem(
  value: string,
  installHosts: readonly string[],
): ClientIdUrlProblem | null {
  if (value.length > MAX_REDIRECT_URI_LENGTH) return "too_long";
  if (!/^https:\/\//i.test(value)) {
    return /^[a-z][a-z0-9+.-]*:/i.test(value) ? "scheme" : "not_url";
  }
  if (value.includes("#")) return "fragment";
  if (value.includes("?")) return "query";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "not_url";
  }
  if (url.username !== "" || url.password !== "" || /^https:\/\/[^/]*@/i.test(value)) {
    return "user_info";
  }
  const authority = value.slice("https://".length).split("/")[0] ?? "";
  if (url.port !== "" || /:\d*$/.test(authority.replace(/^\[[^\]]*\]/, ""))) return "port";
  const rawPath = value.replace(/^https:\/\/[^/]*/i, "");
  if (rawPath === "" || rawPath === "/") return "path";
  const segments = rawPath.split("/").map((s) => s.toLowerCase().replaceAll("%2e", "."));
  if (segments.some((s) => s === "." || s === "..")) return "dot_segment";
  if (url.href !== value) return "not_canonical";
  if (publicHostProblem(url.hostname, installHosts) !== null) return "host";
  return null;
}

/** Why a metadata document cannot be used. */
export type DocumentProblem =
  | "too_large"
  | "not_json"
  | "client_id"
  | "client_name"
  | "redirect_uris"
  | "client_secret"
  | "auth_method"
  | "auth_methods"
  | "jwks"
  | "grant_types"
  | "response_types";

/** The most methods in the `token_endpoint_auth_methods_supported` of a document. */
export const MAX_AUTH_METHODS = 10;

/** One method name of that list: printable ASCII with no space, 1 to 64 characters. */
const AUTH_METHOD_NAME = /^[\x21-\x7e]{1,64}$/;

/**
 * True for a method of client authentication that uses a shared secret. A document never names
 * one (draft 03 section 4.1: "MUST NOT include client_secret_post, client_secret_basic,
 * client_secret_jwt"), in either field. Every name that starts with `client_secret` is refused,
 * compared without case: a later method of that family, or a name in another case, is a shared
 * secret too.
 */
function isSharedSecretMethod(name: string): boolean {
  return name.toLowerCase().startsWith("client_secret");
}

/**
 * The members of a JWK that hold a private or a symmetric key (RFC 7518 sections 6.2.2, 6.3.2,
 * and 6.4.1; RFC 8037 section 2; `oth` is the other primes of an RSA private key).
 */
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;

export const DOCUMENT_TEXT: Readonly<Record<DocumentProblem, string>> = {
  too_large: `The document has more than ${MAX_DOCUMENT_BYTES / 1024} KB.`,
  not_json: "The document is not a JSON object in UTF-8.",
  client_id: "The client_id of the document is not the address that was read.",
  client_name:
    "The document needs a client_name of 1 to 100 characters, with no hidden characters.",
  redirect_uris: `The document needs 1 to ${MAX_REDIRECT_URIS} redirect_uris, each an https:// address or an address on this computer, with no # part.`,
  client_secret: "The document has a client secret. An app allowed by its address has none.",
  auth_method:
    "The document asks for a way of client authentication that CLCK does not build. Only none (with PKCE) is served.",
  jwks: "The keys of the document are not valid. A document has jwks or jwks_uri, never both, and its jwks is a list of public keys, with no private or shared key.",
  auth_methods: `The token_endpoint_auth_methods_supported of the document is not valid. It must be a list of 1 to ${MAX_AUTH_METHODS} different methods, with no method that uses a shared secret, and with the token_endpoint_auth_method of the document when it has one.`,
  grant_types: "The grant_types of the document do not have authorization_code.",
  response_types: "The response_types of the document do not have code.",
};

/** What CLCK keeps of a metadata document: the name and the redirect URIs. */
export interface ClientDocument {
  name: string;
  redirectUris: string[];
}

/**
 * The checks of a Client ID Metadata Document (draft 03 sections 4 and 4.1), on the bytes that
 * were read for the URL `url`:
 *
 * - at most `MAX_DOCUMENT_BYTES`, UTF-8, a JSON object;
 * - `client_id` is `url`, as a string;
 * - `client_name`: the rule of an app's name (`appNameProblem()`);
 * - `redirect_uris`: 1 to 10 different URIs, each passes the redirect URI rules (Q157);
 * - no `client_secret` and no `client_secret_expires_at`;
 * - the document offers `none`, the one method of a document app (`authMethodProblem()`);
 * - not both `jwks` and `jwks_uri`, and no private or symmetric key in `jwks` (`jwksProblem()`);
 * - `grant_types`, when there, has `authorization_code`; `response_types`, when there, has
 *   `code`.
 *
 * `logo_uri`, `client_uri`, and every other field are not read, and the keys of `jwks` and the
 * value of `jwks_uri` are not used: nothing of them is kept or shown.
 */
export function checkClientDocument(
  bytes: Uint8Array,
  url: string,
): { ok: true; document: ClientDocument } | { ok: false; problem: DocumentProblem } {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) return { ok: false, problem: "too_large" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return { ok: false, problem: "not_json" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, problem: "not_json" };
  }
  const doc = value as Record<string, unknown>;
  const own = (key: string) => Object.hasOwn(doc, key);
  if (doc.client_id !== url) return { ok: false, problem: "client_id" };
  if (own("client_secret") || own("client_secret_expires_at")) {
    return { ok: false, problem: "client_secret" };
  }
  const authProblem = authMethodProblem(doc);
  if (authProblem !== null) return { ok: false, problem: authProblem };
  if (jwksProblem(doc)) return { ok: false, problem: "jwks" };
  if (
    own("grant_types") &&
    !(Array.isArray(doc.grant_types) && doc.grant_types.includes("authorization_code"))
  ) {
    return { ok: false, problem: "grant_types" };
  }
  if (
    own("response_types") &&
    !(Array.isArray(doc.response_types) && doc.response_types.includes("code"))
  ) {
    return { ok: false, problem: "response_types" };
  }
  if (appNameProblem(doc.client_name) !== null) return { ok: false, problem: "client_name" };
  const uris = doc.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    new Set(uris).size !== uris.length ||
    !uris.every((u) => typeof u === "string" && redirectUriProblem(u) === null)
  ) {
    return { ok: false, problem: "redirect_uris" };
  }
  return {
    ok: true,
    document: { name: (doc.client_name as string).trim(), redirectUris: uris as string[] },
  };
}

/**
 * Why the client authentication of a document cannot be served, or null (draft 03 sections
 * 4.1 and 5, and MCP SEP-3149, read on 2026-12-02). A document app is always a public app:
 * `none` with PKCE, and no client authentication at the token endpoint. So the document must
 * offer `none`, and nothing else of it is used:
 *
 * - With `token_endpoint_auth_methods_supported` (the methods that the client can use): an
 *   array of 1 to 10 different method names, each printable ASCII of 1 to 64 characters, with
 *   no shared-secret method (no name that starts with `client_secret`, in any case), and with `token_endpoint_auth_method` in it when the document has
 *   that field too (draft 03 section 5: it "MUST be included"). Else `auth_methods`. The list
 *   must have `none`, else `auth_method`. The singular field is then only the client's
 *   preference for a server that reads no list. ChatGPT's document prefers `private_key_jwt`
 *   and lists `none` too; CLCK's metadata lists no `private_key_jwt`, so by SEP-3149 ChatGPT
 *   uses `none` here.
 * - Without the list: `token_endpoint_auth_method` missing (draft 03 section 5: then `none`)
 *   or `none`. Every other method is refused (`auth_method`): a shared secret is forbidden by
 *   the draft, and `private_key_jwt` is not built.
 *
 * A token request of a document app that sends client authentication (a secret, HTTP Basic, or
 * a client assertion) gets `invalid_client` (`readClientCredentials()`,
 * `authenticateClient()`), as draft 03 section 5 requires for a client whose method is `none`.
 */
function authMethodProblem(doc: Record<string, unknown>): "auth_method" | "auth_methods" | null {
  const hasSingle = Object.hasOwn(doc, "token_endpoint_auth_method");
  const single = doc.token_endpoint_auth_method;
  if (!Object.hasOwn(doc, "token_endpoint_auth_methods_supported")) {
    return !hasSingle || single === "none" ? null : "auth_method";
  }
  const list: unknown = doc.token_endpoint_auth_methods_supported;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > MAX_AUTH_METHODS ||
    !list.every(
      (m) => typeof m === "string" && AUTH_METHOD_NAME.test(m) && !isSharedSecretMethod(m),
    ) ||
    new Set(list).size !== list.length ||
    (hasSingle && !list.includes(single))
  ) {
    return "auth_methods";
  }
  return list.includes("none") ? null : "auth_method";
}

/**
 * True when the keys of a document break draft 03 section 4.1: the document has both `jwks` and
 * `jwks_uri`, or its `jwks` holds a private or a symmetric key (a member of
 * `PRIVATE_JWK_MEMBERS`). CLCK uses no key of a document, but a document that publishes a
 * private key, or a key that is a shared secret, is not the document of a careful app, and the
 * draft forbids it. A `jwks` that is not a JWK Set (an object with a `keys` array of objects,
 * RFC 7517 section 5) is refused too: its keys cannot be checked.
 */
function jwksProblem(doc: Record<string, unknown>): boolean {
  if (!Object.hasOwn(doc, "jwks")) return false;
  if (Object.hasOwn(doc, "jwks_uri")) return true;
  const jwks: unknown = doc.jwks;
  if (typeof jwks !== "object" || jwks === null || Array.isArray(jwks)) return true;
  const keys: unknown = (jwks as Record<string, unknown>).keys;
  if (!Object.hasOwn(jwks, "keys") || !Array.isArray(keys)) return true;
  return !keys.every(
    (key: unknown) =>
      typeof key === "object" &&
      key !== null &&
      !Array.isArray(key) &&
      !PRIVATE_JWK_MEMBERS.some((member) => Object.hasOwn(key, member)),
  );
}

/** How a client said who it is at the token or revoke endpoint. */
export type ClientCredentials =
  | { ok: true; clientId: string; secret: string | null; method: "none" | "basic" | "post" }
  | {
      ok: false;
      error: "invalid_request" | "invalid_client";
      description: string;
      /** True when the client sent HTTP Basic: then a `401` names the Basic scheme. */
      basic: boolean;
    };

/** One value of a form field, or null for none; `undefined` when the field is there twice. */
export function single(form: URLSearchParams, key: string): string | null | undefined {
  const all = form.getAll(key);
  if (all.length > 1) return undefined;
  // RFC 6749 section 3.2: a parameter without a value is as if it were omitted.
  return all[0] === undefined || all[0] === "" ? null : all[0];
}

/** `application/x-www-form-urlencoded` decoding of one part of HTTP Basic (RFC 6749 appendix B). */
function formDecode(text: string): string | null {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

const MAX_CLIENT_ID = MAX_REDIRECT_URI_LENGTH;

/** The fields of a client assertion (RFC 7521 section 4.2, RFC 7523 section 2.2). */
const CLIENT_ASSERTION_FIELDS = ["client_assertion", "client_assertion_type"] as const;

/**
 * The client ID and the secret of a token or revoke request (section 3, "The token endpoint").
 * A confidential app sends its secret with HTTP Basic (the ID and the secret each
 * form-encoded, then Base64) or in the body (`client_secret_post`), never both. A public app
 * sends `client_id` in the body. Refused: a field sent two times, both ways at once, a Basic
 * ID that differs from the body's `client_id`, and a request without a client ID. Another
 * scheme in `Authorization` (for example `Bearer`) is client authentication that CLCK does not
 * serve: `invalid_client`, with no `WWW-Authenticate`. A client assertion (`client_assertion` or `client_assertion_type` with a
 * value: `private_key_jwt`, `client_secret_jwt`) is refused with `invalid_client`: CLCK builds
 * no such method, and a request with one is never read as the request of a public app (draft 03
 * section 5: a client whose method is `none` and that sends client authentication MUST get
 * `invalid_client`). Nothing here reads D1 or compares a secret, so the token and the revoke
 * endpoints call it first, before they read any other field.
 */
export function readClientCredentials(
  authorization: string | null,
  form: URLSearchParams,
): ClientCredentials {
  const bodyId = single(form, "client_id");
  const bodySecret = single(form, "client_secret");
  const basicSent = authorization !== null && /^basic\s/i.test(authorization);
  if (CLIENT_ASSERTION_FIELDS.some((key) => form.getAll(key).some((v) => v !== ""))) {
    return fail(
      "invalid_client",
      "A client assertion is not served. Send only client_id, or the secret of a confidential app.",
      basicSent,
    );
  }
  if (authorization !== null && !basicSent) {
    // Another scheme is client authentication that CLCK does not serve. The answer has no
    // `WWW-Authenticate`: RFC 6749 section 5.2 asks for the scheme that the client used, and
    // CLCK offers no such scheme.
    return fail(
      "invalid_client",
      "Send the client secret with HTTP Basic or in the body, never another way.",
      false,
    );
  }
  if (bodyId === undefined || bodySecret === undefined) {
    return fail("invalid_request", "A client field is in the request two times.", basicSent);
  }
  if (authorization !== null) {
    const decoded = decodeBasic(authorization);
    if (!decoded) return fail("invalid_client", "The HTTP Basic value is not valid.", true);
    if (bodySecret !== null) {
      return fail(
        "invalid_request",
        "Send the client secret one way only: HTTP Basic or the body.",
        true,
      );
    }
    if (bodyId !== null && bodyId !== decoded.clientId) {
      return fail(
        "invalid_request",
        "The client_id of the body is not the client of HTTP Basic.",
        true,
      );
    }
    return { ok: true, clientId: decoded.clientId, secret: decoded.secret, method: "basic" };
  }
  if (bodyId === null || bodyId.length > MAX_CLIENT_ID) {
    return fail("invalid_client", "Send the client_id of the app.", false);
  }
  if (bodySecret !== null) {
    return { ok: true, clientId: bodyId, secret: bodySecret, method: "post" };
  }
  return { ok: true, clientId: bodyId, secret: null, method: "none" };
}

function fail(
  error: "invalid_request" | "invalid_client",
  description: string,
  basic: boolean,
): ClientCredentials {
  return { ok: false, error, description, basic };
}

/** The client ID and the secret of an HTTP Basic value, or null when it is not valid. */
function decodeBasic(authorization: string): { clientId: string; secret: string } | null {
  const m = /^basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(authorization);
  if (!m || (m[1] as string).length % 4 !== 0 || (m[1] as string).length > 4_000) return null;
  let text: string;
  try {
    const bin = atob(m[1] as string);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  const colon = text.indexOf(":");
  if (colon <= 0) return null;
  const clientId = formDecode(text.slice(0, colon));
  const secret = formDecode(text.slice(colon + 1));
  if (!clientId || !secret || clientId.length > MAX_CLIENT_ID) return null;
  return { clientId, secret };
}

/**
 * True when the credentials authenticate the app `client` (its stored `secret_hash`): a public
 * app (no hash) must send no secret, and a confidential app must send its secret, compared by
 * its hash in constant time. The client ID is compared by the caller, who found the app by it.
 */
export async function authenticateClient(
  client: { secret_hash: string | null },
  credentials: { secret: string | null },
): Promise<boolean> {
  if (client.secret_hash === null) return credentials.secret === null;
  if (credentials.secret === null) return false;
  const hash = await oauthHash("client_secret", credentials.secret);
  return timingSafeEqualText(hash, client.secret_hash);
}
