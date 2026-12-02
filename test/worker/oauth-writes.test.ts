import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf } from "../../shared/day";
import { handleRequest } from "../../src/app";
import { meterRows } from "../../src/db/meter";
import {
  API_ROWS_PER_CALL,
  CALL_LIMITS,
  callBudgetRows,
  callUnits,
  HEAVY_RETRY_SECONDS,
  SETTLE_ROWS,
  WRITE_CALL_ROOM,
} from "../../src/db/oauth-usage";
import type { AppEnv } from "../../src/env";
import { WRITE_ROOM_OWN_ROWS } from "../../src/links/write-room";
import { heavyTool } from "../../src/mcp/http";
import {
  checkAccessToken,
  clearRefusalCache,
  REFUSAL_CACHE_MAX,
  refusalCacheSize,
} from "../../src/oauth/bearer";
import { wrapDb } from "./helpers/clicks";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { seedChannels } from "./helpers/groups";
import {
  awayFromMinuteEnd,
  seedClient,
  seedMember,
  seedOwner,
  seedTokenGrant,
  setSwitch,
  type TokenGrant,
} from "./helpers/oauth";
import { type ReadMeter, readMeter, setRollupDay } from "./helpers/reports";
import { apiToken, fakeRouteFetch, makeWebhook, receiver } from "./helpers/webhooks";

/**
 * The rows that calls of apps and of API tokens write and read, against the D1 limits of the
 * Workers Free plan (Phase 6 review, C2, C3, C4, and C8; docs/plan-phase-6.md, "Review fixes,
 * round 2"). At a daily D1 limit no query runs, so every redirect fails until 00:00 UTC. These
 * tests hold the three scenarios of the review:
 *
 * - 300 `PATCH` calls with the day at 85,000 used rows stop before the day passes the budget;
 * - a burst of 40 heavy calls at the same time reads the rows of a few calls, not of 40;
 * - a refused call reads few rows, and the same token then reads none.
 */

const HOST = "https://links.example.com";
const BUDGET = 90_000;
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
const PAID = { D1_WRITE_BUDGET: "0", MAX_CLICKS_PER_DAY: "0" } as Partial<AppEnv>;

let domainId: number;
let ownerId: number;
let appId: number;
let rest: TokenGrant;
let mcpGrant: TokenGrant;
let token: string;

const today = () => dayOf(Date.now());
const tags = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix}${i}`);

interface Done {
  res: Response;
  text: string;
  meter: ReadMeter;
  /** The rows written before the response; `meter` also has the `waitUntil()` work after it. */
  inRequest: number;
}

/** One request through the router with a metered database, and its `waitUntil()` work. */
async function go(
  req: Request,
  vars: Partial<AppEnv> = {},
  db: D1Database = env.DB,
): Promise<Done> {
  const meter = readMeter(db);
  const ctx = createExecutionContext();
  const res = await handleRequest(req, { ...env, ...vars, DB: meter.db } as AppEnv, ctx);
  const text = await res.text();
  const inRequest = meter.rowsWritten;
  await waitOnExecutionContext(ctx);
  return { res, text, meter, inRequest };
}

const api = (method: string, path: string, body?: unknown, bearer = rest.accessToken) =>
  new Request(`${HOST}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const toolCall = (
  name: string,
  args: Record<string, unknown> = {},
  bearer = mcpGrant.accessToken,
) =>
  new Request(`${HOST}/api/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args, _meta: META },
    }),
  });

/** True for a tool result that is an error. */
const toolError = (text: string) => /"isError":true/.test(text);

async function used(): Promise<{ used: number; api_rows: number; oauth_units: number }> {
  return (
    (await env.DB.prepare(
      `SELECT click_rows + import_rows + cron_rows + api_rows AS used, api_rows, oauth_units
       FROM write_usage WHERE day = ?`,
    )
      .bind(today())
      .first()) ?? { used: 0, api_rows: 0, oauth_units: 0 }
  );
}

/** Sets today's used rows, as if clicks used them. */
async function setUsed(clickRows: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO write_usage (day, click_rows) VALUES (?1, ?2)
     ON CONFLICT (day) DO UPDATE SET click_rows = ?2, api_rows = 0`,
  )
    .bind(today(), clickRows)
    .run();
  clearRefusalCache();
}

/** Gives the minute, the day, and the install their units back, so only the budget can refuse. */
async function freshUnits(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE oauth_usage SET minute_calls = 0, day_units = 0"),
    env.DB.prepare("UPDATE write_usage SET oauth_units = 0"),
  ]);
  clearRefusalCache();
}

const dayUnits = async (resource: "api" | "mcp", userId = ownerId) =>
  (await env.DB.prepare(
    "SELECT day_units FROM oauth_usage WHERE domain_id = ? AND user_id = ? AND resource = ?",
  )
    .bind(domainId, userId, resource)
    .first<number>("day_units")) ?? 0;

/** The statements of the limit batch and of the count after a call, by the start of their SQL. */
const LIMIT_SQL = [
  "UPDATE oauth_usage SET minute_calls",
  "INSERT INTO write_usage (day, oauth_units, api_rows, heavy_open",
  "SELECT g.id, g.domain_id, g.user_id, g.client_id, g.resource",
];
const SETTLE_SQL = [
  "UPDATE oauth_usage SET day_units",
  "INSERT INTO write_usage (day, oauth_units, api_rows) VALUES",
  "UPDATE oauth_grants SET last_used_at",
  "UPDATE oauth_clients SET last_used_at",
];
const starts = (sql: string, list: string[]) => list.some((s) => sql.startsWith(s));

