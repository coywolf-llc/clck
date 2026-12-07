import { EventEmitter } from "node:events";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  databaseIdOf,
  defaultRollbackTarget,
  REPLICAS_ON_NOTES,
  runCf,
  typedConfirm,
  varProblem,
  // @ts-expect-error plain JavaScript module without types
} from "../../scripts/cf.mjs";
// @ts-expect-error plain JavaScript module without types
import { configWarnings } from "../../scripts/check-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { deployArgs } from "../../scripts/deploy-worker.mjs";
// @ts-expect-error plain JavaScript module without types
import { parseJsonc } from "../../scripts/jsonc.mjs";
// @ts-expect-error plain JavaScript module without types
import * as cfApi from "../../scripts/lib/cf-api.mjs";
// @ts-expect-error plain JavaScript module without types
import { createIo } from "../../scripts/lib/io.mjs";
// @ts-expect-error plain JavaScript module without types
import * as perms from "../../scripts/lib/permissions.mjs";
import {
  APP_HOLDS_LEVEL,
  LINK_RULES_LEVEL,
  schemaLevel,
  tagLevel,
  versionTag,
  // @ts-expect-error plain JavaScript module without types
} from "../../scripts/lib/schema-level.mjs";
// @ts-expect-error plain JavaScript module without types
import { isScriptNotFound, putSecret, run, secretNames } from "../../scripts/lib/wrangler.mjs";
// @ts-expect-error plain JavaScript module without types
import * as wc from "../../scripts/lib/wrangler-config.mjs";
// @ts-expect-error plain JavaScript module without types
import { setup } from "../../scripts/setup.mjs";
// @ts-expect-error plain JavaScript module without types
import { NO_TOKEN_IN_BUILD, syncRoutes } from "../../scripts/sync-routes.mjs";
import { ADMIN_TOKEN_PERMISSIONS as SHARED_ADMIN } from "../../shared/cloudflare";

const { ADMIN_TOKEN_PERMISSIONS, SETUP_TOKEN_PERMISSIONS } = perms;
const SETUP = "setup-token-0123456789-secret";
const ADMIN = "admin-token-9876543210-secret";
const ACCOUNT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6";
const ZONE = "0123456789abcdef0123456789abcdef";
const TOKEN_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_DETAILS = `GET /user/tokens/${TOKEN_ID}`;
const SECRETS = `GET /accounts/${ACCOUNT}/workers/scripts/clck/secrets`;
const ADMIN_GROUPS = [
  "API Tokens Read",
  "Workers Scripts Read",
  "Zone Read",
  "DNS Read",
  "SSL and Certificates Read",
  "Zone Settings Write",
  "Cache Purge",
  "Cache Settings Write",
  "Zone WAF Write",
];

/** The details of an admin token, as "Token Details" returns them. */
function tokenDetails(groups: string[] = ADMIN_GROUPS, resources?: Record<string, unknown>) {
  return {
    id: TOKEN_ID,
    status: "active",
    policies: [
      {
        id: "p1",
        effect: "allow",
        permission_groups: groups.map((name, i) => ({ id: `g${i}`, name })),
        resources: resources ?? {
          [`com.cloudflare.api.account.${ACCOUNT}`]: "*",
          [`com.cloudflare.api.account.zone.${ZONE}`]: "*",
        },
      },
    ],
  };
}

type Reply =
  | { status?: number; result?: unknown; errors?: unknown[]; resultInfo?: unknown }
  | { raw: Response };
type Route = (call: FetchCall) => Reply;
interface FetchCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  auth: string | null;
}

const ok = (result: unknown): Reply => ({ result, resultInfo: { total_pages: 1 } });
const denied = (): Reply => ({
  status: 403,
  errors: [{ code: 10000, message: "Authentication error" }],
});
const missing = (): Reply => ({ status: 404, errors: [{ code: 10007, message: "Not found" }] });

/** A fake Cloudflare API (and /_health) as an injectable fetch. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: FetchCall[] = [];
  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.pathname === "/_health") return new Response("ok", { status: 200 });
    const path = url.pathname.replace("/client/v4", "");
    const call: FetchCall = {
      method: (init.method ?? "GET").toUpperCase(),
      path,
      query: url.searchParams,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init.headers).get("Authorization"),
    };
    calls.push(call);
    const route = routes[`${call.method} ${path}`];
    const reply = route
      ? route(call)
      : { status: 400, errors: [{ code: 1, message: `No fake ${call.method} ${path}` }] };
    if ("raw" in reply) return reply.raw;
    const status = reply.status ?? 200;
    return Response.json(
      {
        success: status < 400,
        errors: reply.errors ?? [],
        result: reply.result ?? null,
        result_info: reply.resultInfo,
      },
      { status },
    );
  };
  return { fetch, calls };
}

interface SpawnCall {
  command: string;
  args: string[];
  input: string;
  env: Record<string, string>;
  inherit: boolean;
}

/** A fake child_process.spawn. `reply` decides the exit code and stdout of each command. */
function fakeSpawn(reply: (c: SpawnCall) => { code?: number; stdout?: string } = () => ({})) {
  const calls: SpawnCall[] = [];
  const spawn = (
    command: string,
    args: string[],
    opts: { env: Record<string, string>; stdio: unknown },
  ) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const inherit = opts.stdio === "inherit";
    let input = "";
    const finish = () => {
      const call = { command, args, input, env: opts.env, inherit };
      calls.push(call);
      const r = reply(call);
      if (inherit) {
        setImmediate(() => child.emit("close", r.code ?? 0));
        return;
      }
      const stdout = child.stdout as PassThrough;
      stdout.on("end", () => child.emit("close", r.code ?? 0));
      stdout.end(r.stdout ?? "");
      (child.stderr as PassThrough).end("");
    };
    if (inherit) setImmediate(finish);
    else {
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(chunk, _enc, cb) {
          input += chunk;
          cb();
        },
        final(cb) {
          cb();
          setImmediate(finish);
        },
      });
    }
    return child;
  };
  return { spawn, calls };
}

function fakeIo(answers: string[] = [], interactive = false) {
  const out: string[] = [];
  const next = () => (answers.length ? (answers.shift() as string) : null);
  return {
    out,
    io: {
      interactive,
      print: (t = "") => out.push(String(t)),
      warn: (t: string) => out.push(String(t)),
      ask: async () => next(),
      askHidden: async () => next(),
      confirm: async () => next() === "y",
      typed: async (expected: string) => next() === expected,
      close() {},
    },
  };
}

let dir: string;
let configPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clck-scripts-"));
  configPath = join(dir, "wrangler.jsonc");
  copyFileSync("wrangler.jsonc", configPath);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const read = () => readFileSync(configPath, "utf8");
const comments = (text: string) => text.split("\n").filter((l) => l.trim().startsWith("//"));

