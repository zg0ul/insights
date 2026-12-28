import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { gameIds, productionGame, type GameId } from "../app-data/games.ts";
import { hasField } from "../app-data/event.ts";
import { requestDeletionById } from "../deletions.ts";
import {
  gameSummary,
  gameReport,
  eventCounts,
  properties,
  playerDetail,
} from "./game.ts";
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
    const apps = [
      {
        id: productionGame,
        name: "suuuperXO",
        ...(await gameSummary(sql, productionGame, range)),
      },
    ];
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

  for (const appId of gameIds) {
    app.route(`/apps/${appId}`, gameRoutes(sql, appId, now, deletionEnabled));
  }
  return app;
}

function gameRoutes(
  sql: Sql,
  appId: GameId,
  now: () => Date,
  deletionEnabled: boolean,
) {
  const app = new Hono();
  // Database errors may include parameters. Keep them out of logs and responses.
  app.onError((_error, c) => c.json({ error: "game data unavailable" }, 503));
  app.get("/", async (c) => {
    const period = parseRange(c);
    if ("error" in period) return c.json(period, 400);
    const {
      tz = "UTC",
      q = "",
      excluded = "false",
      offset = "0",
    } = c.req.query();
    if (
      !ZONES.has(tz) ||
      !/^[a-f0-9]{0,8}$/i.test(q) ||
      !["true", "false"].includes(excluded) ||
      !/^\d{1,9}$/.test(offset)
    )
      return c.json({ error: "invalid filters" }, 400);
    // Ensure the player list, totals and trends all see the same copy.
    const data = await sql.begin(
      "isolation level repeatable read read only",
      (tx) =>
        gameReport(
          tx,
          appId,
          period,
          tz,
          {
            q: q.toLowerCase(),
            excluded: excluded === "true",
            offset: Number(offset),
          },
          now(),
        ),
    );
    return c.json(data);
  });
  app.get("/events", async (c) => {
    const period = parseRange(c);
    if ("error" in period) return c.json(period, 400);
    const { event = "", property = "" } = c.req.query();
    if (!hasField(event, property) || !properties.has(property))
      return c.json({ error: "invalid event or property" }, 400);
    const [app] = await sql`select copied_until from apps where id=${appId}`;
    if (!app?.copied_until) return c.json({ connected: false });
    return c.json({
      connected: true,
      counts: await eventCounts(sql, appId, period, event, property),
    });
  });
  const player = "/players/:id";
  app.use("/players/:id/*", async (c, next) => {
    const id = c.req.param("id");
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id))
      return c.json({ error: "invalid player" }, 400);
    await next();
  });
  app.get(player, async (c) => {
    const offset = c.req.query("offset") ?? "0";
    if (!/^\d{1,9}$/.test(offset))
      return c.json({ error: "invalid offset" }, 400);
    const data = await sql.begin(
      "isolation level repeatable read read only",
      (tx) => playerDetail(tx, appId, c.req.param("id"), Number(offset), now()),
    );
    return data ? c.json(data) : c.notFound();
  });
  if (appId !== productionGame) return app;

  app.post("/players/:id/exclude", bodyLimit({ maxSize: 1024 }), async (c) => {
    const input = await c.req.json<{ excluded?: unknown }>().catch(() => null);
    if (typeof input?.excluded !== "boolean")
      return c.json({ error: "expected excluded boolean" }, 400);
    const result =
      await sql`update devices set excluded=${input.excluded} where app=${appId} and id=${c.req.param("id")}`;
    return result.count ? c.body(null, 204) : c.notFound();
  });
  app.delete(player, async (c) => {
    if (!deletionEnabled) return c.body(null, 503);
    return (await requestDeletionById(sql, c.req.param("id")))
      ? c.body(null, 204)
      : c.notFound();
  });
  return app;
}