/**
 * The rows that the call's own statements read and wrote: every statement after the limit
 * batch and before the count after the call (the deliveries of `waitUntil()` come later).
 */
function ownRows(meter: ReadMeter): { read: number; written: number } {
  let read = 0;
  let written = 0;
  let open = false;
  for (const l of meter.log) {
    if (starts(l.sql, LIMIT_SQL)) {
      open = true;
      continue;
    }
    if (starts(l.sql, SETTLE_SQL)) break;
    if (!open) continue;
    read += l.rowsRead;
    written += l.rowsWritten;
  }
  return { read, written };
}

const openHeavyRows = () =>
  env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_usage WHERE heavy_at IS NOT NULL").first("n");

beforeEach(async () => {
  await resetDb();
  domainId = await seedDomain({ hostname: "links.example.com", is_primary: 1 });
  ownerId = await seedOwner();
  await setSwitch(0, "oauth", true);
  for (const key of ["mcp", "mcp_create", "mcp_update"]) await setSwitch(domainId, key, true);
  appId = await seedClient({ name: "App", members: 1 });
  rest = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId, resource: "api" });
  mcpGrant = await seedTokenGrant({ domainId, userId: ownerId, clientId: appId, resource: "mcp" });
  token = await apiToken(domainId);
  fakeRouteFetch(receiver());
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A full group: a main link and 20 channel links, each broken and flagged, with 20 tags. */
async function fullGroup(bearer = token): Promise<number> {
  await seedChannels(
    domainId,
    Array.from({ length: 20 }, (_, i) => ({ key: `c${i}`, source: `s${i}`, suffix: `-c${i}` })),
  );
  let id = 0;
  for (const part of [0, 10]) {
    const made = await go(
      api(
        "POST",
        "/links",
        {
          destination: "https://example.org/group",
          external_key: "group:1",
          tags: tags("a"),
          channels: Array.from({ length: 10 }, (_, i) => `c${i + part}`),
        },
        bearer,
      ),
    );
    expect(made.res.status, made.text).toBe(201);
    id = (JSON.parse(made.text) as { links: { id: number }[] }).links[0]?.id as number;
  }
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first("n")).toBe(21);
  await env.DB.prepare(
    "UPDATE links SET health_status = 'broken', safety_status = 'flagged' WHERE domain_id = ?",
  )
    .bind(domainId)
    .run();
  return id;
}

/** The largest change of one link: every value, 20 other tags, and a password. */
const LARGEST_PATCH = {
  destination: "https://example.org/moved",
  title: "A new title",
  note: "A new note",
  status_code: 302,
  query_mode: "drop",
  utm: { source: "s", medium: "m", campaign: "c", term: "t", content: "x" },
  tags: tags("b"),
  password: "a long password for the link",
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  max_clicks: 1_000,
  preview: true,
  path_passthrough: true,
};

describe("the room of the largest write (C2)", () => {
  it("is as many rows as the largest write of one call really writes, or more", async () => {
    for (let i = 0; i < 5; i++) await makeWebhook(domainId, { name: `W${i}` });
    const id = await fullGroup();
    await freshUnits();
    const patch = await go(api("PATCH", `/links/${id}`, LARGEST_PATCH));
    expect(patch.res.status, patch.text).toBe(200);
    const largest = ownRows(patch.meter).written;
    // The constant is the worst case, and this write is close to it: a test that only checks
    // "at most" would pass with a room of 10,000 rows too.
    expect(largest).toBeLessThanOrEqual(WRITE_CALL_ROOM);
    expect(largest).toBeGreaterThan(WRITE_CALL_ROOM - 40);
    expect(WRITE_CALL_ROOM).toBe(21 * 5 + 1 + 3 + 20 * 4 + 5 * 3 + 2);
    // Every other write of one call that does not gate its own rows is smaller.
    await freshUnits();
    const plain = await go(
      api("POST", "/links", { destination: "https://example.org/p", tags: tags("p") }),
    );
    expect(plain.res.status).toBe(201);
    const plainId = (JSON.parse(plain.text) as { links: { id: number }[] }).links[0]?.id;
    const update = await go(toolCall("update_link", { id: plainId, title: "T", tags: tags("q") }));
    expect(toolError(update.text), update.text).toBe(false);
    const create = await go(
      toolCall("create_link", { destination: "https://example.org/m", tags: tags("m") }),
    );
    expect(toolError(create.text), create.text).toBe(false);
    await freshUnits();
    const removed = await go(api("DELETE", `/links/${id}`));
    expect(removed.res.status).toBe(204);
    for (const call of [plain, update, create, removed]) {
      const rows = ownRows(call.meter).written;
      expect(rows).toBeGreaterThan(0);
      expect(rows).toBeLessThan(largest);
    }
  });
});

