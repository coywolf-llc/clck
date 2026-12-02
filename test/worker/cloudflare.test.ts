import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "../../src/auth/sessions";
import { deleteDomainStatements } from "../../src/db/domains";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import {
  denied,
  type FakeReply,
  type FakeRoute,
  fakeCloudflare,
  notFound,
  ok,
  raw,
} from "./helpers/fake-cloudflare";
import { api, type Owner, setupOwner } from "./helpers/request";

const TOKEN = "cf-test-admin-token-do-not-leak-0123456789";
const ACCOUNT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6";
const ZONE = "0123456789abcdef0123456789abcdef";
const OTHER_ZONE = "fedcba9876543210fedcba9876543210";
const RULESET = "11111111111111111111111111111111";
const THEIR_RULE = "22222222222222222222222222222222";
const OUR_RULE = "33333333333333333333333333333333";
const TOKEN_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_DETAILS = `GET /user/tokens/${TOKEN_ID}`;
/** The permission group names that the Cloudflare API returns for a correct admin token. */
const ADMIN_GROUPS = [
  "Workers Scripts Read",
  "Zone Read",
  "DNS Read",
  "SSL and Certificates Read",
  "Zone Settings Write",
  "Cache Purge",
  "Cache Settings Write",
  "Zone WAF Write",
];

/** The details of the token itself, as "Token Details" returns them. */
function tokenDetails(
  o: {
    groups?: string[];
    resources?: Record<string, unknown>;
    over?: Record<string, unknown>;
  } = {},
) {
  return {
    id: TOKEN_ID,
    name: "CLCK admin",
    status: "active",
    policies: [
      {
        id: "p1",
        effect: "allow",
        permission_groups: (o.groups ?? ADMIN_GROUPS).map((name, i) => ({ id: `g${i}`, name })),
        resources: o.resources ?? {
          [`com.cloudflare.api.account.${ACCOUNT}`]: "*",
          [`com.cloudflare.api.account.zone.${ZONE}`]: "*",
        },
      },
      {
        id: "p2",
        effect: "allow",
        permission_groups: [{ id: "u", name: "API Tokens Read" }],
        resources: { "com.cloudflare.api.user.0123456789abcdef0123456789abcdef": "*" },
      },
    ],
    ...o.over,
  };
}
const CF_ENV: Partial<AppEnv> = { CF_API_TOKEN: TOKEN };

let owner: Owner;

/** The routes of a correct (narrow) admin token, with one zone that holds the primary domain. */
function baseRoutes(extra: Record<string, FakeRoute> = {}): Record<string, FakeRoute> {
  return {
    "GET /user/tokens/verify": () => ok({ id: TOKEN_ID, status: "active" }),
    [TOKEN_DETAILS]: () => ok(tokenDetails()),
    "GET /accounts": () => ok([{ id: ACCOUNT, name: "Owner account" }], { total_pages: 1 }),
    "GET /zones": () =>
      ok(
        [
          { id: ZONE, name: "example.com", status: "active", plan: { legacy_id: "free" } },
          { id: OTHER_ZONE, name: "other.org", status: "active", plan: { legacy_id: "pro" } },
        ],
        { total_pages: 1 },
      ),
    ...extra,
  };
}

function cf(path: string, o: Parameters<typeof api>[1] = {}) {
  return api(path, { cookie: owner.cookie, env: CF_ENV, ...o });
}

async function events(): Promise<{ type: string; target: string | null }[]> {
  const rows = await env.DB.prepare(
    "SELECT type, target FROM auth_events WHERE type LIKE 'cf_%' OR type = 'domain_removed' ORDER BY id",
  ).all<{ type: string; target: string | null }>();
  return rows.results;
}

