// Browser script served at /_i/s.js. Kept dependency-free and small.
//
// <script defer src="/_i/s.js" data-site="example.com"></script>
//
// Sends three kinds of events to /_i/e (next to the script):
//   pageview    every page opened, including client-side navigations
//   engagement  milliseconds the page was on screen and in use, sent as deltas
//   event       named actions: outbound links, downloads, data-insights-event
//               clicks, and window.insights("name", { props })
//
// Sends nothing when the browser asks not to be tracked (Global Privacy
// Control or Do Not Track), under automation, or when this browser opted out
// with ?insights-ignore=1 (undo with ?insights-ignore=0).

type Props = Record<string, string | number | boolean>;
type Call = [string, Props?];
interface InsightsFn {
  (name: string, props?: Props): void;
  q?: Call[];
}
interface Payload {
  s: string;
  t: "pageview" | "engagement" | "event";
  u: string;
  pv: string;
  r?: string;
  w?: number;
  n?: string;
  p?: Props;
  e?: number;
}

declare global {
  interface Window {
    insights?: InsightsFn;
  }
  interface Navigator {
    globalPrivacyControl?: boolean;
  }
}

const IDLE_MS = 120_000;
const TICK_MS = 1_000;
const IGNORE_KEY = "insights:ignore";
const DOWNLOAD = /\.(pdf|zip|dmg|exe|apk|ipa|csv|xlsx?|docx?|pptx?|mp4|mp3)$/i;

export function start(
  win: Window = window,
  script = win.document.currentScript as HTMLScriptElement | null,
): void {
  const doc = win.document;
  const nav = win.navigator;
  const loc = win.location;
  const site = script?.dataset.site;
  if (!script || !site) return;
  const endpoint = new URL("e", script.src).href;

  const pending = win.insights?.q ?? [];
  const noop: InsightsFn = () => undefined;

  if (
    optedOut(win) ||
    nav.globalPrivacyControl === true ||
    nav.doNotTrack === "1" ||
    nav.webdriver
  ) {
    win.insights = noop;
    return;
  }

  let pv = "";
  let path = "";
  // Address of the page being timed: by the time its time is sent, a
  // client-side navigation may already have changed location.
  let href = "";
  let engagedMs = 0;
  let lastTick = Date.now();
  let lastActivity = lastTick;

  const send = (body: Payload) => {
    const data = JSON.stringify(body);
    try {
      if (nav.sendBeacon(endpoint, new Blob([data], { type: "text/plain" })))
        return;
    } catch {
      // fall through to fetch
    }
    void win
      .fetch(endpoint, {
        method: "POST",
        body: data,
        keepalive: true,
        headers: { "content-type": "text/plain" },
      })
      .catch(() => undefined);
  };

  const tick = () => {
    const now = Date.now();
    if (doc.visibilityState === "visible" && now - lastActivity < IDLE_MS) {
      engagedMs += Math.min(now - lastTick, 2 * TICK_MS);
    }
    lastTick = now;
  };

  const flushEngagement = () => {
    tick();
    if (pv && engagedMs >= 1000) {
      send({ s: site, t: "engagement", u: href, pv, e: engagedMs });
      engagedMs = 0;
    }
  };

  const pageview = (referrer: string) => {
    if (loc.pathname === path) return;
    flushEngagement();
    path = loc.pathname;
    href = loc.href;
    pv = id();
    engagedMs = 0;
    lastActivity = lastTick = Date.now();
    send({
      s: site,
      t: "pageview",
      u: loc.href,
      pv,
      r: referrer,
      w: win.screen.width,
    });
  };

  const track: InsightsFn = (name, props) => {
    if (!pv) return;
    send({
      s: site,
      t: "event",
      u: loc.href,
      pv,
      n: name,
      ...(props ? { p: props } : {}),
    });
  };

  // Client-side navigations (Next.js, React Router) change the URL through the
  // History API without a page load.
  for (const method of ["pushState", "replaceState"] as const) {
    const original = win.history[method].bind(win.history);
    win.history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      pageview("");
    };
  }
  win.addEventListener("popstate", () => {
    pageview("");
  });

  const active = () => {
    lastActivity = Date.now();
  };
  for (const type of [
    "pointerdown",
    "pointermove",
    "keydown",
    "scroll",
    "touchstart",
    "wheel",
  ]) {
    win.addEventListener(type, active, { passive: true, capture: true });
  }

  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "hidden") flushEngagement();
    else lastTick = lastActivity = Date.now();
  });
  win.addEventListener("pagehide", flushEngagement);
  setInterval(tick, TICK_MS);

  doc.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      const named = target?.closest<HTMLElement>("[data-insights-event]");
      const eventName = named?.dataset.insightsEvent;
      if (eventName) track(eventName);

      const link = target?.closest("a");
      if (!link?.href) return;
      let url: URL;
      try {
        url = new URL(link.href, loc.href);
      } catch {
        return;
      }
      if (!url.protocol.startsWith("http")) return;
      if (link.hasAttribute("download") || DOWNLOAD.test(url.pathname)) {
        track("download", {
          file: url.pathname.split("/").pop() ?? url.pathname,
        });
      } else if (url.host !== loc.host) {
        track("outbound", { host: url.host });
      }
    },
    { capture: true },
  );

  win.insights = track;
  pageview(doc.referrer);
  for (const [name, props] of pending) track(name, props);
}

function optedOut(win: Window): boolean {
  try {
    const flag = new URLSearchParams(win.location.search).get(
      "insights-ignore",
    );
    if (flag === "1") win.localStorage.setItem(IGNORE_KEY, "1");
    if (flag === "0") win.localStorage.removeItem(IGNORE_KEY);
    return win.localStorage.getItem(IGNORE_KEY) === "1";
  } catch {
    return false;
  }
}

function id(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