describe("every written row of an API call is in api_rows (C2)", () => {
  /** Runs a call, and gives the rows that D1 really wrote and the rows that `api_rows` got. */
  async function counted(req: Request, vars: Partial<AppEnv> = {}) {
    await freshUnits();
    const before = await used();
    const done = await go(req, vars);
    const after = await used();
    return { ...done, real: done.meter.rowsWritten, counted: after.api_rows - before.api_rows };
  }

  it("counts the real rows of each write of an app, never fewer", async () => {
    for (let i = 0; i < 3; i++) await makeWebhook(domainId, { name: `W${i}` });
    await seedChannels(domainId, [
      { key: "x", source: "x", suffix: "-x" },
      { key: "fb", source: "facebook", suffix: "-fb" },
      { key: "li", source: "linkedin", suffix: "-li" },
    ]);
    const made = await counted(
      api("POST", "/links", { destination: "https://example.org/a", tags: tags("a") }),
    );
    expect(made.res.status, made.text).toBe(201);
    const id = (JSON.parse(made.text) as { links: { id: number }[] }).links[0]?.id as number;
    const shapes: [string, Request, number][] = [
      [
        "PATCH destination and 20 other tags",
        api("PATCH", `/links/${id}`, { destination: "https://example.org/z", tags: tags("n") }),
        200,
      ],
      [
        "POST with 3 channels and 20 tags (it counts its own rows)",
        api("POST", "/links", {
          destination: "https://example.org/c",
          tags: tags("c"),
          channels: ["x", "fb", "li"],
        }),
        201,
      ],
      [
        "POST /links/bulk of 10 links with 20 tags (it counts its own rows)",
        api("POST", "/links/bulk", {
          links: Array.from({ length: 10 }, (_, i) => ({
            destination: `https://example.org/bulk/${i}`,
            tags: tags("k"),
          })),
        }),
        201,
      ],
      ["MCP update_link", toolCall("update_link", { id, title: "New", tags: tags("u") }), 200],
      [
        "MCP create_link",
        toolCall("create_link", { destination: "https://example.org/m", tags: tags("m") }),
        200,
      ],
      ["DELETE", api("DELETE", `/links/${id}`), 204],
    ];
    const lines: string[] = [`POST 20 tags: real ${made.real}, counted ${made.counted}`];
    expect(made.counted).toBeGreaterThanOrEqual(made.real);
    for (const [label, req, status] of shapes) {
      const r = await counted(req);
      expect(r.res.status, `${label}: ${r.text}`).toBe(status);
      expect(toolError(r.text), `${label}: ${r.text}`).toBe(false);
      lines.push(`${label}: real ${r.real}, counted ${r.counted}`);
      // Never fewer than D1 wrote, in the request and in its work after the response.
      expect(r.counted, lines.join("\n")).toBeGreaterThanOrEqual(r.real);
      // And no room is left behind: at most the upper bounds of the writers that count
      // their own rows (the tags of channel links, and a delivery round).
      expect(r.counted, lines.join("\n")).toBeLessThan(r.real + WRITE_CALL_ROOM);
    }
  });

  it("gives the room back when a write call wrote nothing", async () => {
    const before = await used();
    const bad = await go(api("PATCH", "/links/999999", { title: "No such link" }));
    expect(bad.res.status).toBe(404);
    const after = await used();
    // The 2 rows of the limit batch, and the rows of the count after the call (the first call
    // of an hour also writes `last_used_at` of the grant and of the app).
    expect(after.api_rows - before.api_rows).toBe(bad.meter.rowsWritten);
    expect(bad.meter.rowsWritten).toBeLessThanOrEqual(API_ROWS_PER_CALL + SETTLE_ROWS);
    // A body that is not valid, too.
    const invalid = await go(api("POST", "/links", { destination: "not a url" }));
    expect(invalid.res.status).toBe(400);
    expect((await used()).api_rows - after.api_rows).toBe(invalid.meter.rowsWritten);
  });

  it("counts a write in units: 1 for each 25 rows written, and 1 for each 1,000 rows read", async () => {
    const id = await seedLink(domainId, "one", "https://example.com/one");
    const patch = await go(
      api("PATCH", `/links/${id}`, { destination: "https://example.org/z", tags: tags("n") }),
    );
    expect(patch.res.status, patch.text).toBe(200);
    const own = ownRows(patch.meter);
    // The row of the link, 2 of the history, and 3 for each of 20 new tags.
    expect(own.written).toBeGreaterThanOrEqual(60);
    const units = callUnits(own.read, own.written);
    expect(units).toBe(1 + Math.ceil(own.written / 25));
    expect(await dayUnits("api")).toBe(units);
    expect((await used()).oauth_units).toBe(units);
    // The count is exact for a write that counts nothing by itself: what D1 wrote.
    expect((await used()).api_rows).toBe(patch.meter.rowsWritten);
    // A read of one link is 1 unit, and makes no count after the call in the same hour.
    const read = await go(api("GET", `/links/${id}`));
    expect(read.res.status).toBe(200);
    expect(await dayUnits("api")).toBe(units + 1);
    expect(read.meter.log.some((l) => starts(l.sql, SETTLE_SQL))).toBe(false);
    // The MCP endpoint counts the same way.
    const update = await go(toolCall("update_link", { id, tags: tags("m") }));
    expect(toolError(update.text), update.text).toBe(false);
    const rows = ownRows(update.meter);
    expect(await dayUnits("mcp")).toBe(callUnits(rows.read, rows.written));
    expect(await dayUnits("mcp")).toBeGreaterThan(3);
  });
});

