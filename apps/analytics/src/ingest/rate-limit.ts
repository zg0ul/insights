/**
 * Token bucket per key (the client IP, kept only in memory). A real visitor
 * sends a few events a minute; this stops one source from filling the
 * database.
 */
export function createRateLimiter(options: {
  perMinute: number;
  burst: number;
  now?: () => number;
}) {
  const { perMinute, burst } = options;
  const now = options.now ?? Date.now;
  const refillPerMs = perMinute / 60_000;
  const buckets = new Map<string, { tokens: number; at: number }>();

  return {
    allow(key: string): boolean {
      const t = now();
      const bucket = buckets.get(key) ?? { tokens: burst, at: t };
      bucket.tokens = Math.min(
        burst,
        bucket.tokens + (t - bucket.at) * refillPerMs,
      );
      bucket.at = t;
      buckets.set(key, bucket);
      if (bucket.tokens < 1) return false;
      bucket.tokens -= 1;
      return true;
    },
    /** Forget buckets that have refilled; call every few minutes. */
    sweep(): void {
      const t = now();
      for (const [key, b] of buckets) {
        if (b.tokens + (t - b.at) * refillPerMs >= burst) buckets.delete(key);
      }
    },
    size: () => buckets.size,
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
