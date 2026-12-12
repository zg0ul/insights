import type { Db } from "./db/client.ts";
import { sites } from "./db/schema.ts";
import { stripWww } from "./ingest/enrich.ts";

export interface Site {
  id: string;
  name: string;
  hosts: string[];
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
        .select({ id: sites.id, name: sites.name, hosts: sites.hosts })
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

export function hostAllowed(hosts: readonly string[], host: string): boolean {
  const h = stripWww(host);
  return hosts.some((allowed) => stripWww(allowed) === h);
}
