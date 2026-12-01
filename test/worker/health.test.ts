import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("/_health", () => {
  it("returns 200 and ok on the primary domain", async () => {
    const res = await exports.default.fetch("https://links.example.com/_health");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("returns 200 on a host that is not a known domain", async () => {
    const res = await exports.default.fetch("https://unknown.example.org/_health");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("answers HEAD with no body", async () => {
    const res = await exports.default.fetch("https://links.example.com/_health", {
      method: "HEAD",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});
