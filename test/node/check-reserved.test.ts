import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkReserved,
  RESERVED_CHECK_ERROR,
  RESERVED_CHECK_SQL,
  readReservedCheck,
  reservedCheckArgs,
  // @ts-expect-error plain JavaScript module without types
} from "../../scripts/check-reserved.mjs";

/**
 * The check of every `npm run deploy` for a link with the slug `.well-known` (Phase 6 review,
 * F4). `wrangler` is a fake here: no test runs the check against a Cloudflare account.
 */

// These tests start a process: give them time on a slow CI runner.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

interface SpawnCall {
  command: string;
  args: string[];
  env: Record<string, string> | undefined;
  stdio: unknown;
}

/** A fake `spawn`: it records the call and answers as wrangler would. */
function fakeSpawn(reply: { code?: number; stdout?: string; stderr?: string } | Error) {
  const calls: SpawnCall[] = [];
  const spawn = (
    command: string,
    args: string[],
    opts: { env?: Record<string, string>; stdio: unknown },
  ) => {
    calls.push({ command, args, env: opts.env, stdio: opts.stdio });
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write: (_c, _e, cb) => cb() });
    setImmediate(() => {
      if (reply instanceof Error) {
        child.emit("error", reply);
        return;
      }
      const stdout = child.stdout as PassThrough;
      (child.stderr as PassThrough).end(reply.stderr ?? "");
      stdout.on("end", () => setImmediate(() => child.emit("close", reply.code ?? 0)));
      stdout.end(reply.stdout ?? "");
      stdout.resume();
    });
    return child;
  };
  return { spawn, calls };
}

/** The output of `wrangler d1 execute --json` for a result (seen on a local database). */
const rows = (results: unknown[]) =>
  JSON.stringify([{ results, success: true, meta: { duration: 0 } }], null, 2);
const NO_TABLE = JSON.stringify({ error: { text: "no such table: links: SQLITE_ERROR" } }, null, 2);

const run = (reply: Parameters<typeof fakeSpawn>[0], windows = false) => {
  const { spawn, calls } = fakeSpawn(reply);
  const env = { CLOUDFLARE_API_TOKEN: "setup-token-0123456789-secret", PATH: "/usr/bin" };
  return checkReserved({ spawn, env, cwd: "/repo", windows }).then(
    (result: { code: number; lines: string[] }) => ({
      ...result,
      calls,
      text: result.lines.join("\n"),
    }),
  );
};

describe("the check of each deploy for the reserved path .well-known (review F4)", () => {
  it("runs the SELECT of the migration 0019, and only reads", async () => {
    const migration = readFileSync("migrations/0019_reserved_check.sql", "utf8").replace(
      /\s+/g,
      " ",
    );
    expect(migration).toContain(RESERVED_CHECK_SQL);
    expect(migration).toContain(RESERVED_CHECK_ERROR.replace("CHECK constraint failed: ", ""));
    expect(RESERVED_CHECK_SQL).toMatch(/^SELECT slug FROM links WHERE /);
    expect(RESERVED_CHECK_SQL).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|REPLACE|PRAGMA)\b|;/i,
    );
    const ok = await run({ stdout: rows([]) });
    expect(ok.code).toBe(0);
    expect(ok.lines).toEqual([]);
    // One call of wrangler: the read of the remote database, through the binding DB.
    expect(ok.calls).toHaveLength(1);
    expect(ok.calls[0]?.command).toBe("npx");
    expect(ok.calls[0]?.args).toEqual([
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--remote",
      "--json",
      "--command",
      RESERVED_CHECK_SQL,
    ]);
    // The token is in the environment of wrangler only, never in an argument.
    expect(ok.calls[0]?.args.join(" ")).not.toContain("setup-token");
    expect(ok.calls[0]?.env?.CLOUDFLARE_API_TOKEN).toBe("setup-token-0123456789-secret");
    // On Windows the command line goes through a shell: the statement is one quoted argument.
    expect(reservedCheckArgs(true).at(-1)).toBe(`"${RESERVED_CHECK_SQL}"`);
    expect(RESERVED_CHECK_SQL).not.toContain('"');
  });

  it("stops the deploy with the text of the migration when a live link has the slug", async () => {
    for (const slug of [".well-known", ".Well-Known"]) {
      const found = await run({ stdout: rows([{ slug }]) });
      expect(found.code).toBe(1);
      expect(found.lines[0]).toBe(
        "✘ [ERROR] CHECK constraint failed: a_link_uses_the_reserved_path_well_known_see_docs_setup_md",
      );
      expect(found.text).toContain(`A link has the slug ${slug}.`);
      expect(found.text).toContain("No migration ran, and the new Worker was not sent.");
      expect(found.text).toContain("Delete that link in the admin");
      expect(found.text).toContain("npm run deploy again");
      expect(found.text).not.toContain("setup-token");
    }
    // Text before the JSON (a banner of wrangler) does not hide the row.
    const banner = await run({ stdout: `wrangler 4.170.0\n${rows([{ slug: ".well-known" }])}` });
    expect(banner.code).toBe(1);
    expect(banner.text).toContain(RESERVED_CHECK_ERROR);
  });

  it("goes on for a database with no links table yet (the first deploy)", async () => {
    const first = await run({ code: 1, stdout: NO_TABLE });
    expect(first.code).toBe(0);
    expect(first.lines).toEqual([]);
    expect(readReservedCheck({ code: 1, stdout: "", stderr: "no such table: links" })).toEqual({
      kind: "ok",
      firstDeploy: true,
    });
    // Another table that is missing is not this case.
    expect(readReservedCheck({ code: 1, stdout: "no such table: linksx" }).kind).toBe("unknown");
  });

  it("stops the deploy when the check did not run, or its answer cannot be read", async () => {
    const cases: [string, Parameters<typeof fakeSpawn>[0]][] = [
      ["no token", { code: 1, stderr: "Authentication error [code: 10000]" }],
      ["no output", { code: 0, stdout: "" }],
      ["not JSON", { code: 0, stdout: "ok" }],
      ["no results", { code: 0, stdout: JSON.stringify([{ success: true }]) }],
      ["not a success", { code: 0, stdout: JSON.stringify([{ results: [], success: false }]) }],
      ["an empty list", { code: 0, stdout: "[]" }],
      ["wrangler is missing", new Error("spawn npx ENOENT")],
    ];
    for (const [label, reply] of cases) {
      const r = await run(reply);
      expect(r.code, label).toBe(1);
      expect(r.text, label).toContain(
        "Could not check for a link with the slug .well-known, so the deploy stopped. Nothing changed.",
      );
      expect(r.text, label).not.toContain(RESERVED_CHECK_ERROR);
    }
    const auth = await run({ code: 1, stderr: "Authentication error [code: 10000]" });
    expect(auth.text).toContain("wrangler said:");
    expect(auth.text).toContain("Authentication error");
  });
});

