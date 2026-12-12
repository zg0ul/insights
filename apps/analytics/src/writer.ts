import type { EventRow } from "./db/schema.ts";
import type { Metrics } from "./metrics.ts";

export interface WriterOptions {
  /** Writes one batch. Throws on failure. */
  insert: (rows: EventRow[]) => Promise<void>;
  metrics: Metrics;
  batchSize?: number;
  intervalMs?: number;
  /** Rows held while the database is down; beyond it new rows are dropped. */
  maxQueue?: number;
  log?: (message: string, error?: unknown) => void;
}

/**
 * Collects events in memory and writes them in batches: one insert per
 * second instead of one per visit, so a traffic spike costs the database
 * little. Analytics must never slow the site down, so when the database is
 * unavailable rows wait in a bounded queue, and new rows are dropped once
 * it is full.
 */
export function createWriter(options: WriterOptions) {
  const { insert, metrics } = options;
  const batchSize = options.batchSize ?? 500;
  const intervalMs = options.intervalMs ?? 1000;
  const maxQueue = options.maxQueue ?? 50_000;
  const log =
    options.log ??
    ((message, error) => {
      console.error(message, error);
    });

  let queue: EventRow[] = [];
  let flushing: Promise<void> | undefined;
  let failures = 0;
  let nextAttempt = 0;
  let timer: NodeJS.Timeout | undefined;

  metrics.gauge("queue_length", () => queue.length);

  const flushOnce = async () => {
    while (queue.length > 0) {
      const batch = queue.slice(0, batchSize);
      try {
        await insert(batch);
      } catch (error) {
        metrics.inc("flush_errors");
        failures += 1;
        // 1s, 2s, 4s ... up to a minute between attempts
        nextAttempt = Date.now() + Math.min(60_000, 1000 * 2 ** (failures - 1));
        log(
          `Saving ${batch.length} events failed (attempt ${failures})`,
          error,
        );
        return;
      }
      queue = queue.slice(batch.length);
      failures = 0;
      metrics.inc("saved", batch.length);
    }
  };

  const flush = (): Promise<void> => {
    flushing ??= flushOnce().finally(() => {
      flushing = undefined;
    });
    return flushing;
  };

  return {
    push(row: EventRow): void {
      // Full: drop the new row. Rows already queued stay in order, and only
      // the flush loop ever removes from the front.
      if (queue.length >= maxQueue) {
        metrics.inc("dropped_overflow");
        return;
      }
      queue.push(row);
      metrics.inc("accepted");
      if (queue.length >= batchSize && Date.now() >= nextAttempt) void flush();
    },
    flush,
    start(): void {
      timer ??= setInterval(() => {
        if (Date.now() >= nextAttempt) void flush();
      }, intervalMs);
      timer.unref();
    },
    /** Stops the timer and makes one last attempt to save what's queued. */
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = undefined;
      await flushing;
      nextAttempt = 0;
      await flush();
    },
    size: () => queue.length,
  };
}

export type Writer = ReturnType<typeof createWriter>;
