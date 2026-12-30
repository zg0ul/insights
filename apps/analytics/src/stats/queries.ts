import type { Sql } from "../db/client.ts";
import { groupSources } from "./sources.ts";

// Definitions used everywhere (also in the README):
//   pageview   a page opened, including client-side navigations
//   visitor    a visitor code (same IP + browser, same site, same UTC month)
//   visit      a visitor's pageviews with no gap over 30 minutes
//   bounce     a visit with one pageview and under 10 seconds on screen
//   time       milliseconds the page was visible and in use (idle > 2 min stops it)

export const BOUNCE_MS = 10_000;

export interface Range {
  site: string;
  from: Date;
  to: Date;
}

export interface Summary {
  pageviews: number;
  visitors: number;
  visits: number;
  bounces: number;
  bounceRate: number | null;
  pagesPerVisit: number | null;
  medianVisitMs: number | null;
}

/** Pageviews in the range with their time on screen and visit number. */
function visitsCte(sql: Sql, range: Range) {
  // Drizzle turns off postgres.js date conversion on the shared client, so raw queries send ISO text.
  const { site } = range;
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  return sql`
    pv as (
      select ts, visitor, path, pageview_id, referrer_host, utm_source, utm_medium, utm_campaign,
        country, region, city, language, device, browser, os
      from events
      where site_id = ${site} and type = 1 and ts >= ${from} and ts < ${to}
    ),
    eng as (
      -- time is reported when the page is hidden, so allow it to arrive late
      select pageview_id, sum(engaged_ms)::bigint as ms, max(scroll_depth) as depth
      from events
      where site_id = ${site} and type = 2 and ts >= ${from} and ts < ${to}::timestamptz + interval '1 hour'
      group by pageview_id
    ),
    marked as (
      select pv.*, coalesce(eng.ms, 0) as ms, eng.depth,
        case when lag(pv.ts) over w is null or pv.ts - lag(pv.ts) over w > interval '30 minutes'
          then 1 else 0 end as starts
      from pv left join eng using (pageview_id)
      window w as (partition by pv.visitor order by pv.ts)
    ),
    p as (
      select *, sum(starts) over (partition by visitor order by ts rows unbounded preceding) as visit_no
      from marked
    ),
    visits as (
      select visitor, visit_no, count(*) as pages, sum(ms) as ms,
        (array_agg(path order by ts))[1] as entry,
        (array_agg(coalesce(utm_source, referrer_host) order by ts))[1] as source,
        (array_agg(utm_medium order by ts))[1] as medium,
        (array_agg(utm_campaign order by ts))[1] as campaign
      from p
      group by visitor, visit_no
    )`;
}

function summarySql(sql: Sql) {
  return sql`(
    select json_build_object(
      'pageviews', (select count(*) from p),
      'visitors', (select count(distinct visitor) from p),
      'visits', count(*),
      'bounces', count(*) filter (where pages = 1 and ms < ${BOUNCE_MS}),
      'medianVisitMs', percentile_cont(0.5) within group (order by ms)
    ) from visits
  )`;
}

interface RawSummary {
  pageviews: number;
  visitors: number;
  visits: number;
  bounces: number;
  medianVisitMs: number | null;
}

function finish(raw: RawSummary): Summary {
  return {
    ...raw,
    medianVisitMs:
      raw.medianVisitMs === null ? null : Math.round(raw.medianVisitMs),
    bounceRate: raw.visits > 0 ? raw.bounces / raw.visits : null,
    pagesPerVisit: raw.visits > 0 ? raw.pageviews / raw.visits : null,
  };
}

export async function summary(sql: Sql, range: Range): Promise<Summary> {
  const [row] = await sql<{ s: RawSummary }[]>`
    with ${visitsCte(sql, range)}
    select ${summarySql(sql)} as s`;
  if (!row) throw new Error("summary query returned nothing");
  return finish(row.s);
}

/** Time of the oldest pageview kept for a site, or null when it has none. */
export async function firstSeen(
  sql: Sql,
  site: string,
): Promise<string | null> {
  const [row] = await sql<{ since: string }[]>`
    select to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as since
    from events where site_id = ${site} and type = 1
    order by ts limit 1`;
  return row?.since ?? null;
}

export interface Breakdown {
  name: string;
  visitors: number;
}

export interface Report {
  summary: Summary;
  series: { bucket: string; pageviews: number; visitors: number }[];
  pages: {
    path: string;
    pageviews: number;
    visitors: number;
    medianMs: number;
    /** Percent of the page reached. Null before the script reported it. */
    medianDepth: number | null;
  }[];
  entries: { path: string; visits: number; bounces: number }[];
  sources: { name: string; visits: number }[];
  campaigns: {
    source: string | null;
    medium: string | null;
    campaign: string | null;
    visits: number;
  }[];
  countries: Breakdown[];
  cities: {
    city: string;
    region: string | null;
    country: string | null;
    visitors: number;
  }[];
  languages: Breakdown[];
  devices: Breakdown[];
  browsers: Breakdown[];
  os: Breakdown[];
  events: { name: string; count: number; visitors: number }[];
  /** Links and buttons. Without data-clicks: outbound and download only, no label. */
  clicks: {
    kind: "click" | "outbound" | "download";
    path: string;
    label: string | null;
    target: string | null;
    count: number;
    visitors: number;
  }[];
  eventProps: { name: string; key: string; value: string; count: number }[];
}

