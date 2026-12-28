import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { loadConfig } from "../src/config.ts";
import { createDb, migrate } from "../src/db/client.ts";
import {
  requestDeletion,
  requestDeletionById,
  sendDeletions,
} from "../src/deletions.ts";
import { compileCatalog } from "../src/app-data/catalog.ts";
import { translate } from "./support/translate.ts";
import { registeredProducts } from "../src/products/index.ts";
import { copyEvents } from "../src/app-data/copy.ts";

const posthog = {
  products: registeredProducts(),
  host: "https://example.test",
  projectId: "7",
  key: "export",
};
const device = "a".repeat(32);
const match = {
  match_id: "game1",
  opponent: "bot",
  match_type: "casual",
  variant: "classic",
  time_control: "untimed",
};
const first = new Date("2026-12-27T12:00:00Z");
const later = new Date("2026-12-27T13:00:00Z");
function event(
  uuid: string,
  props: Record<string, unknown> = {},
  name = "progress",
) {
  return {
    event: name,
    uuid,
    timestamp: first.toISOString(),
    created_at: first.toISOString(),
    properties: {
      app: "suuuperxo",
      device,
      install: "b".repeat(32),
      account: "guest",
      schema: 1,
      $os_name: "Android",
      $os_version: "16",
      $geoip_country_code: "JO",
      $device_name: "secret",
      level: 1,
      xp: 10,
      coins: 9,
      wins: 0,
      puzzles: 0,
      achievements: ["one"],
      items: [],
      ...props,
    },
  };
}
function fake(files: string[]) {
  const ranges: { data_interval_start: string; data_interval_end: string }[] =
    [];
  const request: typeof fetch = async (url, init) => {
    if (typeof url !== "string") throw new Error("Expected URL");
    const path = url;
    if (path.startsWith("https://files.test/")) {
      expect(init?.headers).toBeUndefined();
      return new Response(files[Number(path.split("/").pop())]);
    }
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer export",
    );
    if (init?.method === "POST") {
      expect(path).toBe(
        "https://example.test/api/projects/7/file_download_batch_exports/",
      );
      const body = JSON.parse(init.body as string) as (typeof ranges)[number];
      expect(body).toMatchObject({
        model: "events",
        file: { format: "JSONLines" },
      });
      ranges.push(body);
      return Response.json({ id: "run" }, { status: 202 });
    }
    if (path.endsWith("/run/"))
      return Response.json({
        status: "Completed",
        files: files.map((_, i) => String(i)),
      });
    const id = /run\/download\/(\d+)\/$/.exec(path)?.[1];
    if (!id) throw new Error("Unexpected URL");
    return Response.redirect("https://files.test/" + id);
  };
  return { ranges, request };
}

