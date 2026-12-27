import type { Sql } from "../db/client.ts";
import { lockDevice } from "../deletions.ts";
import { bestProgress, type GameEvent, type ProductionRow } from "./event.ts";

// Commit individual events so a large export never locks a device for the
// entire download. A failed file replays safely through the event primary key.
export async function storeEvent(
  sql: Sql,
  { device, received, event }: ProductionRow,
  androidPublicFrom?: Date,
) {
  await sql.begin(async (tx) => {
    const hash = await lockDevice(tx, device);
    // Never postpone an existing deletion when the same export overlaps again.
    const deleted = await tx`
        update deleted_devices set code=${device},
        requested_at=case when code is null or requested_at<${received} then clock_timestamp() else requested_at end
        where hash=${hash} returning hash`;
    if (deleted.length || !event) return;
    const { recorded, id, state } = event;
    const tester =
      event.platform?.toLowerCase() === "android" &&
      (!androidPublicFrom || Date.parse(recorded) < +androidPublicFrom);
    await tx`
        insert into devices(app,device,first_seen,last_seen,excluded)
        values ('suuuperxo',${device},${recorded},${recorded},${tester})
        on conflict do nothing`;
    const inserted = await tx`
        insert into app_events(app,device,event_id,install,happened_at,received_at,app_version,name,properties)
        values('suuuperxo',${device},${id},${event.install},${event.happened},${received},${event.version},${event.name},${JSON.stringify(event.properties)})
        on conflict do nothing returning event_id`;
    if (!inserted.length) return;
    await tx`
        update devices set
        first_seen=least(first_seen,${recorded}),
        last_seen=greatest(last_seen,${recorded}),
        platform=case when last_seen<=${recorded} then coalesce(${event.platform},platform) else platform end,
        os_version=case when last_seen<=${recorded} then coalesce(${event.os},os_version) else os_version end,
        model=case when last_seen<=${recorded} then coalesce(${event.model},model) else model end,
        app_version=case when last_seen<=${recorded} then coalesce(${event.version},app_version) else app_version end,
        language=case when last_seen<=${recorded} then coalesce(${event.language},language) else language end,
        country=case when last_seen<=${recorded} then coalesce(${event.country},country) else country end
        where app='suuuperxo' and device=${device}`;
    await tx`
        insert into device_installs values ('suuuperxo',${device},${event.install},${recorded})
        on conflict (app,device,install) do update set first_seen=least(device_installs.first_seen,excluded.first_seen)`;
    if (event.account)
      await tx`
        insert into device_accounts values ('suuuperxo',${device},${event.account},${recorded})
        on conflict (app,device,account) do update set first_seen=least(device_accounts.first_seen,excluded.first_seen)`;
    if (state) {
      const [player] = await tx<
        { best: GameEvent["state"] }[]
      >`select best from devices where app='suuuperxo' and device=${device}`;
      await tx`
        update devices set best=${JSON.stringify(bestProgress(player?.best ?? null, state))}
        where app='suuuperxo' and device=${device}`;
      await tx`
        update devices set state=${JSON.stringify(state)},state_at=${recorded},state_received_at=${received},state_event_id=${id}
        where app='suuuperxo' and device=${device} and (state_at is null or
        (state_at,state_received_at,state_event_id)<(${recorded},${received},${id}))`;
    }
  });
}
