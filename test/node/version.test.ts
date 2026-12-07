import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compareVersions,
  formatVersion,
  parseVersion,
  releaseNotesUrl,
  updateDocUrl,
  VERSION,
} from "../../shared/version";

/**
 * The version of CLCK (docs/spec.md section 12, "The version of CLCK"): one number in three
 * files, and the workflow that publishes it as a GitHub release.
 */

const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

describe("the version", () => {
  it("is the same in shared/version.ts, package.json, and package-lock.json", () => {
    expect(parseVersion(VERSION)).not.toBeNull();
    expect(json("package.json").version).toBe(VERSION);
    const lock = json("package-lock.json");
    expect(lock.version).toBe(VERSION);
    expect((lock.packages as Record<string, { version?: string }>)[""]?.version).toBe(VERSION);
  });

  it("reads only MAJOR.MINOR.PATCH and compares by number", () => {
    expect(parseVersion("1.10.0")).toEqual({ major: 1, minor: 10, patch: 0 });
    for (const bad of [
      "v1.2.3",
      "1.2",
      "1.2.3-beta",
      "1.2.3.4",
      "01.2.3",
      "123456.0.0",
      " 1.2.3",
      "",
    ]) {
      expect(parseVersion(bad), bad).toBeNull();
    }
    const v = (t: string) => parseVersion(t) ?? { major: -1, minor: -1, patch: -1 };
    expect(compareVersions(v("1.10.0"), v("1.9.9"))).toBe(1);
    expect(compareVersions(v("1.9.9"), v("1.10.0"))).toBe(-1);
    expect(compareVersions(v("2.0.0"), v("2.0.0"))).toBe(0);
    expect(compareVersions(v("1.0.1"), v("1.0.0"))).toBe(1);
    expect(formatVersion(v("4.5.6"))).toBe("4.5.6");
  });

  it("links to the release and the update steps on GitHub", () => {
    expect(releaseNotesUrl({ major: 1, minor: 2, patch: 3 })).toBe(
      "https://github.com/coywolf-llc/clck/releases/tag/v1.2.3",
    );
    expect(updateDocUrl({ major: 1, minor: 2, patch: 3 })).toBe(
      "https://github.com/coywolf-llc/clck/blob/v1.2.3/docs/setup.md#update",
    );
    expect(readFileSync("docs/setup.md", "utf8")).toMatch(/^## Update$/m);
  });
});

describe("the release workflow", () => {
  const text = readFileSync(".github/workflows/release.yml", "utf8");

  it("runs on main of the upstream repository only, never for a pull request", () => {
    expect(text).toContain("branches: [main]");
    expect(text).toContain("if: github.repository == 'coywolf-llc/clck'");
    expect(text).not.toMatch(/pull_request/);
  });

  it("can write only in its one job, and pins its action to a commit", () => {
    const [top, job] = text.split(/^jobs:$/m);
    expect(top).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(top).not.toMatch(/write/);
    expect(job?.match(/contents: write/g)).toHaveLength(1);
    for (const m of text.matchAll(/uses: (\S+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
    expect(text).toContain("persist-credentials: false");
  });

  it("publishes the release v<version> one time, and never a version lower than the latest", () => {
    expect(text).toContain('tag="v$version"');
    // The release, not only the tag, and a stop for any failure of the API but a 404.
    expect(text).toContain("repos/$repo/releases/tags/$tag");
    expect(text).toContain("HTTP 404");
    expect(text).toContain("is lower than the latest release");
    expect(text).toContain('gh release create "$tag"');
  });
});
