export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function text(value: unknown) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value)
    ? value
    : null;
}
// Both sources use ISO dates. Limit dates to the current century and reject
// calendar rollover. PostgreSQL accepts microseconds, JS Date keeps only three digits.
export function date(value: unknown) {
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
export interface EventSpec {
  required: Record<string, string>;
  optional?: Record<string, string>;
}
export interface Catalog {
  version: number;
  events: Record<string, EventSpec>;
  enums: Record<string, string[]>;
}
export function compileCatalog(catalog: Catalog) {
  const specs = new Map(Object.entries(catalog.events));
  const enums = new Map(Object.entries(catalog.enums));

  function hasField(name: string, key: string) {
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
        return (
          Array.isArray(value) && value.length <= 1000 && value.every(text)
        );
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
        // Discard invalid optional fields while preserving the event.
        continue;
      }
      result[key] =
        typeof value === "boolean"
          ? Number(value)
          : (value as string | number | string[]);
    }
    return result;
  }

  return { version: catalog.version, hasField, properties: catalogProperties };
}
