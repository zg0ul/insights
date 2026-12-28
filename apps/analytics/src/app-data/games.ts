// These are the app tags sent by installed builds. They share a PostHog
// identity for erasure but have independent checkpoints and reports.
export const productionGame = "suuuperxo";
export const gameIds = [productionGame, "suuuperxo-dev"] as const;
export type GameId = (typeof gameIds)[number];
