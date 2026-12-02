import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentHash } from "../../src/oauth/document";
import { outboundRuntime } from "../../src/outbound/fetch";
import {
  CHATGPT_DOCUMENT,
  CHATGPT_DOCUMENT_SHA256,
  CHATGPT_DOCUMENT_URL,
  CHATGPT_REDIRECT_URI,
} from "../fixtures/chatgpt-client-document";
import { resetDb, seedLink } from "./helpers/db";
import {
  authorizeQuery,
  CHALLENGE,
  everyValue,
  oauthPost,
  oauthSnapshot,
  redirectParams,
  seedClient,
  setSwitch,
  type TokenBody,
  VERIFIER,
} from "./helpers/oauth";
import { api, type Owner, PRIMARY, setupOwner } from "./helpers/request";

/**
 * ChatGPT as a document app (the owner's decision of 2026-12-02, open question 1 of the
 * Phase 6 report). ChatGPT's real document (test/fixtures/chatgpt-client-document.ts) prefers
 * `private_key_jwt` and lists `none` too. CLCK allows it as a public app: the token endpoint
 * takes `none` with PKCE only, and refuses every client authentication of the app with
 * `invalid_client`. The document is read through the faked `outboundRuntime.fetch`: no request
 * goes to chatgpt.com.
 */

const TOKEN = `${PRIMARY}/api/oauth/token`;
const REVOKE = `${PRIMARY}/api/oauth/revoke`;
const MCP_URL = `${PRIMARY}/api/mcp`;
const STATE = "chatgpt-state";
const ASSERTION = {
  client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  client_assertion: "eyJhbGciOiJSUzI1NiIsImtpZCI6ImsxIn0.eyJpc3MiOiJjaGF0Z3B0In0.c2lnbmF0dXJl",
};

let owner: Owner;
let primaryId: number;
/** Every URL that the Worker asked the outbound sender for. */
let read: string[];
/** Every token and code that an answer gave out, to look for in D1. */
let given: string[];

const send = (r: Request) => exports.default.fetch(r);

/** The query of ChatGPT's authorization request for the MCP resource of the primary domain. */
const query = () =>
  authorizeQuery({
    response_type: "code",
    client_id: CHATGPT_DOCUMENT_URL,
    redirect_uri: CHATGPT_REDIRECT_URI,
    scope: "links:read stats:read",
    state: STATE,
    resource: MCP_URL,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
  });

/** The owner approves ChatGPT's request, and the code comes back in `redirect_to`. */
async function approve(): Promise<string> {
  const res = await api("/oauth/authorization/approve", {
    body: { query: query(), scopes: ["links:read", "stats:read"] },
    cookie: owner.cookie,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const to = ((await res.json()) as { redirect_to: string }).redirect_to;
  expect(to.startsWith(`${CHATGPT_REDIRECT_URI}?`)).toBe(true);
  const params = redirectParams(to);
  expect(params).toMatchObject({ state: STATE, iss: PRIMARY });
  given.push(params.code as string);
  return params.code as string;
}

/** The body of ChatGPT's code exchange with `none`: its client ID and the verifier. */
const exchangeFields = (code: string, over: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  code,
  code_verifier: VERIFIER,
  client_id: CHATGPT_DOCUMENT_URL,
  redirect_uri: CHATGPT_REDIRECT_URI,
  resource: MCP_URL,
  ...over,
});

async function tokens(res: Response): Promise<TokenBody> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const body = JSON.parse(text) as TokenBody;
  given.push(body.access_token, body.refresh_token);
  return body;
}

async function invalidClient(res: Response, label: string): Promise<void> {
  const text = await res.text();
  expect(res.status, `${label}: ${text}`).toBe(401);
  expect(JSON.parse(text).error, label).toBe("invalid_client");
}

