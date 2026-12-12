-- Websites that may send events. id is what the script's data-site holds;
-- hosts are the addresses a page URL must be on to be counted.
create table sites (
  id text primary key,
  name text not null,
  hosts text[] not null,
  created_at timestamptz not null default now()
);

-- One random secret per UTC month. Visitor codes are hashes of
-- (secret, site, IP, browser); deleting last month's secret makes last
-- month's codes impossible to link back to anyone.
create table salts (
  month date primary key,
  salt text not null
);

-- Raw events, one partition per UTC month so old months are dropped whole.
-- type: 1 pageview, 2 engagement, 3 named event.
create table events (
  ts timestamptz not null,
  site_id text not null,
  type smallint not null,
  visitor bigint not null,
  pageview_id text not null,
  path text not null,
  referrer_host text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  country text,
  device text,
  browser text,
  os text,
  name text,
  props jsonb,
  engaged_ms integer
) partition by range (ts);

-- Catches rows whose month partition doesn't exist yet, so nothing is lost.
create table events_default partition of events default;

create index events_site_ts on events (site_id, ts);
create index events_site_pageview on events (site_id, pageview_id) where type = 2;

-- Totals kept after raw events are dropped. Recomputed, never added to, so
-- running the job twice gives the same numbers.
create table daily_totals (
  site_id text not null,
  day date not null,
  pageviews integer not null,
  visitors integer not null,
  visits integer not null,
  bounces integer not null,
  primary key (site_id, day)
);

create table monthly_visitors (
  site_id text not null,
  month date not null,
  visitors integer not null,
  primary key (site_id, month)
);
