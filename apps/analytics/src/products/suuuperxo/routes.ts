import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { productionGame, catalogs, streams, type GameId } from "./product.ts";
import { requestDeletionById } from "../../deletions.ts";
import type { Sql } from "../../db/client.ts";
import { ZONES, parseRange } from "../../stats/range.ts";
import {
  gameReport,
  properties,
  playerDetail,
  eventCounts,
  gameSummary,
} from "./reports.ts";

export async function overview(sql: Sql, period: { from: Date; to: Date }) {
  return {
    id: productionGame,
    name: "suuuperXO",
    ...(await gameSummary(sql, productionGame, period)),
  };
}
export function reports(sql: Sql, now: () => Date, deletionEnabled: boolean) {
  const app = new Hono();
  for (const stream of streams) {
    const path =
      stream.environment === "production" || stream.environment === "legacy"
        ? stream.id
        : productionGame + "/environments/" + stream.environment;
    app.route("/" + path, gameRoutes(sql, stream.id, now, deletionEnabled));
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
    if (
      !catalogs.some((c) => c.hasField(event, property)) ||
      !properties.has(property)
    )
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
    return (await requestDeletionById(sql, c.req.param("id"), appId))
      ? c.body(null, 204)
      : c.notFound();
  });
  return app;
}

// The old portfolio credential predates the dedicated dashboard key.
// Never grant it access to new products or nested environment reports.
export function allowsLegacyRead(path: string) {
  return /^\/api\/v1\/apps\/suuuperxo(?:\/(?:events|players\/[a-fA-F0-9-]+))?$/.test(
    path,
  );
}
