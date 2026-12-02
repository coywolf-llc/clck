import { b64, fromB64, utf8 } from "../auth/crypto";

/**
 * The signature of a webhook request: the Standard Webhooks form (Q82,
 * https://github.com/standard-webhooks/standard-webhooks, spec/standard-webhooks.md):
 *
 * - `webhook-id`: the ID of the event, the same for every attempt (`msg_<delivery id>`).
 * - `webhook-timestamp`: the Unix time of this attempt, in seconds.
 * - `webhook-signature`: `v1,` and the base64 of HMAC-SHA-256 over
 *   `<webhook-id>.<webhook-timestamp>.<body>`. The key is the bytes of the secret after
 *   `whsec_`.
 *
 * The secret is `whsec_` and the base64 of 32 random bytes. The server makes it (Q86).
 */

export const SECRET_PREFIX = "whsec_";

/** Random bytes in a new secret. Standard Webhooks allows 24 to 64. */
export const SECRET_BYTES = 32;

/** A new secret from random bytes. */
export function makeSecret(bytes: Uint8Array): string {
  if (bytes.length < 24 || bytes.length > 64) throw new Error("A secret has 24 to 64 bytes.");
  return `${SECRET_PREFIX}${b64(bytes)}`;
}

/** The `webhook-id` of a delivery. */
export function messageId(deliveryId: number): string {
  return `msg_${deliveryId}`;
}

async function signingKey(secret: string): Promise<CryptoKey> {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error("Not a webhook secret.");
  return crypto.subtle.importKey(
    "raw",
    fromB64(secret.slice(SECRET_PREFIX.length)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** `v1,<base64 HMAC-SHA-256(secret, "<id>.<timestamp>.<body>")>`. */
export async function sign(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await signingKey(secret),
    utf8(`${id}.${timestamp}.${body}`),
  );
  return `v1,${b64(mac)}`;
}

/** The Standard Webhooks headers of one attempt. */
export async function signatureHeaders(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): Promise<Record<string, string>> {
  return {
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": await sign(secret, id, timestamp, body),
  };
}
