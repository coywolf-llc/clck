import { describe, expect, it } from "vitest";
import {
  isTrackingName,
  normalizeSiteHost,
  sharedUrl,
  siteFor,
  stripTracking,
} from "../../shared/tracking";

describe("stripTracking (Share to CLCK)", () => {
  it("removes UTM values and click IDs, and keeps every other pair as written", () => {
    expect(
      stripTracking(
        "https://example.com/a?id=7&utm_source=x&UTM_Medium=y&fbclid=abc&q=a%20b&gclid=1#top",
      ),
    ).toEqual({
      url: "https://example.com/a?id=7&q=a%20b#top",
      removed: ["utm_source", "UTM_Medium", "fbclid", "gclid"],
    });
  });

  it("returns the same string when nothing is removed", () => {
    const url = "https://Example.com?ref=a&tag=b&source=c&id=1&trk=2";
    expect(stripTracking(url)).toEqual({ url, removed: [] });
    expect(stripTracking("https://example.com/path")).toEqual({
      url: "https://example.com/path",
      removed: [],
    });
    expect(stripTracking("not a url")).toEqual({ url: "not a url", removed: [] });
  });

  it("keeps the rest of the URL character for character", () => {
    // The parser would change the case, the port, the dot segments, and the fragment.
    expect(stripTracking("HTTPS://Example.COM:443/a/../b%7Ec?x=1&utm_source=a#Frag ment").url).toBe(
      "HTTPS://Example.COM:443/a/../b%7Ec?x=1#Frag ment",
    );
    expect(stripTracking("https://example.com/?q='a'&fbclid=1").url).toBe(
      "https://example.com/?q='a'",
    );
    expect(stripTracking("https://example.com/?a=1&&b=2&gclid=3").url).toBe(
      "https://example.com/?a=1&&b=2",
    );
    expect(stripTracking("https://bücher.de/ü?utm_source=x&a=ü").url).toBe(
      "https://bücher.de/ü?a=ü",
    );
    // A `?` in the fragment is not a query.
    expect(stripTracking("https://example.com/p#x?utm_source=a").url).toBe(
      "https://example.com/p#x?utm_source=a",
    );
    expect(stripTracking("https://example.com/p?utm_source=a#x?utm_medium=b").url).toBe(
      "https://example.com/p#x?utm_medium=b",
    );
    expect(stripTracking("https://example.com/p?&&utm_source=a").url).toBe("https://example.com/p");
  });

  it("drops the question mark when every pair is gone, and names a repeated pair one time", () => {
    expect(stripTracking("https://example.com/p?utm_source=a&utm_source=b")).toEqual({
      url: "https://example.com/p",
      removed: ["utm_source"],
    });
  });

  it("knows the prefixes and an encoded name", () => {
    expect(isTrackingName("mtm_campaign")).toBe(true);
    expect(isTrackingName("hsa_acc")).toBe(true);
    expect(isTrackingName("utm_id")).toBe(true);
    expect(isTrackingName("ScCid")).toBe(true);
    expect(isTrackingName("ref")).toBe(false);
    expect(stripTracking("https://example.com/?utm%5Fsource=a&b=1").url).toBe(
      "https://example.com/?b=1",
    );
  });

  it("removes `si` on YouTube and Spotify only", () => {
    expect(stripTracking("https://youtu.be/abc?si=XYZ&t=42").url).toBe("https://youtu.be/abc?t=42");
    expect(stripTracking("https://open.spotify.com/track/1?si=abc").url).toBe(
      "https://open.spotify.com/track/1",
    );
    const other = "https://example.com/?si=1";
    expect(stripTracking(other).url).toBe(other);
  });

  it("removes `s` and `t` on a post of X only", () => {
    expect(stripTracking("https://x.com/user/status/1?s=20&t=abc").url).toBe(
      "https://x.com/user/status/1",
    );
    const search = "https://x.com/search?s=1&t=2";
    expect(stripTracking(search).url).toBe(search);
  });
});

describe("sharedUrl", () => {
  it("takes the url field first", () => {
    expect(sharedUrl({ url: " https://a.example/x ", text: "https://b.example" })).toBe(
      "https://a.example/x",
    );
  });

  it("finds the link in the text that Android apps send, without the punctuation after it", () => {
    expect(sharedUrl({ text: "Look at this: https://example.com/a?b=c." })).toBe(
      "https://example.com/a?b=c",
    );
    expect(sharedUrl({ text: "(see https://en.wikipedia.org/wiki/Fox_(disambiguation))" })).toBe(
      "https://en.wikipedia.org/wiki/Fox_(disambiguation)",
    );
    expect(sharedUrl({ title: "Title", text: "no link here" })).toBeNull();
    expect(sharedUrl({ title: "Read https://example.com/t", text: "" })).toBe(
      "https://example.com/t",
    );
  });

  it("never takes another scheme", () => {
    expect(sharedUrl({ url: "javascript:alert(1)", text: "ftp://example.com/a" })).toBeNull();
  });
});

describe("siteFor and normalizeSiteHost", () => {
  const sites = [{ host: "coywolf.com" }, { host: "news.coywolf.com" }, { host: "clck.io" }];

  it("matches the site and its subdomains, the longest first", () => {
    expect(siteFor("coywolf.com", sites)?.host).toBe("coywolf.com");
    expect(siteFor("WWW.Coywolf.com", sites)?.host).toBe("coywolf.com");
    expect(siteFor("a.news.coywolf.com", sites)?.host).toBe("news.coywolf.com");
    expect(siteFor("notcoywolf.com", sites)).toBeNull();
    expect(siteFor("coywolf.com.evil.example", sites)).toBeNull();
  });

  it("stores a public hostname in lowercase", () => {
    expect(normalizeSiteHost("Coywolf.com")).toBe("coywolf.com");
    expect(normalizeSiteHost("https://www.coywolf.com/news?x=1")).toBe("www.coywolf.com");
    expect(normalizeSiteHost("coywolf.com.")).toBe("coywolf.com");
    expect(normalizeSiteHost("bücher.de")).toBe("xn--bcher-kva.de");
  });

  it("refuses what is not a public hostname", () => {
    for (const bad of [
      "",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "coywolf.com:8080",
      "coywolf.com/path",
      "user@coywolf.com",
      "printer.local",
      "ftp://coywolf.com",
      "two words.com",
    ]) {
      expect(normalizeSiteHost(bad), bad).toBeNull();
    }
  });
});