describe("the review's scenario: 300 PATCH calls with the day at 85,000 rows (C2)", () => {
  /** 300 changes of one link, each with a new destination and 20 other tags. */
  async function manyPatches(bearer: string, oauth: boolean, vars: Partial<AppEnv> = {}) {
    const id = await seedLink(domainId, "busy", "https://example.com/busy");
    await setUsed(85_000);
    let real = 0;
    const statuses: Record<string, number> = {};
    for (let i = 0; i < 300; i++) {
      // Only the write budget may stop a call here: the units come back for each call.
      if (oauth) await freshUnits();
      const r = await go(
        api(
          "PATCH",
          `/links/${id}`,
          { destination: `https://example.org/e/${i}`, tags: tags(i % 2 ? "a" : "b") },
          bearer,
        ),
        vars,
      );
      real += r.meter.rowsWritten;
      const code = r.res.status === 200 ? "200" : (JSON.parse(r.text).error.code as string);
      statuses[code] = (statuses[code] ?? 0) + 1;
      if (r.res.status !== 200) {
        expect(r.res.status).toBe(429);
        expect(Number(r.res.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect(r.meter.rowsWritten, "a refused call writes nothing").toBe(0);
      }
    }
    return { real, statuses, used: (await used()).used };
  }

  it("stops an app before the day passes the budget", async () => {
    const r = await manyPatches(rest.accessToken, true);
    // Before the fix: 300 calls passed, and the day reached 110,800 rows.
    expect(r.statuses["200"]).toBeGreaterThan(10);
    expect(r.statuses.budget_reached).toBeGreaterThan(200);
    expect(Object.keys(r.statuses).sort()).toEqual(["200", "budget_reached"]);
    expect(85_000 + r.real).toBeLessThanOrEqual(BUDGET);
    // The count is never below what D1 wrote, and never above the budget.
    expect(r.used).toBeGreaterThanOrEqual(85_000 + r.real);
    expect(r.used).toBeLessThanOrEqual(BUDGET);
  }, 120_000);

  it("stops an API token before the day passes the budget", async () => {
    const r = await manyPatches(token, false);
    expect(r.statuses["200"]).toBeGreaterThan(10);
    expect(r.statuses.budget_reached).toBeGreaterThan(200);
    expect(85_000 + r.real).toBeLessThanOrEqual(BUDGET);
    expect(r.used).toBeGreaterThanOrEqual(85_000 + r.real);
    expect(r.used).toBeLessThanOrEqual(BUDGET);
  }, 120_000);

  it("stops an app at its units long before that, with the limits as they are", async () => {
    const id = await seedLink(domainId, "busy", "https://example.com/busy");
    let ok = 0;
    let real = 0;
    for (let i = 0; i < 300; i++) {
      // The minute limit is not the subject: the calls are spread over the day.
      await env.DB.prepare("UPDATE oauth_usage SET minute_calls = 0").run();
      clearRefusalCache();
      const r = await go(
        api("PATCH", `/links/${id}`, {
          destination: `https://example.org/d/${i}`,
          tags: tags(i % 2 ? "a" : "b"),
        }),
      );
      real += r.meter.rowsWritten;
      if (r.res.status === 200) ok += 1;
      else expect(JSON.parse(r.text).error.code).toBe("call_limit");
    }
    // Before the fix: 300 calls passed with 25,780 rows written, and 600 were counted.
    expect(ok).toBeGreaterThan(10);
    expect(ok).toBeLessThanOrEqual(CALL_LIMITS.free.api.perDay / 4);
    expect(real).toBeLessThan(8_000);
    expect((await used()).api_rows).toBeGreaterThanOrEqual(real);
    // 200 `update_link` calls of the MCP endpoint: the same.
    let mcpOk = 0;
    let mcpReal = 0;
    const before = (await used()).api_rows;
    await env.DB.prepare("UPDATE write_usage SET oauth_units = 0").run();
    for (let i = 0; i < 200; i++) {
      await env.DB.prepare("UPDATE oauth_usage SET minute_calls = 0").run();
      clearRefusalCache();
      const r = await go(toolCall("update_link", { id, tags: tags(i % 2 ? "c" : "d") }));
      mcpReal += r.meter.rowsWritten;
      if (!toolError(r.text)) mcpOk += 1;
    }
    expect(mcpOk).toBeLessThanOrEqual(CALL_LIMITS.free.mcp.perDay / 4);
    expect(mcpOk).toBeGreaterThan(5);
    expect((await used()).api_rows - before).toBeGreaterThanOrEqual(mcpReal);
  }, 120_000);

  it("has no budget with the Workers Paid plan values", async () => {
    const id = await seedLink(domainId, "busy", "https://example.com/busy");
    await setUsed(10_000_000);
    for (const bearer of [rest.accessToken, token]) {
      const r = await go(
        api(
          "PATCH",
          `/links/${id}`,
          { destination: "https://example.org/p", tags: tags("p") },
          bearer,
        ),
        PAID,
      );
      expect(r.res.status, r.text).toBe(200);
    }
    const update = await go(toolCall("update_link", { id, title: "Paid" }), PAID);
    expect(toolError(update.text), update.text).toBe(false);
    // An API token on the Paid plan values is never held, and its rows are counted after the
    // response, so a change back to the Free plan values sees the rows of the day.
    const before = (await used()).api_rows;
    const plain = await go(api("PATCH", `/links/${id}`, { title: "Again" }, token), PAID);
    expect(plain.res.status).toBe(200);
    expect(plain.inRequest).toBe(1);
    expect((await used()).api_rows - before).toBe(plain.meter.rowsWritten);
  });
});

describe("a write with an API token keeps its room (C2)", () => {
  const need = WRITE_CALL_ROOM + WRITE_ROOM_OWN_ROWS;

  it("refuses the write when the room is not free, and writes nothing", async () => {
    const id = await seedLink(domainId, "one", "https://example.com/one");
    await setUsed(BUDGET - need + 1);
    // The check of the token writes its `last_used_at` one time an hour: here, now.
    expect((await go(api("GET", `/links/${id}`, undefined, token))).meter.rowsWritten).toBe(1);
    for (const req of [
      api("POST", "/links", { destination: "https://example.org/a" }, token),
      api("PATCH", `/links/${id}`, { title: "T" }, token),
      api("DELETE", `/links/${id}`, undefined, token),
      api("POST", "/links/bulk", { links: [{ destination: "https://example.org/b" }] }, token),
    ]) {
      const r = await go(req);
      expect(r.res.status, r.text).toBe(429);
      expect(JSON.parse(r.text).error.code).toBe("budget_reached");
      expect(Number(r.res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(r.meter.rowsWritten).toBe(0);
    }
    // A read is not held.
    expect((await go(api("GET", `/links/${id}`, undefined, token))).res.status).toBe(200);
    // With the room free, the write runs, and `api_rows` has what it wrote.
    await setUsed(BUDGET - need);
    const made = await go(
      api("POST", "/links", { destination: "https://example.org/a", tags: tags("t") }, token),
    );
    expect(made.res.status, made.text).toBe(201);
    const after = await used();
    // 1 row more than D1 wrote: the room has a row for `last_used_at` of the token, which
    // was written in this hour already.
    expect(after.api_rows).toBe(made.meter.rowsWritten + 1);
    expect(after.used).toBeLessThanOrEqual(BUDGET);
  });

  it("holds the budget for 40 writes at the same time", async () => {
    await setUsed(BUDGET - 3 * need);
    const meter = readMeter();
    const one = async (i: number) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(
        api("POST", "/links", { destination: `https://example.org/${i}`, tags: tags("t") }, token),
        { ...env, DB: meter.db } as AppEnv,
        ctx,
      );
      await res.text();
      await waitOnExecutionContext(ctx);
      return res.status;
    };
    const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => one(i)));
    const made = statuses.filter((s) => s === 201).length;
    expect(made).toBeGreaterThanOrEqual(1);
    expect(statuses.filter((s) => s !== 201).every((s) => s === 429)).toBe(true);
    expect(BUDGET - 3 * need + meter.rowsWritten).toBeLessThanOrEqual(BUDGET);
    expect((await used()).used).toBeLessThanOrEqual(BUDGET);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first("n")).toBe(made);
  });

  it("holds shorturl of the YOURLS API too", async () => {
    const yourls = (action: string, url = "") =>
      new Request(
        `${HOST}/yourls-api.php?action=${action}&format=json&signature=${token}&url=${encodeURIComponent(url)}`,
      );
    await setUsed(BUDGET - need + 1);
    // The first request of an hour writes `last_used_at` of the token, and no other row.
    const refused = await go(yourls("shorturl", "https://example.org/y1"));
    expect(JSON.parse(refused.text)).toMatchObject({ status: "fail" });
    expect(refused.text).toContain("write budget");
    expect(refused.meter.rowsWritten).toBe(1);
    expect((await used()).api_rows).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM links").first("n")).toBe(0);
    await setUsed(BUDGET - need);
    const made = await go(yourls("shorturl", "https://example.org/y1"));
    expect(JSON.parse(made.text)).toMatchObject({ status: "success" });
    expect((await used()).api_rows).toBe(made.meter.rowsWritten + 1);
    // An action that reads is not held.
    await setUsed(BUDGET);
    expect((await go(yourls("db-stats"))).res.status).toBe(200);
  });

  it("counts the rows after the response when the count fails one time", async () => {
    let failed = 0;
    const flaky = wrapDb(env.DB, {
      beforeRun: (sql) => {
        if (/api_rows = MAX\(0, api_rows \+ \?2\)/.test(sql) && failed === 0) {
          failed += 1;
          throw new Error("D1_ERROR: a failed write");
        }
      },
    });
    const made = await go(
      api("POST", "/links", { destination: "https://example.org/a" }, token),
      {},
      flaky,
    );
    expect(made.res.status, made.text).toBe(201);
    expect(failed).toBe(1);
    expect((await used()).api_rows).toBe(made.meter.rowsWritten);
  });
});

