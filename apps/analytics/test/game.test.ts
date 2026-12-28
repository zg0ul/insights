import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createApp } from "../src/app.ts";
import { createDb, migrate } from "../src/db/client.ts";
import { createRateLimiter } from "../src/ingest/rate-limit.ts";
import { Metrics } from "../src/metrics.ts";
import { createSaltStore } from "../src/salts.ts";
import { createSiteRegistry } from "../src/sites.ts";

it("rejects short and reused dashboard credentials", () => {
  const env = {
    DATABASE_URL: "test",
    STATS_TOKEN: "r".repeat(32),
    STATS_WRITE_TOKEN: "w".repeat(32),
  };
  for (const token of ["short", env.STATS_TOKEN, env.STATS_WRITE_TOKEN]) {
    expect(() => loadConfig({ ...env, DASHBOARD_READ_TOKEN: token })).toThrow(
      /DASHBOARD_READ_TOKEN/,
    );
  }
});

const url = process.env.TEST_DATABASE_URL;
const base = "/api/v1/apps/suuuperxo";
const range = "from=2026-01-01&to=2026-01-03";
const id = "4f9a69a0-902e-4006-8cc5-f193874dfa70";
const code = "a".repeat(32);
const other = "aaaaaaaa" + "b".repeat(24);
const path = base + "/players/" + id;
describe.skipIf(!url)("private game reports", () => {
  const { sql, db } = createDb(url ?? "");
  const sites = createSiteRegistry(db, 0);
  const deps = {
    sites,
    salts: createSaltStore(db),
    push: () => undefined,
    metrics: new Metrics(),
    rateLimiter: createRateLimiter({ perMinute: 600, burst: 100 }),
    country: () => undefined,
    trustCloudflare: false,
    trackerScript: "",
    privateTrackerScript: "",
    socketAddress: () => undefined,
    ready: async () => true,
    stats: { sql, sites },
    statsToken: "read",
    statsWriteToken: "write",
    requestDeletion: async () => undefined,
    now: () => new Date("2026-01-03T00:00:00Z"),
  };
  const app = createApp(deps);
  const call = (
    url = base + "?" + range,
    method = "GET",
    token = "Bearer read",
    body?: string,
  ) =>
    app.request(url, {
      method,
      headers: { authorization: token, "content-type": "application/json" },
      body,
    });
  beforeAll(async () => {
    await migrate(sql);
  });
  afterAll(async () => {
    await sql.end();
  });
  beforeEach(async () => {
    await sql`truncate devices,deleted_devices cascade`;
    await sql`update apps set copied_until=null where id='suuuperxo'`;
  });

  it("requires a distinct write credential and an explicit bearer scheme", async () => {
    expect((await call(undefined, "GET", "read")).status).toBe(401);
    expect((await call(path, "DELETE")).status).toBe(401);
    expect((await call(path + "/exclude", "POST")).status).toBe(401);
    expect((await call(path, "GET", "Bearer write")).status).toBe(401);
  });

  it("gives the standalone dashboard its own read-only credential", async () => {
    const split = createApp({ ...deps, dashboardReadToken: "dashboard" });
    const read = (token: string, route: string, method = "GET") =>
      split.request(route, {
        method,
        headers: { authorization: "Bearer " + token },
      });
    expect((await read("dashboard", base + "?" + range)).status).toBe(200);
    expect((await read("dashboard", "/api/v1/overview?" + range)).status).toBe(
      200,
    );
    expect((await read("read", "/api/v1/overview?" + range)).status).toBe(200);
    expect((await read("read", base + "?" + range)).status).toBe(401);
    expect((await read("dashboard", path, "DELETE")).status).toBe(401);
    expect((await read("dashboard", path + "/exclude", "POST")).status).toBe(
      401,
    );
    expect((await read("write", base + "?" + range)).status).toBe(401);
    expect((await call(undefined, "GET", "Bearer dashboard")).status).toBe(401);
  });

  it("distinguishes missing sync from zero players and rejects bad filters", async () => {
    expect(await (await call()).json()).toEqual({ connected: false });
    expect((await call(base + "?" + range + "&q=" + code)).status).toBe(400);
    expect((await call(base + "?" + range + "&tz=bad")).status).toBe(400);
    expect((await call(base + "/players/invalid")).status).toBe(400);
    expect(
      (
        await call(
          base + "/events?" + range + "&event=progress&property=device",
        )
      ).status,
    ).toBe(400);
  });

  async function seed() {
    await sql`update apps set copied_until='2026-01-03T00:00:00Z' where id='suuuperxo'`;
    const best = {
      level: 3,
      xp: 20,
      coins: 1,
      puzzles: 0,
      wins: 1,
      achievements: ["winner"],
      items: ["red"],
    };
    await sql`insert into devices (app,id,device,first_seen,last_seen,state,best)
      values ('suuuperxo',${id},${code},'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',${JSON.stringify({ ...best, level: 1 })},${JSON.stringify(best)}),
      ('suuuperxo',gen_random_uuid(),${other},'2025-12-01T00:00:00Z','2026-01-01T00:00:00Z',null,null)`;
    await sql`insert into device_installs(app,device,install,first_seen) values
      ('suuuperxo',${code},repeat('c',32),'2026-01-01T00:00:00Z'),('suuuperxo',${code},repeat('d',32),'2026-01-02T00:00:00Z')`;
    await sql`insert into device_accounts(app,device,account,first_seen) values
      ('suuuperxo',${code},'guest','2026-01-01T00:00:00Z')`;
    let n = 0;
    async function event(
      name: string,
      match: string,
      time = "2026-01-01T00:00:00Z",
      props: Record<string, string> = {},
      device = code,
    ) {
      const properties = {
        match_id: match,
        opponent: "bot",
        variant: "classic",
        difficulty: "easy",
        match_type: "casual",
        ...props,
      };
      await sql`insert into app_events(app,device,event_id,install,happened_at,received_at,app_version,name,properties)
        values ('suuuperxo',${device},${String(++n)},repeat('c',32),${time},'2026-01-03T00:00:00Z','1',${name},${JSON.stringify(properties)})`;
    }
    await event("match_first_move", "won");
    await event("match_end", "won", "2026-01-03T00:00:00Z", { outcome: "win" });
    await event("match_first_move", "quit");
    await event("match_abandon", "quit");
    await event("match_first_move", "closed", "2026-01-02T00:00:00Z");
    await event("match_first_move", "pending", "2026-01-02T00:01Z", {
      opponent: "same_device",
    });
    await event("match_first_move", "practice", undefined, {
      match_type: "practice",
    });
    await event("match_imported", "import", "2025-01-01T00:00:00Z");
    for (const device of [code, other])
      await event(
        "match_start",
        "online",
        undefined,
        { opponent: "online" },
        device,
      );
  }

  it("pairs results across the boundary, handles exactly 24 hours, deduplicates online matches and keeps progress after reinstall", async () => {
    await seed();
    const response = await call(base + "?" + range + "&q=AAAAAAAA");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const raw = await response.text();
    expect(raw).not.toContain(code);
    expect(JSON.parse(raw)).toMatchObject({
      connected: true,
      players: 2,
      newPlayers: 1,
      active: 2,
      installs: 2,
      online: 1,
      earlier: 1,
      totalDevices: 2,
      games: {
        played: 4,
        finished: 1,
        won: 1,
        closed: 1,
        inProgress: 1,
        quit: 1,
      },
      difficulty: [{ label: "easy", played: 3, won: 1 }],
      daily: [
        { date: "2026-01-01", played: 2, active: 2 },
        { date: "2026-01-02", played: 2, active: 1 },
      ],
      levels: [
        { label: "1", count: 1 },
        { label: "2", count: 1 },
        { label: "3", count: 1 },
      ],
      achievements: [{ label: "winner", count: 1 }],
      items: [{ label: "red", count: 1 }],
    });
    const detail = await (await call(path)).text();
    expect(detail).not.toContain(code);
    expect(JSON.parse(detail)).toMatchObject({
      state: { level: 1 },
      best: { level: 3 },
      player: { code: "aaaaaaaa", games: 4, installs: 2 },
      accounts: [{ account: "guest" }],
      totalEvents: 9,
    });
    expect(
      await (
        await call(
          base + "/events?" + range + "&event=match_start&property=opponent",
        )
      ).json(),
    ).toMatchObject({ counts: [{ label: "online", count: 2 }] });
  });

  it("breaks down both normalized restore outcomes", async () => {
    await seed();
    await sql`insert into app_events(app,device,event_id,install,happened_at,received_at,name,properties)
      select 'suuuperxo', ${code}, 'restore-' || n, repeat('c',32), '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z',
             'restore_completed', jsonb_build_object('restored',n)
      from generate_series(0,1) n`;
    const result = await call(
      base + "/events?" + range + "&event=restore_completed&property=restored",
    );
    expect(await result.json()).toMatchObject({
      counts: [
        { label: "0", count: 1 },
        { label: "1", count: 1 },
      ],
    });
  });

  it("keeps imported games out of activity and zero-fills partial calendar days", async () => {
    await seed();
    const data = await call(
      base + "?from=2025-01-01&to=2025-01-02&tz=Asia/Amman&offset=50",
    );
    expect(await data.json()).toMatchObject({
      earlier: 1,
      active: 0,
      newPlayers: 0,
      online: 0,
      totalDevices: 2,
      devices: [],
      daily: [
        { date: "2025-01-01", played: 0, active: 0 },
        { date: "2025-01-02", played: 0, active: 0 },
      ],
    });
  });

  it("keeps the local copy when remote deletion is unavailable", async () => {
    await seed();
    const readOnly = createApp({ ...deps, requestDeletion: undefined });
    const response = await readOnly.request(path, {
      method: "DELETE",
      headers: { authorization: "Bearer write" },
    });
    expect(response.status).toBe(503);
    expect(await (await call(path)).json()).toMatchObject({ totalEvents: 9 });
    expect(await sql`select 1 from deleted_devices`).toHaveLength(0);
  });

  it("excludes from player totals, retains usage and detail, and deletes by unique id", async () => {
    await seed();
    expect(
      (
        await call(
          path + "/exclude",
          "POST",
          "Bearer write",
          '{"excluded":"false"}',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          path + "/exclude",
          "POST",
          "Bearer write",
          '{"excluded":true}',
        )
      ).status,
    ).toBe(204);
    expect(await (await call()).json()).toMatchObject({
      players: 1,
      monthlyEvents: 10,
      newPlayers: 0,
      active: 1,
      installs: 0,
      earlier: 0,
      games: { played: 0 },
      levels: [],
      items: [],
    });
    expect(
      await (await call("/api/v1/overview?" + range)).json(),
    ).toMatchObject({ apps: [{ players: 1 }] });
    expect(await (await call(path)).json()).toMatchObject({
      player: { excluded: true },
    });
    expect((await call(path, "DELETE", "Bearer write")).status).toBe(204);
    expect((await call(path)).status).toBe(404);
    expect(await (await call()).json()).toMatchObject({ players: 1 });
  });
});
