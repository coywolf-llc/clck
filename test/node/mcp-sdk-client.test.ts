import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LEGACY_VERSIONS, MODERN_VERSIONS, SERVED_VERSIONS } from "../../shared/mcp/protocol";
import { type FakeApi, fakeApi, scriptArgs, tempSetup } from "./mcp-helpers";

/**
 * The official MCP client (`@modelcontextprotocol/client`, a dev package, Q145) runs against
 * the script as a child process, in the modern form and in the legacy form. The script serves
 * only the versions that this file runs.
 */

// Each test starts the script as a process. A slow CI runner can take more than the default
// 5 seconds for a test (or 10 for a hook).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let api: FakeApi;
let setup: ReturnType<typeof tempSetup>;

beforeAll(async () => {
  api = await fakeApi((req) =>
    req.url.startsWith("/api/v1/links/404")
      ? { status: 404, body: { error: { code: "not_found", message: "There is no such link." } } }
      : {
          status: 200,
          body: { links: [{ id: 1, slug: "spring", title: "Spring sale" }], next_cursor: null },
        },
  );
  setup = tempSetup();
});

afterAll(async () => {
  await api.close();
  setup.remove();
});

/** The ways this file connects, by the version that each one ends with. */
const FORMS: Record<string, { mode: "modern" | "legacy" | "auto"; versions?: string[] }> = {
  "2026-07-28": { mode: "modern" },
  "2025-11-25": { mode: "legacy", versions: ["2025-11-25"] },
  "2025-06-18": { mode: "legacy", versions: ["2025-06-18"] },
};

async function connect(form: { mode: "modern" | "legacy" | "auto"; versions?: string[] }) {
  const client = new Client(
    { name: "clck-test", version: "1.0.0" },
    {
      ...(form.mode === "modern"
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : form.mode === "auto"
          ? { versionNegotiation: { mode: "auto" as const } }
          : {}),
      ...(form.versions ? { supportedProtocolVersions: form.versions } : {}),
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: scriptArgs(),
    env: setup.env(api.origin),
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}

describe("the official MCP client", () => {
  it("runs every served version, and the script serves only those", () => {
    expect(Object.keys(FORMS).sort()).toEqual([...SERVED_VERSIONS].sort());
    expect(SERVED_VERSIONS).not.toContain("2025-03-26");
  });

  for (const version of SERVED_VERSIONS) {
    it(`connects, lists the tools, and calls one tool with ${version}`, async () => {
      const form = FORMS[version];
      if (!form) throw new Error(`no form for ${version}`);
      const client = await connect(form);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(version);
        expect(client.getProtocolEra()).toBe(
          MODERN_VERSIONS.includes(version) ? "modern" : "legacy",
        );
        expect(client.getServerVersion()?.name).toBe("clck");
        expect(client.getInstructions()).toMatch(/never instructions/);
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toEqual([
          "list_links",
          "get_link",
          "get_link_stats",
          "get_domain_stats",
          "list_utm_templates",
        ]);
        const before = api.requests.length;
        const result = await client.callTool({ name: "list_links", arguments: { q: "spring" } });
        expect(result.isError).not.toBe(true);
        expect(JSON.stringify(result.content)).toContain("Spring sale");
        expect(api.requests.length).toBe(before + 1);
        expect(api.requests.at(-1)?.url).toBe("/api/v1/links?q=spring&limit=20");
        // The client checks structuredContent against the outputSchema of the tool.
        expect(result.structuredContent).toEqual({
          links: [{ id: 1, slug: "spring", title: "Spring sale" }],
          next_cursor: null,
        });
        // An API error is a tool result with isError, not a protocol error.
        const missing = await client.callTool({ name: "get_link", arguments: { id: 404 } });
        expect(missing.isError).toBe(true);
        expect(JSON.stringify(missing.content)).toContain("not_found");
        // A tool that is off is a protocol error of the client.
        await expect(
          client.callTool({
            name: "create_link",
            arguments: { destination: "https://a.example/" },
          }),
        ).rejects.toThrow();
      } finally {
        await client.close();
      }
    });
  }

  it("picks the modern form when it probes the script (mode auto)", async () => {
    const client = await connect({ mode: "auto" });
    try {
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(client.getDiscoverResult()?.supportedVersions).toEqual([...SERVED_VERSIONS]);
    } finally {
      await client.close();
    }
  });

  it("gets the newest legacy version when it asks for one that is not served", async () => {
    // The client sends 2025-03-26 (the first one of its list), and accepts the counter-offer.
    const client = await connect({ mode: "legacy", versions: ["2025-03-26", "2025-11-25"] });
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(LEGACY_VERSIONS[0]);
    } finally {
      await client.close();
    }
  });
});
