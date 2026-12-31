import type { Db } from "./db/client.ts";
import { sites } from "./db/schema.ts";
import { cleanPath, stripWww } from "./ingest/enrich.ts";

export interface Site {
  id: string;
  name: string;
  hosts: string[];
  /** Address patterns stored in place of the real path, such as /join/*. */
  pathMasks: string[];
}

export interface SiteRegistry {
  get(id: string): Promise<Site | undefined>;
  list(): Promise<Site[]>;
  /** False when a site with this ID exists. It is left as it was. */
  add(site: Site): Promise<boolean>;
}

/** Sites from the database, re-read at most once a minute. */
export function createSiteRegistry(db: Db, ttlMs = 60_000): SiteRegistry {
  let loaded: { at: number; byId: Promise<Map<string, Site>> } | undefined;

  const all = () => {
    if (!loaded || Date.now() - loaded.at > ttlMs) {
      const byId = db
        .select({
          id: sites.id,
          name: sites.name,
          hosts: sites.hosts,
          pathMasks: sites.pathMasks,
        })
        .from(sites)
        .then((rows) => new Map(rows.map((s) => [s.id, s])));
      byId.catch(() => {
        loaded = undefined;
      });
      loaded = { at: Date.now(), byId };
    }
    return loaded.byId;
  };

  return {
    async get(id) {
      return (await all()).get(id);
    },
    async list() {
      return [...(await all()).values()].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    },
    async add(site) {
      const added = await db
        .insert(sites)
        .values(site)
        .onConflictDoNothing()
        .returning({ id: sites.id });
      // Count its visits now, not at the next re-read.
      loaded = undefined;
      return added.length > 0;
    },
  };
}

/**
 * Checks a mask: a path whose segments are either plain text or a whole `*`,
 * with at least one of each. (`/*` alone would hide every page.) Returns it
 * spelled the way visits are, or it would match none and hide nothing.
 */
export function parseMask(value: string): string {
  const mask = value.startsWith("/")
    ? cleanPath(new URL("https://site.invalid" + value))
    : "";
  const segments = mask.split("/").slice(1);
  const valid =
    segments.every((s) => s === "*" || !s.includes("*")) &&
    segments.includes("*") &&
    segments.some((s) => s !== "*");
  if (!valid) throw new Error(`Not a mask: "${value}". Example: "/join/*"`);
  return mask;
}

const HOST =
  /^(?=.{4,100}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

const isList = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((v) => typeof v === "string" && v.length <= 200);

/**
 * A new site as sent to the API, or null. Hosts must be written the way a
 * browser reports them, because a visit from any other spelling is dropped.
 */
export function parseSite(input: unknown): Site | null {
  if (typeof input !== "object" || input === null) return null;
  const { id, name, hosts, pathMasks } = input as Record<string, unknown>;
  if (typeof id !== "string" || !HOST.test(id)) return null;
  if (typeof name !== "string" || !/^(?=.*\S)\P{C}{1,60}$/u.test(name))
    return null;
  if (!isList(hosts, 10) || !hosts.length || !hosts.every((h) => HOST.test(h)))
    return null;
  if (!isList(pathMasks, 20)) return null;
  try {
    return { id, name, hosts, pathMasks: pathMasks.map(parseMask) };
  } catch {
    return null;
  }
}

/** Adds or updates a site. Masks stay as they are unless new ones are given. */
export async function saveSite(
  db: Db,
  site: Omit<Site, "pathMasks"> & { pathMasks?: string[] | undefined },
): Promise<void> {
  const { id, name, hosts } = site;
  const masks = site.pathMasks && { pathMasks: site.pathMasks.map(parseMask) };
  await db
    .insert(sites)
    .values({ id, name, hosts, ...masks })
    .onConflictDoUpdate({ target: sites.id, set: { name, hosts, ...masks } });
}

export function hostAllowed(hosts: readonly string[], host: string): boolean {
  const h = stripWww(host);
  return hosts.some((allowed) => stripWww(allowed) === h);
}