/** A modern MCP `tools/call` of `list_links` with a token. */
const listLinks = (token: string) =>
  send(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "list_links",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_links",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );

beforeEach(async () => {
  await resetDb();
  read = [];
  given = [];
  owner = await setupOwner();
  primaryId = (await env.DB.prepare("SELECT id FROM domains WHERE is_primary = 1").first<number>(
    "id",
  )) as number;
  await seedLink(primaryId, "spring", "https://example.org/spring");
  await setSwitch(0, "oauth", true);
  await setSwitch(primaryId, "mcp", true);
  // The only answer of another host: ChatGPT's document, as it was fetched.
  vi.spyOn(outboundRuntime, "fetch").mockImplementation(async (url) => {
    read.push(url);
    if (url !== CHATGPT_DOCUMENT_URL) throw new Error(`An unexpected request: ${url}`);
    return new Response(CHATGPT_DOCUMENT, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("A request left the test pool.");
  });
});

afterEach(() => {
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("ChatGPT's client document", () => {
  it("is allowed by its address, approved, and exchanged with none and PKCE, and then calls", async () => {
    // "Allow an app by its address": the owner reads the document, and sees ChatGPT.
    const res = await api("/oauth/apps/document/read", {
      body: { url: CHATGPT_DOCUMENT_URL },
      cookie: owner.cookie,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const doc = (await res.json()) as { hash: string };
    expect(doc).toEqual({
      clientId: CHATGPT_DOCUMENT_URL,
      host: "chatgpt.com",
      name: "ChatGPT",
      redirectHosts: ["chatgpt.com"],
      hash: CHATGPT_DOCUMENT_SHA256,
      appId: null,
    });
    expect(doc.hash).toBe(await documentHash(new TextEncoder().encode(CHATGPT_DOCUMENT)));
    // The owner types the host, and CLCK keeps the copy as a public app: no secret.
    const allowed = await api("/oauth/apps/document", {
      body: { url: CHATGPT_DOCUMENT_URL, hash: doc.hash, confirm: "chatgpt.com" },
      cookie: owner.cookie,
    });
    expect(allowed.status, await allowed.clone().text()).toBe(201);
    expect(((await allowed.json()) as { app: unknown }).app).toMatchObject({
      clientId: CHATGPT_DOCUMENT_URL,
      kind: "document",
      name: "ChatGPT",
      confidential: false,
      members: false,
      redirectUris: [CHATGPT_REDIRECT_URI],
    });
    expect(
      await env.DB.prepare(
        "SELECT kind, secret_hash, redirect_uris, document_hash FROM oauth_clients WHERE client_id = ?",
      )
        .bind(CHATGPT_DOCUMENT_URL)
        .first(),
    ).toEqual({
      kind: "document",
      secret_hash: null,
      redirect_uris: JSON.stringify([CHATGPT_REDIRECT_URI]),
      document_hash: CHATGPT_DOCUMENT_SHA256,
    });
    // The read and the allow each read the document one time; nothing else is sent.
    expect(read).toEqual([CHATGPT_DOCUMENT_URL, CHATGPT_DOCUMENT_URL]);

    // The approval screen shows a public app that the owner allowed by its address.
    const screen = await api(`/oauth/authorization?${query()}`, { cookie: owner.cookie });
    expect(screen.status, await screen.clone().text()).toBe(200);
    expect(await screen.json()).toMatchObject({
      app: {
        name: "ChatGPT",
        kind: "document",
        clientId: CHATGPT_DOCUMENT_URL,
        public: true,
        documentHost: "chatgpt.com",
      },
      redirectHost: "chatgpt.com",
      loopback: false,
    });
    const code = await approve();

    // The exchange with none: the client ID and the verifier, no secret, no assertion.
    const first = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));
    expect(first).toMatchObject({ token_type: "Bearer", scope: "links:read stats:read" });
    const call = await listLinks(first.access_token);
    const text = await call.text();
    expect(call.status, text).toBe(200);
    expect(text).toContain("spring");

    // A refresh with none, and a call with the new token.
    const second = await tokens(
      await send(
        oauthPost(TOKEN, {
          grant_type: "refresh_token",
          refresh_token: first.refresh_token,
          client_id: CHATGPT_DOCUMENT_URL,
          resource: MCP_URL,
        }),
      ),
    );
    expect((await listLinks(second.access_token)).status).toBe(200);
    expect(read).toHaveLength(2);
    expect(await everyValue()).not.toMatch(new RegExp(given.join("|")));
  });

  it("refuses a client assertion, a secret, and HTTP Basic from the app with invalid_client, and writes nothing", async () => {
    await seedClient({
      client_id: CHATGPT_DOCUMENT_URL,
      kind: "document",
      name: "ChatGPT",
      redirect_uris: [CHATGPT_REDIRECT_URI],
    });
    const code = await approve();
    const before = await oauthSnapshot();
    const basic = (secret: string) =>
      oauthPost(TOKEN, exchangeFields(code, { client_id: "" }), {
        basic: [CHATGPT_DOCUMENT_URL, secret],
      });
    const refused: [string, Request][] = [
      ["client assertion", oauthPost(TOKEN, exchangeFields(code, ASSERTION))],
      [
        "client assertion without client_id",
        oauthPost(TOKEN, { ...exchangeFields(code, ASSERTION), client_id: "" }),
      ],
      [
        "assertion type only",
        oauthPost(
          TOKEN,
          exchangeFields(code, { client_assertion_type: ASSERTION.client_assertion_type }),
        ),
      ],
      ["client secret", oauthPost(TOKEN, exchangeFields(code, { client_secret: "anything" }))],
      ["HTTP Basic", basic("anything")],
    ];
    for (const [label, request] of refused) await invalidClient(await send(request), label);
    // Nothing was written, and the code was not used up.
    expect(await oauthSnapshot()).toBe(before);
    const ok = await tokens(await send(oauthPost(TOKEN, exchangeFields(code))));

    // The refresh and the revoke refuse an assertion too, and change nothing.
    const after = await oauthSnapshot();
    await invalidClient(
      await send(
        oauthPost(TOKEN, {
          grant_type: "refresh_token",
          refresh_token: ok.refresh_token,
          client_id: CHATGPT_DOCUMENT_URL,
          ...ASSERTION,
        }),
      ),
      "refresh with an assertion",
    );
    await invalidClient(
      await send(
        oauthPost(REVOKE, {
          token: ok.access_token,
          client_id: CHATGPT_DOCUMENT_URL,
          ...ASSERTION,
        }),
      ),
      "revoke with an assertion",
    );
    expect(await oauthSnapshot()).toBe(after);
    expect((await listLinks(ok.access_token)).status).toBe(200);
    // No document was read: the app was seeded.
    expect(read).toEqual([]);
  });
});
