import type { Tx } from "../db/client.ts";

import type { GameId } from "../app-data/games.ts";

interface Period {
  from: Date;
  to: Date;
}
interface Page {
  offset: number;
  q: string;
  excluded: boolean;
}
interface Counts {
  label: string;
  count: number;
}
const PAGE_SIZE = 50;

function during(sql: Tx, period?: Period) {
  return period
    ? sql`happened_at >= ${period.from.toISOString()} and happened_at < ${period.to.toISOString()}`
    : sql`true`;
}

export async function gameSummary(sql: Tx, appId: GameId, period: Period) {
  const [app] = await sql<
    { updatedAt: string | null }[]
  >`select to_jsonb(copied_until) as "updatedAt" from apps where id=${appId}`;
  if (!app?.updatedAt) return { connected: false as const };
  const [summary] = await sql`
 with players as (select * from devices where app=${appId} and not excluded)
 select count(*)::int as players,
   count(*) filter(where first_seen >= ${period.from.toISOString()} and first_seen < ${period.to.toISOString()})::int as "newPlayers",
   (select count(*)::int from device_installs join players using(app,device)) as installs,
   (select count(distinct device)::int from app_events join players using(app,device)
     where name <> 'match_imported' and ${during(sql, period)}) as active
 from players`;
  return { connected: true as const, updatedAt: app.updatedAt, ...summary };
}

// Group by device as well as match. A result uploaded later belongs to the
// period of the first move, even when the result falls outside that period.
function matches(sql: Tx, appId: GameId, id?: string) {
  return sql`
 visible as (select * from devices where app=${appId} and ${id ? sql`id=${id}` : sql`not excluded`}),
 events as (select e.* from app_events e join visible using(app,device)),
 offline as (
   select device, properties->>'match_id' as match,
     min(happened_at) filter(where name='match_first_move') as happened_at,
     max(properties->>'variant') filter(where name='match_first_move') as variant,
     max(properties->>'difficulty') filter(where name='match_first_move' and properties->>'opponent'='bot') as difficulty,
     bool_or(name='match_end') as finished, bool_or(name='match_abandon') as abandoned,
     bool_or(name='match_end' and properties->>'opponent'='bot' and properties->>'outcome'='win') as won
   from events where name in ('match_first_move','match_end','match_abandon')
     and properties->>'opponent' in ('bot','same_device')
     and properties->>'match_type' is distinct from 'practice'
     and nullif(properties->>'match_id','') is not null
   group by device, properties->>'match_id' having bool_or(name='match_first_move')
 )`;
}

async function matchReport(
  sql: Tx,
  appId: GameId,
  now: Date,
  period?: Period,
  id?: string,
) {
  const cutoff = new Date(now.getTime() - 86_400_000).toISOString();
  const [report] = await sql`
 with ${matches(sql, appId, id)},
 played as (select * from offline where ${during(sql, period)}),
 totals as (
   select difficulty as label, grouping(difficulty) as overall,
    count(*)::int as played,
    count(*) filter(where finished)::int as finished,
    count(*) filter(where won)::int as won,
    count(*) filter(where not finished and abandoned)::int as quit,
    count(*) filter(where not finished and not abandoned and happened_at <= ${cutoff})::int as closed,
    count(*) filter(where not finished and not abandoned and happened_at > ${cutoff})::int as "inProgress"
   from played group by rollup(difficulty)
 ),
 variants as (select variant as label,count(*) as count from played where variant is not null group by variant)
 select
   (select to_jsonb(t)-'label'-'overall' from totals t where overall=1) as games,
   (select coalesce(jsonb_agg(to_jsonb(t)-'overall' order by array_position(array['easy','medium','hard','impossible'],label)),'[]')
     from totals t where label is not null) as difficulty,
   (select coalesce(jsonb_agg(v order by label),'[]') from variants v) as variants,
   count(*) filter(where name='match_imported')::int as earlier,
   count(distinct properties->>'match_id') filter(where name in ('match_start','match_first_move','match_end','rematch_vote')
      and properties->>'opponent'='online' and ${during(sql, period)})::int as online,
   count(*) filter(where name='puzzle_start' and ${during(sql, period)})::int as "puzzlesStarted",
   count(*) filter(where name='puzzle_solved' and ${during(sql, period)})::int as "puzzlesSolved"
 from events`;
  return report;
}

async function trend(sql: Tx, appId: GameId, period: Period, tz: string) {
  const start = period.from.toISOString(),
    end = period.to.toISOString();
  return sql`
 with ${matches(sql, appId)},
 days as (select generate_series(
   date_trunc('day', ${start}::timestamptz at time zone ${tz}),
   date_trunc('day', (${end}::timestamptz - interval '1 microsecond') at time zone ${tz}),
   interval '1 day')::date as day),
 activity as (select (happened_at at time zone ${tz})::date as day,count(distinct device)::int as active
   from events where name <> 'match_imported' and ${during(sql, period)} group by 1),
 joined as (select (first_seen at time zone ${tz})::date as day,count(*)::int as n
   from visible where first_seen >= ${start} and first_seen < ${end} group by 1),
 games as (select (happened_at at time zone ${tz})::date as day,count(*)::int as played
   from offline where ${during(sql, period)} group by 1)
 select day::text as date,coalesce(active,0) as active,coalesce(n,0) as "newPlayers",coalesce(played,0) as played
 from days left join activity using(day) left join joined using(day) left join games using(day) order by day`;
}

