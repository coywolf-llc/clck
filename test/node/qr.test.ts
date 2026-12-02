import { crc32 as nodeCrc32 } from "node:zlib";
import { renderSVG } from "uqr";
import { describe, expect, it } from "vitest";
import {
  QR_LEVELS,
  type QrMatrix,
  qrFileName,
  qrMatrix,
  qrPath,
  qrPng,
  qrPngSide,
  qrScale,
  qrSvg,
} from "../../shared/qr";

const URL_TEXT = "https://clck.io/emdash-review";

/** The dark modules of a matrix as "x,y", moved by the quiet zone. */
function darkCells(matrix: QrMatrix, border: number): string[] {
  const out: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.data[y]?.[x]) out.push(`${x + border},${y + border}`);
    }
  }
  return out;
}

/** The squares of a path from qrPath(): "x,y" for each `M x y h1v1h-1z`. */
function squares(d: string): string[] {
  const out: string[] = [];
  const rest = d.replace(/M(\d+) (\d+)h1v1h-1z/g, (_, x, y) => {
    out.push(`${x},${y}`);
    return "";
  });
  expect(rest).toBe("");
  return out;
}

interface Chunk {
  type: string;
  data: Uint8Array;
  crc: number;
  /** The bytes of the type and the data, which the CRC covers. */
  covered: Uint8Array;
}

function readChunks(png: Uint8Array): Chunk[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  let at = 8;
  while (at < png.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    const crc = view.getUint32(at + 8 + length);
    chunks.push({ type, data, crc, covered: png.subarray(at + 4, at + 8 + length) });
    at += 12 + length;
  }
  expect(at).toBe(png.length);
  return chunks;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reads a 1-bit grayscale PNG back to rows of pixels (`true` is black). */
async function decode(png: Uint8Array): Promise<{ side: number; pixels: boolean[][] }> {
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = readChunks(png);
  expect(chunks.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
  for (const c of chunks) expect(c.crc).toBe(nodeCrc32(c.covered));
  const ihdr = chunks[0]?.data as Uint8Array;
  const view = new DataView(ihdr.buffer, ihdr.byteOffset, ihdr.byteLength);
  const width = view.getUint32(0);
  const height = view.getUint32(4);
  expect(width).toBe(height);
  // Bit depth 1, grayscale, zlib, filter method 0, no interlace.
  expect([...ihdr.subarray(8)]).toEqual([1, 0, 0, 0, 0]);
  const raw = await inflate(chunks[1]?.data as Uint8Array);
  const rowBytes = 1 + Math.ceil(width / 8);
  expect(raw.length).toBe(rowBytes * height);
  const pixels: boolean[][] = [];
  for (let y = 0; y < height; y++) {
    expect(raw[y * rowBytes]).toBe(0); // filter: none
    const row: boolean[] = [];
    for (let x = 0; x < width; x++) {
      const byte = raw[y * rowBytes + 1 + (x >> 3)] as number;
      row.push(((byte >> (7 - (x & 7))) & 1) === 0);
    }
    pixels.push(row);
  }
  return { side: width, pixels };
}

/** The pixels that a matrix should give at a scale, with the quiet zone. */
function expected(matrix: QrMatrix, scale: number, border: number): boolean[][] {
  const side = (matrix.size + 2 * border) * scale;
  return Array.from({ length: side }, (_, py) =>
    Array.from({ length: side }, (_, px) => {
      const x = Math.floor(px / scale) - border;
      const y = Math.floor(py / scale) - border;
      return matrix.data[y]?.[x] === true;
    }),
  );
}

describe("QR matrix", () => {
  it("is the matrix that uqr's renderSVG draws, for each level", () => {
    for (const level of QR_LEVELS) {
      const matrix = qrMatrix(URL_TEXT, level);
      const svg = renderSVG(URL_TEXT, { ecc: level, border: 0, pixelSize: 1 });
      const d = /<path[^>]* d="([^"]*)"/.exec(svg)?.[1] ?? "";
      const drawn = [...d.matchAll(/M(\d+),(\d+)h1v1h-1z/g)].map((m) => `${m[1]},${m[2]}`);
      expect(drawn.length).toBeGreaterThan(100);
      expect(drawn.sort()).toEqual(darkCells(matrix, 0).sort());
      expect(new RegExp(`viewBox="0 0 ${matrix.size} ${matrix.size}"`).test(svg)).toBe(true);
    }
  });

  it("uses the level that is asked for, and M by default", () => {
    // A higher level needs more modules for the same text.
    const sizes = QR_LEVELS.map((l) => qrMatrix(URL_TEXT, l).size);
    expect(sizes[0]).toBeLessThanOrEqual(sizes[3] as number);
    expect(qrMatrix(URL_TEXT).data).toEqual(qrMatrix(URL_TEXT, "M").data);
    expect(qrMatrix(URL_TEXT, "M").data).not.toEqual(qrMatrix(URL_TEXT, "H").data);
  });

  it("throws for a text that does not fit in a QR code", () => {
    expect(() => qrMatrix("x".repeat(4000), "H")).toThrow();
  });
});

