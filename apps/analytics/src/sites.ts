import type { Db } from "./db/client.ts";
import { sites } from "./db/schema.ts";
import { stripWww } from "./ingest/enrich.ts";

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
  };
}

/**
 * Checks a mask: a path whose segments are either plain text or a whole `*`,
 * with at least one of each. (`/*` alone would hide every page.)
 */
export function parseMask(value: string): string {
  const [first, ...segments] = value.split("/");
  const valid =
    first === "" &&
    segments.every((s) => s === "*" || (s !== "" && !s.includes("*"))) &&
    segments.includes("*") &&
    segments.some((s) => s !== "*");
  if (!valid) throw new Error(`Not a mask: "${value}". Example: "/join/*"`);
  return value;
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
