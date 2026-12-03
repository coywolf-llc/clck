import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { buildProblems } from "../../scripts/check-build.mjs";
// @ts-expect-error plain JavaScript module without types
import { ASSET_HEADERS, ASSET_HEADERS_FILE } from "../../scripts/lib/asset-headers.mjs";

/**
 * The check of every `npm run build` (scripts/check-build.mjs): what the build may write to
 * dist/, and the cache headers of the hashed files of /admin/assets/.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const WORKER = "import-worker-AbC123.js";

/** A small build that passes, in a temporary folder. `change` edits it before the check. */
function problemsOf(change: (dist: string) => void = () => {}): string[] {
  const dist = mkdtempSync(join(tmpdir(), "clck-dist-"));
  dirs.push(dist);
  mkdirSync(join(dist, "admin/assets"), { recursive: true });
  mkdirSync(join(dist, "admin/workers"), { recursive: true });
  writeFileSync(join(dist, "admin/index.html"), "<!doctype html>");
  writeFileSync(
    join(dist, "admin/assets/index-AbC123.js"),
    `new Worker(new URL("/admin/workers/${WORKER}", import.meta.url), { type: "module" });`,
  );
  writeFileSync(join(dist, "admin/workers", WORKER), "self.onmessage = () => {};");
  writeFileSync(join(dist, ASSET_HEADERS_FILE as string), ASSET_HEADERS as string);
  change(dist);
  return buildProblems(pathToFileURL(`${dist}/`)) as string[];
}

describe("the check of the admin build", () => {
  it("passes a build with admin/ and the _headers file", () => {
    expect(problemsOf()).toEqual([]);
  });

  it("gives the hashed files nosniff and no long cache (Cloudflare adds it to a 404 too)", () => {
    expect(ASSET_HEADERS_FILE).toBe("_headers");
    expect(ASSET_HEADERS).toBe("/admin/assets/*\n  X-Content-Type-Options: nosniff\n");
    expect(ASSET_HEADERS).not.toMatch(/cache-control/i);
    // One rule only: its path does not match the admin shell or a worker file.
    const paths = (ASSET_HEADERS as string).split("\n").filter((line) => /^\S/.test(line));
    expect(paths).toEqual(["/admin/assets/*"]);
    // The build writes the same text, and only /admin/assets/ is served without the Worker.
    const config = readFileSync("admin/vite.config.ts", "utf8");
    expect(config).toContain(
      "writeFileSync(new URL(ASSET_HEADERS_FILE as string, dist), ASSET_HEADERS",
    );
    expect(readFileSync("wrangler.jsonc", "utf8")).toContain(
      '"run_worker_first": ["/*", "!/admin/assets/*"]',
    );
  });

  it("fails without the _headers file, and with another text in it", () => {
    expect(problemsOf((dist) => rmSync(join(dist, "_headers")))).toEqual([
      "dist/_headers is missing.",
    ]);
    const CACHE = "  Cache-Control: public, max-age=31536000, immutable\n";
    for (const text of [
      // A long cache, which Cloudflare would add to a 404 of a missing file too.
      `${ASSET_HEADERS}${CACHE}`,
      `/admin/assets/*\n${CACHE}  X-Content-Type-Options: nosniff\n`,
      // Without nosniff.
      (ASSET_HEADERS as string).replace("  X-Content-Type-Options: nosniff\n", ""),
      // An extra rule, another path, an extra header.
      `${ASSET_HEADERS}/*\n${CACHE}`,
      (ASSET_HEADERS as string).replace("/admin/assets/*", "/admin/*"),
      `${ASSET_HEADERS}  X-Frame-Options: DENY\n`,
      "",
    ]) {
      expect(problemsOf((dist) => writeFileSync(join(dist, "_headers"), text))).toEqual([
        "dist/_headers must be exactly the text of scripts/lib/asset-headers.mjs.",
      ]);
    }
  });

  it("fails for any other file or folder at the root of dist/", () => {
    for (const name of ["_redirects", "robots.txt", "spring", "index.html"]) {
      expect(problemsOf((dist) => writeFileSync(join(dist, name), "x"))).toEqual([
        `dist/ must hold only admin/ and _headers. Found: ${name}`,
      ]);
    }
    expect(problemsOf((dist) => mkdirSync(join(dist, "assets")))[0]).toContain("Found: assets");
  });

  it("still fails for a worker file outside workers/ and for an extra file in admin/", () => {
    expect(
      problemsOf((dist) => writeFileSync(join(dist, "admin/assets/import-worker-x.js"), "")),
    ).toContain("dist/admin/assets/import-worker-x.js: a worker file outside workers/.");
    expect(problemsOf((dist) => writeFileSync(join(dist, "admin/_headers"), ""))[0]).toContain(
      "dist/admin/ must hold assets/, index.html, and workers/.",
    );
  });
});
