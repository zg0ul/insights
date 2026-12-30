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
// With data-clicks on the script tag, a click on any other link or button is an
// event too, and every click carries its visible label. Use it only where
// labels are public. What a visitor types is never read.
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
  l?: string;
  d?: number;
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
const CONTROLS =
  "a,button,summary,[role=button],[role=tab],[role=menuitem],input[type=button],input[type=submit],input[type=reset]";
// Never part of a label: where a visitor types, and decoration.
const UNREAD = "input,textarea,select,[contenteditable],[aria-hidden=true]";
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
  const clicks = script.dataset.clicks !== undefined;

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
  let depth = 0;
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

  // Once a second, not on every scroll: reading the page height can force the
  // browser to lay the page out.
  const measure = () => {
    if (doc.visibilityState !== "visible") return;
    const height = doc.documentElement.scrollHeight;
    if (!height) return;
    const seen = Math.round(((win.scrollY + win.innerHeight) / height) * 100);
    depth = Math.max(depth, Math.min(100, seen));
  };

  const flushEngagement = () => {
    tick();
    if (pv && engagedMs >= 1000) {
      send({
        s: site,
        t: "engagement",
        u: href,
        pv,
        e: engagedMs,
        ...(depth ? { d: depth } : {}),
      });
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
    depth = 0;
    lastActivity = lastTick = Date.now();
    send({
      s: site,
      t: "pageview",
      u: loc.href,
      pv,
      r: referrer,
      w: win.screen.width,
      l: nav.language,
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
  setInterval(() => {
    tick();
    measure();
  }, TICK_MS);

  const onClick = (event: MouseEvent) => {
    if (event.button > 1) return; // right click
    const target = event.target as Element | null;
    const named = target?.closest<HTMLElement>("[data-insights-event]");
    const eventName = named?.dataset.insightsEvent;
    if (eventName) track(eventName);

    const control = clicks ? target?.closest(CONTROLS) : null;
    const text: Props = control ? { label: label(control) } : {};
    const link = target?.closest("a");
    // A link inside an SVG has an object for its href.
    const href =
      typeof link?.href === "string" ? link.href : link?.getAttribute("href");
    let url: URL | undefined;
    try {
      if (href) url = new URL(href, loc.href);
    } catch {
      // not an address
    }
    const web = url?.protocol.startsWith("http");
    const outside = web && url?.host !== loc.host;
    const place = url && (outside ? url.host : "") + url.pathname;
    const to: Props = control && place ? { to: place.slice(0, 200) } : {};
    if (
      url &&
      web &&
      (link?.hasAttribute("download") || DOWNLOAD.test(url.pathname))
    ) {
      track("download", {
        file: url.pathname.split("/").pop() ?? url.pathname,
        ...text,
        ...to,
      });
    } else if (url && outside) {
      track("outbound", {
        host: url.host,
        ...text,
        ...to,
      });
    } else if (control) {
      // mailto: and tel: keep only the kind, never the address.
      track("click", {
        ...text,
        ...(url && !web ? { to: url.protocol } : to),
      });
    }
  };
  doc.addEventListener("click", onClick, { capture: true });
  // A middle click opens a link in a new tab and is not a "click".
  doc.addEventListener("auxclick", onClick, { capture: true });

  win.insights = track;
  pageview(doc.referrer);
  for (const [name, props] of pending) track(name, props);
}

function label(control: Element): string {
  if (control.closest("[contenteditable]")) return "";
  let text = control.getAttribute("aria-label");
  if (text === null && control.tagName === "INPUT")
    text = (control as HTMLInputElement).value;
  if (text === null) {
    const copy = control.cloneNode(true) as Element;
    copy.querySelectorAll(UNREAD).forEach((el) => {
      el.remove();
    });
    text = copy.textContent;
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 80);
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
