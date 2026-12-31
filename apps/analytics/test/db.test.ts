// Runs against a real Postgres: TEST_DATABASE_URL=postgres://... pnpm test
// The database is wiped first, so never point it at real data.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppDeps } from "../src/app.ts";
import { createDb, migrate } from "../src/db/client.ts";
import { events, sites } from "../src/db/schema.ts";
import { requestDeletion, sendDeletions } from "../src/deletions.ts";
import type { EventRow } from "../src/db/schema.ts";
import { createRateLimiter } from "../src/ingest/rate-limit.ts";
import {
  ensurePartition,
  partitionName,
  rollUp,
  runJobs,
} from "../src/jobs.ts";
import { Metrics } from "../src/metrics.ts";
import { createSaltStore } from "../src/salts.ts";
import { createSiteRegistry, saveSite } from "../src/sites.ts";
import type { Report, Summary } from "../src/stats/queries.ts";

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn("TEST_DATABASE_URL is not set: skipping database tests");

const TOKEN = "t".repeat(40);
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const META =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))";

const today = new Date(
  Date.UTC(
    new Date().getUTCFullYear(),
    new Date().getUTCMonth(),
    new Date().getUTCDate(),
  ),
);
const at = (minutes: number) =>
  new Date(today.getTime() + 60 * 60_000 + minutes * 60_000);

