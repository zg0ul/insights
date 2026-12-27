// Mirrors migrations/*.sql, which are hand-written because `events` is
// partitioned. Change both together.
import {
  bigint,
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