describe("wrangler.jsonc text edits", () => {
  it("sets known keys and keeps every comment", () => {
    const before = read();
    let t = wc.setTopLevelString(before, "account_id", ACCOUNT);
    t = wc.setDatabaseId(t, "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
    t = wc.setVar(t, "PRIMARY_DOMAIN", "go.example.org");
    t = wc.setVar(t, "NEW_VAR", "x");
    t = wc.addCustomDomainRoute(t, "two.example.net");
    expect(comments(t)).toEqual(comments(before));
    const c = parseJsonc(t);
    expect(c.account_id).toBe(ACCOUNT);
    expect(c.d1_databases[0].database_id).toBe("4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
    expect(c.vars.PRIMARY_DOMAIN).toBe("go.example.org");
    expect(c.vars.NEW_VAR).toBe("x");
    expect(c.vars.UNIQUE_VISITORS).toBe("on");
    expect(c.routes).toEqual([
      { pattern: "links.example.com", custom_domain: true },
      { pattern: "two.example.net", custom_domain: true },
    ]);
    // A second edit changes the value in place.
    const again = wc.setTopLevelString(t, "account_id", "f".repeat(32));
    expect(parseJsonc(again).account_id).toBe("f".repeat(32));
    expect(again.match(/"account_id"/g)).toHaveLength(1);
    // Removing a route leaves the rest.
    expect(parseJsonc(wc.removeRoute(t, "links.example.com")).routes).toEqual([
      { pattern: "two.example.net", custom_domain: true },
    ]);
    // Adding a route that is there changes nothing.
    expect(wc.addCustomDomainRoute(t, "two.example.net")).toBe(t);
  });

  it("does not take a commented-out key or a key inside a string", () => {
    const text = `{
  // "account_id": "old",
  "name": "clck", // "vars": {}
  "vars": { "A": "has \\"quotes\\" and // slashes" }
}`;
    const t = wc.setVar(wc.setTopLevelString(text, "account_id", "new"), "B", "2");
    expect(t).toContain('// "account_id": "old",');
    const c = parseJsonc(t);
    expect(c).toEqual({
      name: "clck",
      vars: { A: 'has "quotes" and // slashes', B: "2" },
      account_id: "new",
    });
  });
});

describe("token permission lists", () => {
  it("match between the Worker and the scripts", () => {
    expect(ADMIN_TOKEN_PERMISSIONS.map((p: { label: string }) => p.label)).toEqual(
      SHARED_ADMIN.map((p) => p.label),
    );
    expect(SETUP_TOKEN_PERMISSIONS.length).toBeGreaterThan(0);
  });

  it("never give the admin token Workers Scripts Edit", () => {
    expect(SHARED_ADMIN.some((p) => /Workers Scripts > Edit/.test(p.label))).toBe(false);
  });
});

describe("check-config", () => {
  it("warns when WORKER_NAME is not the Worker name", () => {
    const c = parseJsonc(read());
    c.vars.PRIMARY_DOMAIN = "go.example.org";
    c.routes = [{ pattern: "go.example.org", custom_domain: true }];
    expect(configWarnings(c)).toEqual([]);
    c.vars.WORKER_NAME = "other";
    expect(configWarnings(c)).toEqual([expect.stringContaining("WORKER_NAME")]);
  });
});

describe("sync-routes", () => {
  it("adds attached custom domains that are missing from routes", async () => {
    const { fetch, calls } = fakeFetch({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () =>
        ok([
          { id: "1", hostname: "links.example.com", service: "clck" },
          { id: "2", hostname: "New.Example.org", service: "clck" },
          { id: "3", hostname: "other.example.org", service: "someone-else" },
        ]),
    });
    const printed: string[] = [];
    const res = await syncRoutes({
      configPath,
      token: SETUP,
      accountId: ACCOUNT,
      fetch,
      print: (t: string) => printed.push(t),
    });
    expect(res.added).toEqual(["new.example.org"]);
    expect(calls[0]?.query.get("service")).toBe("clck");
    expect(parseJsonc(read()).routes).toEqual([
      { pattern: "links.example.com", custom_domain: true },
      { pattern: "new.example.org", custom_domain: true },
    ]);
    expect(printed.join("\n")).toContain("new.example.org");
    expect(printed.join("\n")).not.toContain(SETUP);
  });

  it("warns loudly without a token and continues, and fails (stopping the deploy) when the API fails", async () => {
    const before = read();
    const warned: string[] = [];
    const res = await syncRoutes({ configPath, token: "", print: (t: string) => warned.push(t) });
    expect(res.skipped).toBe(true); // the deploy continues: `wrangler login` still works
    const text = warned.join("\n");
    expect(text).toContain("WARNING");
    expect(text).toContain("DETACHES every custom domain");
    expect(text).toContain("set CLOUDFLARE_API_TOKEN");
    expect(read()).toBe(before);
    const { fetch } = fakeFetch({ [`GET /accounts/${ACCOUNT}/workers/domains`]: () => denied() });
    await expect(
      syncRoutes({ configPath, token: SETUP, accountId: ACCOUNT, fetch, print: () => {} }),
    ).rejects.toThrow();
    expect(read()).toBe(before);
  });
});

describe("sync-routes in a build with build variables", () => {
  it("stops without a token, and says to add a missing domain to CLCK_ROUTES", async () => {
    const before = read();
    await expect(
      syncRoutes({ configPath, token: "", print: () => {}, build: true }),
    ).rejects.toThrow(NO_TOKEN_IN_BUILD);
    expect(read()).toBe(before);
    const { fetch } = fakeFetch({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () =>
        ok([{ id: "2", hostname: "new.example.org", service: "clck" }]),
    });
    const printed: string[] = [];
    const res = await syncRoutes({
      configPath,
      token: SETUP,
      accountId: ACCOUNT,
      fetch,
      print: (t: string) => printed.push(t),
      build: true,
    });
    expect(res.added).toEqual(["new.example.org"]);
    expect(printed.join("\n")).toContain("to the build variable CLCK_ROUTES");
    expect(printed.join("\n")).not.toContain("Commit wrangler.jsonc");
  });
});

describe("npm run cf", () => {
  const base = (extra: Record<string, Route> = {}) =>
    fakeFetch({
      "GET /accounts": () => ok([{ id: ACCOUNT, name: "Owner" }]),
      ...extra,
    });
  const deps = (o: {
    fetch?: unknown;
    spawn?: unknown;
    io: unknown;
    env?: Record<string, string>;
  }) => ({
    env: { PATH: "/usr/bin", CLOUDFLARE_API_TOKEN: SETUP, ...(o.env ?? {}) },
    configPath,
    ...o,
  });

  it("refuses to delete ENCRYPTION_KEY and SESSION_SECRET", async () => {
    const { spawn, calls } = fakeSpawn();
    for (const name of ["ENCRYPTION_KEY", "SESSION_SECRET"]) {
      const { io, out } = fakeIo(["y", name]);
      const code = await runCf(
        ["secrets", "delete", name, "--confirm", name],
        deps({ fetch: base().fetch, spawn, io }),
      );
      expect(code).toBe(1);
      expect(out.join("\n")).toContain("cannot be deleted");
    }
    expect(calls).toEqual([]);
  });

  it("needs the name typed before ENCRYPTION_KEY changes, and shows a random key one time", async () => {
    const { spawn, calls } = fakeSpawn();
    const bytes = () => Buffer.alloc(32, 7);
    const refused = fakeIo([], false);
    expect(
      await runCf(["secrets", "set", "ENCRYPTION_KEY", "--random"], {
        ...deps({ fetch: base().fetch, spawn, io: refused.io }),
        randomBytes: bytes,
      }),
    ).toBe(1);
    expect(refused.out.join("\n")).toContain("--confirm ENCRYPTION_KEY");
    expect(calls).toEqual([]);

    const { io, out } = fakeIo(["ENCRYPTION_KEY"], true);
    const code = await runCf(["secrets", "set", "ENCRYPTION_KEY", "--random"], {
      ...deps({ fetch: base().fetch, spawn, io }),
      randomBytes: bytes,
    });
    expect(code).toBe(0);
    const value = Buffer.alloc(32, 7).toString("base64");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "npx",
      args: ["wrangler", "secret", "put", "ENCRYPTION_KEY"],
      input: value,
    });
    expect(calls[0]?.args.join(" ")).not.toContain(value); // never in the arguments
    expect(calls[0]?.env.CLOUDFLARE_API_TOKEN).toBe(SETUP);
    expect(calls[0]?.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);
    expect(out.filter((l) => l === value)).toHaveLength(1);
    expect(out.join("\n")).toContain("password manager");
    expect(out.join("\n")).not.toContain(SETUP);
  });

  it("never prints a random SESSION_SECRET", async () => {
    const { spawn, calls } = fakeSpawn();
    const { io, out } = fakeIo([], false);
    const code = await runCf(
      ["secrets", "set", "SESSION_SECRET", "--random", "--confirm", "SESSION_SECRET"],
      {
        ...deps({ fetch: base().fetch, spawn, io }),
        randomBytes: () => Buffer.alloc(32, 9),
      },
    );
    expect(code).toBe(0);
    const value = Buffer.alloc(32, 9).toString("base64");
    expect(calls[0]?.input).toBe(value);
    expect(out.join("\n")).not.toContain(value);
  });

  it("stores CF_API_TOKEN only when every permission is on the admin allow-list", async () => {
    const { spawn, calls } = fakeSpawn();
    const routes = (details: () => Reply) =>
      base({
        "GET /user/tokens/verify": () => ok({ id: TOKEN_ID, status: "active" }),
        "GET /zones": () => ok([{ id: ZONE, name: "example.com" }]),
        [TOKEN_DETAILS]: details,
      });
    const set = async (answer: string, details: () => Reply) => {
      const io = fakeIo([answer], false);
      const fetch = routes(details);
      const code = await runCf(
        ["secrets", "set", "CF_API_TOKEN", "--confirm", "CF_API_TOKEN"],
        deps({ fetch: fetch.fetch, spawn, io: io.io }),
      );
      // The check is read-only: it never sends a write, with either token.
      expect(fetch.calls.filter((c) => c.method !== "GET")).toEqual([]);
      return { code, text: io.out.join("\n"), calls: fetch.calls };
    };

    const same = await set(SETUP, () => ok(tokenDetails()));
    expect(same.code).toBe(1);
    expect(same.text).toContain("This is your setup token");

    const broad = await set(ADMIN, () =>
      ok(tokenDetails([...ADMIN_GROUPS, "Workers Scripts Write", "Account Rulesets Write"])),
    );
    expect(broad.code).toBe(1);
    expect(broad.text).toContain("Workers Scripts Write, Account Rulesets Write");
    expect(broad.calls.find((c) => c.path === `/user/tokens/${TOKEN_ID}`)?.auth).toBe(
      `Bearer ${ADMIN}`,
    );

    for (const [details, text] of [
      [(): Reply => ({ raw: new Response("<html>error 1020</html>", { status: 403 }) }), "403"],
      [(): Reply => denied(), "User > API Tokens > Read"],
      [(): Reply => ({ status: 429, errors: [{ code: 971, message: "rate" }] }), "rate"],
      [(): Reply => ok(tokenDetails([...ADMIN_GROUPS, "Brand New Power"])), "Brand New Power"],
      [
        (): Reply => ok(tokenDetails(ADMIN_GROUPS, { "com.cloudflare.api.account.zone.*": "*" })),
        "all zones of all accounts",
      ],
    ] as const) {
      const res = await set(ADMIN, details);
      expect(res.code).toBe(1);
      expect(res.text).toContain("The token was not stored");
      expect(res.text).toContain(text);
      expect(res.text).not.toContain(ADMIN);
    }
    expect(calls).toEqual([]);

    const narrow = await set(ADMIN, () => ok(tokenDetails()));
    expect(narrow.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      args: ["wrangler", "secret", "put", "CF_API_TOKEN"],
      input: ADMIN,
    });
    expect(narrow.text).not.toContain(ADMIN);
  });

  it("refuses secrets that are too short", async () => {
    const { spawn, calls } = fakeSpawn();
    for (const [name, value, min] of [
      ["ENCRYPTION_KEY", "x".repeat(31), 32],
      ["SESSION_SECRET", "x".repeat(31), 32],
      ["SETUP_TOKEN", "x".repeat(15), 16],
    ] as const) {
      const { io, out } = fakeIo([value], false);
      const code = await runCf(
        ["secrets", "set", name, "--confirm", name],
        deps({ fetch: base().fetch, spawn, io }),
      );
      expect(code).toBe(1);
      expect(out.join("\n")).toContain(`at least ${min} characters`);
      expect(out.join("\n")).not.toContain(value);
    }
    expect(calls).toEqual([]);
    const { io } = fakeIo(["x".repeat(16)], false);
    expect(
      await runCf(["secrets", "set", "SETUP_TOKEN"], deps({ fetch: base().fetch, spawn, io })),
    ).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("says that nothing changed when the typed text does not match, and never prints the text", async () => {
    const refused = "The text did not match app.example.com, so this change was not made.";
    for (const answers of [["app.example"], ["App.Example.com"], [""], []]) {
      const { io, out } = fakeIo(answers, true);
      expect(await typedConfirm(io, {}, "app.example.com", "warning")).toBe(false);
      expect(out).toContain(refused);
      for (const answer of answers) {
        if (answer) expect(out.join("\n")).not.toContain(`: ${answer}`);
      }
    }
    const { io, out } = fakeIo(["app.example.com"], true);
    expect(await typedConfirm(io, {}, "app.example.com", "warning")).toBe(true);
    expect(out).not.toContain(refused);
  });

  it("never confirms an empty name", async () => {
    const { io, out } = fakeIo([""], true);
    expect(await typedConfirm(io, {}, "", "warning")).toBe(false);
    expect(await typedConfirm(io, { confirm: "" }, "", "warning")).toBe(false);
    expect(out.join("\n")).toContain("no name to confirm");
    const real = createIo({
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: new PassThrough(),
      errors: new PassThrough(),
    });
    expect(await real.typed("")).toBe(false);
    real.close();
  });

  it("lists secret names from wrangler", async () => {
    const { spawn } = fakeSpawn(() => ({
      stdout: 'warning text\n[\n  { "name": "SESSION_SECRET", "type": "secret_text" }\n]\n',
    }));
    const { io, out } = fakeIo();
    expect(await runCf(["secrets", "list"], deps({ fetch: base().fetch, spawn, io }))).toBe(0);
    expect(out).toEqual(["SESSION_SECRET"]);
  });

  it("checks variable values", () => {
    const c = parseJsonc(read());
    expect(varProblem("UNIQUE_VISITORS", "maybe", c)).toMatch(/on or off/);
    expect(varProblem("UNIQUE_VISITORS", "off", c)).toBeNull();
    expect(varProblem("RAW_CLICK_RETENTION_DAYS", "0", c)).toMatch(/whole number/);
    expect(varProblem("RAW_CLICK_RETENTION_DAYS", "1.5", c)).toMatch(/whole number/);
    expect(varProblem("RAW_CLICK_RETENTION_DAYS", "30", c)).toBeNull();
    expect(varProblem("RAW_CLICK_RETENTION_DAYS", "1", c)).toMatch(/2 to 3650/);
    for (const name of ["D1_WRITE_BUDGET", "MAX_CLICKS_PER_DAY", "STORAGE_GUARD_MB"]) {
      expect(varProblem(name, "0", c)).toBeNull();
      expect(varProblem(name, "50000", c)).toBeNull();
      expect(varProblem(name, "-1", c)).toMatch(/whole number/);
      expect(varProblem(name, "5k", c)).toMatch(/whole number/);
      expect(varProblem(name, "1000000001", c)).toMatch(/whole number/);
    }
    expect(varProblem("SESSION_SECRET", "x", c)).toMatch(/is a secret/);
    expect(varProblem("lower", "x", c)).toMatch(/capital/);
    expect(varProblem("PRIMARY_DOMAIN", "go.example.org", c)).toMatch(/not in routes/);
    expect(varProblem("WORKER_NAME", "other", c)).toMatch(/must match/);
  });

  it("changes a variable in wrangler.jsonc, keeps the other vars, and deploys when asked", async () => {
    const { spawn, calls } = fakeSpawn();
    const { io } = fakeIo();
    expect(
      await runCf(["vars", "set", "UNIQUE_VISITORS", "off", "--deploy"], deps({ spawn, io })),
    ).toBe(0);
    const c = parseJsonc(read());
    expect(c.vars).toMatchObject({
      UNIQUE_VISITORS: "off",
      RAW_CLICK_RETENTION_DAYS: "90",
      PRIMARY_DOMAIN: "links.example.com",
    });
    expect(calls).toEqual([
      expect.objectContaining({ command: "npm", args: ["run", "deploy"], inherit: true }),
    ]);
  });

  it("warns when the write budget does not pay for the click limit (R2, R3)", async () => {
    const { spawn } = fakeSpawn();
    const set = async (name: string, value: string) => {
      const io = fakeIo();
      expect(
        await runCf(["vars", "set", name, value, "--no-deploy"], deps({ spawn, io: io.io })),
      ).toBe(0);
      return io.out.join("\n");
    };
    // 50,000 - 5,000 reserved - 1,125 for password checks pay for 3,988 clicks at 11 rows.
    const low = await set("D1_WRITE_BUDGET", "50000");
    expect(low).toMatch(/WARNING: .*D1_WRITE_BUDGET \(50000\) pays for 3988 clicks a day/);
    expect(low).toContain("records at most 3988 clicks a day");
    // A click limit that the budget pays for: no warning.
    expect(await set("MAX_CLICKS_PER_DAY", "3900")).not.toContain("WARNING");
    // No click limit with a budget: the budget sets one.
    expect(await set("MAX_CLICKS_PER_DAY", "0")).toMatch(/MAX_CLICKS_PER_DAY is 0 \(no limit\)/);
    // A budget at or under the reserve: no click is recorded.
    expect(await set("D1_WRITE_BUDGET", "1000")).toMatch(/WARNING: .*The Worker records no click/);
    // The Paid plan values and the Free plan values: no warning.
    expect(await set("D1_WRITE_BUDGET", "0")).not.toContain("WARNING");
    expect(await set("D1_WRITE_BUDGET", "90000")).toContain("WARNING");
    expect(await set("MAX_CLICKS_PER_DAY", "7500")).not.toContain("WARNING");
  });

  it("needs the name typed to change PRIMARY_DOMAIN", async () => {
    writeFileSync(configPath, wc.addCustomDomainRoute(read(), "go.example.org"));
    const { spawn } = fakeSpawn();
    const no = fakeIo(["nope"], true);
    expect(
      await runCf(
        ["vars", "set", "PRIMARY_DOMAIN", "go.example.org", "--no-deploy"],
        deps({ spawn, io: no.io }),
      ),
    ).toBe(1);
    expect(no.out.join("\n")).toContain("every passkey stops working");
    expect(parseJsonc(read()).vars.PRIMARY_DOMAIN).toBe("links.example.com");
    const yes = fakeIo(["PRIMARY_DOMAIN"], true);
    expect(
      await runCf(
        ["vars", "set", "PRIMARY_DOMAIN", "go.example.org", "--no-deploy"],
        deps({ spawn, io: yes.io }),
      ),
    ).toBe(0);
    expect(parseJsonc(read()).vars.PRIMARY_DOMAIN).toBe("go.example.org");
  });

  it("adds a domain: asks before it deletes DNS records, attaches it, and adds the route", async () => {
    const records = [
      { id: "r1", type: "CNAME", name: "go.example.com", content: "old.example.net" },
    ];
    const { fetch, calls } = base({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () => ok([]),
      "GET /zones": () => ok([{ id: ZONE, name: "example.com" }]),
      [`GET /zones/${ZONE}/dns_records`]: () => ok(records),
      [`DELETE /zones/${ZONE}/dns_records/r1`]: () => ok({ id: "r1" }),
      [`PUT /accounts/${ACCOUNT}/workers/domains`]: (c) => ok({ id: "d1", ...(c.body as object) }),
    });
    const declined = fakeIo(["n"], true);
    expect(
      await runCf(["domains", "add", "go.example.com"], deps({ fetch, io: declined.io })),
    ).toBe(1);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);

    const { io } = fakeIo(["y"], true);
    expect(await runCf(["domains", "add", "Go.Example.com"], deps({ fetch, io }))).toBe(0);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      `/zones/${ZONE}/dns_records/r1`,
    ]);
    // The records were saved before the delete.
    expect(readdirSync(dir).filter((f) => f.startsWith(".clck-dns-backup-"))).toHaveLength(1);
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({
      hostname: "go.example.com",
      service: "clck",
      zone_id: ZONE,
    });
    expect(wc.routePatterns(parseJsonc(read()))).toContain("go.example.com");
  });

  it("removes a domain after the hostname is typed, never the primary domain", async () => {
    writeFileSync(configPath, wc.addCustomDomainRoute(read(), "go.example.com"));
    const { fetch, calls } = base({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () =>
        ok([{ id: "d1", hostname: "go.example.com", service: "clck" }]),
      [`DELETE /accounts/${ACCOUNT}/workers/domains/d1`]: () => ok(null),
    });
    const primary = fakeIo(["links.example.com"], true);
    expect(
      await runCf(["domains", "remove", "links.example.com"], deps({ fetch, io: primary.io })),
    ).toBe(1);
    const wrong = fakeIo(["go.example"], true);
    expect(
      await runCf(["domains", "remove", "go.example.com"], deps({ fetch, io: wrong.io })),
    ).toBe(1);
    expect(wrong.out).toContain(
      "The text did not match go.example.com, so this change was not made.",
    );
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(wc.routePatterns(parseJsonc(read()))).toContain("go.example.com");
    const { io } = fakeIo(["go.example.com"], true);
    expect(await runCf(["domains", "remove", "go.example.com"], deps({ fetch, io }))).toBe(0);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(wc.routePatterns(parseJsonc(read()))).not.toContain("go.example.com");
  });

  it("backs up DNS records before the delete, and restores them when the attach fails", async () => {
    const records = [
      {
        id: "r1",
        type: "CNAME",
        name: "go.example.com",
        content: "old.example.net",
        ttl: 1,
        proxied: true,
        comment: "old site",
        tags: ["team:web"],
        zone_id: ZONE,
        created_on: "2026-01-01T00:00:00Z",
      },
      {
        id: "r2",
        type: "A",
        name: "go.example.com",
        content: "192.0.2.7",
        ttl: 300,
        proxied: false,
      },
    ];
    const { fetch, calls } = base({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () => ok([]),
      "GET /zones": () => ok([{ id: ZONE, name: "example.com" }]),
      [`GET /zones/${ZONE}/dns_records`]: () => ok(records),
      [`DELETE /zones/${ZONE}/dns_records/r1`]: () => ok({ id: "r1" }),
      [`DELETE /zones/${ZONE}/dns_records/r2`]: () => ok({ id: "r2" }),
      [`PUT /accounts/${ACCOUNT}/workers/domains`]: () => ({
        status: 409,
        errors: [{ code: 100117, message: "hostname is in use" }],
      }),
      [`POST /zones/${ZONE}/dns_records`]: (c) => ok({ id: "new", ...(c.body as object) }),
    });
    const { io, out } = fakeIo(["y"], true);
    const code = await runCf(["domains", "add", "go.example.com"], {
      ...deps({ fetch, io }),
      now: () => new Date("2026-12-01T10:00:00.000Z"),
    });
    expect(code).toBe(1);
    const file = join(dir, ".clck-dns-backup-go.example.com-2026-12-01T10-00-00-000Z.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const expected = [
      {
        type: "CNAME",
        name: "go.example.com",
        content: "old.example.net",
        ttl: 1,
        proxied: true,
        comment: "old site",
        tags: ["team:web"],
      },
      { type: "A", name: "go.example.com", content: "192.0.2.7", ttl: 300, proxied: false },
    ];
    expect(saved).toMatchObject({
      hostname: "go.example.com",
      zone: { id: ZONE },
      records: expected,
    });
    const text = out.join("\n");
    expect(text).toContain(file);
    expect(text).toContain("Restored 2 DNS record(s)");
    // The backup is written before the first delete, and the records are made again.
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual(expected);
    expect(wc.routePatterns(parseJsonc(read()))).not.toContain("go.example.com");
    expect(readFileSync(".gitignore", "utf8")).toContain(".clck-dns-backup-*.json");
  });

  it("compares the primary domain without case", async () => {
    writeFileSync(
      configPath,
      read().replace(
        /"PRIMARY_DOMAIN": "links.example.com"/,
        '"PRIMARY_DOMAIN": "Links.Example.COM"',
      ),
    );
    expect(parseJsonc(read()).vars.PRIMARY_DOMAIN).toBe("Links.Example.COM");
    const { fetch, calls } = base({
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () =>
        ok([{ id: "d1", hostname: "links.example.com", service: "clck" }]),
    });
    const { io, out } = fakeIo(["links.example.com"], true);
    expect(await runCf(["domains", "remove", "links.example.com"], deps({ fetch, io }))).toBe(1);
    expect(out.join("\n")).toContain("primary domain cannot be removed");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    // The same domain in another case is not a change of PRIMARY_DOMAIN.
    const same = fakeIo([], false);
    expect(
      await runCf(
        ["vars", "set", "PRIMARY_DOMAIN", "links.example.com", "--no-deploy"],
        deps({ io: same.io }),
      ),
    ).toBe(0);
  });

  const VERSION = "0f1e2d3c-aaaa-bbbb-cccc-0123456789ab";
  const OLDER = "11111111-aaaa-bbbb-cccc-0123456789ab";

  /** A fake wrangler: `versions view` answers with the tag of the version, as wrangler prints it. */
  function versionsSpawn(tags: Record<string, string | null>, deployments: unknown = []) {
    return fakeSpawn((c) => {
      if (c.args[1] === "versions" && c.args[2] === "view") {
        const id = c.args[3] as string;
        if (!(id in tags)) return { code: 1, stdout: "" };
        const tag = tags[id];
        return {
          stdout: JSON.stringify(
            { id, number: 7, annotations: tag === null ? {} : { "workers/tag": tag } },
            null,
            2,
          ),
        };
      }
      if (c.args[1] === "deployments") return { stdout: JSON.stringify(deployments, null, 2) };
      return {};
    });
  }

  it("runs wrangler for versions and rollback, with the token in the env only", async () => {
    const { spawn, calls } = versionsSpawn({ [VERSION]: "clck-schema-0020" });
    const { io } = fakeIo();
    expect(await runCf(["versions", "list"], deps({ fetch: base().fetch, spawn, io }))).toBe(0);
    // A rollback needs "rollback" typed. --yes is not enough.
    const refused = fakeIo([], false);
    expect(
      await runCf(
        ["rollback", VERSION, "--yes"],
        deps({ fetch: base().fetch, spawn, io: refused.io }),
      ),
    ).toBe(1);
    expect(refused.out.join("\n")).toContain("also its secrets and variables");
    expect(refused.out.join("\n")).toContain("ignores every rule of a link that it does not know");
    expect(refused.out.join("\n")).toContain("--confirm rollback");
    const wrong = fakeIo(["yes"], true);
    expect(await runCf(["rollback"], deps({ fetch: base().fetch, spawn, io: wrong.io }))).toBe(1);
    expect(calls.map((c) => c.args)).toEqual([["wrangler", "versions", "list"]]);
    // A version with the mark of the link rules and of apps needs no more than "rollback".
    const marked = fakeIo();
    expect(
      await runCf(
        ["rollback", VERSION, "--confirm", "rollback"],
        deps({ fetch: base().fetch, spawn, io: marked.io }),
      ),
    ).toBe(0);
    expect(marked.out.join("\n")).toContain("clck-schema-0020: it knows the link rules");
    expect(marked.out.join("\n")).not.toContain("turn off link rules");
    expect(marked.out.join("\n")).not.toContain("turn off app holds");
    expect(marked.out.join("\n")).not.toContain("It is from before apps");
    expect(await runCf(["rollback", "x; rm -rf /"], deps({ fetch: base().fetch, spawn, io }))).toBe(
      1,
    );
    expect(calls.map((c) => c.args)).toEqual([
      ["wrangler", "versions", "list"],
      ["wrangler", "versions", "view", VERSION, "--json"],
      ["wrangler", "rollback", VERSION],
    ]);
    for (const c of calls) expect(c.args.join(" ")).not.toContain(SETUP);
  });

  it("refuses a rollback to a version from before the link rules, or without a mark, unless the exact phrase is typed (review F1)", async () => {
    const rolledBack = (calls: SpawnCall[]) => calls.filter((c) => c.args[1] === "rollback");
    for (const tag of ["clck-schema-0010", null, "v1", "clck-schema-17", "clck-schema-0000"]) {
      // "rollback" alone, --yes, an empty text, and another text never confirm.
      for (const extra of [
        [],
        ["--yes"],
        ["--confirm", ""],
        ["--confirm", "turn off"],
        ["--confirm", "Turn Off Link Rules"],
        ["--confirm", "yes"],
      ]) {
        const { spawn, calls } = versionsSpawn({ [VERSION]: tag });
        const { io, out } = fakeIo([], false);
        expect(
          await runCf(
            ["rollback", VERSION, "--confirm", "rollback", ...extra],
            deps({ fetch: base().fetch, spawn, io }),
          ),
          `${tag} ${extra.join(" ")}`,
        ).toBe(1);
        expect(rolledBack(calls)).toEqual([]);
        const text = out.join("\n");
        expect(text).toContain("redirect without the password form");
        expect(text).toContain("expired links and links at their click limit redirect again");
        expect(text).toContain("redirect without the warning page");
        expect(text).toContain("The daily job also runs twice a day");
        expect(text).toContain(tag === "clck-schema-0010" ? "clck-schema-0010" : "no schema mark");
      }
      // Typed on a terminal: the wrong text, an empty line, then the phrase.
      for (const typed of ["rollback", "", "y"]) {
        const { spawn, calls } = versionsSpawn({ [VERSION]: tag });
        const { io } = fakeIo(["rollback", typed], true);
        expect(await runCf(["rollback", VERSION], deps({ fetch: base().fetch, spawn, io }))).toBe(
          1,
        );
        expect(rolledBack(calls)).toEqual([]);
      }
      // Such a version is from before apps too (review Q1): the text of the link rules alone
      // is not enough, typed or passed.
      const half = versionsSpawn({ [VERSION]: tag });
      const halfIo = fakeIo(["rollback", "turn off link rules", "turn off link rules"], true);
      expect(
        await runCf(
          ["rollback", VERSION],
          deps({ fetch: base().fetch, spawn: half.spawn, io: halfIo.io }),
        ),
      ).toBe(1);
      expect(halfIo.out.join("\n")).toContain("ignores the hold on the links that apps made");
      const halfFlags = fakeIo([], false);
      expect(
        await runCf(
          ["rollback", VERSION, "--confirm", "rollback", "--confirm", "turn off link rules"],
          deps({ fetch: base().fetch, spawn: half.spawn, io: halfFlags.io }),
        ),
      ).toBe(1);
      expect(halfFlags.out.join("\n")).toContain("--confirm must be turn off app holds.");
      expect(rolledBack(half.calls)).toEqual([]);
      const typed = versionsSpawn({ [VERSION]: tag });
      const terminal = fakeIo(["rollback", "turn off link rules", "turn off app holds"], true);
      expect(
        await runCf(
          ["rollback", VERSION],
          deps({ fetch: base().fetch, spawn: typed.spawn, io: terminal.io }),
        ),
      ).toBe(0);
      expect(rolledBack(typed.calls).map((c) => c.args)).toEqual([
        ["wrangler", "rollback", VERSION],
      ]);
      // Without a terminal: the three confirms.
      const flags = versionsSpawn({ [VERSION]: tag });
      expect(
        await runCf(
          [
            "rollback",
            VERSION,
            "--confirm",
            "rollback",
            "--confirm",
            "turn off link rules",
            "--confirm",
            "turn off app holds",
            "--yes",
          ],
          deps({ fetch: base().fetch, spawn: flags.spawn, io: fakeIo().io }),
        ),
      ).toBe(0);
      expect(rolledBack(flags.calls)).toHaveLength(1);
    }
  });

  it("refuses a rollback to a version from before apps unless the exact phrase is typed (review Q1)", async () => {
    const rolledBack = (calls: SpawnCall[]) => calls.filter((c) => c.args[1] === "rollback");
    expect(APP_HOLDS_LEVEL).toBe(20);
    for (const tag of ["clck-schema-0011", "clck-schema-0018", "clck-schema-0019"]) {
      // "rollback" alone, --yes, an empty text, the text of the link rules, and another text
      // never confirm.
      for (const extra of [
        [],
        ["--yes"],
        ["--confirm", ""],
        ["--confirm", "turn off"],
        ["--confirm", "Turn Off App Holds"],
        ["--confirm", "turn off link rules"],
        ["--confirm", "yes"],
      ]) {
        const { spawn, calls } = versionsSpawn({ [VERSION]: tag });
        const { io, out } = fakeIo([], false);
        expect(
          await runCf(
            ["rollback", VERSION, "--confirm", "rollback", ...extra],
            deps({ fetch: base().fetch, spawn, io }),
          ),
          `${tag} ${extra.join(" ")}`,
        ).toBe(1);
        expect(rolledBack(calls)).toEqual([]);
        const text = out.join("\n");
        expect(text).toContain(`${tag}: it knows the link rules`);
        expect(text).toContain("It is from before apps, which start at clck-schema-0020");
        // What such a version does, with the sentence of review F2.
        expect(text).toContain("ignores the hold on the links that apps made (app_hold)");
        expect(text).toContain(
          "its daily link health check sends requests to the destinations of those links",
        );
        expect(text).toContain("It also ignores OAuth and /api/mcp");
        expect(text).toContain(
          "a user or a domain with app approvals cannot be removed until the next npm run deploy",
        );
        // It knows the link rules: their list is not shown, and their text is not asked for.
        expect(text).not.toContain("redirect without the password form");
      }
      // Typed on a terminal: a wrong text, an empty line, and the other phrase do not confirm.
      for (const typed of ["rollback", "", "y", "turn off link rules"]) {
        const { spawn, calls } = versionsSpawn({ [VERSION]: tag });
        const { io } = fakeIo(["rollback", typed], true);
        expect(await runCf(["rollback", VERSION], deps({ fetch: base().fetch, spawn, io }))).toBe(
          1,
        );
        expect(rolledBack(calls)).toEqual([]);
      }
      const typed = versionsSpawn({ [VERSION]: tag });
      const terminal = fakeIo(["rollback", "turn off app holds"], true);
      expect(
        await runCf(
          ["rollback", VERSION],
          deps({ fetch: base().fetch, spawn: typed.spawn, io: terminal.io }),
        ),
      ).toBe(0);
      expect(rolledBack(typed.calls).map((c) => c.args)).toEqual([
        ["wrangler", "rollback", VERSION],
      ]);
      const flags = versionsSpawn({ [VERSION]: tag });
      expect(
        await runCf(
          ["rollback", VERSION, "--confirm", "rollback", "--confirm", "turn off app holds"],
          deps({ fetch: base().fetch, spawn: flags.spawn, io: fakeIo().io }),
        ),
      ).toBe(0);
      expect(rolledBack(flags.calls)).toHaveLength(1);
    }
    // A version with apps needs "rollback" only.
    for (const tag of ["clck-schema-0020", "clck-schema-0021", "clck-schema-0022"]) {
      const { spawn, calls } = versionsSpawn({ [VERSION]: tag });
      const { io, out } = fakeIo([], false);
      expect(
        await runCf(
          ["rollback", VERSION, "--confirm", "rollback"],
          deps({ fetch: base().fetch, spawn, io }),
        ),
        tag,
      ).toBe(0);
      expect(rolledBack(calls)).toHaveLength(1);
      expect(out.join("\n")).not.toContain("app holds");
    }
  });

  it("reads the mark of the version that a rollback without an ID goes back to, and passes that ID (review F1)", async () => {
    const deployments = [
      { created_on: "2026-12-01T10:00:00Z", versions: [{ version_id: OLDER, percentage: 100 }] },
      { created_on: "2026-12-02T10:00:00Z", versions: [{ version_id: VERSION, percentage: 100 }] },
      {
        created_on: "2026-11-01T10:00:00Z",
        versions: [{ version_id: "22222222-aaaa", percentage: 100 }],
      },
    ];
    expect(defaultRollbackTarget(deployments)).toBe(OLDER);
    expect(defaultRollbackTarget([deployments[1]])).toBeNull();
    expect(defaultRollbackTarget("no")).toBeNull();
    const { spawn, calls } = versionsSpawn({ [OLDER]: null }, deployments);
    const refused = fakeIo([], false);
    expect(
      await runCf(
        ["rollback", "--confirm", "rollback"],
        deps({ fetch: base().fetch, spawn, io: refused.io }),
      ),
    ).toBe(1);
    expect(refused.out.join("\n")).toContain(`The version before the current one is ${OLDER}.`);
    expect(calls.map((c) => c.args)).toEqual([
      ["wrangler", "deployments", "list", "--json"],
      ["wrangler", "versions", "view", OLDER, "--json"],
    ]);
    const both = ["--confirm", "turn off link rules", "--confirm", "turn off app holds"];
    expect(
      await runCf(
        ["rollback", "--confirm", "rollback", ...both],
        deps({ fetch: base().fetch, spawn, io: fakeIo().io }),
      ),
    ).toBe(0);
    expect(calls.at(-1)?.args).toEqual(["wrangler", "rollback", OLDER]);
    // No earlier deployment, or a version that cannot be read: nothing changes.
    const none = versionsSpawn({}, [deployments[1]]);
    expect(
      await runCf(
        ["rollback", "--confirm", "rollback", ...both],
        deps({ fetch: base().fetch, spawn: none.spawn, io: fakeIo().io }),
      ),
    ).toBe(1);
    const unknown = versionsSpawn({});
    expect(
      await runCf(
        ["rollback", VERSION, "--confirm", "rollback", ...both],
        deps({ fetch: base().fetch, spawn: unknown.spawn, io: fakeIo().io }),
      ),
    ).toBe(1);
    expect(unknown.calls.some((c) => c.args[1] === "rollback")).toBe(false);
  });

  it("marks each deployed version with the schema level of its migrations (review F1)", () => {
    const names = readdirSync("migrations");
    const last = Math.max(...names.map((n) => Number(n.slice(0, 4))));
    expect(schemaLevel("migrations")).toBe(last);
    expect(last).toBeGreaterThanOrEqual(18);
    expect(deployArgs("migrations")).toEqual(["deploy", "--tag", versionTag(last)]);
    expect(deployArgs("migrations", ["--dry-run"])).toEqual([
      "deploy",
      "--tag",
      versionTag(last),
      "--dry-run",
    ]);
    expect(() => deployArgs("migrations", ["--tag", "mine"])).toThrow(/sets the tag/);
    expect(() => deployArgs("migrations", ["--message=x"])).toThrow(/sets the tag/);
    expect(versionTag(17)).toBe("clck-schema-0017");
    expect(tagLevel("clck-schema-0017")).toBe(17);
    expect(tagLevel(versionTag(LINK_RULES_LEVEL))).toBe(11);
    for (const bad of [
      undefined,
      null,
      "",
      "clck-schema-17",
      "clck-schema-00170",
      "x-clck-schema-0017",
      "clck-schema-0000",
      17,
    ]) {
      expect(tagLevel(bad)).toBeNull();
    }
    expect(schemaLevel("x", () => ["readme.md", "0002_b.sql", "0010_c.sql", "0003.sql"])).toBe(10);
    expect(schemaLevel("x", () => [])).toBeNull();
    // The link rules start with the migration of that name.
    expect(names.find((n) => n.startsWith("0011_"))).toBe("0011_link_rules.sql");
    // npm run deploy ends with the step that sets the tag, after the migrations.
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    expect(pkg.scripts.deploy).toMatch(
      /npm run db:migrate:remote && node scripts\/deploy-worker\.mjs$/,
    );
    expect(pkg.scripts.deploy).not.toMatch(/wrangler deploy/);
  });

  it("needs CLOUDFLARE_API_TOKEN", async () => {
    const { io, out } = fakeIo();
    expect(await runCf(["secrets", "list"], { env: {}, configPath, io })).toBe(1);
    expect(out.join("\n")).toContain("CLOUDFLARE_API_TOKEN");
  });
});

