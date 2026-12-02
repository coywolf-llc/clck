/**
 * Web Crypto helpers. No JavaScript crypto libraries.
 *
 * The keys come from the two secrets of `KeyEnv` (src/env.ts). The type names only them, so a
 * Node.js test can load the pure helpers of this file (Phase 6, test/node/oauth-rules.test.ts).
 */
type KeyEnv = { SESSION_SECRET?: string; ENCRYPTION_KEY?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class ConfigError extends Error {}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text) as Uint8Array<ArrayBuffer>;
}

export function b64url(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("Not base64url.");
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Standard base64 with padding (RFC 4648 section 4), as Standard Webhooks uses it. */
export function b64(data: Uint8Array | ArrayBuffer): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The bytes of standard base64 text. Throws when the text is not base64. */
export function fromB64(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
    throw new Error("Not base64.");
  }
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** A random ID: 32 bytes, base64url. */
export function randomId(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function sha256Hex(text: string): Promise<string> {
  return [...(await sha256(text))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/** Constant-time comparison of two strings (by their SHA-256, so lengths do not leak). */
export async function timingSafeEqualText(a: string, b: string): Promise<boolean> {
  return timingSafeEqual(await sha256(a), await sha256(b));
}

function secret(env: KeyEnv, name: "SESSION_SECRET" | "ENCRYPTION_KEY"): string {
  const value = env[name];
  if (!value || value.length < 16) {
    throw new ConfigError(
      `The ${name} secret is not set. Set it with: npx wrangler secret put ${name}`,
    );
  }
  return value;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

/** A key derived with HKDF-SHA256 from a secret. Cached for the life of the isolate. */
function derivedKey(
  env: KeyEnv,
  name: "SESSION_SECRET" | "ENCRYPTION_KEY",
  info: string,
  algorithm: "AES-GCM" | "HMAC",
): Promise<CryptoKey> {
  const value = secret(env, name);
  const cacheKey = `${name}\u0000${info}\u0000${value}`;
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", utf8(value), "HKDF", false, ["deriveKey"]);
      const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(info) };
      return algorithm === "AES-GCM"
        ? crypto.subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, [
            "encrypt",
            "decrypt",
          ])
        : crypto.subtle.deriveKey(
            params,
            base,
            { name: "HMAC", hash: "SHA-256", length: 256 },
            false,
            ["sign", "verify"],
          );
    })();
    keyCache.set(cacheKey, key);
  }
  return key;
}

export async function hmac(
  key: CryptoKey,
  data: string | Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
}

/** HMAC key for signing cookie values. */
export function sessionKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "SESSION_SECRET", "clck:cookie-signing:v1", "HMAC");
}

/**
 * HMAC key for the grants of link passwords in the `__Host-clck_links` cookie
 * (src/auth/link-password.ts, Q104). For this use only, so a grant cannot pass as another
 * signed value. A new SESSION_SECRET ends every grant.
 */
export function linkGrantKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "SESSION_SECRET", "clck:link-grant:v1", "HMAC");
}

/** HMAC key for the password pepper. */
export function pepperKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "ENCRYPTION_KEY", "clck:password-pepper:v1", "HMAC");
}

/**
 * HMAC key for the daily key of the uniques hash (src/clicks/visitor-hash.ts). A copy of
 * the database alone, with the salt of a day, is then not enough to test an address (Q37).
 */
export function visitorKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "ENCRYPTION_KEY", "clck:visitor-hash:v1", "HMAC");
}

/**
 * HMAC key for the A/B bucket of a visitor (src/clicks/split.ts, Q109). For this use only, so
 * a bucket cannot be compared with a uniques hash or another signed value. A new
 * ENCRYPTION_KEY gives every visitor a new bucket.
 */
export function splitKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "ENCRYPTION_KEY", "clck:ab-split:v1", "HMAC");
}

function encryptionKey(env: KeyEnv): Promise<CryptoKey> {
  return derivedKey(env, "ENCRYPTION_KEY", "clck:aes-gcm:v1", "AES-GCM");
}

/**
 * AES-256-GCM with a new 12-byte IV for each value. `context` is bound as additional
 * data, so a value cannot be moved to another row. Format: `v1.<iv>.<ciphertext>`.
 */
export async function encrypt(env: KeyEnv, plaintext: string, context: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(context) },
    await encryptionKey(env),
    utf8(plaintext),
  );
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}

export async function decrypt(env: KeyEnv, value: string, context: string): Promise<string> {
  const [version, iv, ct] = value.split(".");
  if (version !== "v1" || !iv || !ct) throw new Error("Unknown encrypted value format.");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64url(iv), additionalData: utf8(context) },
    await encryptionKey(env),
    fromB64url(ct),
  );
  return decoder.decode(pt);
}

/** `<id>.<signature>`: a random ID signed with the session key. */
export async function signValue(env: KeyEnv, id: string): Promise<string> {
  return `${id}.${b64url(await hmac(await sessionKey(env), id))}`;
}

/** The ID of a signed value, or null when the signature is wrong. */
export async function verifySignedValue(env: KeyEnv, value: string): Promise<string | null> {
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return null;
  const id = value.slice(0, dot);
  let given: Uint8Array;
  try {
    given = fromB64url(value.slice(dot + 1));
  } catch {
    return null;
  }
  const expected = await hmac(await sessionKey(env), id);
  return timingSafeEqual(given, expected) ? id : null;
}