describe("Cloudflare management in the admin", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is off without CF_API_TOKEN and makes no Cloudflare call", async () => {
    const { calls } = fakeCloudflare({});
    const status = await api("/cloudflare/status", { cookie: owner.cookie });
    expect(await status.json()).toEqual({ configured: false });
    const me = (await (await api("/me", { cookie: owner.cookie })).json()) as {
      cloudflare: unknown;
    };
    expect(me.cloudflare).toEqual({ configured: false });
    const zones = await api("/cloudflare/zones", { cookie: owner.cookie });
    expect(zones.status).toBe(409);
    expect(calls).toEqual([]);
  });

  it("is for the owner only", async () => {
    fakeCloudflare(baseRoutes());
    const row = await env.DB.prepare(
      "INSERT INTO users (email, webauthn_user_id, role, created_at) VALUES ('ed@example.com', 'e-h', 'editor', ?) RETURNING id",
    )
      .bind(Date.now())
      .first<{ id: number }>();
    const { setCookie } = await createSession(env as AppEnv, (row as { id: number }).id, null);
    const cookie = setCookie.split(";")[0] as string;
    expect((await api("/cloudflare/status", { cookie, env: CF_ENV })).status).toBe(403);
    expect((await api("/cloudflare/status", { env: CF_ENV })).status).toBe(401);
  });

  it("shows the status, the missing permissions, and never the token", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/versions`]: () => ok({ items: [] }),
        [`GET /zones/${ZONE}/dns_records`]: () => denied(),
        [`GET /zones/${ZONE}/ssl/certificate_packs`]: () => ok([]),
        [`GET /zones/${ZONE}/settings`]: () => ok([]),
        [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: () =>
          notFound(),
        [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
          denied(),
      }),
    );
    const res = await cf("/cloudflare/status");
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      configured: true,
      valid: true,
      tokenKind: "user",
      account: { id: ACCOUNT, name: "Owner account" },
      worker: "clck",
      primaryZone: { id: ZONE, name: "example.com" },
      workerError: null,
      writesEnabled: true,
      tokenCheck: { ok: true, checked: true, extra: [], problems: [] },
    });
    // The status page only reads. It never sends a write to Cloudflare.
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    const byId = Object.fromEntries(
      (body.features as { id: string; ok: boolean | null; message: string | null }[]).map((f) => [
        f.id,
        f,
      ]),
    );
    expect(byId.zone_read?.ok).toBe(true);
    expect(byId.dns_read).toMatchObject({ ok: false, message: "Missing: Zone > DNS > Read" });
    expect(byId.cache_rules?.ok).toBe(true); // no rules yet (404) still means access
    expect(byId.waf).toMatchObject({ ok: false });
    expect(byId.cache_purge?.ok).toBeNull();
    // Every call carries the token in the Authorization header, and has a timeout.
    for (const call of calls) {
      expect(call.auth).toBe(`Bearer ${TOKEN}`);
      expect(call.hasSignal).toBe(true);
    }
  });

  it("accepts an account token without CF_ACCOUNT_ID when it sees one account", async () => {
    fakeCloudflare(
      baseRoutes({
        "GET /user/tokens/verify": () => ({
          status: 401,
          errors: [{ code: 1000, message: "Invalid API Token" }],
        }),
        [`GET /accounts/${ACCOUNT}/tokens/verify`]: () => ok({ id: TOKEN_ID, status: "active" }),
        [`GET /accounts/${ACCOUNT}/tokens/${TOKEN_ID}`]: () =>
          ok(
            tokenDetails({
              groups: [...ADMIN_GROUPS, "Account API Tokens Read"],
              resources: {
                [`com.cloudflare.api.account.${ACCOUNT}`]: {
                  "com.cloudflare.api.account.zone.*": "*",
                },
              },
              over: {},
            }),
          ),
      }),
    );
    const body = (await (await cf("/cloudflare/status")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      valid: true,
      tokenKind: "account",
      account: { id: ACCOUNT },
      writesEnabled: true,
    });
  });

  it("says when Cloudflare does not accept the token", async () => {
    fakeCloudflare(
      baseRoutes({
        "GET /user/tokens/verify": () => ({
          status: 401,
          errors: [{ code: 1000, message: "Invalid API Token" }],
        }),
        [`GET /accounts/${ACCOUNT}/tokens/verify`]: () => ({
          status: 401,
          errors: [{ code: 1000, message: "Invalid API Token" }],
        }),
      }),
    );
    const body = (await (await cf("/cloudflare/status")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ configured: true, valid: false });
  });

  it("turns changes off, and lists the extra permissions, when the token has more than the allow-list", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [TOKEN_DETAILS]: () =>
          ok(tokenDetails({ groups: [...ADMIN_GROUPS, "Workers Scripts Write", "DNS Write"] })),
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/versions`]: () => ok({ items: [] }),
      }),
    );
    const status = (await (await cf("/cloudflare/status")).json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      writesEnabled: false,
      tokenCheck: { ok: false, extra: ["Workers Scripts Write", "DNS Write"] },
    });

    const before = calls.length;
    const res = await cf("/cloudflare/rate-limit", { body: {} });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("cf_writes_off");
    expect(body.error.message).toContain("Workers Scripts Write, DNS Write");
    expect(calls.slice(before).some((c) => c.path.includes("rulesets"))).toBe(false);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
    expect(await events()).toEqual([]);
  });

  it("keeps changes off for every token check that is not a clear yes", async () => {
    const otherAccount = "b".repeat(32);
    const cases: [string, Record<string, FakeRoute>, string][] = [
      [
        "a 403 block page that is not JSON",
        { [TOKEN_DETAILS]: () => raw("<html>error 1020</html>", 403) },
        "status 403",
      ],
      ["a 401 without an error code", { [TOKEN_DETAILS]: () => raw("{}", 401) }, "status 401"],
      [
        "a rate limit (429)",
        {
          [TOKEN_DETAILS]: () => ({
            status: 429,
            errors: [{ code: 971, message: "rate limited" }],
          }),
        },
        "rate limited",
      ],
      [
        "a server error",
        { [TOKEN_DETAILS]: () => ({ status: 500, errors: [{ code: 10013 }] }) },
        "status 500",
      ],
      ["a timeout", { [TOKEN_DETAILS]: () => "timeout" }, "did not answer in time"],
      [
        "no permission to read the token itself",
        { [TOKEN_DETAILS]: () => denied() },
        "User > API Tokens > Read",
      ],
      [
        "a verify call that fails",
        { "GET /user/tokens/verify": () => raw("<html>bad gateway</html>", 502) },
        "Could not check the token",
      ],
      [
        "an unknown permission name",
        {
          [TOKEN_DETAILS]: () => ok(tokenDetails({ groups: [...ADMIN_GROUPS, "Brand New Power"] })),
        },
        "Brand New Power",
      ],
      [
        "a permission group without a name",
        {
          [TOKEN_DETAILS]: () => {
            const d = tokenDetails();
            const groups: unknown[] = d.policies[0]?.permission_groups ?? [];
            groups.push({ id: "c8fed203ed3043cba015a93ad1616f1f" });
            return ok(d);
          },
        },
        "unknown permission",
      ],
      [
        "an expired token",
        {
          [TOKEN_DETAILS]: () => ok(tokenDetails({ over: { expires_on: "2020-01-01T00:00:00Z" } })),
        },
        "expired",
      ],
      [
        "a token that is not active",
        { [TOKEN_DETAILS]: () => ok(tokenDetails({ over: { status: "disabled" } })) },
        "not active",
      ],
      [
        "a resource in another account",
        {
          [TOKEN_DETAILS]: () =>
            ok(
              tokenDetails({ resources: { [`com.cloudflare.api.account.${otherAccount}`]: "*" } }),
            ),
        },
        "another account",
      ],
      [
        "all zones of all accounts",
        {
          [TOKEN_DETAILS]: () =>
            ok(tokenDetails({ resources: { "com.cloudflare.api.account.zone.*": "*" } })),
        },
        "all zones of all accounts",
      ],
      [
        "a zone that is not in this account",
        {
          [TOKEN_DETAILS]: () =>
            ok(
              tokenDetails({
                resources: { [`com.cloudflare.api.account.zone.${"c".repeat(32)}`]: "*" },
              }),
            ),
        },
        "a zone outside this account",
      ],
      [
        "no policies in the answer",
        { [TOKEN_DETAILS]: () => ok({ id: TOKEN_ID, status: "active" }) },
        "policies",
      ],
      [
        "a deny policy",
        {
          [TOKEN_DETAILS]: () => {
            const d = tokenDetails();
            (d.policies[0] as { effect: string }).effect = "deny";
            return ok(d);
          },
        },
        "does not understand",
      ],
      [
        "the details of another token",
        { [TOKEN_DETAILS]: () => ok(tokenDetails({ over: { id: "d".repeat(32) } })) },
        "another token",
      ],
    ];
    for (const [name, routes, text] of cases) {
      const { calls } = fakeCloudflare(baseRoutes(routes));
      const res = await cf("/cloudflare/purge", {
        body: { hostname: "links.example.com", confirm: "links.example.com" },
      });
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(res.status, name).toBe(409);
      expect(body.error.code, name).toBe("cf_writes_off");
      expect(body.error.message, name).toContain(text);
      expect(body.error.message, name).not.toContain(TOKEN);
      expect(
        calls.filter((c) => c.method !== "GET"),
        name,
      ).toEqual([]);
      vi.restoreAllMocks();
    }
    expect(await events()).toEqual([]);
  });

  it("checks the token again for every change (no stored result)", async () => {
    let groups = ADMIN_GROUPS;
    const { calls } = fakeCloudflare(
      baseRoutes({
        [TOKEN_DETAILS]: () => ok(tokenDetails({ groups })),
        [`POST /zones/${ZONE}/purge_cache`]: () => ok({ id: "p" }),
      }),
    );
    const purge = () =>
      cf("/cloudflare/purge", {
        body: { hostname: "links.example.com", confirm: "links.example.com" },
      });
    expect((await purge()).status).toBe(200);
    groups = [...ADMIN_GROUPS, "Workers Scripts Write"];
    expect((await purge()).status).toBe(409);
    expect(calls.filter((c) => c.path === `/user/tokens/${TOKEN_ID}`)).toHaveLength(2);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("classifies an answer as a permission error only for a JSON envelope with a known code", async () => {
    const check = async (reply: () => FakeReply) => {
      fakeCloudflare(baseRoutes({ [`GET /zones/${ZONE}/settings`]: reply }));
      const res = await cf(`/cloudflare/zones/${ZONE}/settings`);
      vi.restoreAllMocks();
      return ((await res.json()) as { error: { code: string } }).error.code;
    };
    expect(await check(() => denied())).toBe("cf_permission");
    expect(await check(() => ({ status: 403, errors: [{ code: 9109, message: "no" }] }))).toBe(
      "cf_permission",
    );
    expect(await check(() => raw("<html>error 1020</html>", 403))).toBe("cf_unknown");
    expect(await check(() => raw("{}", 401))).toBe("cf_unknown");
    expect(await check(() => raw('{"success":false,"errors":[]}', 403))).toBe("cf_unknown");
    expect(await check(() => ({ status: 429, errors: [{ code: 971, message: "rate" }] }))).toBe(
      "cf_unknown",
    );
    expect(await check(() => raw("ok", 200))).toBe("cf_unknown");
  });

  it("shows a clear error when WORKER_NAME is not a script that the token can read", async () => {
    fakeCloudflare(
      baseRoutes({
        [`GET /accounts/${ACCOUNT}/workers/scripts/other-worker/versions`]: () => notFound(),
      }),
    );
    const res = await api("/cloudflare/status", {
      cookie: owner.cookie,
      env: { ...CF_ENV, WORKER_NAME: "other-worker" },
    });
    const body = (await res.json()) as {
      workerError: string;
      features: { id: string; ok: boolean | null }[];
    };
    expect(body.workerError).toContain("other-worker");
    expect(body.workerError).toContain("WORKER_NAME");
    expect(body.features.find((f) => f.id === "workers_read")?.ok).toBeNull();

    const { calls } = fakeCloudflare(baseRoutes());
    const bad = await api("/cloudflare/worker", {
      cookie: owner.cookie,
      env: { ...CF_ENV, WORKER_NAME: "../../zones" },
    });
    expect(bad.status).toBe(409);
    expect(calls.some((c) => c.path.includes("scripts"))).toBe(false);
  });

  it("shows the Worker read-only: secret names, variables, and versions", async () => {
    fakeCloudflare(
      baseRoutes({
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/secrets`]: () =>
          // A value here would be a Cloudflare bug. The admin must still never pass it on.
          ok([
            { name: "SESSION_SECRET", type: "secret_text", text: "leak-1" },
            { name: "SETUP_TOKEN", type: "secret_text" },
          ]),
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/settings`]: () =>
          ok({
            bindings: [
              { name: "DB", type: "d1", id: "x" },
              { name: "UNIQUE_VISITORS", type: "plain_text", text: "on" },
              { name: "ENCRYPTION_KEY", type: "secret_text" },
            ],
          }),
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/deployments`]: () =>
          ok({
            deployments: [
              {
                created_on: "2026-12-01T10:00:00Z",
                versions: [{ version_id: "v-2", percentage: 100 }],
              },
            ],
          }),
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/versions`]: () =>
          ok({
            items: [
              { id: "v-2", number: 2, metadata: { created_on: "2026-12-01T10:00:00Z" } },
              { id: "v-1", number: 1, metadata: { created_on: "2026-11-30T10:00:00Z" } },
            ],
          }),
      }),
    );
    const res = await cf("/cloudflare/worker");
    const text = await res.text();
    expect(text).not.toContain("leak-1");
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse(text)).toMatchObject({
      worker: "clck",
      secrets: ["SESSION_SECRET", "SETUP_TOKEN"],
      missingSecrets: ["ENCRYPTION_KEY"],
      setupTokenPresent: true,
      vars: [{ name: "UNIQUE_VISITORS", value: "on" }],
      deployment: { versions: [{ id: "v-2", percentage: 100 }] },
      versions: [{ id: "v-2", number: 2 }, { id: "v-1" }],
      errors: [],
    });
  });

  it("has no route that writes the Worker's secrets, variables, or versions", async () => {
    const { calls } = fakeCloudflare(baseRoutes());
    for (const [method, path] of [
      ["PUT", "/cloudflare/worker/secrets"],
      ["POST", "/cloudflare/worker/secrets"],
      ["PATCH", "/cloudflare/worker/vars"],
      ["POST", "/cloudflare/worker/rollback"],
      ["DELETE", "/cloudflare/worker/secrets/SETUP_TOKEN"],
    ] as const) {
      expect((await cf(path, { method, body: {} })).status).toBe(404);
    }
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("checks a hostname: zone, DNS conflicts, custom domain, certificate", async () => {
    fakeCloudflare(
      baseRoutes({
        [`GET /accounts/${ACCOUNT}/workers/domains`]: () => ok([]),
        [`GET /zones/${ZONE}/dns_records`]: (call) => {
          expect(call.query.get("name.exact")).toBe("go.example.com");
          return ok([
            { type: "CNAME", name: "go.example.com", content: "elsewhere.example", proxied: true },
            { type: "TXT", name: "go.example.com", content: "v=spf1" },
          ]);
        },
        [`GET /zones/${ZONE}/ssl/certificate_packs`]: () =>
          ok([{ hosts: ["example.com", "*.example.com"], status: "pending_validation" }]),
      }),
    );
    const res = await cf("/cloudflare/domains/check?hostname=Go.Example.com");
    const text = await res.text();
    expect(text).not.toContain("elsewhere.example"); // record contents are not returned
    expect(JSON.parse(text)).toMatchObject({
      hostname: "go.example.com",
      inClck: false,
      zone: { id: ZONE, name: "example.com" },
      conflicts: [{ type: "CNAME", name: "go.example.com", proxied: true }],
      attached: false,
      certificate: { status: "pending", detail: "pending_validation" },
      command: "npm run cf -- domains add go.example.com",
      errors: [],
    });
    const none = await cf("/cloudflare/domains/check?hostname=nowhere.test");
    expect(await none.json()).toMatchObject({ zone: null });
  });

  it("needs a session younger than 15 minutes for a change", async () => {
    const { calls } = fakeCloudflare(baseRoutes());
    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ?")
      .bind(20 * 60 * 1000)
      .run();
    const res = await cf("/cloudflare/rate-limit", { body: {} });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: "reauth_required" } });
    expect(calls).toEqual([]);
  });

  it("applies only the chosen baseline settings that need a change", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/settings`]: () =>
          ok([
            { id: "always_use_https", value: "off", editable: true },
            { id: "min_tls_version", value: "1.2", editable: true },
            {
              id: "security_header",
              value: { strict_transport_security: { enabled: false, nosniff: true } },
              editable: true,
            },
            { id: "security_level", value: "medium", editable: true },
            { id: "browser_check", value: "on", editable: true },
          ]),
        [`PATCH /zones/${ZONE}/settings/always_use_https`]: (call) => ok({ value: call.body }),
        [`PATCH /zones/${ZONE}/settings/security_header`]: (call) => ok({ value: call.body }),
      }),
    );
    const view = (await (await cf(`/cloudflare/zones/${ZONE}/settings`)).json()) as {
      baseline: { id: string; ok: boolean }[];
      hostnames: string[];
    };
    expect(view.hostnames).toEqual(["links.example.com"]);
    expect(view.baseline.map((b) => [b.id, b.ok])).toEqual([
      ["always_use_https", false],
      ["min_tls_version", true],
      ["hsts", false],
    ]);

    for (const confirm of [undefined, "", "example"]) {
      const no = await cf(`/cloudflare/zones/${ZONE}/baseline`, {
        body: { items: ["always_use_https", "min_tls_version", "hsts"], confirm },
      });
      expect(no.status).toBe(400);
      expect(await no.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    }
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const res = await cf(`/cloudflare/zones/${ZONE}/baseline`, {
      body: { items: ["always_use_https", "min_tls_version", "hsts"], confirm: "example.com" },
    });
    expect(await res.json()).toEqual({ applied: ["always_use_https", "hsts"] });
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.path)).toEqual([
      `/zones/${ZONE}/settings/always_use_https`,
      `/zones/${ZONE}/settings/security_header`,
    ]);
    expect(patches[0]?.body).toEqual({ value: "on" });
    expect(patches[1]?.body).toEqual({
      value: {
        strict_transport_security: {
          enabled: true,
          max_age: 2_592_000,
          include_subdomains: false,
          preload: false,
          nosniff: true,
        },
      },
    });
    expect(await events()).toEqual([
      { type: "cf_baseline_applied", target: "example.com: always_use_https" },
      { type: "cf_baseline_applied", target: "example.com: hsts" },
    ]);
  });

  it("refuses zones that hold no CLCK domain", async () => {
    fakeCloudflare(baseRoutes());
    const res = await cf(`/cloudflare/zones/${OTHER_ZONE}/settings`);
    expect(res.status).toBe(404);
    expect((await cf("/cloudflare/zones/not-a-zone/settings")).status).toBe(404);
  });

  it("changes the security level only after the zone name is typed", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`PATCH /zones/${ZONE}/settings/security_level`]: (call) => ok({ value: call.body }),
      }),
    );
    const wrong = await cf(`/cloudflare/zones/${ZONE}/security-level`, {
      body: { value: "high", confirm: "example" },
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    const bad = await cf(`/cloudflare/zones/${ZONE}/security-level`, {
      body: { value: "max", confirm: "example.com" },
    });
    expect(bad.status).toBe(400);
    const good = await cf(`/cloudflare/zones/${ZONE}/security-level`, {
      body: { value: "high", confirm: "example.com" },
    });
    expect(good.status).toBe(200);
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ value: "high" });
    expect(await events()).toEqual([{ type: "cf_security_level_changed", target: "example.com" }]);
  });

  describe("rules", () => {
    const entry = () =>
      ok({
        id: RULESET,
        rules: [
          {
            id: THEIR_RULE,
            description: "Block a bad bot",
            expression: '(http.user_agent contains "bad")',
            action: "block",
          },
          {
            id: OUR_RULE,
            description: "CLCK: bypass cache for links.example.com/admin",
            expression: '(http.host eq "links.example.com")',
            action: "set_cache_settings",
            action_parameters: { cache: false },
          },
        ],
      });

    it("lists every rule and marks the ones CLCK made", async () => {
      fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: entry,
        }),
      );
      const body = (await (await cf(`/cloudflare/zones/${ZONE}/rules/cache`)).json()) as {
        rules: { id: string; clck: boolean; name: string }[];
      };
      expect(body.rules.map((r) => [r.id, r.clck])).toEqual([
        [THEIR_RULE, false],
        [OUR_RULE, true],
      ]);
      expect(body.rules[1]?.name).toBe("bypass cache for links.example.com/admin");
    });

    it("adds a cache rule with the per-rule endpoint, so other rules stay", async () => {
      const { calls } = fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: entry,
          [`POST /zones/${ZONE}/rulesets/${RULESET}/rules`]: () => ok({ id: RULESET }),
        }),
      );
      const res = await cf(`/cloudflare/zones/${ZONE}/rules/cache`, {
        body: {
          hostname: "links.example.com",
          pathPrefix: "/admin/assets/",
          mode: "cache",
          edgeTtl: 7200,
          browserTtl: 3600,
        },
      });
      expect(res.status).toBe(201);
      const post = calls.find((c) => c.method === "POST");
      expect(post?.body).toEqual({
        description: "CLCK: cache links.example.com/admin/assets/",
        expression:
          '(http.host eq "links.example.com") and starts_with(http.request.uri.path, "/admin/assets/")',
        action: "set_cache_settings",
        action_parameters: {
          cache: true,
          edge_ttl: { mode: "override_origin", default: 7200 },
          browser_ttl: { mode: "override_origin", default: 3600 },
        },
        enabled: true,
      });
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      expect(await events()).toEqual([
        {
          type: "cf_rule_added",
          target: "example.com: CLCK: cache links.example.com/admin/assets/",
        },
      ]);
    });

    it("creates the entry point with POST, never with a PUT, when the zone has none", async () => {
      const { calls } = fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
            notFound(),
          [`POST /zones/${ZONE}/rulesets`]: () => ok({ id: RULESET }),
        }),
      );
      const res = await cf(`/cloudflare/zones/${ZONE}/rules/waf`, {
        body: {
          hostname: "links.example.com",
          pathPrefix: "/api/",
          method: "POST",
          action: "skip",
        },
      });
      expect(res.status).toBe(201);
      expect(calls.some((c) => c.method === "PUT")).toBe(false);
      const put = calls.find((c) => c.method === "POST");
      expect(put?.body).toEqual({
        name: "default",
        kind: "zone",
        phase: "http_request_firewall_custom",
        rules: [
          {
            description: "CLCK: skip POST links.example.com/api/",
            expression:
              '(http.host eq "links.example.com") and starts_with(http.request.uri.path, "/api/") and http.request.method eq "POST"',
            action: "skip",
            action_parameters: { ruleset: "current" },
            enabled: true,
          },
        ],
      });
    });

    it("checks the guided form on the server", async () => {
      const { calls } = fakeCloudflare(baseRoutes());
      for (const body of [
        { hostname: "evil.example", mode: "bypass" },
        { hostname: "links.example.com", pathPrefix: '/a") or (true', mode: "bypass" },
        { hostname: "links.example.com", mode: "cache", edgeTtl: 0, browserTtl: 10 },
        { hostname: "links.example.com", mode: "other" },
      ]) {
        const res = await cf(`/cloudflare/zones/${ZONE}/rules/cache`, { body });
        expect(res.status).toBe(400);
      }
      const waf = await cf(`/cloudflare/zones/${ZONE}/rules/waf`, {
        body: { hostname: "links.example.com", action: "log" },
      });
      expect(waf.status).toBe(400);
      expect(calls.some((c) => c.method !== "GET")).toBe(false);
    });

    it("never changes a rule that CLCK did not make", async () => {
      const { calls } = fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: entry,
        }),
      );
      const edit = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${THEIR_RULE}`, {
        method: "PATCH",
        body: { hostname: "links.example.com", mode: "bypass" },
      });
      expect(edit.status).toBe(403);
      const del = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${THEIR_RULE}`, {
        method: "DELETE",
        body: { confirm: "Block a bad bot" },
      });
      expect(del.status).toBe(403);
      expect(calls.some((c) => c.method === "PATCH" || c.path.includes("/rules/"))).toBe(false);
    });

    it("edits and deletes a CLCK rule; delete needs the rule name typed", async () => {
      const { calls } = fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: entry,
          [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
          [`DELETE /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
        }),
      );
      const edit = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
        method: "PATCH",
        body: {
          hostname: "links.example.com",
          pathPrefix: "/admin",
          mode: "bypass",
          name: "admin",
        },
      });
      expect(edit.status).toBe(200);
      expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({
        description: "CLCK: admin",
        action_parameters: { cache: false },
      });
      const wrong = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
        method: "DELETE",
        body: { confirm: "nope" },
      });
      expect(wrong.status).toBe(400);
      const del = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
        method: "DELETE",
        body: { confirm: "bypass cache for links.example.com/admin" },
      });
      expect(del.status).toBe(204);
      expect(calls.filter((c) => c.method === "DELETE" && c.path.includes("/rules/"))).toHaveLength(
        1,
      );
      expect((await events()).map((e) => e.type)).toEqual(["cf_rule_changed", "cf_rule_deleted"]);
    });
  });

  it("keeps the other rules when an entry point appears between the read and the write", async () => {
    // Someone adds a rule after CLCK read "no entry point". A PUT would drop that rule.
    const theirs = {
      id: THEIR_RULE,
      description: "Block a bad bot",
      expression: "x",
      action: "block",
    };
    let rules: Record<string, unknown>[] | null = null;
    let reads = 0;
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () => {
          reads++;
          if (reads === 1) {
            rules = [theirs]; // the entry point appears right after this read
            return notFound();
          }
          return ok({ id: RULESET, rules });
        },
        [`POST /zones/${ZONE}/rulesets`]: () => ({
          status: 400,
          errors: [{ code: 20217, message: "a ruleset for this phase already exists" }],
        }),
        [`POST /zones/${ZONE}/rulesets/${RULESET}/rules`]: (call) => {
          rules = [...(rules ?? []), call.body as Record<string, unknown>];
          return ok({ id: RULESET, rules });
        },
      }),
    );
    const res = await cf(`/cloudflare/zones/${ZONE}/rules/waf`, {
      body: { hostname: "links.example.com", pathPrefix: "/api/", action: "skip" },
    });
    expect(res.status).toBe(201);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(rules).toHaveLength(2);
    expect((rules as unknown as { description: string }[]).map((r) => r.description)).toEqual([
      "Block a bad bot",
      "CLCK: skip links.example.com/api/",
    ]);
  });

  it("does not add the rule a second time when the create got no answer", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
          notFound(),
        [`POST /zones/${ZONE}/rulesets`]: () => "timeout",
      }),
    );
    const res = await cf(`/cloudflare/zones/${ZONE}/rules/waf`, {
      body: { hostname: "links.example.com", pathPrefix: "/api/", action: "skip" },
    });
    expect(res.status).toBe(502);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect((await events()).map((e) => e.type)).toEqual(["cf_rule_added", "cf_change_failed"]);
  });

  it("refuses a block or challenge rule that would lock the owner out of the admin", async () => {
    await seedDomain({ hostname: "go.example.com" });
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
          ok({
            id: RULESET,
            rules: [
              {
                id: OUR_RULE,
                description: "CLCK: skip api",
                expression: '(http.host eq "links.example.com")',
                action: "skip",
              },
            ],
          }),
        [`POST /zones/${ZONE}/rulesets/${RULESET}/rules`]: () => ok({ id: RULESET }),
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
      }),
    );
    const add = (body: Record<string, unknown>) =>
      cf(`/cloudflare/zones/${ZONE}/rules/waf`, { body });
    for (const action of ["block", "managed_challenge"]) {
      for (const pathPrefix of [
        "",
        "/",
        "/a",
        "/adm",
        "/admin",
        "/admin/",
        "/admin/api/",
        "/admin/api/auth/",
        "/Admin/",
        "/l",
        "/login",
      ]) {
        for (const method of ["ANY", "POST"]) {
          const res = await add({ hostname: "links.example.com", pathPrefix, action, method });
          expect(res.status, `${action} ${pathPrefix} ${method}`).toBe(400);
          const body = (await res.json()) as { error: { code: string; message: string } };
          expect(body.error.code).toBe("invalid_rule");
          expect(body.error.message).toContain("lock you out");
        }
      }
    }
    // An edit is checked in the same way.
    const edit = await cf(`/cloudflare/zones/${ZONE}/rules/waf/${OUR_RULE}`, {
      method: "PATCH",
      body: { hostname: "links.example.com", pathPrefix: "/admin", action: "block" },
    });
    expect(edit.status).toBe(400);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);

    // Allowed: skip on the admin, a block elsewhere, and a block on another domain.
    for (const body of [
      { hostname: "links.example.com", pathPrefix: "/admin", action: "skip" },
      { hostname: "links.example.com", pathPrefix: "/api/", action: "block" },
      { hostname: "links.example.com", pathPrefix: "/administrator", action: "block" },
      { hostname: "go.example.com", pathPrefix: "", action: "block" },
    ]) {
      expect((await add(body)).status, JSON.stringify(body)).toBe(201);
    }
  });

  it("asks for a confirm before a block or challenge rule on the paths of apps while apps are on (Q184)", async () => {
    await seedDomain({ hostname: "go.example.com" });
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
          ok({
            id: RULESET,
            rules: [
              {
                id: OUR_RULE,
                description: "CLCK: skip api",
                expression: '(http.host eq "go.example.com")',
                action: "skip",
              },
            ],
          }),
        [`POST /zones/${ZONE}/rulesets/${RULESET}/rules`]: () => ok({ id: RULESET }),
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
      }),
    );
    const add = (body: Record<string, unknown>) =>
      cf(`/cloudflare/zones/${ZONE}/rules/waf`, { body });
    const writes = () => calls.filter((c) => c.method !== "GET").length;

    // Apps off: no warning, as before.
    expect(
      (await add({ hostname: "go.example.com", pathPrefix: "/api/", action: "block" })).status,
    ).toBe(201);
    const status = (await (await cf("/cloudflare/status")).json()) as { oauth: boolean };
    expect(status.oauth).toBe(false);

    await env.DB.prepare(
      "INSERT INTO settings (domain_id, key, value) VALUES (0, 'oauth', 'on')",
    ).run();
    expect(((await (await cf("/cloudflare/status")).json()) as { oauth: boolean }).oauth).toBe(
      true,
    );
    const before = writes();
    const warned: [string, string][] = [
      ["go.example.com", ""],
      ["go.example.com", "/"],
      ["go.example.com", "/api"],
      ["go.example.com", "/api/mcp"],
      ["go.example.com", "/API/MCP"],
      ["go.example.com", "/.well-known/"],
      ["go.example.com", "/.well-known/oauth-protected-resource/api/v1"],
      ["links.example.com", "/api/oauth/"],
      ["links.example.com", "/api/oauth/token"],
      ["links.example.com", "/.well-known/oauth-authorization-server"],
    ];
    for (const action of ["block", "managed_challenge"]) {
      for (const [hostname, pathPrefix] of warned) {
        const res = await add({ hostname, pathPrefix, action });
        const label = `${action} ${hostname}${pathPrefix}`;
        expect(res.status, label).toBe(409);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code, label).toBe("app_paths_confirm");
        expect(body.error.message, label).toContain("/api/mcp");
      }
    }
    // An edit is checked in the same way.
    const edit = await cf(`/cloudflare/zones/${ZONE}/rules/waf/${OUR_RULE}`, {
      method: "PATCH",
      body: { hostname: "go.example.com", pathPrefix: "/api/mcp", action: "block" },
    });
    expect(edit.status).toBe(409);
    // Nothing was sent to Cloudflare, and no audit row was written.
    expect(writes()).toBe(before);
    expect((await events()).filter((e) => e.type === "cf_rule_added")).toHaveLength(1);

    // Not a path of apps, the token endpoint on a domain that is not the primary one, and
    // skip: no warning.
    for (const body of [
      { hostname: "go.example.com", pathPrefix: "/api/v1/", action: "block" },
      { hostname: "go.example.com", pathPrefix: "/api/oauth/", action: "block" },
      { hostname: "go.example.com", pathPrefix: "/sale", action: "block" },
      { hostname: "go.example.com", pathPrefix: "/api/mcp", action: "skip" },
    ]) {
      expect((await add(body)).status, JSON.stringify(body)).toBe(201);
    }
    // After the confirm, the rule is saved: the server does not refuse it.
    const confirmed = await add({
      hostname: "go.example.com",
      pathPrefix: "/api/mcp",
      action: "block",
      confirmAppPaths: true,
    });
    expect(confirmed.status).toBe(201);
    const saved = await cf(`/cloudflare/zones/${ZONE}/rules/waf/${OUR_RULE}`, {
      method: "PATCH",
      body: {
        hostname: "go.example.com",
        pathPrefix: "/api/mcp",
        action: "block",
        confirmAppPaths: true,
      },
    });
    expect(saved.status).toBe(200);
  });

  it("keeps a rule off when it is edited, and the sign-in rule off when it is updated", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: () =>
          ok({
            id: RULESET,
            rules: [
              {
                id: OUR_RULE,
                description: "CLCK: admin",
                expression: '(http.host eq "links.example.com")',
                action: "set_cache_settings",
                enabled: false,
              },
            ],
          }),
        [`GET /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () =>
          ok({
            id: RULESET,
            rules: [
              {
                id: THEIR_RULE,
                description: "CLCK: sign-in rate limit",
                expression: "x",
                action: "block",
                enabled: false,
              },
            ],
          }),
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${THEIR_RULE}`]: () => ok({}),
      }),
    );
    const edit = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
      method: "PATCH",
      body: { hostname: "links.example.com", mode: "bypass", name: "admin" },
    });
    expect(edit.status).toBe(200);
    expect(((await edit.json()) as { rule: { enabled: boolean } }).rule.enabled).toBe(false);
    expect((await cf("/cloudflare/rate-limit", { body: {} })).status).toBe(200);
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(2);
    for (const p of patches) expect((p.body as { enabled: boolean }).enabled).toBe(false);
  });

  it("never confirms a delete with an empty name", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`]: () =>
          ok({
            id: RULESET,
            rules: [
              {
                id: OUR_RULE,
                description: "CLCK: ",
                expression: "x",
                action: "set_cache_settings",
              },
            ],
          }),
      }),
    );
    for (const confirm of ["", undefined, " "]) {
      const res = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
        method: "DELETE",
        body: { confirm },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "rule_without_name" } });
    }
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    // A new or edited rule always gets a name.
    const blank = await cf(`/cloudflare/zones/${ZONE}/rules/cache/${OUR_RULE}`, {
      method: "PATCH",
      body: { hostname: "links.example.com", mode: "bypass", name: "   " },
    });
    expect(blank.status).toBe(502); // no fake for the PATCH: it was sent with a name
    expect(calls.find((c) => c.method === "PATCH")?.body).toMatchObject({
      description: "CLCK: bypass cache for links.example.com",
    });
  });

  it("turns Browser Integrity Check off only after the zone name is typed", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`PATCH /zones/${ZONE}/settings/browser_check`]: (call) => ok({ value: call.body }),
      }),
    );
    const post = (body: Record<string, unknown>) =>
      cf(`/cloudflare/zones/${ZONE}/browser-check`, { body });
    expect((await post({ value: "off" })).status).toBe(400);
    expect((await post({ value: "off", confirm: "example" })).status).toBe(400);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect((await post({ value: "off", confirm: "example.com" })).status).toBe(200);
    expect((await post({ value: "on" })).status).toBe(200);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([
      { value: "off" },
      { value: "on" },
    ]);
  });

  it("writes the audit row before the Cloudflare write", async () => {
    let rowsAtWrite: unknown[] = [];
    let pending: Promise<unknown> | null = null;
    fakeCloudflare(
      baseRoutes({
        [`POST /zones/${ZONE}/purge_cache`]: () => {
          pending = events().then((rows) => {
            rowsAtWrite = rows;
          });
          return ok({ id: "p" });
        },
      }),
    );
    const res = await cf("/cloudflare/purge", {
      body: { hostname: "links.example.com", confirm: "links.example.com" },
    });
    expect(res.status).toBe(200);
    await pending;
    expect(rowsAtWrite).toEqual([{ type: "cf_cache_purged", target: "links.example.com" }]);
  });

  it("adds, then updates, the sign-in rate-limiting rule", async () => {
    let existing = false;
    const { calls } = fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () =>
          existing
            ? ok({
                id: RULESET,
                rules: [
                  {
                    id: OUR_RULE,
                    description: "CLCK: sign-in rate limit",
                    expression: "x",
                    action: "block",
                  },
                ],
              })
            : notFound(),
        [`POST /zones/${ZONE}/rulesets`]: () => {
          existing = true;
          return ok({ id: RULESET });
        },
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
      }),
    );
    const first = await cf("/cloudflare/rate-limit", { body: {} });
    expect(await first.json()).toMatchObject({ result: "added" });
    const put = calls.find((c) => c.method === "POST")?.body as { rules: unknown[] } | undefined;
    expect(put).toMatchObject({ kind: "zone", phase: "http_ratelimit" });
    const rule = put?.rules[0];
    expect(rule).toMatchObject({
      description: "CLCK: sign-in rate limit",
      action: "block",
      ratelimit: {
        characteristics: ["cf.colo.id", "ip.src"],
        period: 10,
        requests_per_period: 10,
        mitigation_timeout: 10,
      },
    });
    expect((rule as { expression: string }).expression).toContain(
      'http.host eq "links.example.com"',
    );
    expect((rule as { expression: string }).expression).toContain("/admin/api/setup/");
    const second = await cf("/cloudflare/rate-limit", { body: {} });
    expect(await second.json()).toMatchObject({ result: "updated" });
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("purges one CLCK hostname after it is typed", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({ [`POST /zones/${ZONE}/purge_cache`]: () => ok({ id: "p" }) }),
    );
    const notOurs = await cf("/cloudflare/purge", {
      body: { hostname: "www.example.com", confirm: "www.example.com" },
    });
    expect(notOurs.status).toBe(400);
    const wrong = await cf("/cloudflare/purge", { body: { hostname: "links.example.com" } });
    expect(wrong.status).toBe(400);
    const good = await cf("/cloudflare/purge", {
      body: { hostname: "links.example.com", confirm: "links.example.com" },
    });
    expect(good.status).toBe(200);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      { hosts: ["links.example.com"] },
    ]);
    expect(await events()).toEqual([{ type: "cf_cache_purged", target: "links.example.com" }]);
  });

  it("does not retry a write that timed out", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({ [`POST /zones/${ZONE}/purge_cache`]: () => "timeout" }),
    );
    const res = await cf("/cloudflare/purge", {
      body: { hostname: "links.example.com", confirm: "links.example.com" },
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: "cf_timeout" } });
    expect(calls.filter((c) => c.path.endsWith("/purge_cache"))).toHaveLength(1);
    // The audit row is written before the change. A second row records the failure.
    expect(await events()).toEqual([
      { type: "cf_cache_purged", target: "links.example.com" },
      { type: "cf_change_failed", target: "cf_cache_purged: links.example.com" },
    ]);
  });

  it("names the missing permission when a change is refused", async () => {
    fakeCloudflare(baseRoutes({ [`POST /zones/${ZONE}/purge_cache`]: () => denied() }));
    const res = await cf("/cloudflare/purge", {
      body: { hostname: "links.example.com", confirm: "links.example.com" },
    });
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("cf_permission");
    expect(body.error.message).toContain("Zone > Cache Purge > Purge");
  });

  it("never stores a token or a value in the audit log", async () => {
    fakeCloudflare(
      baseRoutes({
        [`GET /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () => notFound(),
        [`POST /zones/${ZONE}/rulesets`]: () => ok({ id: RULESET }),
      }),
    );
    await cf("/cloudflare/rate-limit", { body: {} });
    const rows = await env.DB.prepare("SELECT * FROM auth_events").all();
    expect(JSON.stringify(rows.results)).not.toContain(TOKEN);
  });
});