describe("QR SVG", () => {
  it("has one square for each dark module, moved by the quiet zone", () => {
    const matrix = qrMatrix(URL_TEXT, "M");
    for (const border of [4, 6]) {
      expect(squares(qrPath(matrix, border)).sort()).toEqual(darkCells(matrix, border).sort());
    }
  });

  it("is one black path on a white square, with no script and no external reference", () => {
    const matrix = qrMatrix(URL_TEXT, "M");
    const svg = qrSvg(matrix, 4);
    const side = matrix.size + 8;
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg ')).toBe(true);
    expect(svg).toContain(`viewBox="0 0 ${side} ${side}"`);
    expect(svg.match(/<path\b/g)).toHaveLength(1);
    expect(svg.match(/<rect\b/g)).toHaveLength(1);
    expect(svg.match(/<[a-z?]+/gi)).toEqual(["<?xml", "<svg", "<rect", "<path"]);
    expect(svg).toContain(`<rect width="${side}" height="${side}" fill="#ffffff"/>`);
    expect(svg).toContain('<path fill="#000000" d="');
    const d = /<path[^>]* d="([^"]*)"/.exec(svg)?.[1] ?? "";
    expect(squares(d).sort()).toEqual(darkCells(matrix, 4).sort());
    for (const bad of ["script", "href", "url(", "style", "<image", "<use", "<foreignObject"]) {
      expect(svg).not.toContain(bad);
    }
    // The only URL in the file is the SVG namespace.
    expect(svg.match(/https?:\/\/[^"]+/g)).toEqual(["http://www.w3.org/2000/svg"]);
  });

  it("refuses a quiet zone under 4 modules", () => {
    const matrix = qrMatrix(URL_TEXT);
    expect(() => qrSvg(matrix, 3)).toThrow(RangeError);
    expect(() => qrPath(matrix, 0)).toThrow(RangeError);
    expect(() => qrPath(matrix, 4.5)).toThrow(RangeError);
  });
});

describe("QR PNG", () => {
  it("has the signature, the chunks with right CRCs, and the matrix at scale 1 and 8", async () => {
    const matrix = qrMatrix(URL_TEXT, "M");
    for (const scale of [1, 8]) {
      const png = await qrPng(matrix, scale, 4);
      const { side, pixels } = await decode(png);
      expect(side).toBe((matrix.size + 8) * scale);
      expect(side).toBe(qrPngSide(matrix, scale, 4));
      expect(pixels).toEqual(expected(matrix, scale, 4));
    }
  });

  it("makes a 31-module code with a target of 1,024 pixels 1,014 pixels wide", async () => {
    // A 31 × 31 matrix (the PNG encoder takes any matrix), with a pattern that makes every
    // module differ from at least one neighbor.
    const size = 31;
    const matrix: QrMatrix = {
      size,
      data: Array.from({ length: size }, (_, y) =>
        Array.from({ length: size }, (_, x) => (x * 7 + y * 3 + x * y) % 5 < 2),
      ),
    };
    const scale = qrScale(size, 4, 1024);
    // 39 modules with the quiet zone, 26 pixels for each.
    expect(scale).toBe(26);
    const png = await qrPng(matrix, scale, 4);
    const { side, pixels } = await decode(png);
    expect(side).toBe(1014);
    // Every pixel is the color of its module: each module is a square of 26 × 26 pixels.
    expect(pixels).toEqual(expected(matrix, 26, 4));
  });

  it("gives the same file each time", async () => {
    const matrix = qrMatrix(URL_TEXT, "Q");
    const a = await qrPng(matrix, 5, 4);
    const b = await qrPng(matrix, 5, 4);
    expect(a).toEqual(b);
  });

  it("rounds the scale down, never under 1", () => {
    expect(qrScale(25, 4, 256)).toBe(7);
    expect(qrScale(25, 4, 2048)).toBe(62);
    expect(qrScale(177, 10, 100)).toBe(1);
  });

  it("refuses a scale that is not a whole number, a small quiet zone, and a huge image", async () => {
    const matrix = qrMatrix(URL_TEXT);
    await expect(qrPng(matrix, 2.5, 4)).rejects.toThrow(RangeError);
    await expect(qrPng(matrix, 0, 4)).rejects.toThrow(RangeError);
    await expect(qrPng(matrix, 2, 2)).rejects.toThrow(RangeError);
    await expect(qrPng(matrix, 200, 4)).rejects.toThrow(RangeError);
  });
});

describe("QR file names", () => {
  it("are <hostname>-<slug>, made safe", () => {
    expect(qrFileName("clck.io", "emdash-review", "png")).toBe("clck.io-emdash-review.png");
    expect(qrFileName("links.example.com", "Spring_2026.v2", "svg")).toBe(
      "links.example.com-Spring_2026.v2.svg",
    );
    expect(qrFileName("localhost", "a/../b", "svg")).toBe("localhost-a-.-b.svg");
    expect(qrFileName("x.example", "..", "png")).toBe("x.example.png");
    expect(qrFileName("", "", "png")).toBe("qr-code.png");
    expect(qrFileName("a.example", `${"z".repeat(300)}`, "svg").length).toBeLessThanOrEqual(154);
    for (const name of [
      qrFileName("h", '"><script>', "svg"),
      qrFileName("h", "a b\nc", "png"),
      qrFileName(".hidden", "x", "png"),
    ]) {
      expect(name).toMatch(/^[A-Za-z0-9_][A-Za-z0-9._-]*\.(svg|png)$/);
    }
  });
});
