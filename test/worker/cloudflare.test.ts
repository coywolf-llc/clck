import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSession } from "../../src/auth/sessions";
import type { AppEnv } from "../../src/env";
import { resetDb, seedDomain, seedLink } from "./helpers/db";
import { denied, type FakeRoute, fakeCloudflare, notFound, ok } from "./helpers/fake-cloudflare";
import { api, type Owner, setupOwner } from "./helpers/request";

const TOKEN = "cf-test-admin-token-do-not-leak-0123456789";
const ACCOUNT = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6";
const ZONE = "0123456789abcdef0123456789abcdef";
const OTHER_ZONE = "fedcba9876543210fedcba9876543210";
const RULESET = "11111111111111111111111111111111";
const THEIR_RULE = "22222222222222222222222222222222";
const OUR_RULE = "33333333333333333333333333333333";
const PROBE = `DELETE /accounts/${ACCOUNT}/workers/scripts/clck/secrets/CLCK_PERMISSION_CHECK_NOT_A_SECRET`;
const CF_ENV: Partial<AppEnv> = { CF_API_TOKEN: TOKEN };

let owner: Owner;

/** The routes of a correct (narrow) admin token, with one zone that holds the primary domain. */
function baseRoutes(extra: Record<string, FakeRoute> = {}): Record<string, FakeRoute> {
  return {
    "GET /user/tokens/verify": () => ok({ id: "tok", status: "active" }),
    "GET /accounts": () => ok([{ id: ACCOUNT, name: "Owner account" }], { total_pages: 1 }),
    [PROBE]: () => denied(),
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
      canEditWorkers: false,
      writesEnabled: true,
    });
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
        [`GET /accounts/${ACCOUNT}/tokens/verify`]: () => ok({ id: "tok", status: "active" }),
      }),
    );
    const body = (await (await cf("/cloudflare/status")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({ valid: true, tokenKind: "account", account: { id: ACCOUNT } });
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

  it("turns changes off when the token can edit Workers scripts", async () => {
    const { calls } = fakeCloudflare(
      baseRoutes({
        [PROBE]: () => notFound(), // the token may delete secrets: too broad
        [`GET /accounts/${ACCOUNT}/workers/scripts/clck/versions`]: () => ok({ items: [] }),
      }),
    );
    const status = (await (await cf("/cloudflare/status")).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ canEditWorkers: true, writesEnabled: false });

    const before = calls.length;
    const res = await cf("/cloudflare/rate-limit", { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "cf_token_too_broad" } });
    expect(calls.slice(before).some((c) => c.path.includes("rulesets"))).toBe(false);
  });

  it("treats a token check that fails as unsafe", async () => {
    fakeCloudflare(baseRoutes({ [PROBE]: () => ({ status: 500, errors: [{ code: 10013 }] }) }));
    const res = await cf("/cloudflare/rate-limit", { body: {} });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "cf_token_unchecked" } });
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

    const res = await cf(`/cloudflare/zones/${ZONE}/baseline`, {
      body: { items: ["always_use_https", "min_tls_version", "hsts"] },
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

    it("makes the entry point with only the new rule when the zone has none", async () => {
      const { calls } = fakeCloudflare(
        baseRoutes({
          [`GET /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
            notFound(),
          [`PUT /zones/${ZONE}/rulesets/phases/http_request_firewall_custom/entrypoint`]: () =>
            ok({ id: RULESET }),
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
      const put = calls.find((c) => c.method === "PUT");
      expect(put?.body).toEqual({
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
        [`PUT /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () => {
          existing = true;
          return ok({ id: RULESET });
        },
        [`PATCH /zones/${ZONE}/rulesets/${RULESET}/rules/${OUR_RULE}`]: () => ok({}),
      }),
    );
    const first = await cf("/cloudflare/rate-limit", { body: {} });
    expect(await first.json()).toMatchObject({ result: "added" });
    const put = calls.find((c) => c.method === "PUT")?.body as { rules: unknown[] } | undefined;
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
    expect(await events()).toEqual([]);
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
        [`PUT /zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`]: () => ok({ id: RULESET }),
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
});
