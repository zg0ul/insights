import type { Context } from "hono";
const MAX_RANGE_MS = 400 * 86_400_000;
export const ZONES = new Set(Intl.supportedValuesOf("timeZone").concat("UTC"));

/** The from and to of a request, or why they can't be used. */
export function parseRange(
  c: Context,
): { from: Date; to: Date } | { error: string } {
  const from = new Date(c.req.query("from") ?? "");
  const to = new Date(c.req.query("to") ?? "");
  // Also false when either is not a date.
  if (!(from < to))
    return { error: "from and to must be ISO times with from < to" };
  if (to.getTime() - from.getTime() > MAX_RANGE_MS)
    return { error: "range too long" };
  return { from, to };
}