describe("open heavy calls (C3)", () => {
  it("knows a heavy call: a stats call, and a list with a search or a filter", () => {
    expect(heavyTool("get_link_stats", { id: 1 })).toBe(true);
    expect(heavyTool("get_domain_stats", undefined)).toBe(true);
    for (const key of ["q", "tag", "source", "campaign", "state", "health"]) {
      expect(heavyTool("list_links", { [key]: "x" }), key).toBe(true);
    }
    expect(heavyTool("list_links", {})).toBe(false);
    expect(heavyTool("list_links", { limit: 50, cursor: "abc" })).toBe(false);
    expect(heavyTool("list_links", "q")).toBe(false);
    expect(heavyTool("get_link", { id: 1, q: "x" })).toBe(false);
    expect(heavyTool("update_link", { id: 1, tags: ["q"] })).toBe(false);
  });

  it("refuses a heavy call while one is open, with 429 and Retry-After: 5, and lets other calls run", async () => {
    const id = await seedLink(domainId, "one", "https://example.com/one");
    // A heavy call of this user on this domain is open (it started 2 seconds ago).
    const open = (at: number | null) =>
      env.DB.prepare("UPDATE oauth_usage SET heavy_at = ? WHERE resource = 'mcp'").bind(at).run();
    await open(Date.now() - 2_000);
    for (const path of [
      "/links?q=one",
      "/links?tag=news",
      "/links?campaign=c",
      "/links?state=expired",
      `/links/${id}/stats`,
      "/stats",
    ]) {
      const r = await go(api("GET", path));
      expect(r.res.status, path).toBe(429);
      expect(JSON.parse(r.text).error.code, path).toBe("call_limit");
      expect(r.res.headers.get("Retry-After"), path).toBe(String(HEAVY_RETRY_SECONDS));
      expect(r.meter.rowsWritten, path).toBe(0);
    }
    for (const path of ["/links", "/links?limit=5", `/links/${id}`, "/utm-templates"]) {
      expect((await go(api("GET", path))).res.status, path).toBe(200);
    }
    const tool = await go(toolCall("list_links", { q: "one" }));
    expect(tool.res.status).toBe(200);
    expect(toolError(tool.text)).toBe(true);
    expect(tool.text).toContain("call_limit");
    expect(tool.meter.rowsWritten).toBe(0);
    expect(toolError((await go(toolCall("list_links"))).text)).toBe(false);
    expect(toolError((await go(toolCall("get_link", { id }))).text)).toBe(false);
    // An API token has no call limit: it is not held.
    expect((await go(api("GET", "/links?q=one", undefined, token))).res.status).toBe(200);
    // The open call ends: the next heavy call runs, and closes itself.
    await open(null);
    clearRefusalCache();
    const search = await go(api("GET", "/links?q=one"));
    expect(search.res.status).toBe(200);
    expect(await openHeavyRows()).toBe(0);
    expect(
      await env.DB.prepare("SELECT heavy_open FROM write_usage WHERE day = ?")
        .bind(today())
        .first("heavy_open"),
    ).toBe(0);
    const stats = await go(toolCall("get_link_stats", { id }));
    expect(toolError(stats.text), stats.text).toBe(false);
    // A heavy call that failed closes itself too.
    const bad = await go(api("GET", "/links?state=nonsense"));
    expect(bad.res.status).toBe(400);
    expect(await openHeavyRows()).toBe(0);
    expect((await go(api("GET", "/links?q=one"))).res.status).toBe(200);
  });

  /** One busy link: a year of days with 100 breakdown rows a day (the review's data). */
  async function busyLink(): Promise<{ id: number; from: string; to: string }> {
    const id = await seedLink(domainId, "busy", "https://example.org/");
    const day = today();
    await setRollupDay(domainId, day - 1);
    await env.DB.prepare(
      `WITH RECURSIVE d(day) AS (SELECT ?3 UNION ALL SELECT day + 1 FROM d WHERE day < ?4)
       INSERT INTO daily_link_stats (domain_id, link_id, day, clicks, uniques, bots)
       SELECT ?1, ?2, day, 500, 300, 10 FROM d`,
    )
      .bind(domainId, id, day - 366, day - 1)
      .run();
    for (const [dim, n] of [
      ["referrer_host", 21],
      ["country", 60],
      ["device", 4],
      ["browser", 8],
      ["os", 7],
    ] as const) {
      await env.DB.prepare(
        `WITH RECURSIVE d(day) AS (SELECT ?3 UNION ALL SELECT day + 1 FROM d WHERE day < ?4),
           v(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM v WHERE n < ?6)
         INSERT INTO daily_dim_stats (domain_id, link_id, day, dim, value, clicks)
         SELECT ?1, ?2, d.day, ?5, ?5 || v.n, 5 FROM d, v`,
      )
        .bind(domainId, id, day - 366, day - 1, dim, n)
        .run();
    }
    const iso = (d: number) => new Date(d * 86_400_000).toISOString().slice(0, 10);
    return { id, from: iso(day - 365), to: iso(day) };
  }

  /** Runs requests at the same time on one metered database. */
  async function burst(requests: Request[], vars: Partial<AppEnv> = {}) {
    const meter = readMeter();
    const one = async (req: Request) => {
      const ctx = createExecutionContext();
      const res = await handleRequest(req, { ...env, ...vars, DB: meter.db } as AppEnv, ctx);
      const text = await res.text();
      await waitOnExecutionContext(ctx);
      const refused = res.status === 429 || toolError(text);
      return { ok: res.status === 200 && !refused, refused, res };
    };
    const results = await Promise.all(requests.map(one));
    return { results, passed: results.filter((r) => r.ok).length, rowsRead: meter.rowsRead };
  }

  it("the review's burst: 30 REST and 10 MCP year reports at once read the rows of one", async () => {
    await awayFromMinuteEnd();
    const { id, from, to } = await busyLink();
    const report = () => api("GET", `/links/${id}/stats?from=${from}&to=${to}`);
    const single = await go(report());
    expect(single.res.status).toBe(200);
    // One report of a year reads more than 70,000 rows.
    expect(single.meter.rowsRead).toBeGreaterThan(70_000);
    const unitsOfOne = await dayUnits("api");
    expect(unitsOfOne).toBe(Math.ceil(ownRows(single.meter).read / 1_000));
    await freshUnits();
    const r = await burst([
      ...Array.from({ length: 30 }, report),
      ...Array.from({ length: 10 }, () => toolCall("get_link_stats", { id, from, to })),
    ]);
    // Before the fix: all 40 passed and read 2.94 million rows, and the units ended at 2,190
    // of 300 (REST), 730 of 200 (MCP), and 2,920 of 1,000 (the install).
    expect(r.passed).toBeGreaterThanOrEqual(1);
    expect(r.passed).toBeLessThanOrEqual(2);
    expect(r.results.filter((x) => x.refused)).toHaveLength(40 - r.passed);
    expect(r.rowsRead).toBeLessThan(2.1 * single.meter.rowsRead);
    for (const x of r.results.filter((y) => y.res.status === 429)) {
      const wait = Number(x.res.headers.get("Retry-After"));
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(HEAVY_RETRY_SECONDS);
    }
    expect((await dayUnits("api")) + (await dayUnits("mcp"))).toBeLessThanOrEqual(2 * unitsOfOne);
    expect((await used()).oauth_units).toBeLessThanOrEqual(2 * unitsOfOne);
    // Every open call closed.
    expect(await openHeavyRows()).toBe(0);
  }, 120_000);

  it("lets four users of the install run a heavy call at once, and all of them with the Paid plan values", async () => {
    await awayFromMinuteEnd();
    const { id, from, to } = await busyLink();
    const grants: TokenGrant[] = [];
    for (let i = 0; i < 8; i++) {
      const userId = await seedMember(`m${i}@example.com`, { [domainId]: "viewer" });
      grants.push(await seedTokenGrant({ domainId, userId, clientId: appId, resource: "api" }));
    }
    const requests = () =>
      // Five calls for each of eight users.
      Array.from({ length: 40 }, (_, i) =>
        api(
          "GET",
          `/links/${id}/stats?from=${from}&to=${to}`,
          undefined,
          grants[i % 8]?.accessToken,
        ),
      );
    const free = await burst(requests());
    expect(free.passed).toBeGreaterThanOrEqual(1);
    expect(free.passed).toBeLessThanOrEqual(CALL_LIMITS.free.api.installHeavy);
    expect(free.results.filter((x) => x.refused)).toHaveLength(40 - free.passed);
    await freshUnits();
    const paid = await burst(requests(), PAID);
    // No cap for the install: one open heavy call for each of the eight users.
    expect(paid.passed).toBe(8);
  }, 120_000);
});

