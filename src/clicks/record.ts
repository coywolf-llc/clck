import { dayOf } from "../../shared/day";
import { readCookie, readSession, SESSION_COOKIE } from "../auth/sessions";
import { CLICK_USAGE_SAMPLE, clickLimits, clickWeight } from "../budget";
import { readConfig } from "../config";
import { insertClick } from "../db/clicks";
import { countClickStatement } from "../db/links";
import { addClickRows, markClicksStopped } from "../db/write-usage";
import type { AppEnv } from "../env";
import { readClickInput } from "./input";
import { createDailyKeys } from "./salt";
import { bucketOf } from "./split";
import { visitorHash } from "./visitor-hash";

/**
 * The deferred click write (spec section 8, step 7; docs/plan-phase-2.md, "Redirect path").
 *
 * src/app.ts calls `record()` inside `ctx.waitUntil()`, after the redirect response is made.
 * The response never waits for it. `record()` never throws and never logs: a click that
 * cannot be written (a D1 error, the daily limit, the write budget) is lost, and the
 * redirect still works.
 *
 * Phase 4 (Q100, Q110): for a link with a click limit, the same batch also adds 1 to the
 * link's `counted_clicks` (`countClickStatement()`), with the stop test of the click insert.
 * The click stores the targeting rule or A/B variant that sent it (`variant`, Q108). A
 * sampled click on a limited link, or with a variant, adds twice as much to `click_rows`
 * (`clickWeight()`). A failed batch loses the click and its count. The redirect was already
 * sent.
 */

/** The link that was opened. It was just read by the redirect lookup. */
export interface ClickTarget {
  domainId: number;
  linkId: number;
  /** The link has a click limit (`max_clicks`): the click is counted, and it weighs 2 (Q110). */
  limited: boolean;
  /**
   * The targeting rule (`r:<id>`) or A/B variant (`s:<id>`) that chose the destination
   * (`pickTarget()` in shared/targeting.ts), or null. A click with a variant weighs 2 (Q110).
   */
  variant: string | null;
}

/**
 * The clock and every random value of the click path, in one object that tests replace
 * (docs/plan-phase-2.md, section 1). So no test depends on chance.
 */
export interface ClickSource {
  /** The time in milliseconds. */
  now(): number;
  /** A random whole number from 0 to 2^53 - 1: the click ID. */
  clickId(): number;
  /** A random whole number from 0 to `CLICK_USAGE_SAMPLE - 1`. 0 adds to `click_rows`. */
  sample(): number;
  /** 32 random bytes: a new salt. */
  salt(): Uint8Array<ArrayBuffer>;
  /**
   * A random A/B bucket, 0 to 9,999: the bucket of a request without a visitor (Q109), with
   * `UNIQUE_VISITORS=off`, for a bot, or without an address (src/clicks/split.ts).
   */
  bucket(): number;
}

export const randomSource: ClickSource = {
  now: () => Date.now(),
  clickId: () => {
    const [hi = 0, lo = 0] = crypto.getRandomValues(new Uint32Array(2));
    return (hi & 0x1f_ffff) * 2 ** 32 + lo;
  },
  sample: () => (crypto.getRandomValues(new Uint8Array(1))[0] ?? 0) % CLICK_USAGE_SAMPLE,
  salt: () => crypto.getRandomValues(new Uint8Array(32)),
  bucket: () => bucketOf(crypto.getRandomValues(new Uint32Array(1))[0] ?? 0),
};

export interface ClickRecorder {
  /**
   * The clock of the redirect path: the time of the source. The redirect checks the expiry and
   * reads the usage of this day with it (src/app.ts), so tests set one clock for the lookup and
   * the click.
   */
  now(): number;
  /** A random A/B bucket from the source (`ClickSource.bucket()`), so tests set it. */
  randomBucket(): number;
  /** Records one click. Never throws, never logs. */
  record(request: Request, env: AppEnv, target: ClickTarget): Promise<void>;
}

/** A recorder with its own memory: one for each isolate. */
export function createClickRecorder(source: ClickSource = randomSource): ClickRecorder {
  const keys = createDailyKeys();

  async function write(request: Request, env: AppEnv, target: ClickTarget): Promise<void> {
    const ts = source.now();
    const day = dayOf(ts);

    // A valid admin session means no click. The cookie is host-only, so browsers send it
    // only on the primary domain (Q60). A forged or expired cookie does not skip the click.
    if (readCookie(request, SESSION_COOKIE) !== null && (await readSession(env, request, ts))) {
      return;
    }

    const click = readClickInput(request);
    const config = readConfig(env);

    // The uniques hash. With UNIQUE_VISITORS off, or for a bot click, the IP address is
    // never read. If the salt or the key cannot be read, the click is stored without a hash.
    let hash: Uint8Array | null = null;
    if (config.uniqueVisitors && !click.isBot) {
      try {
        const key = await keys.keyFor(env, day, source.salt);
        const { linkId } = target;
        if (key) hash = await visitorHash(key, request, click, config.uniqueVisitors, linkId);
      } catch {
        hash = null;
      }
    }

    const limits = clickLimits(config);
    const statements = [
      insertClick(
        env.DB,
        {
          domainId: target.domainId,
          day,
          linkId: target.linkId,
          id: source.clickId(),
          ts,
          referrer: click.referrer,
          referrerHost: click.referrerHost,
          country: click.country,
          device: click.device,
          browser: click.browser,
          os: click.os,
          isBot: click.isBot,
          visitorHash: hash,
          variant: target.variant,
        },
        limits,
      ),
    ];
    // The counter of a limited link. A bot click is never counted (Q101): the redirect does
    // not send a bot to a limited link, and this check keeps the rule here too.
    if (target.limited && !click.isBot) {
      statements.push(countClickStatement(env.DB, target.domainId, target.linkId, day, limits));
    }
    if (source.sample() === 0) {
      const rows = clickWeight(target) * CLICK_USAGE_SAMPLE;
      statements.push(addClickRows(env.DB, day, rows, limits));
    }
    const [inserted] = await env.DB.batch(statements);
    if (inserted && inserted.meta.changes === 0) await markClicksStopped(env.DB, day, limits);
  }

  return {
    now: () => source.now(),
    randomBucket: () => source.bucket(),
    async record(request, env, target) {
      try {
        await write(request, env, target);
      } catch {
        // Never throw and never log: an error message can hold request data.
      }
    },
  };
}

/** The recorder of this isolate. */
export const clickRecorder = createClickRecorder();