describe.skipIf(!url)("with a database", () => {
  const { sql, db } = createDb(url ?? "", { max: 3 });
  const queued: EventRow[] = [];
  const metrics = new Metrics();
  let clock = at(0);
  const siteRegistry = createSiteRegistry(db, 0);
  const deps: AppDeps = {
    sites: siteRegistry,
    salts: createSaltStore(db),
    push: (row) => queued.push(row),
    metrics,
    rateLimiter: createRateLimiter({ perMinute: 600, burst: 100 }),
    country: () => undefined,
    trustCloudflare: true,
    trackerScript: "/* tracker */",
    privateTrackerScript: "/* private */",
    socketAddress: () => "10.0.0.2",
    ready: async () => true,
    stats: { sql, sites: siteRegistry },
    statsToken: TOKEN,
    requestDeletion: (code) => requestDeletion(sql, code),
    now: () => clock,
  };
  const app = createApp(deps);

  it.each([
    ["/_i/s.js", "/* tracker */"],
    ["/_i/private.js", "/* private */"],
  ])("serves the correct bundle at %s", async (path, bundle) => {
    const response = await app.request(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(await response.text()).toBe(bundle);
  });

  const save = async () => {
    if (queued.length) await db.insert(events).values(queued.splice(0));
  };

  const send = (
    body: Record<string, unknown>,
    options: {
      ip?: string;
      ua?: string;
      origin?: string;
      minutes?: number;
    } = {},
  ) => {
    clock = at(options.minutes ?? 0);
    const headers: Record<string, string> = {
      "user-agent": options.ua ?? CHROME,
      "x-forwarded-for": options.ip ?? "203.0.113.1",
      "content-type": "text/plain",
    };
    if (options.origin) headers.origin = options.origin;
    return app.request("/_i/e", {
      method: "POST",
      body: JSON.stringify(body),
      headers,
    });
  };

  const pageview = (
    pv: string,
    path: string,
    extra: Record<string, unknown> = {},
  ) => ({
    s: "example.com",
    t: "pageview",
    u: `https://example.com${path}`,
    pv: pv.padEnd(24, "0"),
    w: 1440,
    ...extra,
  });
  const engagement = (pv: string, ms: number) => ({
    s: "example.com",
    t: "engagement",
    u: "https://example.com/",
    pv: pv.padEnd(24, "0"),
    e: ms,
  });

  beforeAll(async () => {
    await sql.unsafe("drop schema public cascade; create schema public;");
    expect(await migrate(sql)).toEqual([
      "0001_init.sql",
      "0002_path_masks.sql",
      "0003_deleted_devices.sql",
      "0004_app_data.sql",
      "0005_staging_players.sql",
      "0006_product_environments.sql",
      "0007_device_erasure_index.sql",
      "0008_visit_details.sql",
    ]);
    expect(await migrate(sql)).toEqual([]);
    await runJobs(sql, { now: at(0), retentionMonths: 3 });
    await db.insert(sites).values({
      id: "example.com",
      name: "Example",
      hosts: ["example.com", "www.example.com"],
    });
  });

  afterAll(async () => {
    await sql.end();
  });

  it("preserves both existing player histories and checkpoints when adding environments", async () => {
    await sql.begin(async (tx) => {
      await tx`create schema upgrade_fixture`;
      await tx`set local search_path to upgrade_fixture`;
      async function apply(file: string) {
        const source = new URL("../migrations/" + file, import.meta.url);
        await tx.unsafe(await readFile(source, "utf8"));
      }
      await apply("0004_app_data.sql");
      await apply("0005_staging_players.sql");
      await tx`update apps set copied_until=case when id='suuuperxo' then '2026-12-27 10:00Z'::timestamptz else '2026-12-27 08:00Z'::timestamptz end`;
      await tx`insert into devices(app,device,first_seen,last_seen,state)
         select id,repeat('a',32),now(),now(),'{"level":3}' from apps`;
      await tx`insert into app_events(app,device,event_id,install,happened_at,received_at,name,properties)
         select app,device,'same',repeat('b',32),now(),now(),'app_open','{}' from devices`;
      const history = () =>
        tx`select d.id,app,copied_until,state,event_id from devices d join apps a on d.app=a.id join app_events using(app,device) order by app`;
      const before = await history();
      expect(before).toHaveLength(2);
      await apply("0006_product_environments.sql");
      expect(await history()).toEqual(before);
      expect(
        await tx`select 1 from app_events where schema_version=1`,
      ).toHaveLength(2);
      expect(
        await tx`select environment,copied_until is null as fresh from apps where product='suuuperxo' order by environment`,
      ).toEqual([
        { environment: "development", fresh: true },
        { environment: "legacy", fresh: false },
        { environment: "production", fresh: false },
        { environment: "staging", fresh: true },
      ]);
      await tx`drop schema upgrade_fixture cascade`;
    });
  });

  it("indexes device codes for erasure across environments", async () => {
    expect(
      await sql`select indexname from pg_indexes where schemaname='public' and tablename='devices' and indexdef like '%(device)'`,
    ).toHaveLength(1);
  });

  it("records real visits and drops the rest", async () => {
    // Visitor A: from Google, reads two pages (45 s), clicks out to GitHub.
    expect(
      (await send(pageview("a1", "/", { r: "https://www.google.com/" })))
        .status,
    ).toBe(204);
    await send(engagement("a1", 5_000), { minutes: 1 });
    await send(pageview("a2", "/projects"), { minutes: 1 });
    await send(engagement("a2", 40_000), { minutes: 2 });
    await send(
      {
        s: "example.com",
        t: "event",
        u: "https://example.com/projects",
        pv: "a2".padEnd(24, "0"),
        n: "outbound",
        p: { host: "github.com" },
      },
      { minutes: 2 },
    );
    // Visitor B: phone, from an X campaign link, leaves after 3 s: a bounce.
    await send(pageview("b1", "/?utm_source=x&token=secret", { w: 390 }), {
      ip: "203.0.113.2",
      ua: IPHONE,
      minutes: 3,
    });
    await send(engagement("b1", 3_000), {
      ip: "203.0.113.2",
      ua: IPHONE,
      minutes: 3,
    });
    // Visitor A again two hours later: a second visit, one page, 15 s.
    await send(pageview("a3", "/about"), { minutes: 120 });
    await send(engagement("a3", 15_000), { minutes: 121 });

    // Dropped: crawler, page on another site, other site's page posting here,
    // unknown site. Rejected: malformed.
    await send(pageview("c1", "/"), { ua: META, ip: "203.0.113.3" });
    await send({ ...pageview("d1", "/"), u: "https://evil.com/" });
    await send(pageview("e1", "/"), { origin: "https://evil.com" });
    await send({ ...pageview("f1", "/"), s: "unknown.com" });
    expect((await send({ s: "example.com", t: "pageview" })).status).toBe(400);

    expect(metrics.get("dropped_bot")).toBe(1);
    expect(metrics.get("dropped_host")).toBe(2);
    expect(metrics.get("dropped_unknown_site")).toBe(1);
    expect(metrics.get("dropped_invalid")).toBe(1);
    expect(queued).toHaveLength(9);
    await save();

    const rows = await sql<
      { path: string; utm_source: string | null; device: string | null }[]
    >`
      select path, utm_source, device from events where type = 1 order by ts`;
    expect(rows.map((r) => r.path)).toEqual(["/", "/projects", "/", "/about"]);
    expect(rows[2]).toMatchObject({ utm_source: "x", device: "mobile" });
    const [stored] =
      await sql`select count(*)::int as n from events where path like '%secret%'`;
    expect(stored?.n).toBe(0);
  });

  it("reports visits, bounces and time on screen", async () => {
    const get = (path: string) =>
      app.request(path, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect((await app.request("/api/v1/sites")).status).toBe(401);

    const from = today.toISOString();
    const to = new Date(today.getTime() + 86_400_000).toISOString();
    const res = await get(
      `/api/v1/stats?site=example.com&from=${from}&to=${to}&tz=UTC`,
    );
    expect(res.status).toBe(200);
    const r = (await res.json()) as Report & {
      previous: Summary;
      bucket: string;
    };

    expect(r.summary).toEqual({
      pageviews: 4,
      visitors: 2,
      visits: 3,
      bounces: 1,
      bounceRate: 1 / 3,
      pagesPerVisit: 4 / 3,
      medianVisitMs: 15_000, // visits of 45 s, 3 s and 15 s
    });
    expect(r.previous).toMatchObject({
      pageviews: 0,
      visits: 0,
      bounceRate: null,
    });
    expect(r.bucket).toBe("hour");
    expect(r.series).toHaveLength(24);
    expect(r.series.reduce((n, b) => n + b.pageviews, 0)).toBe(4);
    expect(r.pages[0]).toEqual({
      path: "/",
      pageviews: 2,
      visitors: 2,
      medianMs: 4_000,
      medianDepth: null,
    });
    expect(r.entries).toEqual([
      { path: "/", visits: 2, bounces: 1 },
      { path: "/about", visits: 1, bounces: 0 },
    ]);
    expect(r.sources).toEqual([
      { name: "(direct)", visits: 1 },
      { name: "Google", visits: 1 },
      { name: "X", visits: 1 },
    ]);
    expect(r.devices).toEqual([
      { name: "desktop", visitors: 1 },
      { name: "mobile", visitors: 1 },
    ]);
    expect(r.events).toEqual([{ name: "outbound", count: 1, visitors: 1 }]);
    expect(r.eventProps).toEqual([
      { name: "outbound", key: "host", value: "github.com", count: 1 },
    ]);

    expect(
      (
        await get(
          `/api/v1/stats?site=example.com&from=${from}&to=${to}&tz=Mars/Base`,
        )
      ).status,
    ).toBe(400);
    expect(
      (await get(`/api/v1/stats?site=nope&from=${from}&to=${to}`)).status,
    ).toBe(404);
  });

  it("reports places, languages, campaigns, clicks and reading depth", async () => {
    await saveSite(db, {
      id: "details.com",
      name: "Details",
      hosts: ["details.com"],
      pathMasks: ["/join/*"],
    });
    const post = (
      body: Record<string, unknown>,
      city: string,
      ip: string,
      region = city,
    ) => {
      clock = at(0);
      return app.request("/_i/e", {
        method: "POST",
        body: JSON.stringify({ s: "details.com", ...body }),
        headers: {
          "user-agent": CHROME,
          "x-forwarded-for": "172.70.1.1",
          "cf-connecting-ip": ip,
          "cf-ipcountry": "JO",
          "cf-ipcity": city,
          "cf-region": region,
        },
      });
    };
    const page = (pv: string, path: string) => ({
      u: `https://details.com${path}`,
      pv: pv.padEnd(24, "0"),
    });
    const amman = ["Amman", "198.51.100.1"] as const;
    const irbid = ["Irbid", "198.51.100.2"] as const;
    const first = page(
      "a1",
      "/?utm_source=linkedin&utm_medium=social&utm_campaign=Launch",
    );
    await post({ ...first, t: "pageview", l: "ar-JO" }, ...amman);
    // Time arrives in parts, each with the deepest point so far.
    await post({ ...first, t: "engagement", e: 2_000, d: 40 }, ...amman);
    await post({ ...first, t: "engagement", e: 2_000, d: 80 }, ...amman);
    await post({ ...page("b1", "/"), t: "pageview", l: "en-US" }, ...irbid);
    const click = (n: string, p: Record<string, string>) => ({
      ...page("a1", "/"),
      t: "event",
      n,
      p,
    });
    const room = click("click", { label: "Join", to: "/join/SECRET" });
    await post(room, ...amman);
    await post(room, ...amman);
    await post(room, ...irbid);
    await post(
      click("outbound", {
        host: "github.com",
        label: "GitHub",
        to: "github.com/zg0ul",
      }),
      ...amman,
    );
    await post(click("contact_sent", { form: "contact" }), ...amman);
    await save();

    const [leaked] =
      await sql`select count(*)::int as n from events where props::text like '%SECRET%'`;
    expect(leaked?.n).toBe(0);

    const from = today.toISOString();
    const to = new Date(today.getTime() + 86_400_000).toISOString();
    const res = await app.request(
      `/api/v1/stats?site=details.com&from=${from}&to=${to}&tz=UTC`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    const r = (await res.json()) as Report;
    expect(r.cities).toEqual([
      { city: "Amman", region: "Amman", country: "JO", visitors: 1 },
      { city: "Irbid", region: "Irbid", country: "JO", visitors: 1 },
    ]);
    expect(r.languages).toEqual([
      { name: "ar", visitors: 1 },
      { name: "en", visitors: 1 },
    ]);
    expect(r.campaigns).toEqual([
      { source: "linkedin", medium: "social", campaign: "launch", visits: 1 },
    ]);
    expect(r.clicks).toEqual([
      {
        kind: "click",
        path: "/",
        label: "Join",
        target: "/join/*",
        count: 3,
        visitors: 2,
      },
      {
        kind: "outbound",
        path: "/",
        label: "GitHub",
        target: "github.com/zg0ul",
        count: 1,
        visitors: 1,
      },
    ]);
    expect(r.pages[0]?.medianDepth).toBe(80);
    // The clicks list has these already, with the label and target together.
    expect(r.eventProps).toEqual([
      { name: "contact_sent", key: "form", value: "contact", count: 1 },
      { name: "outbound", key: "host", value: "github.com", count: 1 },
    ]);
    await sql`delete from sites where id = 'details.com'`;
    await sql`delete from events where site_id = 'details.com'`;
  });

  it("buckets by the requested time zone", async () => {
    const from = new Date(today.getTime() - 3 * 86_400_000).toISOString();
    const to = new Date(today.getTime() + 4 * 86_400_000).toISOString();
    const res = await app.request(
      `/api/v1/stats?site=example.com&from=${from}&to=${to}&tz=Asia/Amman`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );
    const r = (await res.json()) as Report & { bucket: string };
    expect(r.bucket).toBe("day");
    // Amman is UTC+3: 7 UTC days start at 03:00 local, so they touch 8 local days.
    expect(r.series).toHaveLength(8);
    expect(r.series.reduce((n, b) => n + b.pageviews, 0)).toBe(4);
  });

  it("rolls up daily totals the same way every time", async () => {
    await rollUp(sql, today, new Date(today.getTime() + 86_400_000));
    await rollUp(sql, today, new Date(today.getTime() + 86_400_000));
    const days =
      await sql`select pageviews, visitors, visits, bounces from daily_totals where site_id = 'example.com'`;
    expect(days).toEqual([
      { pageviews: 4, visitors: 2, visits: 3, bounces: 1 },
    ]);
    const months =
      await sql`select visitors from monthly_visitors where site_id = 'example.com'`;
    expect(months).toEqual([{ visitors: 2 }]);
  });

  it("moves early rows out of the catch-all partition", async () => {
    const thisMonth = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1),
    );
    const later = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 4, 1),
    );
    await db.insert(events).values({
      ts: new Date(later.getTime() + 3_600_000),
      siteId: "example.com",
      type: 1,
      visitor: 9n,
      pageviewId: "z",
      path: "/later",
    });
    const [before] = await sql`select count(*)::int as n from events_default`;
    expect(before?.n).toBe(1);
    expect(await ensurePartition(sql, later)).toBe(true);
    expect(await ensurePartition(sql, later)).toBe(false);
    const [after] = await sql`select count(*)::int as n from events_default`;
    expect(after?.n).toBe(0);
    const [moved] = await sql.unsafe(
      `select count(*)::int as n from ${partitionName(later)}`,
    );
    expect(moved?.n).toBe(1);
    await sql.unsafe(`drop table ${partitionName(later)}`);
    expect(thisMonth < later).toBe(true);
  });

  it("drops months past retention after a final roll-up", async () => {
    const old = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5, 10, 12),
    );
    const oldMonth = new Date(
      Date.UTC(old.getUTCFullYear(), old.getUTCMonth(), 1),
    );
    await ensurePartition(sql, oldMonth);
    await db.insert(events).values({
      ts: old,
      siteId: "example.com",
      type: 1,
      visitor: 7n,
      pageviewId: "old",
      path: "/",
    });

    const result = await runJobs(sql, { now: at(0), retentionMonths: 3 });
    expect(result.ran).toBe(true);
    expect(result.droppedPartitions).toEqual([partitionName(oldMonth)]);
    const [kept] =
      await sql`select pageviews, visits from daily_totals where day = ${old.toISOString().slice(0, 10)}::date`;
    expect(kept).toEqual({ pageviews: 1, visits: 1 });
    const [raw] =
      await sql`select count(*)::int as n from events where ts = ${old.toISOString()}`;
    expect(raw?.n).toBe(0);
  });

  it("forgets last month's visitor secret", async () => {
    const salts = createSaltStore(db);
    const lastMonth = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 15),
    );
    const old = await salts.get(lastMonth);
    const current = await salts.get(today);
    expect(old).not.toBe(current);
    expect(await salts.forgetOld(today)).toBe(1);
    const left = await sql`select month::text from salts`;
    expect(left).toHaveLength(1);
  });

  it("matches a site by hostname, whatever the port", async () => {
    queued.length = 0;
    const dropped = metrics.get("dropped_host");
    await send(
      { ...pageview("c2", "/"), u: "https://example.com:8443/" },
      { origin: "https://example.com:8443" },
    );
    await send(
      { ...pageview("c3", "/"), u: "https://evil.com:8443/" },
      { origin: "https://evil.com:8443" },
    );
    expect(queued.map((row) => row.path)).toEqual(["/"]);
    expect(metrics.get("dropped_host")).toBe(dropped + 1);
    queued.length = 0;
  });

  it("never stores a masked address", async () => {
    await saveSite(db, {
      id: "masked.example",
      name: "Masked",
      hosts: ["masked.example"],
      pathMasks: ["/join/*"],
    });
    const base = {
      s: "masked.example",
      u: "https://masked.example/join/ABCD2345",
      pv: "ab".padEnd(24, "0"),
    };
    await send({ ...base, t: "pageview" });
    await send({ ...base, t: "engagement", e: 5_000 });
    await send({ ...base, t: "event", n: "outbound", p: { host: "x.com" } });
    await save();

    const rows = await sql<{ path: string }[]>`
      select path from events where site_id = 'masked.example'`;
    expect(rows.map((r) => r.path)).toEqual(["/join/*", "/join/*", "/join/*"]);
    const [leaked] =
      await sql`select count(*)::int as n from events e where e::text like '%ABCD2345%'`;
    expect(leaked?.n).toBe(0);
  });

  describe("adding a site over the API", () => {
    // The default re-read time, so a stale list would show up here.
    const registry = createSiteRegistry(db);
    const rows: EventRow[] = [];
    const api = createApp({
      ...deps,
      sites: registry,
      push: (row) => rows.push(row),
      stats: { sql, sites: registry },
      statsWriteToken: "w".repeat(40),
      dashboardReadToken: "d".repeat(40),
    });
    const post = (body: unknown, token = "w".repeat(40)) =>
      api.request("/api/v1/sites", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      });
    const site = {
      id: "new.example.com",
      name: "New site",
      hosts: ["new.example.com"],
      pathMasks: ["/join/*"],
    };
    const visit = () =>
      api.request("/_i/e", {
        method: "POST",
        headers: { "user-agent": CHROME, "content-type": "text/plain" },
        body: JSON.stringify({
          s: site.id,
          t: "pageview",
          u: "https://new.example.com/join/ABCD2345",
          pv: "a".repeat(24),
          w: 1440,
        }),
      });

    it("counts its visits at once, with private paths hidden", async () => {
      expect((await visit()).status).toBe(204);
      expect(rows).toEqual([]);
      expect((await post(site)).status).toBe(204);
      await visit();
      expect(rows).toMatchObject([{ siteId: site.id, path: "/join/*" }]);
    });

    it("leaves an existing site as it was", async () => {
      const again = await post({ ...site, name: "Other", pathMasks: [] });
      expect(again.status).toBe(409);
      expect(await registry.get(site.id)).toEqual(site);
    });

    it("needs the write token", async () => {
      const other = { ...site, id: "other.example.com" };
      for (const token of [TOKEN, "d".repeat(40), ""])
        expect((await post(other, token)).status).toBe(401);
      expect(await registry.get(other.id)).toBeUndefined();
    });

    it.each([
      ["no body", null],
      ["an ID that isn't a hostname", { ...site, id: "a b" }],
      ["a full address", { ...site, hosts: ["https://new.example.com/"] }],
      ["capitals", { ...site, hosts: ["New.example.com"] }],
      ["no hosts", { ...site, hosts: [] }],
      ["a blank name", { ...site, name: " " }],
      ["a mask that hides everything", { ...site, pathMasks: ["/*"] }],
      ["no list of masks", { ...site, pathMasks: undefined }],
    ])("refuses %s", async (_, body) => {
      expect((await post(body)).status).toBe(400);
    });
  });

  it("keeps masks when a site is saved again without them", async () => {
    const site = { id: "renamed.example", hosts: ["renamed.example"] };
    await saveSite(db, { ...site, name: "Old", pathMasks: ["/join/*"] });
    await saveSite(db, { ...site, name: "New" });
    expect(await siteRegistry.get("renamed.example")).toMatchObject({
      name: "New",
      pathMasks: ["/join/*"],
    });
  });

  it("says since when it has data, and whether the comparison is complete", async () => {
    const day = 86_400_000;
    const older = new Date(at(0).getTime() - 10 * day);
    await saveSite(db, {
      id: "young.example",
      name: "Young",
      hosts: ["young.example"],
    });
    await saveSite(db, {
      id: "empty.example",
      name: "Empty",
      hosts: ["empty.example"],
    });
    await db.insert(events).values(
      [older, at(0)].map((ts, i) => ({
        ts,
        siteId: "young.example",
        type: 1,
        visitor: 20n,
        pageviewId: `y${i}`,
        path: "/",
      })),
    );

    const last = async (site: string, days: number) => {
      const to = new Date(today.getTime() + day);
      const from = new Date(to.getTime() - days * day);
      const res = await app.request(
        `/api/v1/stats?site=${site}&from=${from.toISOString()}&to=${to.toISOString()}`,
        { headers: { authorization: `Bearer ${TOKEN}` } },
      );
      const { since, previousComplete } = (await res.json()) as {
        since: string | null;
        previousComplete: boolean;
      };
      return { since, previousComplete };
    };
    const since = older.toISOString();
    // The 7 days before the last 7 start before the first pageview.
    expect(await last("young.example", 7)).toEqual({
      since,
      previousComplete: false,
    });
    expect(await last("young.example", 2)).toEqual({
      since,
      previousComplete: true,
    });
    expect(await last("empty.example", 7)).toEqual({
      since: null,
      previousComplete: false,
    });
  });

  it("lists every site's totals in one call", async () => {
    const get = (path: string) =>
      app.request(`/api/v1${path}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
    const from = today.toISOString();
    const to = new Date(today.getTime() + 86_400_000).toISOString();
    const range = `from=${from}&to=${to}`;

    const res = await get(`/overview?${range}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      from: string;
      to: string;
      sites: { id: string }[];
    };
    expect(body).toMatchObject({ from, to });

    const { sites: registered } = (await (await get("/sites")).json()) as {
      sites: { id: string }[];
    };
    expect(body.sites.map((s) => s.id)).toEqual(registered.map((s) => s.id));

    const stats = (await (
      await get(`/stats?site=example.com&${range}`)
    ).json()) as Report & Record<string, unknown>;
    expect(stats.summary.pageviews).toBe(4);
    expect(body.sites.find((s) => s.id === "example.com")).toEqual({
      id: "example.com",
      name: "Example",
      since: stats.since,
      summary: stats.summary,
      previous: stats.previous,
      previousComplete: stats.previousComplete,
    });

    const zeros = {
      pageviews: 0,
      visitors: 0,
      visits: 0,
      bounces: 0,
      bounceRate: null,
      pagesPerVisit: null,
      medianVisitMs: null,
    };
    expect(body.sites.find((s) => s.id === "empty.example")).toEqual({
      id: "empty.example",
      name: "Empty",
      since: null,
      summary: zeros,
      previous: zeros,
      previousComplete: false,
    });
  });

  it("refuses an overview without a token or with a bad range", async () => {
    const status = async (from: string, to: string, token = TOKEN) =>
      (
        await app.request(`/api/v1/overview?from=${from}&to=${to}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status;
    expect(await status("2026-01-01", "2026-01-08", "wrong")).toBe(401);
    expect(await status("2026-01-08", "2026-01-01")).toBe(400);
    expect(await status("nonsense", "2026-01-08")).toBe(400);
    expect(await status("2025-01-01", "2026-03-01")).toBe(400);
    expect(
      (await app.request("/api/v1/overview?from=2026-01-01&to=2026-01-08"))
        .status,
    ).toBe(401);
  });

  describe("deleting an app player", () => {
    const code = "0123456789abcdef".repeat(2);
    const posthog = { host: "https://ph.test", projectId: "7", key: "k" };
    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    const ask = async (body: unknown) =>
      (
        await app.request("/_i/app/v1/delete", {
          method: "POST",
          body: typeof body === "string" ? body : JSON.stringify(body),
        })
      ).status;
    const rows = () =>
      sql<
        { hash: string; code: string | null }[]
      >`select hash, code from deleted_devices`;
    /** A PostHog that answers `status` and `body`, and the calls it got. */
    const fake = (status = 202, body: unknown = { deletion_errors: [] }) => {
      const calls: { url: string; init: RequestInit }[] = [];
      const request = async (url: unknown, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return Response.json(body, { status });
      };
      return { calls, request: request as typeof fetch };
    };

    beforeEach(async () => {
      await sql`delete from deleted_devices`.execute();
    });

    it("deletes at PostHog once events have settled, then keeps only a hash", async () => {
      expect(await ask({ device: code })).toBe(200);
      const ph = fake();
      expect(await sendDeletions(sql, posthog, later(14), ph.request)).toBe(0);
      expect(ph.calls).toEqual([]);

      expect(await sendDeletions(sql, posthog, later(16), ph.request)).toBe(1);
      expect(ph.calls[0]?.url).toBe(
        "https://ph.test/api/projects/7/persons/bulk_delete/",
      );
      expect(ph.calls[0]?.init.headers).toMatchObject({
        authorization: "Bearer k",
      });
      expect(JSON.parse(ph.calls[0]?.init.body as string)).toEqual({
        distinct_ids: [code],
        delete_events: true,
      });
      const [row] = await rows();
      expect(row?.code).toBeNull();
      expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(await sendDeletions(sql, posthog, later(20), ph.request)).toBe(0);
    });

    it.each([
      ["PostHog is down", 500, {}],
      ["the key is wrong", 401, {}],
      ["a 202 lists a failure", 202, { deletion_errors: [{ step: "delete" }] }],
    ])("tries again when %s", async (_, status, body) => {
      await ask({ device: code });
      await expect(
        sendDeletions(sql, posthog, later(16), fake(status, body).request),
      ).rejects.toThrow("PostHog");
      expect((await rows())[0]?.code).toBe(code);
      expect(await sendDeletions(sql, posthog, later(16), fake().request)).toBe(
        1,
      );
    });

    it("does not let a failing batch hold up the next one", async () => {
      await sql`
        insert into deleted_devices (hash, code, requested_at)
        select n::text, lpad(to_hex(n), 32, '0'), now() - interval '1 day' + n * interval '1 second'
        from generate_series(1, 1001) n`.execute();
      const batches: string[][] = [];
      const request = async (_: unknown, init?: RequestInit) => {
        batches.push(
          (JSON.parse(init?.body as string) as { distinct_ids: string[] })
            .distinct_ids,
        );
        const failed = batches.length === 1 ? [{ step: "delete" }] : [];
        return Response.json({ deletion_errors: failed }, { status: 202 });
      };
      await expect(
        sendDeletions(sql, posthog, new Date(), request),
      ).rejects.toThrow("PostHog");
      expect(batches.map((b) => b.length)).toEqual([1000, 1]);
      const waiting = (await rows()).filter((row) => row.code !== null);
      expect(waiting).toHaveLength(1000);
    });

    it("keeps a request that is repeated while PostHog is answering", async () => {
      await ask({ device: code });
      await sql`update deleted_devices set requested_at = now() - interval '20 minutes'`.execute();
      const request = async () => {
        await ask({ device: code });
        return Response.json({ deletion_errors: [] }, { status: 202 });
      };
      await sendDeletions(sql, posthog, new Date(), request);
      expect((await rows())[0]?.code).toBe(code);
    });

    it("counts a missing log note as deleted", async () => {
      await ask({ device: code });
      const ph = fake(202, { deletion_errors: [{ step: "log_activity" }] });
      expect(await sendDeletions(sql, posthog, later(16), ph.request)).toBe(1);
    });

    it("saves one request however often it is sent, and deletes again if asked again", async () => {
      await ask({ device: code });
      await ask({ device: code });
      expect(await rows()).toHaveLength(1);
      await sendDeletions(sql, posthog, later(16), fake().request);
      expect(await ask({ device: code })).toBe(200);
      expect(await sendDeletions(sql, posthog, later(16), fake().request)).toBe(
        1,
      );
    });

    it("refuses anything but a full device code", async () => {
      for (const body of [
        { device: code.slice(0, 8) },
        { device: code.toUpperCase() },
        { device: [code] },
        {},
        null,
        "nonsense",
      ]) {
        expect(await ask(body)).toBe(400);
      }
      expect(await ask({ device: "a".repeat(2000) })).toBe(413);
      expect(await rows()).toEqual([]);
    });
  });
});