describe("removing a domain", () => {
  beforeEach(async () => {
    await resetDb();
    owner = await setupOwner();
  });

  it("needs the hostname typed, no links, and not the primary domain", async () => {
    const primaryId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    const spare = await seedDomain({ hostname: "spare.example.net" });
    const used = await seedDomain({ hostname: "used.example.net" });
    await seedLink(used, "gone", "https://example.com/", { deleted_at: Date.now() });
    await env.DB.prepare(
      "INSERT INTO api_tokens (domain_id, name, prefix, token_hash, scopes, created_at) VALUES (?, 't', 'clck_x', 'h', 'links:read', ?)",
    )
      .bind(spare, Date.now())
      .run();
    const del = (id: number, confirm: string) =>
      api(`/domains/${id}`, { method: "DELETE", body: { confirm }, cookie: owner.cookie });

    expect((await del(primaryId, "links.example.com")).status).toBe(409);
    expect((await del(used, "used.example.net")).status).toBe(409);
    expect((await del(spare, "spare.example")).status).toBe(400);
    expect((await del(spare, "spare.example.net")).status).toBe(204);
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM api_tokens WHERE domain_id = ?")
        .bind(spare)
        .first<number>("n"),
    ).toBe(0);
    expect(await events()).toEqual([{ type: "domain_removed", target: "spare.example.net" }]);

    await env.DB.prepare("UPDATE sessions SET created_at = created_at - ?")
      .bind(20 * 60 * 1000)
      .run();
    const other = await seedDomain({ hostname: "late.example.net" });
    expect((await del(other, "late.example.net")).status).toBe(403);
  });

  it("deletes nothing when the domain got a link, or became primary, before the batch", async () => {
    const raced = await seedDomain({ hostname: "raced.example.net" });
    const primaryId = (await env.DB.prepare(
      "SELECT id FROM domains WHERE is_primary = 1",
    ).first<number>("id")) as number;
    for (const id of [raced, primaryId]) {
      await env.DB.prepare(
        "INSERT INTO api_tokens (domain_id, name, prefix, token_hash, scopes, created_at) VALUES (?, 't', ?, ?, 'links:read', ?)",
      )
        .bind(id, `clck_${id}`, `h${id}`, Date.now())
        .run();
      await env.DB.prepare("INSERT INTO settings (domain_id, key, value) VALUES (?, 'k', 'v')")
        .bind(id)
        .run();
    }
    const ACTOR = { userId: null, now: Date.now(), ua: null };
    // The link arrives after the "has no links" check and before the batch.
    await seedLink(raced, "late", "https://example.com/", { deleted_at: Date.now() });
    const count = (table: string, column: string, id: number) =>
      env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`)
        .bind(id)
        .first<number>("n");
    for (const id of [raced, primaryId]) {
      await env.DB.batch(deleteDomainStatements(env.DB, id, ACTOR));
      expect(await count("api_tokens", "domain_id", id)).toBe(1);
      expect(await count("settings", "domain_id", id)).toBe(1);
      expect(await count("domains", "id", id)).toBe(1);
    }
    // Without a link, the same statements delete everything of the domain.
    const spare = await seedDomain({ hostname: "empty.example.net" });
    await env.DB.prepare("INSERT INTO settings (domain_id, key, value) VALUES (?, 'k', 'v')")
      .bind(spare)
      .run();
    await env.DB.batch(deleteDomainStatements(env.DB, spare, ACTOR));
    expect(await count("settings", "domain_id", spare)).toBe(0);
    expect(await count("domains", "id", spare)).toBe(0);
  });
});