describe("npm run cf -- replicas", () => {
  const DB_ID = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const DATABASE = `/accounts/${ACCOUNT}/d1/database/${DB_ID}`;
  const deps = (o: { fetch: unknown; io: unknown }) => ({
    env: { PATH: "/usr/bin", CLOUDFLARE_API_TOKEN: SETUP },
    configPath,
    ...o,
  });
  /** A fake API with the database in one mode. `PATCH` sets the mode that it gets. */
  const api = (start: string | null, patch?: () => Reply) => {
    let mode = start;
    return fakeFetch({
      "GET /accounts": () => ok([{ id: ACCOUNT, name: "Owner" }]),
      [`GET ${DATABASE}`]: () =>
        ok({ uuid: DB_ID, name: "clck", ...(mode ? { read_replication: { mode } } : {}) }),
      [`PATCH ${DATABASE}`]:
        patch ??
        ((c) => {
          mode = (c.body as { read_replication: { mode: string } }).read_replication.mode;
          return ok({ uuid: DB_ID, name: "clck", read_replication: { mode } });
        }),
    });
  };

  beforeEach(() => {
    writeFileSync(configPath, wc.setDatabaseId(read(), DB_ID));
  });

  it("reads the database ID from wrangler.jsonc, never the placeholder", () => {
    expect(databaseIdOf(parseJsonc(read()))).toBe(DB_ID);
    expect(
      databaseIdOf({
        d1_databases: [{ binding: "DB", database_id: "00000000-0000-0000-0000-000000000000" }],
      }),
    ).toBeNull();
    expect(databaseIdOf({ d1_databases: [{ binding: "OTHER", database_id: DB_ID }] })).toBeNull();
    expect(databaseIdOf({ d1_databases: [{ binding: "DB", database_id: "../x" }] })).toBeNull();
    expect(databaseIdOf({})).toBeNull();
  });

  it("status reads the mode with GET only, for no argument too", async () => {
    for (const [mode, text] of [
      ["auto", "Read replicas: on (mode auto)."],
      ["disabled", "Read replicas: off (mode disabled)."],
    ] as const) {
      for (const args of [["replicas", "status"], ["replicas"]]) {
        const { fetch, calls } = api(mode);
        const { io, out } = fakeIo();
        expect(await runCf(args, deps({ fetch, io }))).toBe(0);
        expect(out).toContain(text);
        expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
        expect(calls.find((c) => c.path === DATABASE)?.auth).toBe(`Bearer ${SETUP}`);
        expect(out.join("\n")).not.toContain(SETUP);
      }
    }
    // An answer without a mode is not a status.
    const { fetch } = api(null);
    const { io, out } = fakeIo();
    expect(await runCf(["replicas", "status"], deps({ fetch, io }))).toBe(1);
    expect(out.join("\n")).toContain("unknown (mode not given)");
  });

  it("on says what it does, asks, and sends one PATCH of read_replication only", async () => {
    // Declined: nothing changes.
    const declined = api("disabled");
    const no = fakeIo(["n"], true);
    expect(await runCf(["replicas", "on"], deps({ fetch: declined.fetch, io: no.io }))).toBe(1);
    expect(declined.calls.filter((c) => c.method !== "GET")).toEqual([]);
    const said = no.out.join("\n");
    for (const note of REPLICAS_ON_NOTES) expect(said).toContain(note);
    expect(said).toContain("every replica region");
    expect(said).toContain("up to 24 hours");
    expect(said).toContain("can redirect the old way for a moment");
    expect(said).toContain("Nothing changed.");

    // Without a terminal and without --yes: nothing changes either.
    const quiet = api("disabled");
    const piped = fakeIo([], false);
    expect(await runCf(["replicas", "on"], deps({ fetch: quiet.fetch, io: piped.io }))).toBe(1);
    expect(quiet.calls.filter((c) => c.method !== "GET")).toEqual([]);

    // Yes, typed or with --yes: one PATCH.
    for (const [args, answers] of [
      [["replicas", "on"], ["y"]],
      [["replicas", "on", "--yes"], []],
    ] as const) {
      const { fetch, calls } = api("disabled");
      const { io, out } = fakeIo([...answers], true);
      expect(await runCf([...args], deps({ fetch, io }))).toBe(0);
      const writes = calls.filter((c) => c.method !== "GET");
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        method: "PATCH",
        path: DATABASE,
        body: { read_replication: { mode: "auto" } },
        auth: `Bearer ${SETUP}`,
      });
      expect(out).toContain("Read replicas: on (mode auto).");
      expect(out.join("\n")).not.toContain(SETUP);
    }
  });

  it("off asks too, says that it takes up to 24 hours, and does nothing when the mode is already set", async () => {
    const { fetch, calls } = api("auto");
    const { io, out } = fakeIo([], false);
    expect(await runCf(["replicas", "off", "--yes"], deps({ fetch, io }))).toBe(0);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { read_replication: { mode: "disabled" } },
    ]);
    expect(out.join("\n")).toContain("up to 24 hours");
    expect(out).toContain("Read replicas: off (mode disabled).");

    for (const [mode, sub] of [
      ["auto", "on"],
      ["disabled", "off"],
    ] as const) {
      const same = api(mode);
      const quiet = fakeIo([], false);
      expect(await runCf(["replicas", sub], deps({ fetch: same.fetch, io: quiet.io }))).toBe(0);
      expect(same.calls.filter((c) => c.method !== "GET")).toEqual([]);
      expect(quiet.out).toContain(`Read replicas are already ${sub}. Nothing changed.`);
    }
  });

  it("stops without a database ID, and on a refusal of Cloudflare", async () => {
    copyFileSync("wrangler.jsonc", configPath);
    const placeholder = api("disabled");
    const first = fakeIo([], false);
    expect(
      await runCf(["replicas", "on", "--yes"], deps({ fetch: placeholder.fetch, io: first.io })),
    ).toBe(1);
    expect(first.out.join("\n")).toContain("Run npm run setup first");
    expect(placeholder.calls.filter((c) => c.path.includes("/d1/"))).toEqual([]);

    writeFileSync(configPath, wc.setDatabaseId(read(), DB_ID));
    const refused = api("disabled", () => denied());
    const second = fakeIo([], false);
    expect(
      await runCf(["replicas", "on", "--yes"], deps({ fetch: refused.fetch, io: second.io })),
    ).toBe(1);
    const text = second.out.join("\n");
    expect(text).toContain("Cloudflare refused");
    expect(text).toContain("permissions");
    expect(text).not.toContain(SETUP);
  });

  it("lists the commands in the help", async () => {
    const { io, out } = fakeIo();
    expect(await runCf(["help"], deps({ fetch: api(null).fetch, io }))).toBe(0);
    const help = out.join("\n");
    for (const line of ["replicas status", "replicas on [--yes]", "replicas off [--yes]"]) {
      expect(help).toContain(line);
    }
    expect(await runCf(["replicas", "maybe"], deps({ fetch: api(null).fetch, io }))).toBe(1);
  });
});

