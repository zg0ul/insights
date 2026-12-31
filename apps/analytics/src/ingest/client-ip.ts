import { BlockList, isIP } from "node:net";

// https://www.cloudflare.com/ips/ (checked 2026-12). Cloudflare changes these
// rarely; a stale list only means its country and IP headers are ignored.
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];
const CLOUDFLARE_V6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

const cloudflare = new BlockList();
for (const cidr of CLOUDFLARE_V4) add(cidr, "ipv4");
for (const cidr of CLOUDFLARE_V6) add(cidr, "ipv6");

function add(cidr: string, type: "ipv4" | "ipv6") {
  const [net = "", prefix = ""] = cidr.split("/");
  cloudflare.addSubnet(net, Number(prefix), type);
}

export function isCloudflare(ip: string): boolean {
  const v = isIP(ip);
  return v !== 0 && cloudflare.check(ip, v === 4 ? "ipv4" : "ipv6");
}

export interface ClientInfo {
  ip: string;
  /** ISO country from Cloudflare, when trusted. */
  country: string | undefined;
  /** From Cloudflare too, once "Add visitor location headers" is on. */
  region: string | undefined;
  city: string | undefined;
}

/**
 * The visitor's IP. Traefik appends the address that connected to it as the
 * last X-Forwarded-For entry; earlier entries are whatever the client sent and
 * are ignored. If that address is Cloudflare's, Cloudflare's own header names
 * the visitor.
 */
export function clientInfo(
  headers: Headers,
  socketAddress: string | undefined,
  trustCloudflare: boolean,
): ClientInfo {
  const forwarded = headers.get("x-forwarded-for");
  const last = forwarded?.split(",").pop()?.trim();
  const peer = unmap(last ? last : (socketAddress ?? ""));

  if (trustCloudflare && isCloudflare(peer)) {
    const ip = unmap(headers.get("cf-connecting-ip")?.trim() ?? "");
    if (isIP(ip)) {
      const cc = headers.get("cf-ipcountry")?.toUpperCase();
      return {
        ip,
        country: cc && /^[A-Z]{2}$/.test(cc) && cc !== "XX" ? cc : undefined,
        region: place(headers.get("cf-region")),
        city: place(headers.get("cf-ipcity")),
      };
    }
  }
  return { ip: peer, country: undefined, region: undefined, city: undefined };
}

/** Cloudflare sends UTF-8, which header values hold as one character per byte. */
function place(value: string | null): string | undefined {
  if (!value) return undefined;
  const name = Buffer.from(value, "latin1").toString("utf8").trim();
  return name.slice(0, 100) || undefined;
}

function unmap(ip: string): string {
  return ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}
