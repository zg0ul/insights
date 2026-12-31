import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isbot } from "isbot";
import { allowsLegacyRead } from "./products/index.ts";
import { EventType } from "./db/schema.ts";
import type { EventRow } from "./db/schema.ts";
import { isDeviceCode } from "./deletions.ts";
import { clientInfo } from "./ingest/client-ip.ts";
import {
  browser,
  campaign,
  cleanPath,
  cleanTarget,
  device,
  os,
  referrerHost,
} from "./ingest/enrich.ts";
import type { CountryLookup } from "./ingest/geo.ts";
import { parsePayload } from "./ingest/payload.ts";
import type { RateLimiter } from "./ingest/rate-limit.ts";
import type { Metrics } from "./metrics.ts";
import type { SaltStore } from "./salts.ts";
import { visitorCode } from "./salts.ts";
import { hostAllowed } from "./sites.ts";
import type { SiteRegistry } from "./sites.ts";
import type { StatsApi } from "./stats/api.ts";
import { statsRoutes } from "./stats/api.ts";

export interface AppDeps {
  sites: SiteRegistry;
  salts: SaltStore;
  push: (row: EventRow) => void;
  metrics: Metrics;
  rateLimiter: RateLimiter;
  country: CountryLookup;
  trustCloudflare: boolean;
  trackerScript: string;
  privateTrackerScript: string;
  /** Address of the TCP peer (Traefik in production). */
  socketAddress: (c: Context) => string | undefined;
  ready: () => Promise<boolean>;
  stats: StatsApi | undefined;
  statsToken: string | undefined;
  statsWriteToken?: string | undefined;
  dashboardReadToken?: string | undefined;
  /** Saves an app player's deletion request. Undefined when nothing could carry it out. */
  requestDeletion: ((code: string) => Promise<void>) | undefined;
  now?: () => Date;
}

