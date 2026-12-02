/**
 * ChatGPT's Client ID Metadata Document, exactly as `https://chatgpt.com/oauth/client.json`
 * answered a plain `GET` on 2026-12-02 at 22:32 UTC (`200`, `application/json`, 590 bytes, no
 * cookie, no token, and no data of the owner sent). OpenAI's docs name this address for an
 * authorization server that returns `iss` (developers.openai.com/plugins/build/auth.md, read on
 * the same day). The text is the bytes of the answer, with no newline added: its SHA-256 is
 * `CHATGPT_DOCUMENT_SHA256`, which the tests check, so a change of one byte fails them.
 *
 * test/node/oauth-rules.test.ts checks it with `checkClientDocument()`, and
 * test/worker/oauth-chatgpt.test.ts answers the faked `outboundRuntime.fetch` with it. No test
 * sends a request to chatgpt.com.
 */

/** The address of the document, which is also ChatGPT's client ID. */
export const CHATGPT_DOCUMENT_URL = "https://chatgpt.com/oauth/client.json";

/** The day the document was fetched. */
export const CHATGPT_DOCUMENT_FETCHED_ON = "2026-12-02";

/** The one redirect URI of the document. */
export const CHATGPT_REDIRECT_URI = "https://chatgpt.com/connector_platform_oauth_redirect";

/** The SHA-256 (hex) of the bytes that were fetched. */
export const CHATGPT_DOCUMENT_SHA256 =
  "f4a154ea53ac927715b19ec043ec899f31fda759919bb47118de667c15831feb";

export const CHATGPT_DOCUMENT =
  '{"client_id":"https://chatgpt.com/oauth/client.json","client_uri":"https://chatgpt.com/","redirect_uris":["https://chatgpt.com/connector_platform_oauth_redirect"],"token_endpoint_auth_method":"private_key_jwt","token_endpoint_auth_methods_supported":["none","private_key_jwt"],"grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:jwt-bearer"],"response_types":["code"],"client_name":"ChatGPT","logo_uri":"https://persistent.oaistatic.com/sonic/misc/openai-logo.png","token_endpoint_auth_signing_alg":"RS256","jwks_uri":"https://chatgpt.com/oauth/jwks.json"}';