describe("cf-api read replication", () => {
  const DB_ID = "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const DATABASE = `/accounts/${ACCOUNT}/d1/database/${DB_ID}`;

  it("reads with GET and writes with one PATCH, and refuses an unknown mode", async () => {
    const { fetch, calls } = fakeFetch({
      [`GET ${DATABASE}`]: () => ok({ read_replication: { mode: "disabled" } }),
      [`PATCH ${DATABASE}`]: (c) => ok(c.body),
    });
    const cf = cfApi.createCf(SETUP, { fetch });
    expect(await cfApi.getD1Replication(cf, ACCOUNT, DB_ID)).toBe("disabled");
    expect(await cfApi.setD1Replication(cf, ACCOUNT, DB_ID, "auto")).toBe("auto");
    expect(await cfApi.setD1Replication(cf, ACCOUNT, DB_ID, "disabled")).toBe("disabled");
    await expect(cfApi.setD1Replication(cf, ACCOUNT, DB_ID, "on")).rejects.toThrow(
      "auto or disabled",
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${DATABASE}`,
      `PATCH ${DATABASE}`,
      `PATCH ${DATABASE}`,
    ]);
    expect(calls[1]?.body).toEqual({ read_replication: { mode: "auto" } });
  });

  it("returns null for an answer without a mode, and throws a permission error as it is", async () => {
    const { fetch } = fakeFetch({
      [`GET ${DATABASE}`]: () => ok({ uuid: DB_ID }),
      [`PATCH ${DATABASE}`]: () => denied(),
    });
    const cf = cfApi.createCf(SETUP, { fetch });
    expect(await cfApi.getD1Replication(cf, ACCOUNT, DB_ID)).toBeNull();
    await expect(cfApi.setD1Replication(cf, ACCOUNT, DB_ID, "auto")).rejects.toMatchObject({
      kind: "permission",
    });
  });
});

describe("npm run setup", () => {
  function setupFetch(
    state: { d1: boolean; conflicts?: boolean; secrets?: () => string[] | null },
    extra: Record<string, Route> = {},
  ) {
    return fakeFetch({
      "GET /user/tokens/verify": () => ok({ id: TOKEN_ID, status: "active" }),
      [TOKEN_DETAILS]: () => ok(tokenDetails()),
      // The Worker's secret names. Null: the Worker does not exist yet (code 10007).
      [SECRETS]: () => {
        const names = state.secrets ? state.secrets() : [];
        return names ? ok(names.map((name) => ({ name, type: "secret_text" }))) : missing();
      },
      "GET /accounts": () => ok([{ id: ACCOUNT, name: "Owner" }]),
      "GET /zones": () => ok([{ id: ZONE, name: "example.com" }]),
      [`GET /accounts/${ACCOUNT}/workers/domains`]: () => ok([]),
      [`GET /zones/${ZONE}/dns_records`]: () =>
        ok(
          state.conflicts
            ? [{ id: "r1", type: "A", name: "go.example.com", content: "192.0.2.1" }]
            : [],
        ),
      [`GET /accounts/${ACCOUNT}/d1/database`]: () =>
        ok(state.d1 ? [{ uuid: "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", name: "clck" }] : []),
      [`POST /accounts/${ACCOUNT}/d1/database`]: () => {
        state.d1 = true;
        return ok({ uuid: "4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", name: "clck" });
      },
      [`GET /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () => missing(),
      [`POST /zones/${ZONE}/rulesets`]: () => ok({ id: "rs" }),
      ...extra,
    });
  }

  it("sets everything up, shows two secrets one time, and never prints a token", async () => {
    let secrets: string[] | null = null; // the Worker does not exist before the first put
    const state = { d1: false, secrets: () => secrets };
    const { fetch, calls } = setupFetch(state);
    const { spawn, calls: runs } = fakeSpawn((c) => {
      if (c.args[1] === "secret" && c.args[2] === "put") {
        secrets = [...(secrets ?? []), c.args[3] as string];
      }
      return {};
    });
    const { io, out } = fakeIo();
    const code = await setup(["--domain", "go.example.com", "--yes"], {
      env: { CLOUDFLARE_API_TOKEN: SETUP, CLCK_ADMIN_TOKEN: ADMIN },
      configPath,
      io,
      fetch,
      spawn,
      sleep: async () => {},
      randomBytes: (() => {
        let n = 0;
        return () => Buffer.alloc(32, ++n);
      })(),
    });
    expect(code).toBe(0);
    const c = parseJsonc(read());
    expect(c.account_id).toBe(ACCOUNT);
    expect(c.d1_databases[0].database_id).toBe("4b8a3f2e-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
    expect(c.vars).toMatchObject({
      PRIMARY_DOMAIN: "go.example.com",
      WORKER_NAME: "clck",
      CF_ACCOUNT_ID: ACCOUNT,
    });
    expect(c.routes).toEqual([{ pattern: "go.example.com", custom_domain: true }]);
    expect(comments(read()).length).toBeGreaterThanOrEqual(
      comments(readFileSync("wrangler.jsonc", "utf8")).length,
    );

    const puts = runs.filter((r) => r.args[2] === "put");
    expect(puts.map((r) => r.args[3])).toEqual([
      "SESSION_SECRET",
      "ENCRYPTION_KEY",
      "SETUP_TOKEN",
      "CF_API_TOKEN",
    ]);
    const value = (name: string) => puts.find((r) => r.args[3] === name)?.input as string;
    const printed = out.join("\n");
    expect(printed).not.toContain(value("SESSION_SECRET"));
    expect(out.filter((l) => l === value("ENCRYPTION_KEY"))).toHaveLength(1);
    expect(out.filter((l) => l === value("SETUP_TOKEN"))).toHaveLength(1);
    expect(value("CF_API_TOKEN")).toBe(ADMIN);
    expect(printed).not.toContain(SETUP);
    expect(printed).not.toContain(ADMIN);
    for (const r of runs) expect(r.args.join(" ")).not.toMatch(/token-/);

    expect(calls.some((x) => x.method === "PUT" && x.path.includes("rulesets"))).toBe(false);
    const rule = calls.find((x) => x.method === "POST" && x.path === `/zones/${ZONE}/rulesets`)
      ?.body as {
      kind: string;
      phase: string;
      rules: { ratelimit: { period: number }; expression: string }[];
    };
    expect(rule).toMatchObject({ kind: "zone", phase: "http_ratelimit" });
    expect(rule.rules[0]?.ratelimit.period).toBe(10);
    expect(rule.rules[0]?.expression).toContain('http.host eq "go.example.com"');
    expect(runs.at(-1)).toMatchObject({ command: "npm", args: ["run", "deploy"], inherit: true });
    expect(printed).toContain("https://go.example.com/admin/setup");
    expect(printed).toContain("npm run cf -- secrets delete SETUP_TOKEN");

    // A second run changes nothing that exists: no new database, no new secrets.
    const before = calls.length;
    const runsBefore = runs.length;
    const again = fakeIo();
    const code2 = await setup(["--domain", "go.example.com", "--yes", "--skip-deploy"], {
      env: { CLOUDFLARE_API_TOKEN: SETUP },
      configPath,
      io: again.io,
      fetch,
      spawn,
      sleep: async () => {},
    });
    expect(code2).toBe(0);
    expect(
      calls.slice(before).some((x) => x.method === "POST" && x.path.endsWith("/d1/database")),
    ).toBe(false);
    expect(runs.slice(runsBefore).filter((r) => r.args[2] === "put")).toEqual([]);
    expect(again.out.join("\n")).toContain("ENCRYPTION_KEY exists");
  });

  it("asks before it deletes DNS records, and stops without a yes", async () => {
    const { fetch, calls } = setupFetch({ d1: true, conflicts: true });
    const { spawn, calls: runs } = fakeSpawn();
    const { io, out } = fakeIo(["n"], true);
    const code = await setup(["--domain", "go.example.com"], {
      env: { CLOUDFLARE_API_TOKEN: SETUP },
      configPath,
      io,
      fetch,
      spawn,
    });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("A go.example.com -> 192.0.2.1");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(runs).toEqual([]);
  });

  it("stops when the zone is not in the account", async () => {
    const { fetch } = setupFetch({ d1: true });
    const { io, out } = fakeIo();
    expect(
      await setup(["--domain", "go.nowhere.test", "--yes"], {
        env: { CLOUDFLARE_API_TOKEN: SETUP },
        configPath,
        io,
        fetch,
      }),
    ).toBe(1);
    expect(out.join("\n")).toContain("No zone in this account holds go.nowhere.test");
  });

  it("never stores the setup token, or a token with an extra permission, as CF_API_TOKEN", async () => {
    for (const [admin, details, message] of [
      [SETUP, () => ok(tokenDetails()), "This is your setup token"],
      [
        ADMIN,
        () => ok(tokenDetails([...ADMIN_GROUPS, "Workers Scripts Write"])),
        "must not have: Workers Scripts Write",
      ],
      [ADMIN, () => denied(), "Could not read the token's own permissions"],
    ] as const) {
      const { fetch, calls } = setupFetch({ d1: true }, { [TOKEN_DETAILS]: details });
      const { spawn, calls: runs } = fakeSpawn();
      const { io, out } = fakeIo();
      const code = await setup(["--domain", "go.example.com", "--yes", "--skip-deploy"], {
        env: { CLOUDFLARE_API_TOKEN: SETUP, CLCK_ADMIN_TOKEN: admin },
        configPath,
        io,
        fetch,
        spawn,
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain(message);
      expect(runs.some((r) => r.args[3] === "CF_API_TOKEN")).toBe(false);
      // No write is ever sent with the admin token.
      expect(calls.filter((c) => c.auth === `Bearer ${ADMIN}` && c.method !== "GET")).toEqual([]);
    }
  });

  const run = (
    argv: string[],
    o: { fetch: unknown; spawn?: unknown; io: unknown; env?: Record<string, string> },
  ) =>
    setup(argv, {
      env: { CLOUDFLARE_API_TOKEN: SETUP, ...(o.env ?? {}) },
      configPath,
      io: o.io,
      fetch: o.fetch,
      spawn: o.spawn ?? fakeSpawn().spawn,
      sleep: async () => {},
      now: () => new Date("2026-12-01T10:00:00.000Z"),
    });

  it("changes PRIMARY_DOMAIN only after the name is typed; --yes is not enough", async () => {
    writeFileSync(configPath, wc.setVar(read(), "PRIMARY_DOMAIN", "old.example.com"));
    const { fetch, calls } = setupFetch({ d1: true });
    const { spawn, calls: runs } = fakeSpawn();
    const args = ["--domain", "go.example.com", "--yes", "--skip-deploy"];

    const yesOnly = fakeIo([], false);
    expect(await run(args, { fetch, spawn, io: yesOnly.io })).toBe(1);
    expect(yesOnly.out.join("\n")).toContain("every passkey stops working");
    expect(yesOnly.out.join("\n")).toContain("--confirm PRIMARY_DOMAIN");
    const wrong = fakeIo(["y"], true);
    expect(
      await run(["--domain", "go.example.com", "--skip-deploy"], { fetch, spawn, io: wrong.io }),
    ).toBe(1);
    expect(parseJsonc(read()).vars.PRIMARY_DOMAIN).toBe("old.example.com");
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
    expect(runs).toEqual([]);

    const flag = fakeIo([], false);
    expect(await run([...args, "--confirm", "PRIMARY_DOMAIN"], { fetch, spawn, io: flag.io })).toBe(
      0,
    );
    expect(parseJsonc(read()).vars.PRIMARY_DOMAIN).toBe("go.example.com");

    // The same domain in another case is not a change.
    writeFileSync(configPath, wc.setVar(read(), "PRIMARY_DOMAIN", "GO.Example.com"));
    expect(await run(args, { fetch, spawn, io: fakeIo([], false).io })).toBe(0);

    // Typed on a terminal.
    writeFileSync(configPath, wc.setVar(read(), "PRIMARY_DOMAIN", "old.example.com"));
    const typed = fakeIo(["PRIMARY_DOMAIN"], true);
    expect(await run(args, { fetch, spawn, io: typed.io })).toBe(0);
  });

  it("sets the limits of the Workers plan only when one is chosen, and prints the commands", async () => {
    const all = ["SESSION_SECRET", "ENCRYPTION_KEY", "SETUP_TOKEN", "CF_API_TOKEN"];
    const { fetch, calls } = setupFetch({ d1: true, secrets: () => all });
    const limits = () => {
      const v = parseJsonc(read()).vars;
      return [v.D1_WRITE_BUDGET, v.MAX_CLICKS_PER_DAY, v.STORAGE_GUARD_MB];
    };
    const base = ["--domain", "go.example.com", "--skip-deploy"];

    // --yes alone keeps the limits of the Free plan, and prints the commands for Paid.
    const yes = fakeIo([], false);
    expect(await run([...base, "--yes"], { fetch, io: yes.io })).toBe(0);
    expect(limits()).toEqual(["90000", "7500", "400"]);
    expect(yes.out).toContain("  npm run cf -- vars set D1_WRITE_BUDGET 0 --no-deploy");
    expect(yes.out).toContain("  npm run cf -- vars set STORAGE_GUARD_MB 8000 --no-deploy");

    // --plan paid turns the daily limits off. The comments of the file stay.
    const paid = fakeIo([], false);
    expect(await run([...base, "--yes", "--plan", "PAID"], { fetch, io: paid.io })).toBe(0);
    expect(limits()).toEqual(["0", "0", "8000"]);
    expect(comments(read()).length).toBeGreaterThanOrEqual(
      comments(readFileSync("wrangler.jsonc", "utf8")).length,
    );
    expect(paid.out).toContain("  npm run cf -- vars set D1_WRITE_BUDGET 90000 --no-deploy");

    // On a terminal, setup asks (after the question about the sign-in rule).
    const free = fakeIo(["n", "free"], true);
    expect(await run(base, { fetch, io: free.io })).toBe(0);
    expect(limits()).toEqual(["90000", "7500", "400"]);

    // An own value stays: with --yes alone, an empty answer, or an answer that is not a plan.
    writeFileSync(configPath, wc.setVar(read(), "D1_WRITE_BUDGET", "50000"));
    for (const answer of [null, "", "gold", "constructor"]) {
      const io = answer === null ? fakeIo([], false) : fakeIo(["n", answer], true);
      expect(await run(answer === null ? [...base, "--yes"] : base, { fetch, io: io.io })).toBe(0);
      expect(limits()).toEqual(["50000", "7500", "400"]);
    }

    // A --plan that is not free or paid stops setup before any call.
    const before = calls.length;
    for (const value of ["gold", "constructor"]) {
      const bad = fakeIo([], false);
      expect(await run([...base, "--yes", "--plan", value], { fetch, io: bad.io })).toBe(1);
      expect(bad.out.join("\n")).toContain("--plan is free or paid");
    }
    expect(calls.length).toBe(before);
    expect(limits()).toEqual(["50000", "7500", "400"]);
  });

  it("rotates ENCRYPTION_KEY, SESSION_SECRET, and CF_API_TOKEN only after each name is typed", async () => {
    const all = ["SESSION_SECRET", "ENCRYPTION_KEY", "SETUP_TOKEN", "CF_API_TOKEN"];
    const { fetch } = setupFetch({ d1: true, secrets: () => all });
    const args = ["--domain", "go.example.com", "--yes", "--skip-deploy", "--rotate"];
    const put = (runs: SpawnCall[]) =>
      runs.filter((r) => r.args[2] === "put").map((r) => r.args[3]);

    // --yes and --rotate alone: only SETUP_TOKEN changes.
    const a = fakeSpawn();
    const aIo = fakeIo([], false);
    expect(
      await run(args, { fetch, spawn: a.spawn, io: aIo.io, env: { CLCK_ADMIN_TOKEN: ADMIN } }),
    ).toBe(0);
    expect(put(a.calls)).toEqual(["SETUP_TOKEN"]);
    const text = aIo.out.join("\n");
    for (const name of ["ENCRYPTION_KEY", "SESSION_SECRET", "CF_API_TOKEN"]) {
      expect(text).toContain(`${name} stays as it is.`);
      expect(text).toContain(`--confirm ${name}`);
    }

    // One name confirmed: only that secret (and SETUP_TOKEN) changes.
    const b = fakeSpawn();
    expect(
      await run([...args, "--confirm", "SESSION_SECRET"], {
        fetch,
        spawn: b.spawn,
        io: fakeIo([], false).io,
        env: { CLCK_ADMIN_TOKEN: ADMIN },
      }),
    ).toBe(0);
    expect(put(b.calls)).toEqual(["SESSION_SECRET", "SETUP_TOKEN"]);

    // Every name confirmed, each with its own --confirm.
    const c = fakeSpawn();
    expect(
      await run(
        [
          ...args,
          "--confirm",
          "ENCRYPTION_KEY",
          "--confirm",
          "SESSION_SECRET",
          "--confirm",
          "CF_API_TOKEN",
        ],
        { fetch, spawn: c.spawn, io: fakeIo([], false).io, env: { CLCK_ADMIN_TOKEN: ADMIN } },
      ),
    ).toBe(0);
    expect(put(c.calls)).toEqual([
      "SESSION_SECRET",
      "ENCRYPTION_KEY",
      "SETUP_TOKEN",
      "CF_API_TOKEN",
    ]);

    // On a terminal, each name is typed. A wrong answer keeps that secret.
    const d = fakeSpawn();
    const dIo = fakeIo(["SESSION_SECRET", "nope", "CF_API_TOKEN", ADMIN], true);
    expect(
      await run(["--domain", "go.example.com", "--skip-deploy", "--rotate"], {
        fetch,
        spawn: d.spawn,
        io: dIo.io,
      }),
    ).toBe(0);
    expect(put(d.calls)).toEqual(["SESSION_SECRET", "SETUP_TOKEN", "CF_API_TOKEN"]);
  });

  it("stops when the secret names cannot be read, and never makes new secrets from an error", async () => {
    for (const reply of [
      (): Reply => ({ raw: new Response("npm error: wrangler not found", { status: 502 }) }),
      (): Reply => denied(),
      (): Reply => ({ status: 404, errors: [{ code: 7003, message: "route not found" }] }),
      (): Reply => ({ status: 500, errors: [{ code: 10013, message: "does not exist" }] }),
    ]) {
      const { fetch } = setupFetch({ d1: true }, { [SECRETS]: reply });
      const { spawn, calls: runs } = fakeSpawn();
      const { io, out } = fakeIo([], false);
      expect(
        await run(["--domain", "go.example.com", "--yes", "--skip-deploy"], { fetch, spawn, io }),
      ).toBe(1);
      expect(runs.filter((r) => r.args[2] === "put")).toEqual([]);
      expect(out.join("\n")).toContain("Setup stopped");
    }
  });

  it("restores the deleted DNS records when setup stops before the domain is attached", async () => {
    const { fetch, calls } = setupFetch(
      { d1: true, conflicts: true },
      {
        [`DELETE /zones/${ZONE}/dns_records/r1`]: () => ok({ id: "r1" }),
        [`POST /zones/${ZONE}/dns_records`]: (c) => ok({ id: "new", ...(c.body as object) }),
      },
    );
    // The deploy (which attaches the domain) fails.
    const { spawn } = fakeSpawn((c) => (c.command === "npm" ? { code: 1 } : {}));
    const { io, out } = fakeIo([], false);
    expect(await run(["--domain", "go.example.com", "--yes"], { fetch, spawn, io })).toBe(1);
    const text = out.join("\n");
    const file = join(dir, ".clck-dns-backup-go.example.com-2026-12-01T10-00-00-000Z.json");
    expect(text).toContain(file);
    expect(JSON.parse(readFileSync(file, "utf8")).records).toEqual([
      { type: "A", name: "go.example.com", content: "192.0.2.1" },
    ]);
    expect(text).toContain("Restored 1 DNS record(s)");
    expect(
      calls
        .filter((c) => c.method === "POST" && c.path.endsWith("/dns_records"))
        .map((c) => c.body),
    ).toEqual([{ type: "A", name: "go.example.com", content: "192.0.2.1" }]);
    const deleteAt = calls.findIndex((c) => c.method === "DELETE");
    const restoreAt = calls.findIndex(
      (c) => c.method === "POST" && c.path.endsWith("/dns_records"),
    );
    expect(deleteAt).toBeGreaterThan(-1);
    expect(restoreAt).toBeGreaterThan(deleteAt);
  });

  it("explains the setup token's permissions when it is missing", async () => {
    const { io, out } = fakeIo();
    expect(await setup([], { env: {}, configPath, io })).toBe(1);
    expect(out.join("\n")).toContain("Account > Workers Scripts > Edit");
  });
});

describe("script libraries", () => {
  const child = (code: number, stdout: string, stderr: string) => () => {
    const c = new EventEmitter() as EventEmitter & Record<string, unknown>;
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = new Writable({ write: (_c, _e, cb) => cb() });
    setImmediate(() => {
      (c.stdout as EventEmitter).emit("data", stdout);
      (c.stderr as EventEmitter).emit("data", stderr);
      c.emit("close", code);
    });
    return c;
  };

  it("reads 'no secrets yet' only from Cloudflare's script-not-found answer for this Worker", async () => {
    const notFound =
      "A request to the Cloudflare API (/accounts/abc/workers/scripts/clck/secrets) failed.\n  workers.api.error.script_not_found [code: 10007]";
    expect(isScriptNotFound(notFound, "clck")).toBe(true);
    expect(await secretNames({ spawn: child(1, "", notFound), worker: "clck" })).toEqual([]);
    for (const text of [
      "npm error could not determine executable to run: wrangler not found",
      "ENOENT: wrangler.jsonc does not exist",
      "Authentication error [code: 10000]",
      "connect ETIMEDOUT",
      // Code 10007 for another script, or without a script, is not this Worker.
      "A request to the Cloudflare API (/accounts/abc/workers/scripts/other/secrets) failed. [code: 10007]",
      "something failed [code: 10007]",
      "[code: 100070]",
    ]) {
      expect(isScriptNotFound(text, "clck"), text).toBe(false);
      await expect(secretNames({ spawn: child(1, "", text), worker: "clck" })).rejects.toThrow(
        "wrangler secret list failed",
      );
    }
    // Without the Worker name, nothing counts as "not found".
    await expect(secretNames({ spawn: child(1, "", notFound) })).rejects.toThrow();
    expect(
      await secretNames({
        spawn: child(0, '[{"name":"A","type":"secret_text"}]', ""),
        worker: "clck",
      }),
    ).toEqual(["A"]);
  });

  // A child that exits before it reads stdin: the write fails with EPIPE, then it closes.
  const earlyExit = (code: number, stderr: string) => () => {
    const c = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = new Writable({
      write: (_c, _e, cb) => cb(epipe()),
      final: (cb) => cb(epipe()),
    });
    setImmediate(() => {
      (c.stderr as EventEmitter).emit("data", stderr);
      c.emit("close", code);
    });
    return c;
  };

  it("gives the exit code and message of a child that closed stdin early, not an EPIPE crash", async () => {
    expect(
      await run("npx", ["wrangler", "whoami"], { spawn: earlyExit(1, "Authentication error") }),
    ).toEqual({ code: 1, stdout: "", stderr: "Authentication error" });
    // No input to lose: the child's own code counts.
    expect((await run("npx", ["wrangler", "whoami"], { spawn: earlyExit(0, "") })).code).toBe(0);
    // A secret value that never reached wrangler is a failure, even with exit code 0.
    await expect(
      putSecret("SESSION_SECRET", "value-0123456789", { spawn: earlyExit(0, "") }),
    ).rejects.toThrow("wrangler secret put SESSION_SECRET failed");
  });

  it("survives a real child that exits before it reads a large input", async () => {
    const big = "x".repeat(4 * 1024 * 1024);
    const exits = (code: number) =>
      run(process.execPath, ["-e", `process.exit(${code})`], { input: big });
    expect((await exits(3)).code).toBe(3);
    expect((await exits(0)).code).toBe(1);
  });

  it("refuses hidden input on a terminal when the echo cannot be turned off", async () => {
    const tty = () => Object.assign(new PassThrough(), { isTTY: true });
    const written: string[] = [];
    const output = Object.assign(new PassThrough(), { isTTY: true });
    output.on("data", (d) => written.push(String(d)));
    // A readline without the private hook, as a later Node version could have.
    const createInterface = () => {
      const rl = new EventEmitter() as EventEmitter & { close(): void };
      rl.close = () => rl.emit("close");
      return rl;
    };
    const io = createIo({ input: tty(), output, errors: new PassThrough(), createInterface });
    await expect(io.askHidden("Value:")).rejects.toThrow(/stdin/);
    expect(written.join("")).toBe(""); // nothing was asked, nothing was echoed
    // A hook that is not a function fails closed too.
    const odd = createIo({
      input: tty(),
      output,
      errors: new PassThrough(),
      createInterface: () => Object.assign(createInterface(), { _writeToOutput: "x" }),
    });
    await expect(odd.askHidden("Value:")).rejects.toThrow(/stdin/);
    io.close();
    odd.close();

    // Piped stdin (no terminal) is read: nothing is echoed there.
    const input = Object.assign(new PassThrough(), { isTTY: false });
    const out: string[] = [];
    const pipeOut = new PassThrough();
    pipeOut.on("data", (d) => out.push(String(d)));
    const piped = createIo({ input, output: pipeOut, errors: new PassThrough() });
    input.end("secret-value-from-a-pipe\n");
    expect(await piped.askHidden("Value:")).toBe("secret-value-from-a-pipe");
    expect(out.join("")).not.toContain("secret-value-from-a-pipe");
    piped.close();
  });

  it("does not echo a hidden answer on a real terminal interface", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const out: string[] = [];
    output.on("data", (d) => out.push(String(d)));
    const io = createIo({ input, output, errors: new PassThrough() });
    const answer = io.askHidden("Value:");
    input.write("top-secret-typed\n");
    expect(await answer).toBe("top-secret-typed");
    expect(out.join("")).not.toContain("top-secret-typed");
    io.close();
  });

  it("classifies only a JSON envelope with a known code as a permission error", async () => {
    const kind = async (res: () => Response) => {
      const cf = cfApi.createCf("t", { fetch: async () => res() });
      return cf.get("/zones").then(
        () => "ok",
        (e: { kind: string }) => e.kind,
      );
    };
    const env = (status: number, code: number) =>
      Response.json({ success: false, errors: [{ code, message: "m" }] }, { status });
    expect(await kind(() => env(403, 10000))).toBe("permission");
    expect(await kind(() => env(403, 9109))).toBe("permission");
    expect(await kind(() => env(404, 10007))).toBe("not_found");
    expect(await kind(() => env(401, 1000))).toBe("invalid_token");
    expect(await kind(() => new Response("<html>error 1020</html>", { status: 403 }))).toBe(
      "unknown",
    );
    expect(await kind(() => new Response("{}", { status: 401 }))).toBe("unknown");
    expect(await kind(() => new Response("not found", { status: 404 }))).toBe("unknown");
    expect(await kind(() => env(429, 971))).toBe("unknown");
    expect(await kind(() => env(500, 10013))).toBe("unknown");
    expect(await kind(() => new Response("{}", { status: 200 }))).toBe("unknown");
  });

  it("adds the sign-in rule without a PUT when an entry point appears, and keeps it off on update", async () => {
    let rules: Record<string, unknown>[] | null = null;
    let reads = 0;
    const { fetch, calls } = fakeFetch({
      [`GET /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () => {
        reads++;
        if (reads === 1) {
          rules = [{ id: "theirs", description: "Their limit", expression: "x", action: "block" }];
          return missing();
        }
        return ok({ id: "rs", rules });
      },
      [`POST /zones/${ZONE}/rulesets`]: () => ({
        status: 400,
        errors: [{ code: 20217, message: "a ruleset for this phase already exists" }],
      }),
      [`POST /zones/${ZONE}/rulesets/rs/rules`]: (c) => {
        rules = [...(rules ?? []), { id: "ours", ...(c.body as object), enabled: false }];
        return ok({ id: "rs" });
      },
      [`PATCH /zones/${ZONE}/rulesets/rs/rules/ours`]: () => ok({}),
    });
    const cf = cfApi.createCf(SETUP, { fetch });
    expect(await cfApi.upsertSignInRule(cf, ZONE, "go.example.com")).toBe("added");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect((rules as unknown as { description: string }[]).map((r) => r.description)).toEqual([
      "Their limit",
      "CLCK: sign-in rate limit",
    ]);
    // The owner turned the rule off (the fake stores it as off). An update keeps it off.
    expect(await cfApi.upsertSignInRule(cf, ZONE, "go.example.com")).toBe("updated");
    expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({ enabled: false });
  });
});
