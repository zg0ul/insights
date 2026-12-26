// Turns a URL, referrer and browser string into the few fields we keep.
// Query strings and fragments are never stored: they can hold tokens or
// personal data (PasteIt links, password resets).

/**
 * The path to store. When it starts with one of the site's masks, the mask is
 * stored instead of the path, so what `*` stands for is never saved.
 */
export function cleanPath(url: URL, masks: readonly string[] = []): string {
  let path = url.pathname;
  try {
    path = decodeURI(path);
  } catch {
    // keep it encoded
  }
  // Servers treat //join/x and /join%2Fx like /join/x, so masks must too.
  path = path.replace(/%2f/gi, "/").replace(/\/{2,}/g, "/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const mask = masks.find((m) => startsWithMask(path, m));
  return (mask ?? path).slice(0, 500) || "/";
}

function startsWithMask(path: string, mask: string): boolean {
  const parts = path.split("/");
  return mask
    .split("/")
    .every((m, i) => (m === "*" ? Boolean(parts[i]) : m === parts[i]));
}

export function stripWww(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

/** Host of an outside referrer; undefined for none or for the site itself. */
export function referrerHost(
  referrer: string | undefined,
  siteHosts: readonly string[],
): string | undefined {
  if (!referrer) return undefined;
  let host: string;
  try {
    const url = new URL(referrer);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      // Android apps send android-app://com.example/
      return url.protocol === "android-app:"
        ? url.host.slice(0, 100) || undefined
        : undefined;
    }
    host = stripWww(url.host);
  } catch {
    return undefined;
  }
  if (siteHosts.some((h) => stripWww(h) === host)) return undefined;
  return host.slice(0, 100);
}

export interface Campaign {
  source: string | undefined;
  medium: string | undefined;
  campaign: string | undefined;
}

export function campaign(url: URL): Campaign {
  const q = url.searchParams;
  const get = (k: string) => {
    const value = q.get(k)?.trim().toLowerCase().slice(0, 100);
    return value ? value : undefined;
  };
  return {
    source: get("utm_source") ?? get("ref") ?? get("source"),
    medium: get("utm_medium"),
    campaign: get("utm_campaign"),
  };
}

export type Device = "mobile" | "tablet" | "desktop";

export function device(
  screenWidth: number | undefined,
  userAgent: string,
): Device {
  if (screenWidth !== undefined) {
    if (screenWidth < 768) return "mobile";
    if (screenWidth < 1024) return "tablet";
    return "desktop";
  }
  if (/iPad|Tablet/i.test(userAgent)) return "tablet";
  if (/Mobi|Android|iPhone/i.test(userAgent)) return "mobile";
  return "desktop";
}

// Order matters: Edge and Opera also say "Chrome", Chrome also says "Safari".
const BROWSERS: [string, RegExp][] = [
  ["Edge", /Edg(e|A|iOS)?\//],
  ["Opera", /OPR\/|Opera/],
  ["Samsung Internet", /SamsungBrowser\//],
  ["Firefox", /Firefox\/|FxiOS\//],
  ["Chrome", /Chrome\/|CriOS\//],
  ["Safari", /Safari\//],
];

const SYSTEMS: [string, RegExp][] = [
  ["iOS", /iPhone|iPad|iPod/],
  ["Android", /Android/],
  ["ChromeOS", /CrOS/],
  ["Windows", /Windows/],
  ["macOS", /Mac OS X|Macintosh/],
  ["Linux", /Linux/],
];

export function browser(userAgent: string): string {
  return BROWSERS.find(([, re]) => re.test(userAgent))?.[0] ?? "Other";
}

export function os(userAgent: string): string {
  return SYSTEMS.find(([, re]) => re.test(userAgent))?.[0] ?? "Other";
}