it("rejects device codes smuggled into reportable fields", () => {
  expect(translate(event("a", { account: "guest-" + device }))).toBeNull();
  expect(translate(event("b", { items: [device] }))).toBeNull();
  expect(
    translate(
      event("c", { ...match, rematch: false, match_id: device }, "match_start"),
    ),
  ).toBeNull();
});
it("stores only catalogued fields and normalizes game flags", () => {
  expect(
    translate(
      event("a", { ...match, rematch: false, restored: true }, "match_start"),
    )?.properties,
  ).toEqual({ ...match, rematch: 0 });
  expect(
    translate(
      event("b", { today: true, hinted: false, win_in: 3 }, "puzzle_solved"),
    )?.properties,
  ).toEqual({ today: 1, hinted: 0, win_in: 3 });
  expect(
    translate(event("c", { ...match, accept: true }, "rematch_vote"))
      ?.properties,
  ).toMatchObject({ accept: 1 });
  expect(
    translate(event("d", { restored: false }, "restore_completed"))?.properties,
  ).toEqual({ restored: 0 });
});
it("rejects unknown events, types, enum values and missing required fields", () => {
  expect(translate(event("e", {}, "app_opne"))).toBeNull();
  expect(
    translate(event("e", { ...match, rematch: 1 }, "match_start")),
  ).toBeNull();
  expect(
    translate(event("e", { ...match, variant: "bogus" }, "match_first_move")),
  ).toBeNull();
  expect(
    translate(event("e", { ...match, outcome: "win" }, "match_end")),
  ).toBeNull();
});
it("keeps the win if a phone clock change makes the optional duration negative", () => {
  const result = { ...match, outcome: "win", moves: 31, reason: "board_win" };
  expect(
    translate(
      event("won", { ...result, duration_s: -5, difficulty: 42 }, "match_end"),
    )?.properties,
  ).toEqual(result);
});
it("normalizes timestamps without losing the order of events within a millisecond", () => {
  const row = {
    ...event("fraction"),
    timestamp: "2026-12-27T14:00:00.123456+02:00",
  };
  expect(translate(row)?.recorded).toBe("2026-12-27T12:00:00.123456Z");
});
it("requires deletion support for exports and separate credentials for writes", () => {
  const env = { DATABASE_URL: "dummy", STATS_TOKEN: "x".repeat(32) };
  expect(loadConfig(env).copy).toBeUndefined();
  expect(() => loadConfig({ ...env, POSTHOG_EXPORT_KEY: "key" })).toThrow();
  expect(() =>
    loadConfig({ ...env, STATS_WRITE_TOKEN: env.STATS_TOKEN }),
  ).toThrow();
  expect(() => loadConfig({ ...env, STATS_WRITE_TOKEN: "short" })).toThrow();
  expect(
    loadConfig({
      ...env,
      POSTHOG_PROJECT_ID: "7",
      POSTHOG_DELETE_KEY: "delete",
      POSTHOG_EXPORT_KEY: "export",
    }).copy?.key,
  ).toBe("export");
});
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("app copy", () => {
  const { sql } = createDb(url ?? "");
  beforeAll(async () => {
    await migrate(sql);
  });
  beforeEach(async () => {
    await sql`truncate devices,deleted_devices cascade`;
    await sql`update apps set copied_until=null`;
  });
  afterAll(async () => {
    await sql.end();
  });
  const cursor = async () =>
    (
      await sql<
        { copied_until: string | null }[]
      >`select copied_until from apps where id='suuuperxo'`
    )[0]?.copied_until;
  it("ignores unrelated apps, deduplicates overlap and keeps late progress out of current state", async () => {
    const old = {
      ...event("old", {
        install: "c".repeat(32),
        level: 8,
        achievements: ["two"],
        items: ["crown"],
        $os_version: "12",
      }),
      timestamp: "2026-12-23T00:00:00Z",
    };
    const imported = event(
      "a",
      { ...match, outcome: "win", played_at: "2026-02-02T00:00:00Z" },
      "match_imported",
    );
    const files = [
      JSON.stringify(event("current")),
      [
        old,
        imported,
        { ...imported, uuid: "b" },
        event("test", { app: "unrelated" }),
      ]
        .map((x) => JSON.stringify(x))
        .join("\n"),
    ];
    const { ranges, request } = fake(files);
    await copyEvents(sql, posthog, first, request);
    await copyEvents(sql, posthog, later, request);
    expect(Date.parse(ranges[1]?.data_interval_start ?? "")).toBeLessThan(
      +first,
    );
    expect(new Date(String(await cursor()))).toEqual(later);
    expect(await sql`select * from devices`).toMatchObject([
      {
        device,
        platform: "Android",
        os_version: "16",
        country: "JO",
        excluded: true,
        first_seen: expect.stringContaining("2026-12-23") as unknown,
        state: { level: 1 },
        best: { level: 8, achievements: ["one", "two"], items: ["crown"] },
      },
    ]);
    expect(await sql`select * from device_installs`).toHaveLength(2);
    expect(await sql`select * from device_accounts`).toHaveLength(1);
    const rows = await sql`select * from app_events order by event_id`;
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      event_id: "import:game1",
      happened_at: expect.stringContaining("2026-02-02") as unknown,
    });
    expect(JSON.stringify(rows)).not.toContain("secret");
  });
  it("replays identity and exclusion checks without repeating a committed product update", async () => {
    const products = registeredProducts();
    const game = products[0];
    if (!game) throw new Error("Missing product");
    const identity = vi.spyOn(game, "identity");
    const exclude = vi.spyOn(game, "exclude");
    const afterInsert = vi.spyOn(game, "afterInsert");
    const { request } = fake([JSON.stringify(event("overlap"))]);
    for (const until of [first, later]) {
      await copyEvents(sql, { ...posthog, products }, until, request);
    }
    expect(identity).toHaveBeenCalledTimes(2);
    expect(exclude).toHaveBeenCalledTimes(2);
    expect(afterInsert).toHaveBeenCalledTimes(1);
  });
  it("rolls back a failed product update with its event and retries once", async () => {
    const { request } = fake([JSON.stringify(event("retry"))]);
    const product = posthog.products[0];
    if (!product) throw new Error("Missing product");
    const failing = {
      ...product,
      afterInsert: async () => {
        throw new Error("projection failed");
      },
    };
    await expect(
      copyEvents(sql, { ...posthog, products: [failing] }, first, request),
    ).rejects.toThrow("projection failed");
    expect(await cursor()).toBeNull();
    expect(await sql`select event_id from app_events`).toHaveLength(0);
    expect(await sql`select id from devices`).toHaveLength(0);
    await copyEvents(sql, posthog, first, request);
    expect(await sql`select state->'level' as level from devices`).toEqual([
      { level: 1 },
    ]);
  });
  it("imports a second product without inheriting game event, progress or Android rules", async () => {
    const catalog = compileCatalog({
      version: 1,
      events: { progress: { required: { pages: "count" } } },
      enums: {},
    });
    const reader = {
      id: "reader",
      copyFrom: new Date("2026-12-27T11:59:00Z"),
      streams: [{ id: "reader", environment: "production" }] as const,
      catalogs: [catalog],
    };
    await sql`insert into apps(id,product,environment,name) values ('reader','reader','production','Reader')`;
    try {
      const rows = [
        event("same"),
        event("same", { app: "reader", environment: "production", pages: 4 }),
        event(
          "unknown",
          { app: "reader", environment: "production" },
          "app_open",
        ),
      ];
      const config = { ...posthog, products: [...posthog.products, reader] };
      const initial = fake([rows.map((row) => JSON.stringify(row)).join("\n")]);
      await copyEvents(sql, config, first, initial.request);
      expect(initial.ranges.map((r) => r.data_interval_start).sort()).toEqual([
        "2026-12-26T00:00:00.000Z",
        reader.copyFrom.toISOString(),
      ]);
      // Even the overlap on the next run must respect the later launch.
      const next = fake([]);
      await copyEvents(sql, config, later, next.request);
      expect(next.ranges.map((r) => r.data_interval_start).sort()).toEqual([
        "2026-12-27T11:45:00.000Z",
        reader.copyFrom.toISOString(),
      ]);
      const aligned = fake([]);
      await copyEvents(
        sql,
        config,
        new Date(+later + 3600000),
        aligned.request,
      );
      expect(aligned.ranges).toHaveLength(1);
      expect(
        await sql`select app,excluded,state,properties,schema_version from devices join app_events using(app,device) order by app`,
      ).toMatchObject([
        {
          app: "reader",
          excluded: false,
          state: null,
          properties: { pages: 4 },
          schema_version: 1,
        },
        {
          app: "suuuperxo",
          excluded: true,
          state: { level: 1 },
          schema_version: 1,
        },
      ]);
    } finally {
      await sql`delete from devices where app='reader'`;
      await sql`delete from apps where id='reader'`;
    }
  });
  it("keeps identical IDs distinct across all environments and maps installed builds without guessing", async () => {
    const rows = [
      { schema: 2, environment: "production", level: 2 },
      { schema: 2, environment: "staging", level: 3 },
      { schema: 2, environment: "development", level: 4 },
      { app: "suuuperxo-dev", level: 5 },
    ].map((props) => event("shared", props));
    rows.push(
      event("legacy", { level: 1 }),
      event("bad", { environment: "staging" }),
      event("absent", { schema: 2 }),
      event("unknown", { schema: 2, environment: "preview" }),
      event("spoof", {
        schema: 2,
        app: "suuuperxo-dev",
        environment: "production",
      }),
    );
    await copyEvents(
      sql,
      posthog,
      first,
      fake([rows.map((r) => JSON.stringify(r)).join("\n")]).request,
    );
    expect(await sql`select * from app_events`).toHaveLength(5);
    expect(
      await sql`select environment, best->'level' as level, excluded from devices d join apps a on d.app=a.id where product='suuuperxo' order by environment`,
    ).toEqual([
      { environment: "development", level: 4, excluded: false },
      { environment: "legacy", level: 5, excluded: false },
      { environment: "production", level: 2, excluded: true },
      { environment: "staging", level: 3, excluded: false },
    ]);
    await requestDeletion(sql, device);
    expect(await sql`select * from devices`).toHaveLength(0);
  });
  it("backfills test builds independently and then shares the export without mixing devices", async () => {
    await sql`update apps set copied_until=${first.toISOString()} where id='suuuperxo'`;
    const dev = event("same", {
      app: "suuuperxo-dev",
      level: 9,
      account: "test",
    });
    const backfill = fake([
      [event("past"), dev].map((r) => JSON.stringify(r)).join("\n"),
    ]);
    await copyEvents(sql, posthog, first, backfill.request);
    expect(backfill.ranges[0]?.data_interval_start).toBe(
      "2026-12-26T00:00:00.000Z",
    );
    expect(await sql`select app,excluded from devices`).toEqual([
      { app: "suuuperxo-dev", excluded: false },
    ]);
    const next = fake([
      [event("same"), dev].map((r) => JSON.stringify(r)).join("\n"),
    ]);
    await copyEvents(sql, posthog, later, next.request);
    expect(next.ranges).toHaveLength(1);
    expect(
      await sql`select app,excluded,state->'level' as level,best->'level' as peak,account from devices join device_accounts using(app,device) order by app`,
    ).toEqual([
      { app: "suuuperxo", excluded: true, level: 1, peak: 1, account: "guest" },
      {
        app: "suuuperxo-dev",
        excluded: false,
        level: 9,
        peak: 9,
        account: "test",
      },
    ]);
    expect(await sql`select * from app_events`).toHaveLength(2);
    await requestDeletion(sql, device);
    expect(await sql`select * from devices`).toHaveLength(0);
    expect(await sql`select * from app_events`).toHaveLength(0);
  });
  it("skips malformed game properties and continues to the next valid row", async () => {
    const invalid = [
      "0000-01-01T00:00:00Z",
      "-000001-01-01T00:00:00Z",
      "+275760-01-01T00:00:00Z",
      "2026-02-31T00:00:00Z",
      "2500-01-01T00:00:00Z",
    ];
    const rows = invalid.map((played_at, i) =>
      event(
        String(i),
        { ...match, outcome: "win", played_at, match_id: "game" + String(i) },
        "match_imported",
      ),
    );
    rows.push(event("bad", { items: ["\ud800"] }), event("good"));
    await copyEvents(
      sql,
      posthog,
      first,
      fake([rows.map((r) => JSON.stringify(r)).join("\n")]).request,
    );
    expect(await sql`select event_id from app_events`).toMatchObject([
      { event_id: "good" },
    ]);
    expect(new Date(String(await cursor()))).toEqual(first);
  });
  it("rejects corrupt provider metadata before advancing the cursor", async () => {
    const row = { ...event("corrupt"), created_at: "not-a-time" };
    await expect(
      copyEvents(sql, posthog, first, fake([JSON.stringify(row)]).request),
    ).rejects.toThrow();
    expect(await cursor()).toBeNull();
  });
  it.each([{ schema: 2 }, { level: null }, { install: null }])(
    "requeues deletion even if the event is unreadable (%j)",
    async (props) => {
      await requestDeletion(sql, device);
      await sendDeletions(
        sql,
        posthog,
        new Date(Date.now() + 3600000),
        async () => Response.json({}, { status: 202 }),
      );
      const row = event("ignored", props);
      expect(translate(row)).toBeNull();
      await copyEvents(
        sql,
        posthog,
        first,
        fake([JSON.stringify(event("dev", { ...props, app: "suuuperxo-dev" }))])
          .request,
      );
      expect(await sql`select code from deleted_devices`).toMatchObject([
        { code: device },
      ]);
      await sendDeletions(
        sql,
        posthog,
        new Date(Date.now() + 3600000),
        async () => Response.json({}, { status: 202 }),
      );
      await copyEvents(
        sql,
        posthog,
        later,
        fake([
          JSON.stringify(row),
          JSON.stringify(event("other", { ...props, device: "c".repeat(32) })),
        ]).request,
      );
      expect(await sql`select code from deleted_devices`).toMatchObject([
        { code: device },
      ]);
      expect(await sql`select * from devices`).toHaveLength(0);
      expect(await sql`select * from app_events`).toHaveLength(0);
    },
  );
  it("replays a failed file and catches up one week at a time", async () => {
    const end = new Date("2027-01-12T00:00:00Z");
    await expect(
      copyEvents(
        sql,
        posthog,
        end,
        fake([JSON.stringify(event("a")), "{"]).request,
      ),
    ).rejects.toThrow();
    expect(await cursor()).toBeNull();
    const { ranges, request } = fake([JSON.stringify(event("a"))]);
    await copyEvents(sql, posthog, end, request);
    expect(ranges).toHaveLength(3);
    for (const r of ranges)
      expect(
        Date.parse(r.data_interval_end) - Date.parse(r.data_interval_start),
      ).toBeLessThanOrEqual(7 * 86400000);
    expect(new Date(String(await cursor()))).toEqual(end);
    expect(await sql`select * from app_events`).toHaveLength(1);
  });
  it("does not advance the cursor after a failed poll", async () => {
    const { request } = fake([]);
    await copyEvents(sql, posthog, first, request);
    await expect(
      copyEvents(sql, posthog, later, async (url, init) =>
        init?.method === "POST"
          ? request(url, init)
          : Response.json({ status: "Failed", error: "sensitive" }),
      ),
    ).rejects.toThrow("Export failed");
    expect(new Date(String(await cursor()))).toEqual(first);
  });
  it("serializes simultaneous copies and a deletion even before the first device row", async () => {
    const { request } = fake([JSON.stringify(event("race"))]);
    await Promise.all([
      copyEvents(sql, posthog, later, request),
      requestDeletion(sql, device),
      copyEvents(sql, posthog, first, request),
    ]);
    expect(new Date(String(await cursor()))).toEqual(later);
    expect(await sql`select * from devices`).toHaveLength(0);
    expect(await sql`select code from deleted_devices`).toMatchObject([
      { code: device },
    ]);
  });
  it("admits Android after launch and keeps a manual exclusion across copies", async () => {
    const config = {
      ...posthog,
      products: registeredProducts({
        ANDROID_PUBLIC_FROM: first.toISOString(),
      }),
    };
    await copyEvents(
      sql,
      config,
      first,
      fake([JSON.stringify(event("public"))]).request,
    );
    expect(await sql`select excluded from devices`).toMatchObject([
      { excluded: false },
    ]);
    await sql`update devices set excluded=true`;
    await copyEvents(
      sql,
      config,
      later,
      fake([JSON.stringify(event("next"))]).request,
    );
    expect(await sql`select excluded from devices`).toMatchObject([
      { excluded: true },
    ]);
  });
  it("removes the entire device and requeues late events without resurrecting it", async () => {
    const { request } = fake([JSON.stringify(event("one"))]);
    await copyEvents(sql, posthog, first, request);
    const [row] = await sql<{ id: string }[]>`select id from devices`;
    expect(await requestDeletionById(sql, String(row?.id), "suuuperxo")).toBe(
      true,
    );
    await sendDeletions(
      sql,
      posthog,
      new Date(Date.now() + 3600000),
      async () => Response.json({}, { status: 202 }),
    );
    expect(await sql`select code from deleted_devices`).toMatchObject([
      { code: null },
    ]);
    await copyEvents(sql, posthog, later, request);
    expect(await sql`select code from deleted_devices`).toMatchObject([
      { code: device },
    ]);
    for (const table of [
      "devices",
      "device_installs",
      "device_accounts",
      "app_events",
    ])
      expect(await sql`select * from ${sql(table)}`).toHaveLength(0);
  });
});