function playerColumns(sql: Tx) {
  return sql`id,left(device,8) as code, excluded, to_jsonb(first_seen) as "firstSeen",to_jsonb(last_seen) as "lastSeen",
 platform,model,country,language,os_version as "osVersion",app_version as "appVersion",
 state->'level' as level,best->'level' as "bestLevel",
 (select count(*)::int from device_installs i where i.app=d.app and i.device=d.device) as installs,
 (select count(distinct properties->>'match_id')::int from app_events e
   where e.app=d.app and e.device=d.device and name='match_first_move'
   and properties->>'opponent' in ('bot','same_device')
   and properties->>'match_type' is distinct from 'practice') as games`;
}

export async function gameReport(
  sql: Tx,
  appId: GameId,
  period: Period,
  tz: string,
  page: Page,
  now: Date,
) {
  const summary = await gameSummary(sql, appId, period);
  if (!summary.connected) return summary;
  const filter = sql`app=${appId} and excluded=${page.excluded} and device like ${page.q + "%"}`;
  const devices =
    await sql`select ${playerColumns(sql)} from devices d where ${filter} order by last_seen desc,id limit ${PAGE_SIZE} offset ${page.offset}`;
  // Excluded devices still consume event quota. Use receipt time so a
  // delayed offline game counts toward usage in the month it arrived.
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(now.getUTCFullYear(), month, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), month + 1, 1));
  const [counts] =
    await sql`select (select count(*)::int from devices where ${filter}) as "totalDevices",
   count(*)::int as "monthlyEvents" from app_events
   where app=${appId} and received_at >= ${start.toISOString()} and received_at < ${end.toISOString()}`;
  const unlocked = (key: string) => sql<Counts[]>`
   select label,count(distinct device)::int as count from devices,
   lateral jsonb_array_elements_text(best->${key}::text) label
   where app=${appId} and not excluded group by label order by count desc,label`;
  // Never expand an untrusted level into billions of rows. Beyond level
  // 1,000, show milestones actually reported instead of filling gaps.
  const levels = await sql<Counts[]>`
   with peaks as (
     select (best->>'level')::int as level,count(*) as players from devices
     where app=${appId} and not excluded and (best->>'level')::int>0 group by 1
   ), milestones as (
     select generate_series(1,least(max(level),1000)) as level from peaks having count(*)>0
     union all select level from peaks where level>1000
   )
   select level::text as label,sum(coalesce(players,0)) over (order by level desc)::int as count
   from milestones left join peaks using(level) order by level`;
  return {
    ...summary,
    ...counts,
    ...(await matchReport(sql, appId, now, period)),
    devices,
    daily: await trend(sql, appId, period, tz),
    levels,
    achievements: await unlocked("achievements"),
    items: await unlocked("items"),
  };
}

export async function playerDetail(
  sql: Tx,
  appId: GameId,
  id: string,
  offset: number,
  now: Date,
) {
  const [row] = await sql<
    Record<string, unknown>[]
  >`select ${playerColumns(sql)},state,best from devices d where app=${appId} and id=${id}`;
  if (!row) return null;
  const { state, best, ...player } = row;
  const filter = sql`app=${appId} and id=${id}`;
  const installs =
    await sql`select left(install,8) as code,to_jsonb(i.first_seen) as "firstSeen" from device_installs i join devices using(app,device) where ${filter} order by i.first_seen`;
  const accounts =
    await sql`select account,to_jsonb(a.first_seen) as "firstSeen" from device_accounts a join devices using(app,device) where ${filter} order by a.first_seen`;
  const [counts] =
    await sql`select count(*)::int as "totalEvents" from app_events join devices using(app,device) where ${filter}`;
  const timeline = await sql`
   select to_jsonb(happened_at) as at,name,
    coalesce((select jsonb_object_agg(key,value) from jsonb_each(properties)
      where key=any(${[...properties]}::text[]) and jsonb_typeof(value) in ('string','number')),'{}') as properties
   from app_events join devices using(app,device) where ${filter}
   order by happened_at desc,event_id limit ${PAGE_SIZE} offset ${offset}`;
  return {
    player,
    state,
    best,
    installs,
    accounts,
    ...counts,
    timeline,
    ...(await matchReport(sql, appId, now, undefined, id)),
  };
}

export const properties = new Set([
  "variant",
  "time_control",
  "opponent",
  "match_type",
  "difficulty",
  "outcome",
  "moves",
  "reason",
  "duration_s",
  "resets",
  "boards_won",
  "boards_lost",
  "achievement",
  "level",
  "item",
  "source",
  "product",
  "restored",
  "category",
  "xp",
  "coins",
  "wins",
  "puzzles",
  "today",
  "hinted",
  "win_in",
  "accept",
  "rematch",
]);

export function eventCounts(
  sql: Tx,
  appId: GameId,
  period: Period,
  event: string,
  property: string,
) {
  return sql<
    Counts[]
  >`select properties->>${property}::text as label,count(*)::int as count
 from app_events join devices using(app,device) where app=${appId} and not excluded
 and name=${event} and ${during(sql, period)} and properties->>${property}::text is not null
 group by 1 order by count desc,label limit 100`;
}
