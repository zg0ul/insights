// Shared browser tracker. The /_i/private.js entry point restricts URLs and events.
//
// <script defer src="/_i/s.js" data-site="example.com"></script>
//
// The standard /_i/s.js entry point sends three kinds of events to /_i/e:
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

function privatePaths(site: string, script: HTMLScriptElement, origin: string) {
  const allowed =
    (site === "suuuperxo.zg0ul.com" &&
      origin === "https://suuuperxo.zg0ul.com") ||
    (site === "pasteit.live" &&
      (origin === "https://pasteit.live" ||
        origin === "https://www.pasteit.live"));
  if (!allowed || script.src !== origin + "/_i/private.js") return;
  const paths = script.dataset.paths?.trim().split(/\s+/);
  if (
    !paths?.every(
      (p) => p === "/" || /^(?:\/[a-zA-Z0-9_-]+)+(?:\/\*)?$/.test(p),
    )
  )
    return;
  return paths;
}

function label(paths: string[], pathname: string) {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (paths.includes(path)) return path;
  return (
    paths.find((p) => p.endsWith("/*") && path.startsWith(p.slice(0, -1))) ??
    "/other"
  );
}

export function start(
  win: Window = window,
  script = win.document.currentScript as HTMLScriptElement | null,
  mode: "standard" | "private" = "standard",
): void {
  const doc = win.document;
  const nav = win.navigator;
  const loc = win.location;
  const site = script?.dataset.site;
  if (!script || !site) return;
  const paths =
    mode === "private" ? privatePaths(site, script, loc.origin) : undefined;
  if (mode === "private" && !paths) return;
  const endpoint = new URL("e", script.src).href;

  const pending = win.insights?.q ?? [];
  const noop: InsightsFn = () => undefined;

  if (
    optedOut(win, mode) ||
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
    // Beacon cannot omit cookies or enforce an origin-only Referer.
    if (!paths) {
      try {
        if (nav.sendBeacon(endpoint, new Blob([data], { type: "text/plain" })))
          return;
      } catch {
        // fall through to fetch
      }
    }
    void win
      .fetch(endpoint, {
        method: "POST",
        body: data,
        keepalive: true,
        ...(paths
          ? ({
              credentials: "omit",
              referrerPolicy: "strict-origin",
              mode: "same-origin",
            } as const)
          : {}),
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
    href = paths ? "https://" + site + label(paths, path) : loc.href;
    pv = id();
    engagedMs = 0;
    lastActivity = lastTick = Date.now();
    send({
      s: site,
      t: "pageview",
      u: href,
      pv,
      ...(paths ? {} : { r: referrer }),
      w: win.screen.width,
    });
  };

  const track: InsightsFn = (name, props) => {
    if (!pv) return;
    send({
      s: site,
      t: "event",
      u: paths ? href : loc.href,
      pv,
      n: name,
      ...(!paths && props ? { p: props } : {}),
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
      if (!paths && eventName) track(eventName);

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

  win.insights = paths ? noop : track;
  pageview(doc.referrer);
  if (!paths) {
    for (const [name, props] of pending) track(name, props);
  }
}

function optedOut(win: Window, mode: "private" | "standard"): boolean {
  try {
    const flag = new URLSearchParams(win.location.search).get(
      "insights-ignore",
    );
    if (flag === "1") win.localStorage.setItem(IGNORE_KEY, "1");
    if (flag === "0") win.localStorage.removeItem(IGNORE_KEY);
    return win.localStorage.getItem(IGNORE_KEY) === "1";
  } catch {
    return mode === "private";
  }
}

function id(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
