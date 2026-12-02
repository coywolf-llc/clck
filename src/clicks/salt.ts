import { visitorKey } from "../auth/crypto";
import { daySalt } from "../db/salts";
import type { AppEnv } from "../env";
import { dailyKey } from "./visitor-hash";

/**
 * Today's salt and the daily key, kept in the memory of the isolate (plan Q46).
 *
 * The day starts at 00:00 UTC and the daily job runs at 06:17 UTC, so the first click of a
 * day makes the salt (src/db/salts.ts). The memory holds `{ day, key }`. When the click's
 * day is another day, one batch reads or makes the salt of that day and deletes older
 * salts. Each fake isolate in the tests has its own memory.
 */
export interface DailyKeys {
  /**
   * The daily key for a click of `day`, or null when no hash can be made: `ENCRYPTION_KEY`
   * is missing, or the day is over and its salt is deleted. `newSalt` makes 32 random bytes;
   * it is called only when the database is asked.
   */
  keyFor(
    env: AppEnv,
    day: number,
    newSalt: () => Uint8Array<ArrayBuffer>,
  ): Promise<CryptoKey | null>;
}

export function createDailyKeys(): DailyKeys {
  let memory: { day: number; key: Promise<CryptoKey | null> } | null = null;

  async function load(
    env: AppEnv,
    day: number,
    newSalt: () => Uint8Array<ArrayBuffer>,
  ): Promise<CryptoKey | null> {
    // Throws when ENCRYPTION_KEY is missing, before the database is asked.
    const base = await visitorKey(env);
    const salt = await daySalt(env.DB, day, newSalt());
    return salt ? dailyKey(base, salt) : null;
  }

  return {
    keyFor(env, day, newSalt) {
      if (memory && memory.day === day) return memory.key;
      // A late click of an older day: that day's salt was deleted when the newer salt was
      // read, and a salt is never made for an older day. No hash, and no query.
      if (memory && day < memory.day) return Promise.resolve(null);
      const key = load(env, day, newSalt);
      const entry = { day, key };
      memory = entry;
      // A failed read is not kept, so the next click asks again.
      key.catch(() => {
        if (memory === entry) memory = null;
      });
      return key;
    },
  };
}