export function createApp(deps: AppDeps) {
  const { metrics } = deps;
  const now = deps.now ?? (() => new Date());
  const app = new Hono();

  // Public, through each site's own address (Traefik routes <site>/_i/*).
  const serveScript = (script: string) => (c: Context) =>
    c.body(script, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=3600, stale-while-revalidate=86400",
      "x-content-type-options": "nosniff",
    });
  app.get("/_i/s.js", serveScript(deps.trackerScript));
  app.get("/_i/private.js", serveScript(deps.privateTrackerScript));

  app.post(
    "/_i/e",
    bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.body(null, 413) }),
    async (c) => {
      metrics.inc("received");
      // Always the same empty answer, so a sender can't learn what was dropped.
      const done = () => c.body(null, 204);

      const userAgent = c.req.header("user-agent") ?? "";
      if (!userAgent || isbot(userAgent)) {
        metrics.inc("dropped_bot");
        return done();
      }

      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        body = undefined;
      }
      const payload = parsePayload(body);
      if (!payload) {
        metrics.inc("dropped_invalid");
        return c.body(null, 400);
      }

      const site = await deps.sites.get(payload.site);
      if (!site) {
        metrics.inc("dropped_unknown_site");
        return done();
      }
      // The page must be on the site, and so must the page that sent it when
      // the browser says (it always does for POST). Hostnames only: a port
      // (local development, a staging port) doesn't make it another site.
      const origin = c.req.header("origin");
      if (
        !hostAllowed(site.hosts, payload.url.hostname) ||
        (origin && !originAllowed(site.hosts, origin))
      ) {
        metrics.inc("dropped_host");
        return done();
      }

      const client = clientInfo(
        c.req.raw.headers,
        deps.socketAddress(c),
        deps.trustCloudflare,
      );
      if (!deps.rateLimiter.allow(client.ip)) {
        metrics.inc("dropped_rate");
        return done();
      }

      const ts = now();
      const visitor = visitorCode(
        await deps.salts.get(ts),
        site.id,
        client.ip,
        userAgent,
      );
      const row: EventRow = {
        ts,
        siteId: site.id,
        type: EventType[payload.type],
        visitor,
        pageviewId: payload.pageviewId,
        path: cleanPath(payload.url, site.pathMasks),
      };

      if (payload.type === "pageview") {
        const utm = campaign(payload.url);
        Object.assign(row, {
          referrerHost: referrerHost(payload.referrer, site.hosts),
          utmSource: utm.source,
          utmMedium: utm.medium,
          utmCampaign: utm.campaign,
          country: client.country ?? deps.country(client.ip),
          region: client.region,
          city: client.city,
          language: payload.language,
          device: device(payload.screenWidth, userAgent),
          browser: browser(userAgent),
          os: os(userAgent),
        });
      } else if (payload.type === "engagement") {
        row.engagedMs = payload.engagedMs;
        row.scrollDepth = payload.scrollDepth;
      } else {
        row.name = payload.name;
        row.props = cleanTarget(payload.props, payload.url, site);
      }

      deps.push(row);
      return done();
    },
  );

  // Public, for apps: a player deletes what they shared. 200 means the request
  // is saved, so the app may stop asking.
  app.post(
    "/_i/app/v1/delete",
    bodyLimit({ maxSize: 1024, onError: (c) => c.body(null, 413) }),
    async (c) => {
      const client = clientInfo(
        c.req.raw.headers,
        deps.socketAddress(c),
        deps.trustCloudflare,
      );
      if (!deps.rateLimiter.allow(client.ip)) return c.body(null, 429);
      let device: unknown;
      try {
        device = (await c.req.json<{ device?: unknown } | null>())?.device;
      } catch {
        device = undefined;
      }
      if (!isDeviceCode(device)) return c.body(null, 400);
      if (!deps.requestDeletion) return c.body(null, 503);
      try {
        await deps.requestDeletion(device);
      } catch {
        // The error would name the code, so it is not logged.
        metrics.inc("deletion_not_saved");
        return c.body(null, 503);
      }
      return c.body(null, 200);
    },
  );

  // Internal: not routed from the sites.
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.get("/readyz", async (c) =>
    (await deps.ready())
      ? c.json({ status: "ready" })
      : c.json({ status: "not_ready" }, 503),
  );
  app.get("/metrics", (c) =>
    c.text(metrics.render(), 200, {
      "content-type": "text/plain; version=0.0.4",
    }),
  );

  if (deps.stats && deps.statsToken) {
    const read = Buffer.from("Bearer " + deps.statsToken);
    const dashboard = deps.dashboardReadToken
      ? Buffer.from("Bearer " + deps.dashboardReadToken)
      : null;
    const websitePaths = new Set([
      "/api/v1/sites",
      "/api/v1/stats",
      "/api/v1/history",
      "/api/v1/overview",
    ]);
    const write =
      deps.statsWriteToken && deps.statsWriteToken !== deps.statsToken
        ? Buffer.from("Bearer " + deps.statsWriteToken)
        : null;
    app.use("/api/v1/*", async (c, next) => {
      c.header("cache-control", "no-store");
      const given = Buffer.from(c.req.header("authorization") ?? "");
      const matches = (token: Buffer | null) =>
        given.length === token?.length && timingSafeEqual(given, token);
      // Preserve legacy production access only. Test players always
      // require the dedicated dashboard credential.
      const legacyGame = !dashboard && allowsLegacyRead(c.req.path);
      const authorized = ["GET", "HEAD"].includes(c.req.method)
        ? matches(dashboard) ||
          ((legacyGame || websitePaths.has(c.req.path)) && matches(read))
        : matches(write);
      if (!authorized) {
        return c.json({ error: "unauthorized" }, 401);
      }
      await next();
    });
    app.route(
      "/api/v1",
      statsRoutes(deps.stats, now, Boolean(deps.requestDeletion)),
    );
  }

  return app;
}

function originAllowed(hosts: readonly string[], origin: string): boolean {
  try {
    return hostAllowed(hosts, new URL(origin).hostname);
  } catch {
    return false;
  }
}
