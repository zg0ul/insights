export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  /** Bearer token for /api/v1. Unset means the stats API is off. */
  statsToken: string | undefined;
  /** Read Cloudflare's client IP and country headers when the request came through Cloudflare. */
  trustCloudflare: boolean;
  /** Optional country database (DB-IP Lite or MaxMind GeoLite2, .mmdb). */
  geoDbPath: string | undefined;
  /** Whole months of raw events kept before they are rolled up and dropped. */
  retentionMonths: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const statsToken = env.STATS_TOKEN;
  if (statsToken !== undefined && statsToken.length < 32) {
    throw new Error("STATS_TOKEN must be at least 32 characters");
  }
  return {
    port: int(env.PORT, 8790),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl,
    statsToken,
    trustCloudflare: env.TRUST_CLOUDFLARE !== "false",
    geoDbPath: env.GEO_DB_PATH === "" ? undefined : env.GEO_DB_PATH,
    retentionMonths: Math.max(1, int(env.RETENTION_MONTHS, 24)),
  };
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n))
    throw new Error(`Expected an integer, got "${value}"`);
  return n;
}
