import { createHash } from "node:crypto";
import { gameIds, productionGame } from "./app-data/games.ts";
import type { Sql, Tx } from "./db/client.ts";

/** Where an app's players are, and a key scoped to the operation. */
export interface PostHogConfig {
  host: string;
  projectId: string;
  key: string;
}

/**
 * How long to wait before asking PostHog. It deletes only what it has already
 * processed, so an event sent just before the player asked could survive.
 */
const SETTLE_MS = 15 * 60_000;
/** PostHog's limit for one call. */
const BATCH = 1000;

/** The app's full device code. The short "Player code" people can see never matches. */
export const isDeviceCode = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

// Both paths must serialize even before the first device row exists.
export async function lockDevice(tx: Tx, code: string): Promise<string> {
  const hash = createHash("sha256").update(code).digest("hex");
  await tx`select pg_advisory_xact_lock(hashtextextended(${hash},0))`;
  return hash;
}

/** The random code authorizes deletion. Never log it, even on a database error. */
export async function requestDeletion(sql: Sql, code: string): Promise<void> {
  await sql.begin(async (tx) => {
    const hash = await lockDevice(tx, code);
    // Start the wait again on a retry. The phone may have sent more events.
    await tx`
      insert into deleted_devices (hash, code) values (${hash}, ${code})
      on conflict (hash) do update set code = excluded.code, requested_at = clock_timestamp()`;
    // Both builds use the same PostHog distinct ID and deletion queue.
    await tx`delete from devices where app=any(${[...gameIds]}) and device=${code}`;
  });
}

export async function requestDeletionById(
  sql: Sql,
  id: string,
): Promise<boolean> {
  const [row] = await sql<
    { device: string }[]
  >`select device from devices where app=${productionGame} and id=${id}`;
  if (!row) return false;
  await requestDeletion(sql, row.device);
  return true;
}

/**
 * Deletes at PostHog everyone who asked, and forgets their codes once PostHog
 * has accepted. Throws when any call failed, after trying them all, so the next
 * run tries those again. Returns how many.
 */
export async function sendDeletions(
  sql: Sql,
  posthog: PostHogConfig,
  now: Date,
  request: typeof fetch = fetch,
): Promise<number> {
  const before = new Date(now.getTime() - SETTLE_MS).toISOString();
  const due = await sql<{ code: string }[]>`
    select code from deleted_devices
    where code is not null and requested_at <= ${before}
    order by requested_at`;

  const failures: unknown[] = [];
  for (let i = 0; i < due.length; i += BATCH) {
    const codes = due.slice(i, i + BATCH).map((row) => row.code);
    try {
      await deleteAtPostHog(posthog, codes, request);
      // A request repeated meanwhile has a later time and stays for the next run.
      await sql`
        update deleted_devices set code = null
        where code = any(${codes}) and requested_at <= ${before}`;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return due.length;
}

async function deleteAtPostHog(
  posthog: PostHogConfig,
  codes: string[],
  request: typeof fetch,
): Promise<void> {
  const response = await request(
    `${posthog.host}/api/projects/${posthog.projectId}/persons/bulk_delete/`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${posthog.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ distinct_ids: codes, delete_events: true }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (response.status !== 202) {
    throw new Error(`PostHog answered ${response.status}`);
  }
  // It reports failures inside a 202. "log_activity" means the person is gone
  // and only PostHog's own note about it is missing. Finding nobody is fine:
  // that player never sent anything.
  const { deletion_errors: errors = [] } = (await response.json()) as {
    deletion_errors?: { step?: string }[];
  };
  const failed = errors.filter((e) => e.step !== "log_activity").length;
  if (failed) throw new Error(`PostHog could not delete ${failed} people`);
}
