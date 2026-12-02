import type { Device } from "../db/types";
import { type HeaderReader, isBotClick } from "./bot";
import { readReferrer } from "./referrer";
import { parseUserAgent, UA_MAX } from "./ua";

/**
 * What a click needs from the request. Pure functions, no database.
 *
 * This is the only file that reads `CF-Connecting-IP` (test/node/ip-headers.test.ts checks
 * it), and it reads it only in `readVisitor()`: when unique visitors are on and the click is
 * not a bot click. No file reads another header that can hold an IP address. Only the uniques
 * hash (src/clicks/visitor-hash.ts) and the A/B bucket (src/clicks/split.ts) call
 * `readVisitor()`.
 */

export type { HeaderReader };

/** The parts of a request that a click reads. A Workers `Request` fits this type. */
export interface ClickRequest {
  headers: HeaderReader;
  /** `request.cf`. Only `country` is read. */
  cf?: unknown;
}

/** The values of a click row. No IP address and no user agent. */
export interface ClickInput {
  referrer: string | null;
  referrerHost: string | null;
  /** `request.cf.country`, from Cloudflare. Never from the IP address. */
  country: string | null;
  device: Device | null;
  browser: string | null;
  os: string | null;
  isBot: boolean;
}

/** The input of the uniques hash. Held in memory only, for that hash. */
export interface VisitorInput {
  ip: string;
  /** Cut to 512 characters. */
  userAgent: string;
}

/**
 * A country code from Cloudflare (`request.cf.country`): two letters or digits, for example
 * `DE`, `T1`, or `XX`. Never from the IP address. The click and the targeting rules of a link
 * (src/app.ts) read the country with this one function.
 */
export function readCountry(cf: unknown): string | null {
  const country = typeof cf === "object" && cf !== null && "country" in cf ? cf.country : null;
  return typeof country === "string" && /^[A-Z0-9]{2}$/.test(country) ? country : null;
}

/** The user agent and the client hints of a request, parsed (shared/user-agent.ts). */
function uaOf(request: ClickRequest) {
  return parseUserAgent(request.headers.get("User-Agent"), {
    mobile: request.headers.get("Sec-CH-UA-Mobile"),
    platform: request.headers.get("Sec-CH-UA-Platform"),
  });
}

/**
 * The device of a request, as the click stores it. The targeting rules of a link read it
 * (src/app.ts), only when a rule names a device.
 */
export function readDevice(request: ClickRequest): Device | null {
  return uaOf(request).device;
}

export function readClickInput(request: ClickRequest): ClickInput {
  const userAgent = request.headers.get("User-Agent");
  const ua = uaOf(request);
  return {
    ...readReferrer(request.headers.get("Referer")),
    country: readCountry(request.cf),
    device: ua.device,
    browser: ua.browser,
    os: ua.os,
    isBot: isBotClick(userAgent, request.headers),
  };
}

/**
 * The IP address and user agent for the uniques hash or the A/B bucket, or null. Null when
 * unique visitors are off, when the click is a bot click, or when the header is missing or not
 * an address. Then the header is not read at all. The caller passes the result straight to
 * one HMAC in memory and keeps no copy. Never store, log, return, or send it, and never put it
 * in an error.
 */
export function readVisitor(
  request: ClickRequest,
  click: Pick<ClickInput, "isBot">,
  uniqueVisitors: boolean,
): VisitorInput | null {
  if (!uniqueVisitors || click.isBot) return null;
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || ip.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(ip)) return null;
  return { ip, userAgent: (request.headers.get("User-Agent") ?? "").slice(0, UA_MAX) };
}
