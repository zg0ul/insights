import type { Tx } from "../db/client.ts";
import { isDeviceCode } from "../deletions.ts";
import { date, record, text, type compileCatalog } from "./catalog.ts";

export interface Stream {
  id: string;
  environment: "production" | "staging" | "development" | "legacy";
  legacyTag?: string;
}

export interface Product {
  id: string;
  copyFrom: Date;
  streams: readonly Stream[];
  legacySchema?: number;
  catalogs: readonly ReturnType<typeof compileCatalog>[];
  // Overlapping exports can repeat identity and exclude. Keep both pure.
  identity?: (
    name: string,
    properties: AppEvent["properties"],
  ) => { id: string; happened: string } | undefined;
  exclude?: (environment: Stream["environment"], event: AppEvent) => boolean;
  // Runs after deduplication. Write through tx so failures can be retried.
  afterInsert?: (tx: Tx, stream: string, event: AppEvent) => Promise<void>;
}

export interface AppEvent {
  device: string;
  name: string;
  schema: number;
  install: string;
  account: string | null;
  id: string;
  happened: string;
  recorded: string;
  received: string;
  version: string | null;
  platform: string | null;
  os: string | null;
  model: string | null;
  language: string | null;
  country: string | null;
  properties: Record<string, string | number | string[]>;
}

function resolveStream(product: Product, props: Record<string, unknown>) {
  if (
    product.legacySchema !== undefined &&
    props.schema === product.legacySchema
  ) {
    if (props.environment !== undefined) return;
    return product.streams.find((stream) => stream.legacyTag === props.app);
  }
  if (props.app !== product.id || props.environment === "legacy") return;
  return product.streams.find(
    (stream) => stream.environment === props.environment,
  );
}

// A late or unknown version still has to requeue erasure. Resolve the owner
// independently of schema validation, before interpreting any event fields.
export function parseExportRow(
  row: unknown,
  products: readonly Product[],
  ids: readonly string[],
) {
  if (!record(row) || !record(row.properties))
    throw new Error("Invalid event export");
  const p = row.properties;
  const product = products.find(
    (item) =>
      item.id === p.app ||
      item.streams.some(
        (s) => s.legacyTag !== undefined && s.legacyTag === p.app,
      ),
  );
  if (!product || !isDeviceCode(p.device)) return null;
  const device = p.device;
  const stream = resolveStream(product, p);
  if (stream && !ids.includes(stream.id)) return null;
  const received = date(row.created_at);
  if (!received) throw new Error("Invalid event metadata");
  const owner = { product, device, received };
  if (!stream) return { ...owner, stream: null, event: null };
  const name = text(row.event),
    uuid = text(row.uuid),
    recorded = date(row.timestamp);
  if (!name || !uuid || !recorded) throw new Error("Invalid event metadata");
  const catalog = product.catalogs.find((c) => c.version === p.schema);
  const properties = catalog?.properties(name, p);
  if (!catalog || !properties || !isDeviceCode(p.install))
    return { ...owner, stream, event: null };
  const identity = product.identity?.(name, properties);
  const details = {
    name,
    schema: catalog.version,
    install: p.install,
    account: text(p.account),
    id: identity?.id ?? uuid,
    happened: identity?.happened ?? recorded,
    recorded,
    received,
    version: text(p.$app_version),
    platform: text(p.$os_name),
    os: text(p.$os_version),
    model: text(p.$device_model),
    language: text(p.$locale),
    country: text(p.$geoip_country_code),
    properties,
  };
  // The device code authorizes erasure. Never expose it under another key.
  const event = JSON.stringify(details).toLowerCase().includes(device)
    ? null
    : { device, ...details };
  return { ...owner, stream, event };
}
export type ExportRow = NonNullable<ReturnType<typeof parseExportRow>>;
