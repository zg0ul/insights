import { isbot } from "isbot";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { clientInfo, isCloudflare } from "../src/ingest/client-ip.ts";
import {
  browser,
  campaign,
  cleanPath,
  cleanTarget,
  device,
  os,
  referrerHost,
} from "../src/ingest/enrich.ts";
import { parsePayload } from "../src/ingest/payload.ts";
import { createRateLimiter } from "../src/ingest/rate-limit.ts";
import { Metrics } from "../src/metrics.ts";
import { monthKey, visitorCode } from "../src/salts.ts";
import { parseMask } from "../src/sites.ts";
import { groupSources, sourceName } from "../src/stats/sources.ts";
import { createWriter } from "../src/writer.ts";
import type { EventRow } from "../src/db/schema.ts";

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
const SAFARI_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describe("config", () => {
  it("keeps 24 months of raw events unless told otherwise", () => {
    const env = { DATABASE_URL: "postgres://x" };
    expect(loadConfig(env).retentionMonths).toBe(24);
    expect(loadConfig({ ...env, RETENTION_MONTHS: "6" }).retentionMonths).toBe(
      6,
    );
  });
});

describe("PostHog settings", () => {
  const env = { DATABASE_URL: "postgres://x" };
  it("are off when unset, and refused when half set", () => {
    expect(
      loadConfig({ ...env, POSTHOG_PROJECT_ID: "", POSTHOG_DELETE_KEY: "" })
        .posthog,
    ).toBeUndefined();
    expect(() => loadConfig({ ...env, POSTHOG_PROJECT_ID: "7" })).toThrow(
      "POSTHOG_DELETE_KEY",
    );
    expect(
      loadConfig({ ...env, POSTHOG_PROJECT_ID: "7", POSTHOG_DELETE_KEY: "k" })
        .posthog,
    ).toEqual({ host: "https://eu.posthog.com", projectId: "7", key: "k" });
  });
});

