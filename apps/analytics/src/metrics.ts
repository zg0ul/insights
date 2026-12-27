// The service's own numbers, in Prometheus text format at GET /metrics.
// Dropped events are counted by reason so a sudden change is visible.

export const COUNTERS = {
  received: "Requests to /_i/e",
  accepted: "Events queued for saving",
  dropped_invalid: "Malformed payloads",
  dropped_bot: "Requests from crawlers and automated browsers",
  dropped_unknown_site: "Unknown data-site",
  dropped_host: "Page URL or Origin not on the site's hosts",
  dropped_rate: "Over the per-IP rate limit",
  dropped_overflow: "Queue full while the database was unavailable",
  saved: "Events written to the database",
  flush_errors: "Failed batch writes",
  deletion_not_saved: "App deletion requests that could not be saved",
} as const;

export type Counter = keyof typeof COUNTERS;

export class Metrics {
  private readonly counts = new Map<Counter, number>();
  private readonly gauges = new Map<string, () => number>();

  inc(counter: Counter, by = 1): void {
    this.counts.set(counter, (this.counts.get(counter) ?? 0) + by);
  }

  get(counter: Counter): number {
    return this.counts.get(counter) ?? 0;
  }

  gauge(name: string, read: () => number): void {
    this.gauges.set(name, read);
  }

  render(): string {
    const lines: string[] = [];
    for (const [name, help] of Object.entries(COUNTERS) as [
      Counter,
      string,
    ][]) {
      lines.push(
        `# HELP insights_${name}_total ${help}`,
        `# TYPE insights_${name}_total counter`,
      );
      lines.push(`insights_${name}_total ${this.get(name)}`);
    }
    for (const [name, read] of this.gauges) {
      lines.push(`# TYPE insights_${name} gauge`, `insights_${name} ${read()}`);
    }
    return `${lines.join("\n")}\n`;
  }
}
