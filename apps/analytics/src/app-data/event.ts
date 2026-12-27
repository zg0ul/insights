import { isDeviceCode } from "../deletions.ts";

const counters = ["level", "xp", "coins", "wins", "puzzles"] as const;
const lists = ["achievements", "items"] as const;
type Progress = Record<(typeof counters)[number], number> &
  Record<(typeof lists)[number], string[]>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value)
    ? value
    : null;
}
// Both sources use ISO dates. Keep the game's plausible century and reject
// calendar rollover. PostgreSQL accepts microseconds, JS Date keeps only three digits.
function date(value: unknown) {
  if (typeof value !== "string") return null;
  const iso =
    /^(20\d{2}-\d{2}-\d{2})[T ]([012]\d:[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(
      value,
    );
  if (!iso) return null;
  const [, day, time, fraction = "", zone = "Z"] = iso;
  if (!day || !time) return null;
  const local = day + "T" + time;
  const utc = Date.parse(local + "Z");
  if (!Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(local))
    return null;
  const instant = Date.parse(local + zone);
  if (!Number.isFinite(instant)) return null;
  const normalized = new Date(instant).toISOString();
  if (!normalized.startsWith("20")) return null;
  const digits = fraction.slice(0, 6).padEnd(3, "0");
  return normalized.slice(0, 20) + digits + "Z";
}
function count(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 2147483647
  );
}
function progress(props: Record<string, unknown>) {
  const result = {} as Progress;
  for (const key of counters) {
    const value = props[key];
    if (!count(value)) return null;
    result[key] = value;
  }
  for (const key of lists) {
    const value = props[key];
    if (!Array.isArray(value) || value.length > 1000 || !value.every(text))
      return null;
    result[key] = value as string[];
  }
  return result;
}
export function bestProgress(previous: Progress | null, current: Progress) {
  const best = { ...current };
  if (previous) {
    for (const key of counters)
      best[key] = Math.max(current[key], previous[key]);
    for (const key of lists)
      best[key] = [...new Set([...current[key], ...previous[key]])].sort();
  }
  return best;
}

// Only retain the game's documented fields. In particular, never store a raw
// export row, person properties or identifiers added by the analytics service.
const fields =
  "variant time_control opponent match_type difficulty match_id rematch outcome moves reason duration_s resets boards_won boards_lost accept win_in today hinted achievement level category item source product restored played_at".split(
    " ",
  );
const flags = new Set(["rematch", "today", "hinted", "accept", "restored"]);

// A phone may keep sending after an email deletion. Recognize its code even
// when a new game version sends properties we cannot interpret yet.
export function productionRow(row: unknown) {
  if (!record(row) || !record(row.properties))
    throw new Error("Invalid event export");
  const p = row.properties;
  if (p.app !== "suuuperxo" || !isDeviceCode(p.device)) return null;
  const name = text(row.event),
    uuid = text(row.uuid),
    recorded = date(row.timestamp),
    received = date(row.created_at);
  if (!name || !uuid || !recorded || !received)
    throw new Error("Invalid event metadata");
  const metadata = { device: p.device, name, uuid, recorded, received };
  return { device: p.device, received, event: gameEvent(metadata, p) };
}

export function translate(row: unknown) {
  return productionRow(row)?.event ?? null;
}

interface Metadata {
  device: string;
  name: string;
  uuid: string;
  recorded: string;
  received: string;
}

function gameEvent(
  { device, name, uuid, recorded, received }: Metadata,
  p: Record<string, unknown>,
) {
  if (p.schema !== 1 || !isDeviceCode(p.install)) return null;
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) return null;
  const imported = name === "match_imported";
  const happened = imported ? date(p.played_at) : recorded;
  if (!happened || (imported && !text(p.match_id))) return null;
  const state = name === "progress" ? progress(p) : null;
  if (name === "progress" && !state) return null;
  const properties: Record<string, string | number> = {};
  for (const key of fields) {
    const value = p[key];
    if (typeof value === "boolean" && flags.has(key))
      properties[key] = Number(value);
    else if (count(value)) properties[key] = value;
    else if (text(value)) properties[key] = String(value);
  }
  const details = {
    name,
    install: p.install,
    account: text(p.account),
    id: imported ? "import:" + String(p.match_id) : uuid,
    happened,
    recorded,
    received,
    version: text(p.$app_version),
    platform: text(p.$os_name),
    os: text(p.$os_version),
    model: text(p.$device_model),
    language: text(p.$locale),
    country: text(p.$geoip_country_code),
    state,
    properties: state ?? properties,
  };
  // The full device code authorizes deletion. Never copy it to a field
  // readable by the dashboard, even if the client sent it under another name.
  if (JSON.stringify(details).toLowerCase().includes(device)) return null;
  return { device, ...details };
}
export type ProductionRow = NonNullable<ReturnType<typeof productionRow>>;
export type GameEvent = NonNullable<ProductionRow["event"]>;
