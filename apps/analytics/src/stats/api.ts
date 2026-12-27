import { Hono, type Context } from "hono";
import type { Sql } from "../db/client.ts";
import type { SiteRegistry } from "../sites.ts";
import { firstSeen, history, report, summary, type Range } from "./queries.ts";

export interface StatsApi {
  sql: Sql;
  sites: SiteRegistry;
}

const MAX_RANGE_MS = 400 * 86_400_000;
const ZONES = new Set(Intl.supportedValuesOf("timeZone").concat("UTC"));

/** The from and to of a request, or why they can't be used. */
function parseRange(c: Context): { from: Date; to: Date } | { error: string } {
  const from = new Date(c.req.query("from") ?? "");
  const to = new Date(c.req.query("to") ?? "");
  // Also false when either is not a date.
  if (!(from < to))
    return { error: "from and to must be ISO times with from < to" };
  if (to.getTime() - from.getTime() > MAX_RANGE_MS)
    return { error: "range too long" };
  return { from, to };
}

/** The equally long period before the range, and whether the site has data for all of it. */
async function comparison(sql: Sql, { site, from, to }: Range) {
  const before = new Date(2 * from.getTime() - to.getTime());
  const [previous, since] = await Promise.all([
    summary(sql, { site, from: before, to: from }),
    firstSeen(sql, site),
  ]);
  const previousComplete = since !== null && new Date(since) <= before;
  return { previous, since, previousComplete };
}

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
    const tz = c.req.query("tz") ?? "UTC";
    if (!(await sites.get(site))) return c.json({ error: "unknown site" }, 404);
    const range = parseRange(c);
    if ("error" in range) return c.json(range, 400);
    if (!ZONES.has(tz)) return c.json({ error: "unknown time zone" }, 400);

    const { from, to } = range;
    const bucket =
      to.getTime() - from.getTime() <= 2 * 86_400_000 ? "hour" : "day";
    const [current, compared] = await Promise.all([
      report(sql, { site, from, to, tz, bucket }),
      comparison(sql, { site, from, to }),
    ]);
    return c.json(
      { site, from, to, tz, bucket, ...current, ...compared },
      200,
      {
        "cache-control": "no-store",
      },
    );
  });

  // GET /overview?from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00Z
  app.get("/overview", async (c) => {
    const range = parseRange(c);
    if ("error" in range) return c.json(range, 400);
    const rows = await Promise.all(
      (await sites.list()).map(async ({ id, name }) => {
        const [current, compared] = await Promise.all([
          summary(sql, { site: id, ...range }),
          comparison(sql, { site: id, ...range }),
        ]);
        return { id, name, summary: current, ...compared };
      }),
    );
    return c.json({ ...range, sites: rows }, 200, {
      "cache-control": "no-store",
    });
  });

  // Daily totals kept after raw events are dropped.
  app.get("/history", async (c) => {
    const site = c.req.query("site") ?? "";
    if (!(await sites.get(site))) return c.json({ error: "unknown site" }, 404);
    return c.json({ site, ...(await history(sql, site)) });
  });

  return app;
}