describe("a refused call is cheap (C4)", () => {
  async function atDayLimit(): Promise<void> {
    await env.DB.prepare("UPDATE oauth_usage SET usage_day = ?, day_units = 99999")
      .bind(today())
      .run();
    clearRefusalCache();
  }

  it("reads few rows, and the same token then reads none of the limit", async () => {
    const id = await seedLink(domainId, "one", "https://example.com/one");
    await atDayLimit();
    // Before the fix: 24 rows (REST) and 27 (MCP) for each refused call.
    const first = await go(api("GET", `/links/${id}`));
    expect(first.res.status).toBe(429);
    expect(first.meter.rowsRead).toBeLessThanOrEqual(13);
    expect(first.meter.rowsWritten).toBe(0);
    const wait = Number(first.res.headers.get("Retry-After"));
    // The isolate remembers the refusal: the next calls read the domain of the host only.
    for (let i = 0; i < 5; i++) {
      const again = await go(api("GET", `/links/${id}`));
      expect(again.res.status).toBe(429);
      expect(JSON.parse(again.text).error.code).toBe("call_limit");
      expect(again.meter.log.map((l) => l.sql)).toEqual([
        "SELECT * FROM domains WHERE hostname = ?",
      ]);
      expect(Number(again.res.headers.get("Retry-After"))).toBeLessThanOrEqual(wait);
      expect(Number(again.res.headers.get("Retry-After"))).toBeGreaterThan(wait - 5);
    }
    const tool = await go(toolCall("get_link", { id }));
    expect(toolError(tool.text)).toBe(true);
    expect(tool.meter.rowsRead).toBeLessThanOrEqual(20);
    const toolAgain = await go(toolCall("get_link", { id }));
    expect(toolError(toolAgain.text)).toBe(true);
    expect(toolAgain.text).toContain("call_limit");
    // Only the read of the host of the endpoint.
    expect(toolAgain.meter.log).toHaveLength(1);
    expect(toolAgain.meter.rowsRead).toBeLessThanOrEqual(5);
    // A request that the limit does not count is not held by it, and reads about 15 rows.
    const list = await go(
      new Request(`${HOST}/api/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mcpGrant.accessToken}`,
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: { _meta: META },
        }),
      }),
    );
    expect(list.res.status).toBe(200);
    expect(list.meter.rowsRead).toBeLessThanOrEqual(15);
    expect(list.meter.rowsWritten).toBe(0);
  });

  it("remembers a refusal only until its limit ends, and never an allowed call", async () => {
    const needs = {
      domainId,
      resource: "api" as const,
      scope: "links:read" as "links:read" | "stats:read",
      writeSwitch: null,
      d1WriteBudget: BUDGET,
    };
    const now = Date.now();
    const minute = now - (now % 60_000);
    await env.DB.prepare(
      "UPDATE oauth_usage SET minute_start = ?, minute_calls = 30 WHERE resource = 'api'",
    )
      .bind(minute)
      .run();
    const meter = meterRows(env.DB);
    const check = (at: number, over: Partial<typeof needs> = {}) =>
      checkAccessToken(meter.db, rest.accessToken, { ...needs, ...over, now: at }, { count: true });
    const first = await check(minute + 10_000);
    expect(first).toMatchObject({ ok: false, refusal: "minute_limit", retryAfter: 50 });
    const read = meter.rowsRead();
    expect(read).toBeGreaterThan(0);
    // 20 seconds later: from memory, with the seconds that are left.
    expect(await check(minute + 30_000)).toMatchObject({ refusal: "minute_limit", retryAfter: 30 });
    expect(meter.rowsRead()).toBe(read);
    // Another scope of the same token is its own entry: it asks D1.
    await check(minute + 30_000, { scope: "stats:read" });
    const second = meter.rowsRead();
    expect(second).toBeGreaterThan(read);
    // When the minute has ended, the call asks D1 again, and runs.
    expect(await check(minute + 60_000)).toMatchObject({ ok: true, counted: true });
    expect(meter.rowsRead()).toBeGreaterThan(second);
    // An allowed call is never remembered: the next one is counted in D1 too.
    const before = meter.rowsRead();
    expect(await check(minute + 60_001)).toMatchObject({ ok: true });
    expect(meter.rowsRead()).toBeGreaterThan(before);
    // A token that is not valid is not remembered.
    clearRefusalCache();
    const unknown = `clck_at_${"A".repeat(rest.accessToken.length - 8)}`;
    await checkAccessToken(meter.db, unknown, { ...needs, now }, { count: true });
    expect(refusalCacheSize()).toBe(0);
  });

  it("remembers at most 1,000 refusals", async () => {
    await atDayLimit();
    const needs = {
      domainId,
      resource: "api" as const,
      scope: "links:read" as const,
      writeSwitch: null,
      d1WriteBudget: BUDGET,
      now: Date.now(),
    };
    const grants: TokenGrant[] = [];
    for (let i = 0; i < REFUSAL_CACHE_MAX + 5; i++) {
      grants.push(await seedTokenGrant({ domainId, userId: ownerId, clientId: appId }));
    }
    for (const g of grants) {
      const call = await checkAccessToken(env.DB, g.accessToken, needs, { count: true });
      expect(call).toMatchObject({ ok: false, refusal: "day_limit" });
    }
    expect(refusalCacheSize()).toBe(REFUSAL_CACHE_MAX);
    // The newest ones are kept, the oldest ones went: they ask D1 again.
    const meter = meterRows(env.DB);
    const last = grants[grants.length - 1] as TokenGrant;
    await checkAccessToken(meter.db, last.accessToken, needs, { count: true });
    expect(meter.rowsRead()).toBe(0);
    await checkAccessToken(meter.db, (grants[0] as TokenGrant).accessToken, needs, { count: true });
    expect(meter.rowsRead()).toBeGreaterThan(0);
    expect(refusalCacheSize()).toBe(REFUSAL_CACHE_MAX);
  }, 120_000);

  it("holds a budget refusal for a minute at most, because its rows can come back", async () => {
    const needs = {
      domainId,
      resource: "api" as const,
      scope: "links:write" as const,
      writeSwitch: null,
      d1WriteBudget: BUDGET,
    };
    const now = Date.now();
    await setUsed(BUDGET - callBudgetRows({ scope: "links:write" }) + 1);
    const meter = meterRows(env.DB);
    const check = (at: number) =>
      checkAccessToken(meter.db, rest.accessToken, { ...needs, now: at }, { count: true });
    expect(await check(now)).toMatchObject({ ok: false, refusal: "budget" });
    const read = meter.rowsRead();
    expect(await check(now + 59_000)).toMatchObject({ ok: false, refusal: "budget" });
    expect(meter.rowsRead()).toBe(read);
    await check(now + 60_001);
    expect(meter.rowsRead()).toBeGreaterThan(read);
  });
});

