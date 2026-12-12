import type { Sql, Tx } from "./db/client.ts";
import { BOUNCE_MS } from "./stats/queries.ts";

const LOCK_ID = 7_210_412;

function monthStart(date: Date, addMonths = 0): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + addMonths, 1),
  );
}

function dayStart(date: Date, addDays = 0): Date {
  return new Date(
    Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() + addDays,
    ),
  );
}

export function partitionName(month: Date): string {
  return `events_${month.getUTCFullYear()}_${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Creates the month's partition. Rows already sitting in the default
 * partition for that month are moved in first, so attaching can't fail.
 */
export async function ensurePartition(tx: Tx, month: Date): Promise<boolean> {
  const name = partitionName(month);
  const [exists] = await tx`select 1 from pg_class where relname = ${name}`;
  if (exists) return false;
  const from = month.toISOString();
  const to = monthStart(month, 1).toISOString();
  await tx`create table ${tx(name)} (like events including defaults)`;
  await tx`
    with moved as (
      delete from events_default where ts >= ${from} and ts < ${to} returning *
    )
    insert into ${tx(name)} select * from moved`;
  await tx.unsafe(
    `alter table events attach partition ${name} for values from ('${from}') to ('${to}')`,
  );
  return true;
}

/**
 * Recomputes daily totals for [from, to) and monthly visitors for the months
 * it touches. Replaces rows, never adds to them, so reruns are safe.
 */
export async function rollUp(
  tx: Tx,
  fromDate: Date,
  toDate: Date,
): Promise<void> {
  // Drizzle turns off postgres.js date conversion on the shared client, so raw queries send ISO text.
  const from = fromDate.toISOString();
  const to = toDate.toISOString();
  await tx`
    with pv as (
      select site_id, ts, visitor, pageview_id from events
      where type = 1 and ts >= ${from} and ts < ${to}
    ),
    eng as (
      select site_id, pageview_id, sum(engaged_ms)::bigint as ms from events
      where type = 2 and ts >= ${from} and ts < ${to}::timestamptz + interval '1 hour'
      group by 1, 2
    ),
    marked as (
      select pv.*, coalesce(eng.ms, 0) as ms,
        case when lag(pv.ts) over w is null or pv.ts - lag(pv.ts) over w > interval '30 minutes'
          then 1 else 0 end as starts
      from pv left join eng using (site_id, pageview_id)
      window w as (partition by pv.site_id, pv.visitor order by pv.ts)
    ),
    p as (
      select *, sum(starts) over (partition by site_id, visitor order by ts rows unbounded preceding) as visit_no
      from marked
    ),
    v as (
      select site_id, min(ts) as started, count(*) as pages, sum(ms) as ms
      from p group by site_id, visitor, visit_no
    ),
    by_day as (
      select site_id, (ts at time zone 'UTC')::date as day,
        count(*)::int as pageviews, count(distinct visitor)::int as visitors
      from p group by 1, 2
    ),
    visits_by_day as (
      select site_id, (started at time zone 'UTC')::date as day, count(*)::int as visits,
        (count(*) filter (where pages = 1 and ms < ${BOUNCE_MS}))::int as bounces
      from v group by 1, 2
    )
    insert into daily_totals (site_id, day, pageviews, visitors, visits, bounces)
    select d.site_id, d.day, d.pageviews, d.visitors, coalesce(x.visits, 0), coalesce(x.bounces, 0)
    from by_day d left join visits_by_day x using (site_id, day)
    on conflict (site_id, day) do update set
      pageviews = excluded.pageviews, visitors = excluded.visitors,
      visits = excluded.visits, bounces = excluded.bounces`;

  for (let m = monthStart(fromDate); m < toDate; m = monthStart(m, 1)) {
    await tx`
      insert into monthly_visitors (site_id, month, visitors)
      select site_id, ${m.toISOString().slice(0, 10)}::date, count(distinct visitor)::int
      from events
      where type = 1 and ts >= ${m.toISOString()} and ts < ${monthStart(m, 1).toISOString()}
      group by site_id
      on conflict (site_id, month) do update set visitors = excluded.visitors`;
  }
}

export interface JobResult {
  ran: boolean;
  createdPartitions: string[];
  droppedPartitions: string[];
}

/**
 * Hourly upkeep, one instance at a time:
 *   - partitions for this month and next
 *   - daily totals for yesterday and today, monthly visitors for this month
 *   - months past retention: final roll-up, then drop their partition
 */
export async function runJobs(
  sql: Sql,
  options: { now: Date; retentionMonths: number },
): Promise<JobResult> {
  const { now, retentionMonths } = options;
  const result: JobResult = {
    ran: false,
    createdPartitions: [],
    droppedPartitions: [],
  };

  await sql.begin(async (tx) => {
    const [lock] = await tx<
      { ok: boolean }[]
    >`select pg_try_advisory_xact_lock(${LOCK_ID}) as ok`;
    if (!lock?.ok) return;
    result.ran = true;

    for (const month of [monthStart(now), monthStart(now, 1)]) {
      if (await ensurePartition(tx, month))
        result.createdPartitions.push(partitionName(month));
    }

    await rollUp(tx, dayStart(now, -1), dayStart(now, 1));

    const cutoff = monthStart(now, -retentionMonths);
    const old = await tx<{ name: string }[]>`
      select c.relname as name from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class parent on parent.oid = i.inhparent
      where parent.relname = 'events' and c.relname ~ '^events_[0-9]{4}_[0-9]{2}$'
      order by 1`;
    for (const { name } of old) {
      const [, y, m] = /^events_(\d{4})_(\d{2})$/.exec(name) ?? [];
      const month = new Date(Date.UTC(Number(y), Number(m) - 1, 1));
      if (month >= cutoff) continue;
      await rollUp(tx, month, monthStart(month, 1));
      await tx.unsafe(`drop table ${name}`);
      result.droppedPartitions.push(name);
    }
  });
  return result;
}
