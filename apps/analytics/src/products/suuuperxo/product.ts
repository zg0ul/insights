import v1 from "./contracts/analytics-v1.json" with { type: "json" };
import v2 from "./contracts/analytics-v2.json" with { type: "json" };
import { compileCatalog, date } from "../../app-data/catalog.ts";
import type { Product, Stream } from "../../app-data/event.ts";
import { saveProgress } from "./progress.ts";

export const productionGame = "suuuperxo";
export const streams = [
  { id: productionGame, environment: "production", legacyTag: productionGame },
  { id: "suuuperxo-dev", environment: "legacy", legacyTag: "suuuperxo-dev" },
  { id: "suuuperxo:staging", environment: "staging" },
  { id: "suuuperxo:development", environment: "development" },
] as const satisfies readonly Stream[];
export type GameId = (typeof streams)[number]["id"];
export const catalogs = [compileCatalog(v1), compileCatalog(v2)];
export function gameProduct(env: NodeJS.ProcessEnv): Product {
  const androidPublicFrom = env.ANDROID_PUBLIC_FROM
    ? new Date(env.ANDROID_PUBLIC_FROM)
    : undefined;
  if (androidPublicFrom && !Number.isFinite(+androidPublicFrom))
    throw new Error("Invalid ANDROID_PUBLIC_FROM");

  return {
    id: productionGame,
    copyFrom: new Date("2026-12-26T00:00:00Z"),
    legacySchema: v1.version,
    streams,
    catalogs,
    identity(name, properties) {
      if (name !== "match_imported") return;
      // The contract validated played_at and match_id before this hook.
      const happened = date(properties.played_at);
      if (!happened || typeof properties.match_id !== "string")
        throw new Error("Invalid match import contract");
      return { id: "import:" + properties.match_id, happened };
    },
    exclude: (environment, event) =>
      environment === "production" &&
      event.platform?.toLowerCase() === "android" &&
      (!androidPublicFrom || Date.parse(event.recorded) < +androidPublicFrom),
    afterInsert: saveProgress,
  };
}
