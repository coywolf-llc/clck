/**
 * The fingerprint of an import: the dump file and the settings that change its numbers. A
 * run with the same fingerprint goes on where it stopped. Another fingerprint needs `clear`
 * first (docs/plan-phase-2.md, Task 12).
 *
 * `crypto.subtle` cannot hash a stream, and a large dump must never be in memory. So the
 * fingerprint is a chain over fixed chunks of 1 MiB:
 *
 *   h0 = 32 zero bytes
 *   h  = SHA-256(h || chunk)                            for each chunk, in order
 *   fingerprint = SHA-256(h || "\n" || size || "\n" || settings as canonical JSON)
 *
 * The chunks are cut from the bytes of the file, not from the pieces that a stream gives,
 * so a browser and Node.js get the same fingerprint for the same file. Only Web Crypto, so
 * it runs in a browser, in Node.js, and in tests. The result is lowercase hex.
 */

export const FINGERPRINT_CHUNK = 1024 * 1024;
const HASH_BYTES = 32;

/** JSON with the keys of every object sorted, so the same settings give the same text. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A running fingerprint. Feed the bytes of the file in order, then call `digest()`. */
export class Fingerprint {
  /** `h` in the first 32 bytes, then the bytes of the current chunk. */
  private readonly buffer = new Uint8Array(new ArrayBuffer(HASH_BYTES + FINGERPRINT_CHUNK));
  private filled = 0;
  private size = 0;
  private done = false;

  async update(bytes: Uint8Array): Promise<void> {
    if (this.done) throw new Error("The fingerprint is already complete.");
    let offset = 0;
    while (offset < bytes.length) {
      const take = Math.min(FINGERPRINT_CHUNK - this.filled, bytes.length - offset);
      this.buffer.set(bytes.subarray(offset, offset + take), HASH_BYTES + this.filled);
      this.filled += take;
      this.size += take;
      offset += take;
      if (this.filled === FINGERPRINT_CHUNK) await this.hashChunk();
    }
  }

  private async hashChunk(): Promise<void> {
    const h = await crypto.subtle.digest(
      "SHA-256",
      this.buffer.subarray(0, HASH_BYTES + this.filled),
    );
    this.buffer.set(new Uint8Array(h), 0);
    this.filled = 0;
  }

  /** The fingerprint of the bytes so far and the settings. */
  async digest(settings: unknown): Promise<string> {
    if (this.done) throw new Error("The fingerprint is already complete.");
    if (this.filled > 0) await this.hashChunk();
    this.done = true;
    const tail = new TextEncoder().encode(`\n${this.size}\n${canonicalJson(settings)}`);
    const input = new Uint8Array(new ArrayBuffer(HASH_BYTES + tail.length));
    input.set(this.buffer.subarray(0, HASH_BYTES), 0);
    input.set(tail, HASH_BYTES);
    return hex(await crypto.subtle.digest("SHA-256", input));
  }
}

/** The fingerprint of a whole file, from its byte chunks. */
export async function fingerprint(
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  settings: unknown,
): Promise<string> {
  const fp = new Fingerprint();
  for await (const chunk of chunks) await fp.update(chunk);
  return fp.digest(settings);
}
