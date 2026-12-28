import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { copyEvents } from "./app-data/copy.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createDb, migrate } from "./db/client.ts";
import { events } from "./db/schema.ts";
import { requestDeletion, sendDeletions } from "./deletions.ts";
import { loadCountryLookup } from "./ingest/geo.ts";
import { createRateLimiter } from "./ingest/rate-limit.ts";
import { runJobs } from "./jobs.ts";
import { Metrics } from "./metrics.ts";
import { createSaltStore } from "./salts.ts";
import { createSiteRegistry } from "./sites.ts";
import { createWriter } from "./writer.ts";

const log = (message: string, extra?: unknown) => {
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      message,
      ...(extra ? { extra } : {}),
    }),
  );
};

const config = loadConfig();
const { sql, db } = createDb(config.databaseUrl);

const applied = await migrate(sql);
if (applied.length) log("migrations applied", applied);

const metrics = new Metrics();
const rateLimiter = createRateLimiter({ perMinute: 120, burst: 60 });
metrics.gauge("rate_limited_ips", rateLimiter.size);
const writer = createWriter({
  insert: async (rows) => {
    await db.insert(events).values(rows);
  },
  metrics,
  log: (message, error) => {
    log(message, String(error));
  },
});

const saltStore = createSaltStore(db);
const jobs = async () => {
  try {
    const now = new Date();
    // Last month's secret goes as soon as the month ends, from the database
    // and from memory.
    const forgotten = await saltStore.forgetOld(now);
    if (forgotten) log("forgot old visitor secrets", forgotten);
    const result = await runJobs(sql, {
      now,
      retentionMonths: config.retentionMonths,
    });
    if (result.createdPartitions.length || result.droppedPartitions.length) {
      log("jobs", result);
    }
  } catch (error) {
    log("jobs failed", String(error));
  }
  if (!config.posthog) return;
  try {
    const deleted = await sendDeletions(sql, config.posthog, new Date());
    if (deleted) log("deleted app players", deleted);
  } catch {
    log("app deletions failed");
  }
};
await jobs();

const trackerScript = await readFile(
  new URL(import.meta.resolve("@insights/tracker/s.js")),
  "utf8",
);

const privateTrackerScript = await readFile(
  new URL(import.meta.resolve("@insights/tracker/private.js")),
  "utf8",
);

const siteRegistry = createSiteRegistry(db);
const app = createApp({
  sites: siteRegistry,
  salts: saltStore,
  push: (row) => {
    writer.push(row);
  },
  metrics,
  rateLimiter,
  country: await loadCountryLookup(config.geoDbPath),
  trustCloudflare: config.trustCloudflare,
  trackerScript,
  privateTrackerScript,
  socketAddress: (c) => getConnInfo(c).remote.address,
  ready: async () => {
    try {
      await sql`select 1`.execute();
      return true;
    } catch {
      return false;
    }
  },
  stats: { sql, sites: siteRegistry },
  statsToken: config.statsToken,
  dashboardReadToken: config.dashboardReadToken,
  statsWriteToken: config.statsWriteToken,
  requestDeletion: config.posthog
    ? (code) => requestDeletion(sql, code)
    : undefined,
});

writer.start();
// Backfills may take minutes. Never delay the web server or overlap runs.
let copying = false;
async function copy() {
  if (!config.copy || copying) return;
  copying = true;
  try {
    await copyEvents(sql, config.copy, new Date());
  } catch {
    // Response and database errors may contain device codes or signed URLs.
    log("app copy failed");
  } finally {
    copying = false;
  }
}
void copy();
const timers = [
  setInterval(() => void copy(), 60 * 60_000),
  setInterval(() => void jobs(), 60 * 60_000),
  setInterval(() => {
    rateLimiter.sweep();
  }, 5 * 60_000),
];

const server = serve(
  { fetch: app.fetch, port: config.port, hostname: config.host },
  (info) => {
    log("listening", {
      port: info.port,
      statsApi: Boolean(config.statsToken),
      geo: Boolean(config.geoDbPath),
    });
  },
);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log("stopping", { signal, queued: writer.size() });
  for (const t of timers) clearInterval(t);
  server.close();
  await writer.stop();
  await sql.end({ timeout: 5 });
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