describe("the count after a call (C8)", () => {
  it("runs one more time after the response when it fails, and logs nothing", async () => {
    const id = await seedLink(domainId, "one", "https://example.com/one");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failures = 0;
    let fail = 1;
    const flaky = wrapDb(env.DB, {
      beforeBatch: (sqls) => {
        if (sqls.some((sql) => starts(sql.replace(/\s+/g, " ").trim(), SETTLE_SQL)) && fail > 0) {
          fail -= 1;
          failures += 1;
          throw new Error("D1_ERROR: a failed batch");
        }
      },
    });
    const patch = { destination: "https://example.org/z", tags: tags("n") };
    const once = await go(api("PATCH", `/links/${id}`, patch), {}, flaky);
    expect(once.res.status, once.text).toBe(200);
    expect(failures).toBe(1);
    // The second try, after the response, counted the units and the rows.
    const own = ownRows(once.meter);
    expect(await dayUnits("api")).toBe(callUnits(own.read, own.written));
    expect((await used()).api_rows).toBe(once.meter.rowsWritten);
    // Two failures: the count is dropped, the answer is made, and the room stays counted.
    fail = 2;
    const before = await used();
    const twice = await go(api("PATCH", `/links/${id}`, { title: "T" }), {}, flaky);
    expect(twice.res.status).toBe(200);
    expect(failures).toBe(3);
    const after = await used();
    expect(after.api_rows - before.api_rows).toBe(API_ROWS_PER_CALL + WRITE_CALL_ROOM);
    expect(after.api_rows - before.api_rows).toBeGreaterThanOrEqual(twice.meter.rowsWritten);
    for (const spy of [log, error, warn]) expect(spy).not.toHaveBeenCalled();
  });
});
