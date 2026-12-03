import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The rules of D1 read replicas that a test reads in the source (AGENTS.md, spec section 8):
 * only src/db/replica.ts opens a session, and only the public reads of a visitor use one. So
 * no write, and no read of the admin, the APIs, sign-in, or the daily jobs, goes to a replica.
 */

/** Every .ts file under a folder. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** A source text without its comments, so a word in a comment does not count. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const SOURCES = [...files("src"), ...files("shared")].map((path) => ({
  path,
  text: code(readFileSync(path, "utf8")),
}));

/** The import statements of a source text that name src/db/replica.ts. */
function replicaImports(text: string): string[] {
  return [
    ...text.matchAll(/import\s+(type\s+)?\{[^}]*\}\s+from\s+"(\.\.?\/)+(db\/)?replica"/g),
  ].map((m) => m[0]);
}

describe("read replica source", () => {
  it("names withSession in src/db/replica.ts only, with the constraint first-unconstrained", () => {
    const naming = SOURCES.filter((s) => /\bwithSession\b/.test(s.text)).map((s) => s.path);
    expect(naming).toEqual([join("src", "db", "replica.ts")]);
    const replica = SOURCES.find((s) => s.path === join("src", "db", "replica.ts"))?.text ?? "";
    expect(replica.match(/\bwithSession\b/g)).toHaveLength(1);
    expect(replica).toContain('db.withSession("first-unconstrained")');
  });

  it("is imported by the files of the public reads only", () => {
    const importers = SOURCES.filter((s) => replicaImports(s.text).length > 0).map((s) => s.path);
    expect(importers.sort()).toEqual(
      [
        join("src", "app.ts"),
        join("src", "db", "bio.ts"),
        join("src", "db", "domains.ts"),
        join("src", "db", "query.ts"),
        join("src", "routes", "not-found.ts"),
        join("src", "routes", "redirect.ts"),
        join("src", "routes", "root.ts"),
      ].sort(),
    );
    // The query helpers, the domain and bio statements, and the 404 page take the type only.
    const typeOnly = SOURCES.filter((s) => {
      const found = replicaImports(s.text);
      return found.length > 0 && found.every((i) => /^import\s+type\b/.test(i));
    }).map((s) => s.path);
    expect(typeOnly.sort()).toEqual(
      [
        join("src", "db", "bio.ts"),
        join("src", "db", "domains.ts"),
        join("src", "db", "query.ts"),
        join("src", "routes", "not-found.ts"),
      ].sort(),
    );
  });

  it("opens a session for the link of a visitor and the root of a domain only", () => {
    const opening = SOURCES.filter((s) => /\breplicaReader\s*\(/.test(s.text)).map((s) => s.path);
    expect(opening.sort()).toEqual(
      [
        join("src", "app.ts"),
        join("src", "db", "replica.ts"),
        join("src", "routes", "root.ts"),
      ].sort(),
    );
    // In src/app.ts, only the GET and HEAD of a link: never the POST of the password form.
    const app = SOURCES.find((s) => s.path === join("src", "app.ts"))?.text ?? "";
    expect(app.match(/\breplicaReader\s*\(/g)).toHaveLength(1);
    const post = app.slice(app.indexOf("async function linkPost("));
    expect(post).not.toMatch(/\breplicaReader\b|lookupForVisitor|domainForVisitor/);
  });

  it("keeps run() of the query helpers on the D1 binding, so no write goes through a session", () => {
    const query = SOURCES.find((s) => s.path === join("src", "db", "query.ts"))?.text ?? "";
    expect(query).toMatch(/export async function run\(db: D1Database,/);
    expect(query).toMatch(/export function stmt\(db: Reader,/);
  });
});
