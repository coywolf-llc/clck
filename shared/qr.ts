import { encode } from "uqr";

/**
 * QR codes for the admin (Q91): the matrix of a text, an SVG file with one path, and a 1-bit
 * grayscale PNG file. No DOM and no canvas, so the same code runs in the browser and in the
 * Node.js tests, and the same input always gives the same file. Nothing here sends a request.
 */

/** Error correction levels. M is the default. */
export const QR_LEVELS = ["L", "M", "Q", "H"] as const;
export type QrLevel = (typeof QR_LEVELS)[number];

/** The PNG sizes that the admin offers. A size is a target: see `qrScale()`. */
export const QR_PNG_TARGETS = [256, 512, 1024, 2048] as const;
export type QrPngTarget = (typeof QR_PNG_TARGETS)[number];

/** The quiet zone (the white margin) in modules. The QR standard asks for at least 4 (R43). */
export const QR_QUIET_ZONE_MIN = 4;
export const QR_QUIET_ZONE_MAX = 10;

/** The largest PNG side, in pixels. A bigger request is refused, so a file stays small. */
export const QR_PNG_MAX_SIDE = 4096;

export interface QrMatrix {
  /** Modules on each side, without the quiet zone. */
  size: number;
  /** `size` rows of `size` modules. `true` is a dark module. */
  data: boolean[][];
}

/** The matrix of a text, without a quiet zone. Throws when the text is too long for a QR code. */
export function qrMatrix(text: string, level: QrLevel = "M"): QrMatrix {
  // `border: 0`: the quiet zone is added by qrPath(), qrSvg(), and qrPng(), with its minimum.
  const result = encode(text, { ecc: level, border: 0 });
  return { size: result.size, data: result.data };
}

function checkBorder(border: number): void {
  if (!Number.isInteger(border) || border < QR_QUIET_ZONE_MIN || border > QR_QUIET_ZONE_MAX) {
    throw new RangeError(
      `The quiet zone must be ${QR_QUIET_ZONE_MIN} to ${QR_QUIET_ZONE_MAX} modules.`,
    );
  }
}

/** Modules on each side, with the quiet zone. */
export function qrSide(matrix: QrMatrix, border: number): number {
  return matrix.size + 2 * border;
}

/**
 * The path data of the dark modules: one square of 1 × 1 for each dark module, moved by the
 * quiet zone. The admin draws it as inline SVG, and qrSvg() writes it to a file.
 */
export function qrPath(matrix: QrMatrix, border: number): string {
  checkBorder(border);
  const parts: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    const row = matrix.data[y] ?? [];
    for (let x = 0; x < matrix.size; x++) {
      if (row[x]) parts.push(`M${x + border} ${y + border}h1v1h-1z`);
    }
  }
  return parts.join("");
}

/**
 * A full SVG file: a white square and one black path, with no script, no style, no link, and
 * no external reference. One module is 10 units wide, so the file opens at a useful size.
 */
export function qrSvg(matrix: QrMatrix, border: number): string {
  const side = qrSide(matrix, border);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" width="${side * 10}" height="${side * 10}" shape-rendering="crispEdges">` +
    `<rect width="${side}" height="${side}" fill="#ffffff"/>` +
    `<path fill="#000000" d="${qrPath(matrix, border)}"/>` +
    "</svg>\n"
  );
}

/**
 * Pixels for each module for a PNG of about `target` pixels: a whole number, so the image is
 * never resampled and every module is a square of the same size. At least 1, so the image
 * can be a little larger than a very small target.
 */
export function qrScale(modules: number, border: number, target: number): number {
  return Math.max(1, Math.floor(target / (modules + 2 * border)));
}

/** The side of the PNG in pixels. */
export function qrPngSide(matrix: QrMatrix, scale: number, border: number): number {
  return qrSide(matrix, border) * scale;
}

/**
 * The image data of the PNG before compression: for each pixel row, the filter byte 0 (none)
 * and one bit for each pixel, from the left. A 0 bit is black and a 1 bit is white. The bits
 * after the last pixel of a row are 1.
 */
export function qrPngRows(matrix: QrMatrix, scale: number, border: number): Uint8Array {
  const sideModules = qrSide(matrix, border);
  const side = sideModules * scale;
  const rowBytes = 1 + Math.ceil(side / 8);
  const raw = new Uint8Array(rowBytes * side);
  for (let my = 0; my < sideModules; my++) {
    const row = new Uint8Array(rowBytes).fill(0xff);
    row[0] = 0;
    const cells = matrix.data[my - border];
    if (cells) {
      for (let x = 0; x < matrix.size; x++) {
        if (!cells[x]) continue;
        const first = (x + border) * scale;
        for (let px = first; px < first + scale; px++) {
          const at = 1 + (px >> 3);
          row[at] = (row[at] as number) & ~(0x80 >> (px & 7));
        }
      }
    }
    for (let s = 0; s < scale; s++) raw.set(row, (my * scale + s) * rowBytes);
  }
  return raw;
}

let crcTable: Uint32Array | null = null;

/** CRC-32 (ISO 3309), as PNG chunks use it. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = (crcTable[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG chunk: length, type, data, and the CRC-32 of the type and the data. */
function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** Whether this browser can make the PNG file (`CompressionStream`). */
export function canMakePng(): boolean {
  // `typeof` of a name that is not defined is "undefined", never an error.
  return typeof CompressionStream === "function";
}

/** A zlib stream (RFC 1950) of the bytes, as the IDAT chunk needs it. */
async function zlib(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  const written = writer.write(bytes as Uint8Array<ArrayBuffer>).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.length;
  }
  await written;
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A PNG file: 1-bit grayscale, `scale` pixels for each module, and the quiet zone. Chunks
 * IHDR, one IDAT, and IEND. Throws when the browser has no `CompressionStream` (see
 * canMakePng()), when `scale` is not a whole number of at least 1, or when the image would
 * be larger than QR_PNG_MAX_SIDE.
 */
export async function qrPng(matrix: QrMatrix, scale: number, border: number): Promise<Uint8Array> {
  checkBorder(border);
  if (!Number.isInteger(scale) || scale < 1) {
    throw new RangeError("The scale must be a whole number of at least 1.");
  }
  const side = qrPngSide(matrix, scale, border);
  if (side > QR_PNG_MAX_SIDE) throw new RangeError("The PNG would be too large.");
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, side);
  view.setUint32(4, side);
  header[8] = 1; // bit depth
  header[9] = 0; // color type: grayscale
  header[10] = 0; // compression: zlib
  header[11] = 0; // filter method
  header[12] = 0; // no interlace
  const parts = [
    Uint8Array.from(PNG_SIGNATURE),
    pngChunk("IHDR", header),
    pngChunk("IDAT", await zlib(qrPngRows(matrix, scale, border))),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * The file name of a downloaded code: `<hostname>-<slug>.<ext>`, for example
 * `clck.io-emdash-review.png`. Every character other than a letter, a digit, a dot, a hyphen,
 * or an underscore becomes a hyphen, dots never follow each other, and the name never starts
 * or ends with a dot or a hyphen.
 */
export function qrFileName(hostname: string, slug: string, ext: "svg" | "png"): string {
  const safe = (s: string) =>
    s
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/\.{2,}/g, ".")
      .replace(/^[.-]+/, "")
      .replace(/[.-]+$/, "");
  const base = safe([safe(hostname), safe(slug)].filter(Boolean).join("-").slice(0, 150));
  return `${base || "qr-code"}.${ext}`;
}
