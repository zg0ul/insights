import type { CopyConfig } from "./app-data/copy.ts";
import type { PostHogConfig } from "./deletions.ts";

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  /** Bearer token for /api/v1. Unset means the stats API is off. */
  statsToken: string | undefined;
  statsWriteToken: string | undefined;
  dashboardReadToken: string | undefined;
  copy: CopyConfig | undefined;
  /** Read Cloudflare's client IP and country headers when the request came through Cloudflare. */
  trustCloudflare: boolean;
  /** Optional country database (DB-IP Lite or MaxMind GeoLite2, .mmdb). */
  geoDbPath: string | undefined;
  /** Whole months of raw events kept before they are rolled up and dropped. */
  retentionMonths: number;
  /** Unset means apps cannot ask for deletions (503). */
  posthog: PostHogConfig | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const statsToken = env.STATS_TOKEN;
  if (statsToken !== undefined && statsToken.length < 32) {
    throw new Error("STATS_TOKEN must be at least 32 characters");
  }
  const statsWriteToken = env.STATS_WRITE_TOKEN || undefined;
  if (
    statsWriteToken &&
    (!statsToken ||
      statsWriteToken.length < 32 ||
      statsToken === statsWriteToken)
  ) {
    throw new Error(
      "STATS_WRITE_TOKEN requires STATS_TOKEN and must be distinct and at least 32 characters",
    );
  }
  const dashboardReadToken = env.DASHBOARD_READ_TOKEN || undefined;
  if (
    dashboardReadToken &&
    (!statsToken ||
      dashboardReadToken.length < 32 ||
      dashboardReadToken === statsToken ||
      dashboardReadToken === statsWriteToken)
  ) {
    throw new Error(
      "DASHBOARD_READ_TOKEN requires STATS_TOKEN and must be distinct and at least 32 characters",
    );
  }
  const deletion = posthog(env);
  const key = env.POSTHOG_EXPORT_KEY;
  if (key && !deletion)
    throw new Error("POSTHOG_EXPORT_KEY requires deletion settings");
  const androidPublicFrom = env.ANDROID_PUBLIC_FROM
    ? new Date(env.ANDROID_PUBLIC_FROM)
    : undefined;
  if (androidPublicFrom && !Number.isFinite(+androidPublicFrom))
    throw new Error("Invalid ANDROID_PUBLIC_FROM");
  return {
    dashboardReadToken,
    statsWriteToken,
    copy: key && deletion ? { ...deletion, key, androidPublicFrom } : undefined,
    port: int(env.PORT, 8790),
    host: env.HOST ?? "0.0.0.0",
    databaseUrl,
    statsToken,
    trustCloudflare: env.TRUST_CLOUDFLARE !== "false",
    geoDbPath: env.GEO_DB_PATH === "" ? undefined : env.GEO_DB_PATH,
    retentionMonths: Math.max(1, int(env.RETENTION_MONTHS, 24)),
    posthog: deletion,
  };
}

function posthog(env: NodeJS.ProcessEnv): PostHogConfig | undefined {
  const { POSTHOG_PROJECT_ID: projectId, POSTHOG_DELETE_KEY: key } = env;
  if (!projectId && !key) return undefined;
  if (!projectId || !key) {
    throw new Error("Set both POSTHOG_PROJECT_ID and POSTHOG_DELETE_KEY");
  }
  return {
    host: env.POSTHOG_HOST ? env.POSTHOG_HOST : "https://eu.posthog.com",
    projectId,
    key,
  };
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n))
    throw new Error(`Expected an integer, got "${value}"`);
  return n;
}
