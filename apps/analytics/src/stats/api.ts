import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { productReports } from "../products/index.ts";
import { parseRange, ZONES } from "./range.ts";
import type { Sql } from "../db/client.ts";
import { parseSite, type SiteRegistry } from "../sites.ts";
import { firstSeen, history, report, summary, type Range } from "./queries.ts";

export interface StatsApi {
  sql: Sql;
  sites: SiteRegistry;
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
export function statsRoutes(
  { sql, sites }: StatsApi,
  now: () => Date = () => new Date(),
  deletionEnabled = false,
) {
  const app = new Hono();

  app.get("/sites", async (c) =>
    c.json({
      sites: (await sites.list()).map(({ id, name }) => ({ id, name })),
    }),
  );

  // Adds only, so a typo can't change a site that is already counted.
  app.post("/sites", bodyLimit({ maxSize: 8192 }), async (c) => {
    const site = parseSite(await c.req.json().catch(() => null));
    if (!site) return c.json({ error: "invalid site" }, 400);
    return (await sites.add(site))
      ? c.body(null, 204)
      : c.json({ error: "site exists" }, 409);
  });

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
    const apps = await Promise.all(
      productReports.map((product) => product.overview(sql, range)),
    );
    return c.json({ ...range, sites: rows, apps }, 200, {
      "cache-control": "no-store",
    });
  });

  // Daily totals kept after raw events are dropped.
  app.get("/history", async (c) => {
    const site = c.req.query("site") ?? "";
    if (!(await sites.get(site))) return c.json({ error: "unknown site" }, 404);
    return c.json({ site, ...(await history(sql, site)) });
  });

  for (const product of productReports) {
    app.route("/apps", product.reports(sql, now, deletionEnabled));
  }
  return app;
}
