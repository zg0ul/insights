import { setTimeout as wait } from "node:timers/promises";
import type { Sql } from "../db/client.ts";
import type { PostHogConfig } from "../deletions.ts";
import { parseExportRow, type Product, type Stream } from "./event.ts";
import { storeEvent } from "./store.ts";

export type CopyConfig = PostHogConfig & { products: readonly Product[] };

interface StreamKey {
  product: string;
  environment: Stream["environment"];
}

const WEEK = 7 * 86400000;
const OVERLAP = 15 * 60000;

export async function copyEvents(
  sql: Sql,
  config: CopyConfig,
  now: Date,
  request: typeof fetch = fetch,
) {
  const streams = new Map<string, StreamKey & { copyFrom: number }>();
  for (const product of config.products) {
    const copyFrom = product.copyFrom.getTime();
    if (!Number.isFinite(copyFrom))
      throw new Error("Invalid product start date");
    for (const { id, environment } of product.streams) {
      if (streams.has(id)) throw new Error("Duplicate storage key");
      streams.set(id, { product: product.id, environment, copyFrom });
    }
  }
  const apps = await sql<
    (StreamKey & { id: string; copied_until: string | null })[]
  >`
    select id,product,environment,copied_until from apps where id=any(${[...streams.keys()]}) order by (environment='production') desc`;
  if (apps.length !== streams.size) throw new Error("Missing app");
  // Run production first during the one-time test-build backfill. Once
  // checkpoints agree, one export covers all environments every hour.
  const groups = new Map<number, string[]>();
  for (const app of apps) {
    const expected = streams.get(app.id);
    if (
      expected?.product !== app.product ||
      expected.environment !== app.environment
    )
      throw new Error("Mismatched product registration");
    const cursor = app.copied_until
      ? Date.parse(app.copied_until)
      : expected.copyFrom;
    if (cursor >= +now) continue;
    // Group by the actual request window. Products with different launch
    // dates can still share an export once the overlap clears both dates.
    const start = Math.max(expected.copyFrom, cursor - OVERLAP);
    const ids = groups.get(start) ?? [];
    ids.push(app.id);
    groups.set(start, ids);
  }
  for (const [since, ids] of groups) {
    let start = since;
    while (start < +now) {
      const end = Math.min(start + WEEK, +now);
      for await (const row of exportRows(
        config,
        new Date(start),
        new Date(end),
        request,
      )) {
        const event = parseExportRow(row, config.products, ids);
        if (event) await storeEvent(sql, event);
      }
      // An overlapping run on another instance must never rewind the cursor.
      await sql`update apps set copied_until=greatest(copied_until,${new Date(end).toISOString()}) where id=any(${ids})`;
      if (end === +now) break;
      start = end - OVERLAP;
    }
  }
}

// https://posthog.com/docs/data-pipelines/file-download-exports
async function* exportRows(
  config: PostHogConfig,
  start: Date,
  end: Date,
  request: typeof fetch,
) {
  const base = `${config.host}/api/projects/${config.projectId}/file_download_batch_exports/`;
  const headers = {
    authorization: "Bearer " + config.key,
    "content-type": "application/json",
  };
  const api = (path: string, body?: string) =>
    request(base + path, {
      headers,
      method: body ? "POST" : "GET",
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
  const started = await api(
    "",
    JSON.stringify({
      model: "events",
      data_interval_start: start.toISOString(),
      data_interval_end: end.toISOString(),
      file: { format: "JSONLines", max_size_mb: 32 },
    }),
  );
  if (started.status !== 202) throw new Error("Could not start export");
  const { id } = (await started.json()) as { id: string };
  if (!validId(id)) throw new Error("Invalid export ID");
  for (let attempt = 0; attempt < 120; attempt++) {
    if (attempt) await wait(5000);
    const response = await api(id + "/");
    if (!response.ok) throw new Error("Could not check export");
    const { status, files } = (await response.json()) as {
      status: string;
      files: string[];
    };
    if (status === "Starting" || status === "Running") continue;
    if (
      status !== "Completed" ||
      !Array.isArray(files) ||
      !files.every(validId)
    )
      throw new Error("Export failed");
    for (const file of files) {
      const redirect = await api(id + "/download/" + file + "/");
      const signed = redirect.headers.get("location");
      if (
        redirect.status !== 302 ||
        !signed ||
        new URL(signed).protocol !== "https:"
      )
        throw new Error("Missing download");
      // Signed URLs have their own authentication. Never forward the personal key.
      const download = await request(signed, {
        redirect: "error",
        signal: AbortSignal.timeout(300000),
      });
      if (download.status !== 200 || !download.body)
        throw new Error("Download failed");
      yield* lines(download.body);
    }
    return;
  }
  throw new Error("Export timed out");
}

function validId(id: unknown) {
  return typeof id === "string" && /^[a-zA-Z0-9-]+$/.test(id);
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        rest += decoder.decode();
        break;
      }
      const parts = (rest + decoder.decode(value, { stream: true })).split(
        "\n",
      );
      rest = parts.pop() ?? "";
      for (const line of parts)
        if (line.trim()) yield JSON.parse(line) as unknown;
    }
    if (rest.trim()) yield JSON.parse(rest) as unknown;
  } finally {
    await reader.cancel();
  }
}
