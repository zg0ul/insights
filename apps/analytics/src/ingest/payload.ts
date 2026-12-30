// Validates what the browser script sends. Anything unexpected is rejected
// rather than repaired: the script is ours, so bad input is noise or abuse.

export type Props = Record<string, string | number | boolean>;

export type Payload =
  | {
      type: "pageview";
      site: string;
      url: URL;
      pageviewId: string;
      referrer: string | undefined;
      screenWidth: number | undefined;
      language: string | undefined;
    }
  | {
      type: "engagement";
      site: string;
      url: URL;
      pageviewId: string;
      engagedMs: number;
      /** Percent of the page reached so far. */
      scrollDepth: number | undefined;
    }
  | {
      type: "event";
      site: string;
      url: URL;
      pageviewId: string;
      name: string;
      props: Props | undefined;
    };

const SITE = /^[a-z0-9][a-z0-9.-]{0,99}$/;
const PAGEVIEW_ID = /^[a-f0-9]{16,32}$/;
const EVENT_NAME = /^[a-zA-Z0-9_.:-]{1,64}$/;
const PROP_KEY = /^[a-zA-Z0-9_.:-]{1,40}$/;
const MAX_URL = 2048;
const MAX_ENGAGED_MS = 30 * 60_000; // one report can't claim more than 30 minutes

export function parsePayload(body: unknown): Payload | undefined {
  if (!isObject(body)) return undefined;
  const { s, t, u, pv } = body;
  if (typeof s !== "string" || !SITE.test(s)) return undefined;
  if (typeof pv !== "string" || !PAGEVIEW_ID.test(pv)) return undefined;
  const url = parseUrl(u);
  if (!url) return undefined;
  const base = { site: s, url, pageviewId: pv };

  if (t === "pageview") {
    const r = body.r;
    const w = body.w;
    return {
      type: "pageview",
      ...base,
      referrer:
        typeof r === "string" && r.length > 0 && r.length <= MAX_URL
          ? r
          : undefined,
      screenWidth:
        typeof w === "number" && Number.isInteger(w) && w > 0 && w < 20_000
          ? w
          : undefined,
      language:
        typeof body.l === "string"
          ? /^[a-z]{2,3}(?=-|$)/i.exec(body.l)?.[0].toLowerCase()
          : undefined,
    };
  }
  if (t === "engagement") {
    const e = body.e;
    if (
      typeof e !== "number" ||
      !Number.isInteger(e) ||
      e < 0 ||
      e > MAX_ENGAGED_MS
    )
      return undefined;
    const d = body.d;
    return {
      type: "engagement",
      ...base,
      engagedMs: e,
      scrollDepth:
        typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 100
          ? d
          : undefined,
    };
  }
  if (t === "event") {
    const n = body.n;
    if (typeof n !== "string" || !EVENT_NAME.test(n)) return undefined;
    const props = parseProps(body.p);
    if (props === null) return undefined;
    return { type: "event", ...base, name: n, props };
  }
  return undefined;
}

function parseUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > MAX_URL) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

/** undefined: no props. null: invalid. */
function parseProps(value: unknown): Props | undefined | null {
  if (value === undefined) return undefined;
  if (!isObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > 10) return null;
  const props: Props = {};
  for (const [key, v] of entries) {
    if (!PROP_KEY.test(key)) return null;
    if (typeof v === "string") {
      if (v.length > 200) return null;
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) return null;
    } else if (typeof v !== "boolean") {
      return null;
    }
    props[key] = v;
  }
  return props;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
