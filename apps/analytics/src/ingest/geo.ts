import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { Reader } from "mmdb-lib";
import type { CountryResponse } from "mmdb-lib";

/** Country code for an IP, or undefined. */
export type CountryLookup = (ip: string) => string | undefined;

/**
 * Reads a country .mmdb file (DB-IP "IP to Country Lite", CC BY 4.0, or
 * MaxMind GeoLite2-Country). Without one, only Cloudflare's header gives a
 * country.
 */
export async function loadCountryLookup(
  path: string | undefined,
): Promise<CountryLookup> {
  if (!path) return () => undefined;
  const reader = new Reader<CountryResponse>(await readFile(path));
  return (ip) => {
    if (isIP(ip) === 0) return undefined;
    try {
      return reader.get(ip)?.country?.iso_code;
    } catch {
      return undefined;
    }
  };
}
