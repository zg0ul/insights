import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import v1 from "../src/products/suuuperxo/contracts/analytics-v1.json" with { type: "json" };
import v2 from "../src/products/suuuperxo/contracts/analytics-v2.json" with { type: "json" };
import type { Catalog } from "../src/app-data/catalog.ts";
import { translate } from "./support/translate.ts";
import { properties } from "../src/products/suuuperxo/reports.ts";
// Installed builds can keep sending old payloads for years. A v1 update
// may add events, optional fields and enum values without a coordinated release.
function compatible(old: Catalog, current: Catalog) {
  expect(current.version).toBe(old.version);
  for (const [name, spec] of Object.entries(old.events)) {
    const next = current.events[name];
    expect(next, name).toBeDefined();
    expect(next?.required, name).toEqual(spec.required);
    for (const [key, kind] of Object.entries(spec.optional ?? {})) {
      expect(next?.optional?.[key], name + "." + key).toBe(kind);
    }
  }
  for (const [key, values] of Object.entries(old.enums)) {
    expect(current.enums[key], key).toEqual(expect.arrayContaining(values));
  }
}

it("permits additive changes but catches incompatible edits to installed builds", () => {
  const before = {
    version: 1,
    events: {
      open: { required: { level: "count" }, optional: { variant: "variant" } },
    },
    enums: { variant: ["classic"] },
  };
  const after = structuredClone(before);
  Object.assign(after.events.open.optional, { source: "text" });
  after.enums.variant.push("rush");
  compatible(before, after);
  const changes: Partial<Catalog>[] = [
    { events: {} },
    { events: { open: { required: { level: "text" } } } },
    { events: { open: { required: { level: "count", xp: "count" } } } },
    { events: { open: { required: { level: "count" } } } },
    { enums: { variant: ["rush"] } },
    { version: 2 },
  ];
  for (const change of changes)
    expect(() => {
      compatible(before, { ...after, ...change });
    }).toThrow();
});

for (const catalog of [v1, v2] as Catalog[]) {
  const version = catalog.version;
  const filename = "analytics-v" + String(version) + ".json";
  const base = process.env.CATALOG_BASE_SHA;
  if (base && !/^0+$/.test(base))
    it("still accepts the base revision of " + filename, () => {
      const path =
        "apps/analytics/src/products/suuuperxo/contracts/" + filename;
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: new URL("../../../", import.meta.url),
          encoding: "utf8",
        });
      for (const previous of [
        path,
        "apps/analytics/src/app-data/" + filename,
      ]) {
        if (git("ls-tree", "--name-only", base, "--", previous).trim()) {
          compatible(
            JSON.parse(git("show", base + ":" + previous)) as Catalog,
            catalog,
          );
          return;
        }
      }
    });

  const game = process.env.GAME_CATALOG;
  if (game)
    it("matches the game checkout for " + filename, () => {
      expect(
        JSON.parse(
          readFileSync(game.replace(/analytics-v\d+\.json$/, filename), "utf8"),
        ),
      ).toEqual(catalog);
    });

  const examples = new Map<string, unknown>([
    ["flag", true],
    ["count", 1],
    ["list", ["one"]],
    ["timestamp", "2026-12-27T10:00:00Z"],
    ["text", "demo"],
    ...Object.entries(catalog.enums).map(
      ([key, values]) => [key, values[0]] as const,
    ),
  ]);
  const fields = new Set<string>();

  for (const [name, spec] of Object.entries(catalog.events)) {
    const all = { ...spec.required, ...spec.optional };
    for (const key of Object.keys(all)) fields.add(key);
    it(
      "copies " + filename + " " + name + " with and without optional fields",
      () => {
        const send = (values: Record<string, unknown>) =>
          translate({
            event: name,
            uuid: "event",
            timestamp: "2026-12-27T12:00:00Z",
            created_at: "2026-12-27T12:00:01Z",
            properties: {
              ...(version === 1
                ? { app: "suuuperxo-dev" }
                : { app: "suuuperxo", environment: "staging" }),
              schema: version,
              device: "a".repeat(32),
              install: "b".repeat(32),
              $device_name: "private",
              ...values,
            },
          });
        for (const shape of [spec.required, all]) {
          const entries = Object.entries(shape);
          const payload = Object.fromEntries(
            entries.map(([k, kind]) => [k, examples.get(kind)]),
          );
          const stored = Object.fromEntries(
            entries.map(([k, kind]) => [
              k,
              kind === "flag" ? 1 : examples.get(kind),
            ]),
          );
          expect(send(payload)?.properties).toEqual(stored);
          for (const [key, kind] of entries) {
            expect(examples.has(kind), kind).toBe(true);
            const invalid = send({ ...payload, [key]: {} });
            if (Object.hasOwn(spec.required, key)) {
              expect(invalid, key).toBeNull();
              expect(send({ ...payload, [key]: undefined }), key).toBeNull();
            } else {
              const remaining = Object.fromEntries(
                Object.entries(stored).filter(([field]) => field !== key),
              );
              expect(invalid?.properties, key).toEqual(remaining);
            }
          }
        }
      },
    );
  }

  it("checks the breakdown allowlist for " + filename, () => {
    for (const key of properties) expect(fields.has(key), key).toBe(true);
    for (const key of ["match_id", "device", "install", "account", "played_at"])
      expect(properties.has(key)).toBe(false);
  });
}