describe("check-reserved as a step of npm run deploy", () => {
  const script = resolve("scripts/check-reserved.mjs");
  let dir = "";

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  /** Runs the script with a fake `npx` first in PATH: a program that prints `stdout` and exits with `code`. */
  function withFakeNpx(stdout: string, code: number) {
    dir = mkdtempSync(join(tmpdir(), "clck-reserved-"));
    const log = join(dir, "args.txt");
    const out = join(dir, "out.txt");
    writeFileSync(out, stdout);
    const npx = join(dir, "npx");
    writeFileSync(npx, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\ncat "${out}"\nexit ${code}\n`);
    chmodSync(npx, 0o755);
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: `${dir}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
        CLOUDFLARE_API_TOKEN: "setup-token-0123456789-secret",
      },
    });
    return { result, args: readFileSync(log, "utf8").trim().split("\n") };
  }

  it.skipIf(process.platform === "win32")(
    "exits with 0 for no row, and with 1 and the text for a link",
    () => {
      const none = withFakeNpx(rows([]), 0);
      expect(none.result.status).toBe(0);
      expect(none.result.stderr).toBe("");
      expect(none.args).toEqual(["wrangler", ...reservedCheckArgs(false)]);
      rmSync(dir, { recursive: true, force: true });
      const found = withFakeNpx(rows([{ slug: ".well-known" }]), 0);
      expect(found.result.status).toBe(1);
      expect(found.result.stderr).toContain(RESERVED_CHECK_ERROR);
      expect(found.result.stderr).not.toContain("setup-token");
      rmSync(dir, { recursive: true, force: true });
      const failed = withFakeNpx("", 1);
      expect(failed.result.status).toBe(1);
      expect(failed.result.stderr).toContain("the deploy stopped");
    },
  );

  it("runs after the build and before the migrations, so a found link stops both later steps", () => {
    const deploy = (
      JSON.parse(readFileSync("package.json", "utf8")) as { scripts: { deploy: string } }
    ).scripts.deploy;
    const steps = deploy.split(" && ");
    const at = (step: string) => steps.indexOf(step);
    expect(at("node scripts/check-reserved.mjs")).toBeGreaterThan(at("npm run build"));
    expect(at("node scripts/check-reserved.mjs") + 1).toBe(at("npm run db:migrate:remote"));
    expect(at("npm run db:migrate:remote") + 1).toBe(at("node scripts/deploy-worker.mjs"));
    // Every step is joined with `&&`: a step that fails stops the ones after it.
    expect(deploy).not.toMatch(/;|\|\|/);
  });
});
