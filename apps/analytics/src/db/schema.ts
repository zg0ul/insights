// Mirrors migrations/*.sql, which are hand-written because `events` is
// partitioned. Change both together.
import {
  bigint,
  boolean,
  foreignKey,
  index,
  uniqueIndex,
  uuid,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const sites = pgTable("sites", {
  id: text().primaryKey(),
  name: text().notNull(),
  hosts: text().array().notNull(),
  pathMasks: text("path_masks").array().notNull().default([]),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const salts = pgTable("salts", {
  month: date().primaryKey(),
  salt: text().notNull(),
});

export const EventType = { pageview: 1, engagement: 2, event: 3 } as const;

export const events = pgTable("events", {
  ts: timestamp({ withTimezone: true }).notNull(),
  siteId: text("site_id").notNull(),
  type: smallint().notNull(),
  visitor: bigint({ mode: "bigint" }).notNull(),
  pageviewId: text("pageview_id").notNull(),
  path: text().notNull(),
  referrerHost: text("referrer_host"),
  utmSource: text("utm_source"),
  utmMedium: text("utm_medium"),
  utmCampaign: text("utm_campaign"),
  country: text(),
  device: text(),
  browser: text(),
  os: text(),
  name: text(),
  props: jsonb().$type<Record<string, string | number | boolean>>(),
  engagedMs: integer("engaged_ms"),
  region: text(),
  city: text(),
  language: text(),
  scrollDepth: smallint("scroll_depth"),
});

export type EventRow = typeof events.$inferInsert;

export const dailyTotals = pgTable(
  "daily_totals",
  {
    siteId: text("site_id").notNull(),
    day: date().notNull(),
    pageviews: integer().notNull(),
    visitors: integer().notNull(),
    visits: integer().notNull(),
    bounces: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.day] })],
);

export const monthlyVisitors = pgTable(
  "monthly_visitors",
  {
    siteId: text("site_id").notNull(),
    month: date().notNull(),
    visitors: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.month] })],
);

export const deletedDevices = pgTable("deleted_devices", {
  hash: text().primaryKey(),
  code: text(),
  requestedAt: timestamp("requested_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const apps = pgTable(
  "apps",
  {
    product: text().notNull(),
    environment: text().notNull(),
    id: text().primaryKey(),
    name: text().notNull(),
    copiedUntil: timestamp("copied_until", { withTimezone: true }),
  },
  (t) => [uniqueIndex("apps_product_environment").on(t.product, t.environment)],
);

export const devices = pgTable(
  "devices",
  {
    app: text()
      .notNull()
      .references(() => apps.id),
    device: text().notNull(),
    id: uuid().unique().notNull().defaultRandom(),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull(),
    platform: text(),
    osVersion: text("os_version"),
    model: text(),
    appVersion: text("app_version"),
    language: text(),
    country: text(),
    state: jsonb(),
    best: jsonb(),
    stateAt: timestamp("state_at", { withTimezone: true }),
    stateReceivedAt: timestamp("state_received_at", { withTimezone: true }),
    stateEventId: text("state_event_id"),
    excluded: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.device] }),
    index("devices_by_device").on(t.device),
    index("devices_last_seen").on(t.app, t.lastSeen.desc()),
  ],
);

export const deviceInstalls = pgTable(
  "device_installs",
  {
    app: text().notNull(),
    device: text().notNull(),
    install: text().notNull(),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.device, t.install] }),
    foreignKey({
      columns: [t.app, t.device],
      foreignColumns: [devices.app, devices.device],
    }).onDelete("cascade"),
  ],
);

export const deviceAccounts = pgTable(
  "device_accounts",
  {
    app: text().notNull(),
    device: text().notNull(),
    account: text().notNull(),
    firstSeen: timestamp("first_seen", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.device, t.account] }),
    foreignKey({
      columns: [t.app, t.device],
      foreignColumns: [devices.app, devices.device],
    }).onDelete("cascade"),
  ],
);

export const appEvents = pgTable(
  "app_events",
  {
    app: text().notNull(),
    device: text().notNull(),
    eventId: text("event_id").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    install: text().notNull(),
    happenedAt: timestamp("happened_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    appVersion: text("app_version"),
    name: text().notNull(),
    properties: jsonb().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.app, t.device, t.eventId] }),
    foreignKey({
      columns: [t.app, t.device],
      foreignColumns: [devices.app, devices.device],
    }).onDelete("cascade"),
    index("app_events_period").on(t.app, t.happenedAt),
    index("app_events_timeline").on(t.app, t.device, t.happenedAt.desc()),
    index("app_events_received").on(t.app, t.receivedAt),
  ],
);
