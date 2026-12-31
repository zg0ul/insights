import type { Tx } from "../../db/client.ts";
import type { AppEvent } from "../../app-data/event.ts";
const counters = ["level", "xp", "coins", "wins", "puzzles"] as const;
const lists = ["achievements", "items"] as const;
type Progress = Record<(typeof counters)[number], number> &
  Record<(typeof lists)[number], string[]>;

function bestProgress(previous: Progress | null, current: Progress) {
  const best = { ...current };
  if (previous) {
    for (const key of counters)
      best[key] = Math.max(current[key], previous[key]);
    for (const key of lists)
      best[key] = [...new Set([...current[key], ...previous[key]])].sort();
  }
  return best;
}

export async function saveProgress(tx: Tx, app: string, event: AppEvent) {
  if (event.name !== "progress") return;
  const { device, id, recorded, received } = event;
  // The validated progress contract requires every counter and list.
  const state = event.properties as Progress;
  const [player] = await tx<
    { best: Progress | null }[]
  >`select best from devices where app=${app} and device=${device}`;
  await tx`
        update devices set best=${JSON.stringify(bestProgress(player?.best ?? null, state))}
        where app=${app} and device=${device}`;
  await tx`
        update devices set state=${JSON.stringify(state)},state_at=${recorded},state_received_at=${received},state_event_id=${id}
        where app=${app} and device=${device} and (state_at is null or
        (state_at,state_received_at,state_event_id)<(${recorded},${received},${id}))`;
}