describe("payload", () => {
  const base = {
    s: "example.com",
    u: "https://example.com/a",
    pv: "a".repeat(24),
  };

  it("accepts the three kinds the script sends", () => {
    expect(
      parsePayload({
        ...base,
        t: "pageview",
        r: "https://google.com/",
        w: 390,
      }),
    ).toMatchObject({
      type: "pageview",
      referrer: "https://google.com/",
      screenWidth: 390,
    });
    expect(parsePayload({ ...base, t: "engagement", e: 5000 })).toMatchObject({
      engagedMs: 5000,
    });
    expect(
      parsePayload({
        ...base,
        t: "event",
        n: "cv_download",
        p: { file: "cv.pdf" },
      }),
    ).toMatchObject({
      name: "cv_download",
      props: { file: "cv.pdf" },
    });
  });

  it("keeps the language without its region, and how far a page was read", () => {
    const language = (l: unknown) => {
      const parsed = parsePayload({ ...base, t: "pageview", l });
      return parsed?.type === "pageview" ? parsed.language : "rejected";
    };
    expect(["ar-JO", "EN", "x", "<b>", 5].map(language)).toEqual([
      "ar",
      "en",
      undefined,
      undefined,
      undefined,
    ]);
    const depth = (d: unknown) => {
      const parsed = parsePayload({ ...base, t: "engagement", e: 1, d });
      return parsed?.type === "engagement" ? parsed.scrollDepth : "rejected";
    };
    expect([0, 100, 101, -1, 5.5, "9"].map(depth)).toEqual([
      0,
      100,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it.each([
    ["no site", { ...base, s: "", t: "pageview" }],
    ["bad pageview id", { ...base, pv: "x", t: "pageview" }],
    ["javascript URL", { ...base, u: "javascript:alert(1)", t: "pageview" }],
    ["unknown type", { ...base, t: "click" }],
    ["negative time", { ...base, t: "engagement", e: -1 }],
    ["over 30 minutes at once", { ...base, t: "engagement", e: 31 * 60_000 }],
    ["event name with spaces", { ...base, t: "event", n: "a b" }],
    [
      "too many props",
      {
        ...base,
        t: "event",
        n: "x",
        p: Object.fromEntries([...Array(11).keys()].map((i) => [`k${i}`, i])),
      },
    ],
    ["nested prop", { ...base, t: "event", n: "x", p: { a: { b: 1 } } }],
    ["array body", [base]],
  ])("rejects %s", (_, body) => {
    expect(parsePayload(body)).toBeUndefined();
  });
});

describe("enrich", () => {
  it("keeps the path only, never the query string", () => {
    expect(cleanPath(new URL("https://x.com/reset?token=secret#a"))).toBe(
      "/reset",
    );
    expect(cleanPath(new URL("https://x.com/projects/"))).toBe("/projects");
    expect(cleanPath(new URL("https://x.com/"))).toBe("/");
    expect(cleanPath(new URL("https://x.com/caf%C3%A9"))).toBe("/café");
  });

  it.each([
    ["/join/ABCD2345", "/join/*"],
    ["/join/ABCD2345/", "/join/*"],
    ["//join//ABCD2345", "/join/*"],
    ["/join%2FABCD2345", "/join/*"],
    ["/join%2fABCD2345", "/join/*"],
    ["/%6Aoin/ABCD2345", "/join/*"],
    ["/join/ABCD2345/more", "/join/*"],
    ["/.%2Fjoin/ABCD2345", "/join/*"],
    ["/a%2F..%2Fjoin/ABCD2345", "/join/*"],
    ["/a%2F%2E%2E%2Fjoin/ABCD2345", "/join/*"],
    ["/%6Aoin/ABCD2345/%FF", "/join/*"],
    ["/%FF%2F..%2F%6Aoin/ABCD2345", "/join/*"],
    ["/join%252FABCD2345", "/join/*"],
    ["/dev/join/ABCD2345", "/dev/join/*"],
    ["/dashboard/sites/k57abc", "/dashboard/sites/*"],
    ["/join", "/join"],
    ["/JOIN/ABCD2345", "/join/*"],
    ["/%4aoin/ABCD2345", "/join/*"],
    ["/joining/us", "/joining/us"],
    ["/dashboard", "/dashboard"],
  ])("stores %s as %s", (path, stored) => {
    const masks = ["/join/*", "/dev/join/*", "/dashboard/sites/*"];
    expect(cleanPath(new URL(`https://x.com${path}`), masks)).toBe(stored);
  });

  it.each(["join/*", "/join", "/join/*x", "", "/*"])(
    "refuses the mask %j",
    (mask) => {
      expect(() => parseMask(mask)).toThrow("Not a mask");
    },
  );

  it("masks where a click leads, whichever way the address is written", () => {
    const page = new URL("https://example.com/");
    const clean = (props: Record<string, string>) =>
      cleanTarget(props, page, {
        hosts: ["example.com"],
        pathMasks: ["/join/*"],
      });
    for (const to of [
      "/join/SECRET",
      "/a%2F..%2Fjoin/SECRET",
      "www.example.com/join/SECRET",
      "https://example.com/join/SECRET",
    ])
      expect(clean({ to })).toEqual({ to: "/join/*" });
    expect(clean({ to: "/join/SECRET.pdf", file: "SECRET.pdf" })).toEqual({
      to: "/join/*",
      file: "*",
    });
    for (const to of ["other.com/join/room", "mailto:", "not an address"])
      expect(clean({ to })).toEqual({ to });
  });

  it("keeps outside referrers as a host and drops the site's own", () => {
    const hosts = ["example.com"];
    expect(referrerHost("https://www.google.com/search?q=me", hosts)).toBe(
      "google.com",
    );
    expect(
      referrerHost("https://www.example.com/about", hosts),
    ).toBeUndefined();
    expect(referrerHost("android-app://com.slack/", hosts)).toBe("com.slack");
    expect(referrerHost("not a url", hosts)).toBeUndefined();
  });

  it("reads campaign tags", () => {
    expect(
      campaign(
        new URL(
          "https://x.com/?utm_source=X&utm_medium=social&utm_campaign=Launch",
        ),
      ),
    ).toEqual({
      source: "x",
      medium: "social",
      campaign: "launch",
    });
    expect(campaign(new URL("https://x.com/?ref=producthunt")).source).toBe(
      "producthunt",
    );
  });

  it("names devices, browsers and systems", () => {
    expect(device(390, SAFARI_IPHONE)).toBe("mobile");
    expect(device(900, CHROME_MAC)).toBe("tablet");
    expect(device(undefined, SAFARI_IPHONE)).toBe("mobile");
    expect(device(1440, CHROME_MAC)).toBe("desktop");
    expect([browser(CHROME_MAC), os(CHROME_MAC)]).toEqual(["Chrome", "macOS"]);
    expect([browser(SAFARI_IPHONE), os(SAFARI_IPHONE)]).toEqual([
      "Safari",
      "iOS",
    ]);
    expect(browser(`${CHROME_MAC} Edg/145.0.0.0`)).toBe("Edge");
  });
});

describe("masks", () => {
  it.each([
    ["/caf%C3%A9/*", "/caf%C3%A9/SECRET"],
    ["/café/*", "/caf%C3%A9/SECRET"],
    ["/join/./*", "/join/SECRET"],
    ["/a/../join/*", "/join/SECRET"],
    ["//join//*/", "/join/SECRET"],
    ["/join%2Fteam/*", "/join/team/SECRET"],
  ])("%s hides %s", (mask, path) => {
    const url = new URL("https://example.com" + path);
    expect(cleanPath(url, [parseMask(mask)])).not.toContain("SECRET");
  });

  it.each(["/*", "/../*", "/join", "join/*", "/join/a*", "/join?a=/*", ""])(
    "refuses %j, which can't hide a private part",
    (mask) => {
      expect(() => parseMask(mask)).toThrow("Not a mask");
    },
  );
});

describe("sources", () => {
  it("names campaign tags and referrers the same way", () => {
    for (const raw of [
      "linkedin",
      "LinkedIn",
      "linkedin.com",
      "www.linkedin.com",
      "lnkd.in",
    ])
      expect(sourceName(raw)).toBe("LinkedIn");
    expect(sourceName("t.co")).toBe("X");
    expect(sourceName("google.co.uk")).toBe("Google");
    expect(sourceName("news.ycombinator.com")).toBe("Hacker News");
    expect(sourceName("Newsletter")).toBe("newsletter");
    expect(sourceName("evilgoogle.com")).toBe("evilgoogle.com");
  });

  it("adds up sources that share a name", () => {
    expect(
      groupSources([
        { name: "(direct)", visits: 4 },
        { name: "linkedin.com", visits: 3 },
        { name: "github.com", visits: 3 },
        { name: "linkedin", visits: 2 },
      ]),
    ).toEqual([
      { name: "LinkedIn", visits: 5 },
      { name: "(direct)", visits: 4 },
      { name: "GitHub", visits: 3 },
    ]);
  });
});

describe("bots", () => {
  it.each([
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.6 Safari/537.36",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/145.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 (Stripebot/1.0; +https://docs.stripe.com/stripebot-crawler)",
  ])("drops crawlers seen on the portfolio: %s", (ua) => {
    expect(isbot(ua)).toBe(true);
  });

  it("keeps real browsers", () => {
    expect(isbot(CHROME_MAC)).toBe(false);
    expect(isbot(SAFARI_IPHONE)).toBe(false);
  });
});

describe("client IP", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("uses the address Traefik saw, not what the client claims", () => {
    expect(
      clientInfo(
        headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" }),
        "10.0.0.2",
        true,
      ),
    ).toEqual({
      ip: "203.0.113.9",
      country: undefined,
    });
    expect(clientInfo(headers({}), "::ffff:198.51.100.7", true).ip).toBe(
      "198.51.100.7",
    );
  });

  it("trusts Cloudflare's headers only when the request came from Cloudflare", () => {
    const viaCloudflare = headers({
      "x-forwarded-for": "172.70.1.1",
      "cf-connecting-ip": "203.0.113.5",
      "cf-ipcountry": "jo",
    });
    expect(clientInfo(viaCloudflare, undefined, true)).toEqual({
      ip: "203.0.113.5",
      country: "JO",
    });
    expect(clientInfo(viaCloudflare, undefined, false).ip).toBe("172.70.1.1");

    const forged = headers({
      "x-forwarded-for": "203.0.113.9",
      "cf-connecting-ip": "1.2.3.4",
    });
    expect(clientInfo(forged, undefined, true).ip).toBe("203.0.113.9");
    expect(isCloudflare("2606:4700::1")).toBe(true);
  });

  it("reads the city and region, only when Cloudflare sent them", () => {
    // Header values arrive as bytes, one character each.
    const bytes = (text: string) => Buffer.from(text).toString("latin1");
    const h = (peer: string) =>
      headers({
        "x-forwarded-for": peer,
        "cf-connecting-ip": "203.0.113.5",
        "cf-ipcountry": "CH",
        "cf-ipcity": bytes("Z\u00fcrich"),
        "cf-region": "Zurich",
      });
    expect(clientInfo(h("172.70.1.1"), undefined, true)).toMatchObject({
      city: "Z\u00fcrich",
      region: "Zurich",
    });
    const forged = clientInfo(h("203.0.113.9"), undefined, true);
    expect([forged.city, forged.region]).toEqual([undefined, undefined]);
  });

  it("ignores Cloudflare's unknown and Tor countries", () => {
    for (const cc of ["XX", "T1"]) {
      const h = headers({
        "x-forwarded-for": "172.70.1.1",
        "cf-connecting-ip": "203.0.113.5",
        "cf-ipcountry": cc,
      });
      expect(clientInfo(h, undefined, true).country).toBeUndefined();
    }
  });
});

describe("visitor code", () => {
  it("is stable for the same person, site and month, and unrelated otherwise", () => {
    const a = visitorCode("salt-dec", "example.com", "203.0.113.5", CHROME_MAC);
    expect(
      visitorCode("salt-dec", "example.com", "203.0.113.5", CHROME_MAC),
    ).toBe(a);
    expect(
      visitorCode("salt-jan", "example.com", "203.0.113.5", CHROME_MAC),
    ).not.toBe(a);
    expect(
      visitorCode("salt-dec", "other.com", "203.0.113.5", CHROME_MAC),
    ).not.toBe(a);
    expect(
      visitorCode("salt-dec", "example.com", "203.0.113.6", CHROME_MAC),
    ).not.toBe(a);
    expect(
      visitorCode("salt-dec", "example.com", "203.0.113.5", SAFARI_IPHONE),
    ).not.toBe(a);
  });

  it("ignores the half of an IPv6 address that devices keep changing", () => {
    const code = (ip: string) => visitorCode("salt", "a.com", ip, "Chrome");
    const home = code("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    for (const ip of [
      "2001:db8:1:2:1111:2222:3333:4444",
      "2001:0DB8:0001:0002::1",
      "2001:db8:1:2::",
      "2001:db8:1:2::1%eth0",
    ])
      expect(code(ip)).toBe(home);
    expect(code("2001:db8:1:3:aaaa:bbbb:cccc:dddd")).not.toBe(home);
    expect(code("2001:db8::1")).toBe(code("2001:db8:0:0:9::"));
    expect(code("::1")).toBe(code("::2"));
    expect(code("203.0.113.1")).not.toBe(code("203.0.113.2"));
  });

  it("uses UTC months", () => {
    expect(monthKey(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12-01");
    expect(monthKey(new Date("2027-01-01T00:00:00Z"))).toBe("2027-01-01");
  });
});

describe("rate limit", () => {
  it("allows a burst, then refills over time", () => {
    let t = 0;
    const limiter = createRateLimiter({
      perMinute: 60,
      burst: 3,
      now: () => t,
    });
    expect([1, 2, 3, 4].map(() => limiter.allow("ip"))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(limiter.allow("other")).toBe(true);
    t += 1000;
    expect(limiter.allow("ip")).toBe(true);
    expect(limiter.allow("ip")).toBe(false);
    t += 60_000;
    limiter.sweep();
    expect(limiter.size()).toBe(0);
  });
});

describe("writer", () => {
  const row = (n: number): EventRow => ({
    ts: new Date(),
    siteId: "x",
    type: 1,
    visitor: BigInt(n),
    pageviewId: "p",
    path: "/",
  });

  it("writes in batches", async () => {
    const batches: number[] = [];
    const metrics = new Metrics();
    const writer = createWriter({
      insert: async (rows) => {
        batches.push(rows.length);
      },
      metrics,
      batchSize: 2,
    });
    for (let i = 0; i < 5; i++) writer.push(row(i));
    await writer.stop();
    expect(batches.reduce((a, b) => a + b, 0)).toBe(5);
    expect(Math.max(...batches)).toBeLessThanOrEqual(2);
    expect(metrics.get("saved")).toBe(5);
  });

  it("keeps rows while the database is down and drops new ones when full", async () => {
    let up = false;
    const saved: EventRow[] = [];
    const metrics = new Metrics();
    const writer = createWriter({
      insert: async (rows) => {
        if (!up) throw new Error("down");
        saved.push(...rows);
      },
      metrics,
      batchSize: 10,
      maxQueue: 3,
      log: () => undefined,
    });
    for (let i = 0; i < 5; i++) writer.push(row(i));
    await writer.flush();
    expect(metrics.get("flush_errors")).toBe(1);
    expect(metrics.get("dropped_overflow")).toBe(2);
    up = true;
    await writer.stop();
    expect(saved.map((r) => r.visitor)).toEqual([0n, 1n, 2n]);
  });
});
