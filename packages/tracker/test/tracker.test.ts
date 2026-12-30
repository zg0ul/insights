import { Window as HappyWindow } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { start } from "../src/tracker.ts";

interface Sent {
  t: string;
  u: string;
  pv: string;
  r?: string;
  w?: number;
  n?: string;
  p?: Record<string, unknown>;
  e?: number;
  l?: string;
  d?: number;
}

interface Page {
  win: Window;
  messages: () => Promise<Sent[]>;
}

/** A fresh browser window per test, so earlier tests' listeners can't send. */
function load(
  options: {
    path?: string;
    gpc?: boolean;
    webdriver?: boolean;
    referrer?: string;
    clicks?: boolean;
    win?: Window;
    before?: (win: Window) => void;
  } = {},
): Page {
  const win =
    options.win ??
    (new HappyWindow({ url: "https://example.com/" }) as unknown as Window);
  win.history.replaceState(null, "", options.path ?? "/");
  const sent: Promise<Sent>[] = [];
  Object.defineProperty(win.navigator, "sendBeacon", {
    configurable: true,
    value: (url: string, blob: Blob) => {
      expect(url).toBe("https://example.com/_i/e");
      sent.push(blob.text().then((t) => JSON.parse(t) as Sent));
      return true;
    },
  });
  // happy-dom reports itself as automated, which the script refuses to track
  Object.defineProperty(win.navigator, "webdriver", {
    configurable: true,
    value: options.webdriver ?? false,
  });
  Object.defineProperty(win.navigator, "globalPrivacyControl", {
    configurable: true,
    value: options.gpc ?? false,
  });
  Object.defineProperty(win.document, "referrer", {
    configurable: true,
    value: options.referrer ?? "",
  });
  options.before?.(win);
  const script = win.document.createElement("script");
  script.src = "https://example.com/_i/s.js";
  script.dataset.site = "example.com";
  if (options.clicks) script.dataset.clicks = "";
  start(win, script);
  return { win, messages: () => Promise.all(sent) };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("tracker", () => {
  it("records the first page with its referrer and screen width", async () => {
    const { win, messages } = load({
      path: "/about?x=1",
      referrer: "https://google.com/",
    });
    const [first] = await messages();
    expect(first).toMatchObject({
      t: "pageview",
      r: "https://google.com/",
      w: win.screen.width,
    });
    expect(first?.u).toBe("https://example.com/about?x=1");
    expect(first?.pv).toMatch(/^[a-f0-9]{24}$/);
  });

  it("records client-side navigations and the time spent on the page before", async () => {
    const { win, messages } = load();
    vi.advanceTimersByTime(5_000);
    win.history.pushState(null, "", "/projects");
    const [first, engagement, second] = await messages();
    expect(engagement).toMatchObject({
      t: "engagement",
      pv: first?.pv,
      u: "https://example.com/",
    });
    expect(engagement?.e).toBeGreaterThanOrEqual(4_000);
    expect(engagement?.e).toBeLessThanOrEqual(5_000);
    expect(second).toMatchObject({
      t: "pageview",
      r: "",
      u: "https://example.com/projects",
    });
    expect(second?.pv).not.toBe(first?.pv);
  });

  it("ignores URL changes that keep the same page", async () => {
    const { win, messages } = load();
    win.history.replaceState(null, "", "/?tab=2");
    win.history.pushState(null, "", "/#section");
    expect(await messages()).toHaveLength(1);
  });

  it("stops counting time after two idle minutes", async () => {
    const { win, messages } = load();
    vi.advanceTimersByTime(10 * 60_000);
    win.history.pushState(null, "", "/next");
    const [, engagement] = await messages();
    expect(engagement?.e).toBeGreaterThanOrEqual(119_000);
    expect(engagement?.e).toBeLessThanOrEqual(121_000);
  });

  it("sends nothing when the browser asks not to be tracked", async () => {
    const { win, messages } = load({ gpc: true });
    win.insights?.("signup");
    win.history.pushState(null, "", "/other");
    expect(await messages()).toHaveLength(0);
  });

  it("sends nothing under browser automation", async () => {
    const { messages } = load({ webdriver: true });
    expect(await messages()).toHaveLength(0);
  });

  it("sends nothing after ?insights-ignore=1, until ?insights-ignore=0", async () => {
    const first = load({ path: "/?insights-ignore=1" });
    expect(await first.messages()).toHaveLength(0);
    const again = load({ win: first.win, path: "/" });
    expect(await again.messages()).toHaveLength(0);
    const back = load({ win: first.win, path: "/?insights-ignore=0" });
    expect(await back.messages()).toHaveLength(1);
  });

  it("records outbound links, downloads and named elements", async () => {
    const { win, messages } = load();
    win.document.body.innerHTML = `
      <a id="out" href="https://github.com/zg0ul">GitHub</a>
      <a id="cv" href="/resume.pdf">CV</a>
      <a id="inside" href="/projects">Projects</a>
      <button id="named" data-insights-event="contact_open">Contact</button>`;
    for (const id of ["out", "cv", "inside", "named"]) {
      const el = win.document.getElementById(id);
      el?.addEventListener("click", (e) => {
        e.preventDefault();
      });
      el?.click();
    }
    const events = (await messages()).filter((m) => m.t === "event");
    expect(events.map((m) => [m.n, m.p])).toEqual([
      ["outbound", { host: "github.com" }],
      ["download", { file: "resume.pdf" }],
      ["contact_open", undefined],
    ]);
  });

  it("records every link and button only when the site asks for clicks", async () => {
    const html = `
      <a id="out" href="https://github.com/zg0ul?token=secret"><i>GitHub</i></a>
      <a id="cv" href="/resume.pdf">CV</a>
      <a id="inside" href="/projects?token=secret">All   projects<b aria-hidden="true">02</b></a>
      <a id="mail" href="mailto:me@example.com">Email me</a>
      <button id="icon" aria-label="Open menu"><i>x</i></button>
      <button id="long">${"a".repeat(200)}</button>
      <button id="named" data-insights-event="contact_open">Contact</button>
      <input id="typed" value="private text" />
      <p id="text">Just text</p>`;
    const clickAll = async (clicks: boolean) => {
      const { win, messages } = load({ clicks });
      win.document.body.innerHTML = html;
      for (const el of win.document.body.querySelectorAll<HTMLElement>(
        "[id]",
      )) {
        el.addEventListener("click", (e) => {
          e.preventDefault();
        });
        (el.querySelector("i") ?? el).click();
      }
      return (await messages())
        .filter((m) => m.t === "event")
        .map((m) => [m.n, m.p]);
    };
    expect(await clickAll(true)).toEqual([
      [
        "outbound",
        { host: "github.com", label: "GitHub", to: "github.com/zg0ul" },
      ],
      ["download", { file: "resume.pdf", label: "CV", to: "/resume.pdf" }],
      ["click", { label: "All projects", to: "/projects" }],
      ["click", { label: "Email me", to: "mailto:" }],
      ["click", { label: "Open menu" }],
      ["click", { label: "a".repeat(80) }],
      ["contact_open", undefined],
      ["click", { label: "Contact" }],
    ]);
    expect(await clickAll(false)).toEqual([
      ["outbound", { host: "github.com" }],
      ["download", { file: "resume.pdf" }],
      ["contact_open", undefined],
    ]);
  });

  it("never reads what a visitor typed inside a button-like element", async () => {
    const { win, messages } = load({ clicks: true });
    win.document.body.innerHTML = `
      <div role="button">Card <span contenteditable="true">SECRET</span>
        <textarea>SECRET</textarea></div>
      <div contenteditable="true"><button>SECRET</button></div>`;
    for (const el of win.document.body.querySelectorAll<HTMLElement>(
      "span,button",
    ))
      el.click();
    const events = (await messages()).filter((m) => m.t === "event");
    expect(events.map((m) => m.p)).toEqual([{ label: "Card" }, { label: "" }]);
  });

  it("records button inputs and links inside drawings", async () => {
    const { win, messages } = load({ clicks: true });
    win.document.body.innerHTML = `
      <input type="button" value="Play" /><input type="reset" value="Clear" />
      <input type="text" value="SECRET" />
      <svg><a href="https://other.example/path"><text>Map</text></a></svg>`;
    for (const el of win.document.body.querySelectorAll("input,text"))
      el.dispatchEvent(
        new (win as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent(
          "click",
          { bubbles: true },
        ),
      );
    const events = (await messages()).filter((m) => m.t === "event");
    expect(events.map((m) => [m.n, m.p])).toEqual([
      ["click", { label: "Play" }],
      ["click", { label: "Clear" }],
      [
        "outbound",
        { host: "other.example", label: "Map", to: "other.example/path" },
      ],
    ]);
  });

  it("counts a middle click, which opens a new tab, but not a right click", async () => {
    const { win, messages } = load({ clicks: true });
    win.document.body.innerHTML = `<a href="/projects">Projects</a>`;
    const link = win.document.querySelector("a");
    const Mouse = (win as unknown as { MouseEvent: typeof MouseEvent })
      .MouseEvent;
    for (const button of [1, 2])
      link?.dispatchEvent(new Mouse("auxclick", { bubbles: true, button }));
    const events = (await messages()).filter((m) => m.t === "event");
    expect(events).toHaveLength(1);
  });

  it("reports the language and how far down the page was read", async () => {
    const { win, messages } = load();
    const page = win.document.documentElement;
    Object.defineProperty(page, "scrollHeight", { value: 4000 });
    Object.defineProperty(win, "innerHeight", { value: 1000 });
    Object.defineProperty(win, "scrollY", { value: 1000, writable: true });
    vi.advanceTimersByTime(2_000);
    (win as { scrollY: number }).scrollY = 0;
    vi.advanceTimersByTime(2_000);
    win.history.pushState(null, "", "/next");
    const [first, engagement] = await messages();
    expect(first?.l).toBe(win.navigator.language);
    expect(engagement?.d).toBe(50);
  });

  it("sends calls made before the script loaded", async () => {
    const { messages } = load({
      before: (win) => {
        win.insights = Object.assign(() => undefined, {
          q: [["early", { a: 1 }]] as [string, { a: number }][],
        });
      },
    });
    const events = (await messages()).filter((m) => m.t === "event");
    expect(events).toMatchObject([{ n: "early", p: { a: 1 } }]);
  });
});
