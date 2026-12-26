import { Hono } from "hono";
import type { Sql } from "../db/client.ts";
import type { SiteRegistry } from "../sites.ts";
import { firstSeen, history, report, summary } from "./queries.ts";

export interface StatsApi {
  sql: Sql;
  sites: SiteRegistry;
}

const MAX_RANGE_MS = 400 * 86_400_000;
const ZONES = new Set(Intl.supportedValuesOf("timeZone").concat("UTC"));

/** Read API for the Insights page. Mounted under /api/v1 behind a bearer token. */
export function statsRoutes({ sql, sites }: StatsApi) {
  const app = new Hono();

  app.get("/sites", async (c) =>
    c.json({
      sites: (await sites.list()).map(({ id, name }) => ({ id, name })),
    }),
  );

  // GET /stats?site=zg0ul.com&from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00Z&tz=Asia/Amman
  app.get("/stats", async (c) => {
    const site = c.req.query("site") ?? "";
    const from = new Date(c.req.query("from") ?? "");
    const to = new Date(c.req.query("to") ?? "");
    const tz = c.req.query("tz") ?? "UTC";
    if (!(await sites.get(site))) return c.json({ error: "unknown site" }, 404);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      to <= from
    ) {
      return c.json(
        { error: "from and to must be ISO times with from < to" },
        400,
      );
    }
    if (to.getTime() - from.getTime() > MAX_RANGE_MS)
      return c.json({ error: "range too long" }, 400);
    if (!ZONES.has(tz)) return c.json({ error: "unknown time zone" }, 400);

    const length = to.getTime() - from.getTime();
    const bucket = length <= 2 * 86_400_000 ? "hour" : "day";
    const before = new Date(from.getTime() - length);
    const [current, previous, since] = await Promise.all([
      report(sql, { site, from, to, tz, bucket }),
      summary(sql, { site, from: before, to: from }),
      firstSeen(sql, site),
    ]);
    const previousComplete = since !== null && new Date(since) <= before;
    return c.json(
      {
        site,
        from,
        to,
        tz,
        bucket,
        ...current,
        previous,
        since,
        previousComplete,
      },
      200,
      { "cache-control": "no-store" },
    );
  });

  // Daily totals kept after raw events are dropped.
  app.get("/history", async (c) => {
    const site = c.req.query("site") ?? "";
    if (!(await sites.get(site))) return c.json({ error: "unknown site" }, 404);
    return c.json({ site, ...(await history(sql, site)) });
  });

  return app;
}
