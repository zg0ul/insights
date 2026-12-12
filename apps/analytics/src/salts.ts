import { createHash, randomBytes } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import type { Db } from "./db/client.ts";
import { salts } from "./db/schema.ts";

/** First day of the UTC month, as YYYY-MM-01. */
export function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * Same person (same IP and browser) on the same site in the same month gives
 * the same code. Different site or different month gives an unrelated one.
 * Returned as a signed 64-bit integer to store compactly.
 */
export function visitorCode(
  salt: string,
  site: string,
  ip: string,
  userAgent: string,
): bigint {
  const digest = createHash("sha256")
    .update(`${salt}\n${site}\n${ip}\n${userAgent}`)
    .digest();
  return digest.readBigInt64BE(0);
}

export interface SaltStore {
  get(date: Date): Promise<string>;
  /** Deletes every secret older than the current month. Returns how many. */
  forgetOld(now: Date): Promise<number>;
}

export function createSaltStore(db: Db): SaltStore {
  const cache = new Map<string, Promise<string>>();

  const load = async (month: string): Promise<string> => {
    // Several instances may race on the first event of a month: only one
    // insert wins and everyone reads the winner.
    await db
      .insert(salts)
      .values({ month, salt: randomBytes(32).toString("base64url") })
      .onConflictDoNothing();
    const rows = await db
      .select({ salt: salts.salt })
      .from(salts)
      .where(sql`${salts.month} = ${month}`);
    const salt = rows[0]?.salt;
    if (!salt) throw new Error(`No salt for ${month}`);
    return salt;
  };

  return {
    get(date) {
      const month = monthKey(date);
      let salt = cache.get(month);
      if (!salt) {
        salt = load(month);
        salt.catch(() => cache.delete(month));
        cache.set(month, salt);
      }
      return salt;
    },
    async forgetOld(now) {
      const current = monthKey(now);
      for (const month of cache.keys())
        if (month < current) cache.delete(month);
      const deleted = await db
        .delete(salts)
        .where(lt(salts.month, current))
        .returning({ month: salts.month });
      return deleted.length;
    },
  };
}