export async function report(
  sql: Sql,
  range: Range & { tz: string; bucket: "hour" | "day" },
): Promise<Report> {
  const { site, tz, bucket } = range;
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  const step = bucket === "hour" ? "1 hour" : "1 day";
  const breakdown = (column: string) => sql`(
    select coalesce(json_agg(x), '[]') from (
      select coalesce(${sql(column)}, 'Unknown') as name, count(distinct visitor) as visitors
      from p group by 1 order by 2 desc, 1 limit 50
    ) x
  )`;

  const [row] = await sql<
    { r: Omit<Report, "summary"> & { summary: RawSummary } }[]
  >`
    with ${visitsCte(sql, range)},
    buckets as (
      select generate_series(
        date_trunc(${bucket}, ${from}::timestamptz at time zone ${tz}),
        ${to}::timestamptz at time zone ${tz} - interval '1 microsecond',
        ${step}::interval
      ) as bucket
    ),
    ev as (
      select name, visitor, path, props from events
      where site_id = ${site} and type = 3 and ts >= ${from} and ts < ${to}
    )
    select json_build_object(
      'summary', ${summarySql(sql)},
      'series', (
        select coalesce(json_agg(json_build_object(
          'bucket', to_char(b.bucket, 'YYYY-MM-DD"T"HH24:MI'),
          'pageviews', coalesce(s.pageviews, 0),
          'visitors', coalesce(s.visitors, 0)
        ) order by b.bucket), '[]')
        from buckets b left join (
          select date_trunc(${bucket}, ts at time zone ${tz}) as bucket,
            count(*) as pageviews, count(distinct visitor) as visitors
          from p group by 1
        ) s using (bucket)
      ),
      'pages', (
        select coalesce(json_agg(x), '[]') from (
          select path, count(*) as pageviews, count(distinct visitor) as visitors,
            round(percentile_cont(0.5) within group (order by ms)) as "medianMs",
            round(percentile_cont(0.5) within group (order by depth)) as "medianDepth"
          from p group by path order by 2 desc, 1 limit 100
        ) x
      ),
      'entries', (
        select coalesce(json_agg(x), '[]') from (
          select entry as path, count(*) as visits,
            count(*) filter (where pages = 1 and ms < ${BOUNCE_MS}) as bounces
          from visits group by entry order by 2 desc, 1 limit 50
        ) x
      ),
      'sources', (
        select coalesce(json_agg(x), '[]') from (
          select coalesce(source, '(direct)') as name, count(*) as visits
          from visits group by 1 order by 2 desc, 1 limit 500
        ) x
      ),
      'campaigns', (
        select coalesce(json_agg(x), '[]') from (
          select source, medium, campaign, count(*) as visits
          from visits where coalesce(medium, campaign) is not null
          group by 1, 2, 3 order by 4 desc, 1, 2, 3 limit 50
        ) x
      ),
      'countries', ${breakdown("country")},
      'cities', (
        select coalesce(json_agg(x), '[]') from (
          select city, region, country, count(distinct visitor) as visitors
          from p where city is not null
          group by 1, 2, 3 order by 4 desc, 1, 2, 3 limit 100
        ) x
      ),
      'languages', ${breakdown("language")},
      'devices', ${breakdown("device")},
      'browsers', ${breakdown("browser")},
      'os', ${breakdown("os")},
      'events', (
        select coalesce(json_agg(x), '[]') from (
          select name, count(*) as count, count(distinct visitor) as visitors
          from ev group by name order by 2 desc, 1 limit 50
        ) x
      ),
      'clicks', (
        select coalesce(json_agg(x), '[]') from (
          select name as kind, path, props->>'label' as label,
            coalesce(props->>'to', props->>'file', props->>'host') as target,
            count(*) as count, count(distinct visitor) as visitors
          from ev where name in ('click', 'outbound', 'download')
          group by 1, 2, 3, 4 order by 5 desc, 1, 2, 3, 4 limit 200
        ) x
      ),
      'eventProps', (
        select coalesce(json_agg(x), '[]') from (
          select name, kv.key, kv.value, count(*) as count
          from ev, jsonb_each_text(coalesce(ev.props, '{}'::jsonb)) kv
          where not (ev.name in ('click', 'outbound', 'download') and kv.key in ('label', 'to'))
          group by 1, 2, 3 order by 4 desc, 1, 2, 3 limit 100
        ) x
      )
    ) as r`;
  if (!row) throw new Error("report query returned nothing");
  return {
    ...row.r,
    summary: finish(row.r.summary),
    // Grouped here, after SQL, so "linkedin" and "linkedin.com" add up.
    sources: groupSources(row.r.sources).slice(0, 50),
  };
}

export async function history(sql: Sql, site: string) {
  const days = await sql<
    {
      day: string;
      pageviews: number;
      visitors: number;
      visits: number;
      bounces: number;
    }[]
  >`
    select to_char(day, 'YYYY-MM-DD') as day, pageviews, visitors, visits, bounces
    from daily_totals where site_id = ${site} order by day`;
  const months = await sql<{ month: string; visitors: number }[]>`
    select to_char(month, 'YYYY-MM') as month, visitors
    from monthly_visitors where site_id = ${site} order by month`;
  return { days, months };
}
