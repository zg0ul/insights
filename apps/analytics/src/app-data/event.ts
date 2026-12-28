import catalog from "./analytics-v1.json" with { type: "json" };
import { gameIds, type GameId } from "./games.ts";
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

export interface EventSpec {
  required: Record<string, string>;
  optional?: Record<string, string>;
}
const specs = new Map<string, EventSpec>(Object.entries(catalog.events));
const enums = new Map(Object.entries(catalog.enums));

export function hasField(name: string, key: string) {
  const spec = specs.get(name);
  return (
    !!spec &&
    (Object.hasOwn(spec.required, key) ||
      Object.hasOwn(spec.optional ?? {}, key))
  );
}

function accepts(kind: string, value: unknown) {
  switch (kind) {
    case "flag":
      return typeof value === "boolean";
    case "count":
      return count(value);
    case "text":
      return !!text(value);
    case "timestamp":
      return !!date(value);
    case "list":
      return Array.isArray(value) && value.length <= 1000 && value.every(text);
    default:
      return typeof value === "string" && enums.get(kind)?.includes(value);
  }
}

// Only copy fields declared for this event. PostHog adds other properties,
// including private device metadata that must never reach reports.
function catalogProperties(name: string, props: Record<string, unknown>) {
  const spec = specs.get(name);
  if (!spec) return null;
  const result: Record<string, string | number | string[]> = {};
  for (const [key, kind] of Object.entries({
    ...spec.required,
    ...spec.optional,
  })) {
    const value = props[key];
    if (!accepts(kind, value)) {
      if (Object.hasOwn(spec.required, key)) return null;
      // A bad optional measurement must not erase the match outcome.
      continue;
    }
    result[key] =
      typeof value === "boolean"
        ? Number(value)
        : (value as string | number | string[]);
  }
  return result;
}

// A phone may keep sending after an email deletion. Recognize its code even
// when a new game version sends properties we cannot interpret yet.
export function parseExportRow(
  row: unknown,
  apps: readonly GameId[] = gameIds,
) {
  if (!record(row) || !record(row.properties))
    throw new Error("Invalid event export");
  const p = row.properties;
  const app = apps.find((id) => id === p.app);
  if (!app || !isDeviceCode(p.device)) return null;
  const name = text(row.event),
    uuid = text(row.uuid),
    recorded = date(row.timestamp),
    received = date(row.created_at);
  if (!name || !uuid || !recorded || !received)
    throw new Error("Invalid event metadata");
  const metadata = { device: p.device, name, uuid, recorded, received };
  return {
    app,
    device: p.device,
    received,
    event: gameEvent(metadata, p),
  };
}

export function translate(row: unknown) {
  return parseExportRow(row)?.event ?? null;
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
  if (p.schema !== catalog.version || !isDeviceCode(p.install)) return null;
  const properties = catalogProperties(name, p);
  if (!properties) return null;
  const imported = name === "match_imported";
  const happened = imported ? date(properties.played_at) : recorded;
  if (!happened) return null;
  // The v1 compatibility tests pin all progress counters and lists.
  const state = name === "progress" ? (properties as Progress) : null;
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
    properties,
  };
  // The full device code authorizes deletion. Never copy it to a field
  // readable by the dashboard, even if the client sent it under another name.
  if (JSON.stringify(details).toLowerCase().includes(device)) return null;
  return { device, ...details };
}
export type ExportRow = NonNullable<ReturnType<typeof parseExportRow>>;
export type GameEvent = NonNullable<ExportRow["event"]>;
