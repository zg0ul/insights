# Insights

[![CI](https://github.com/zg0ul/insights/actions/workflows/ci.yml/badge.svg)](https://github.com/zg0ul/insights/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Cookieless, privacy-first website analytics that I run for my own sites. Visitors are counted without cookies, crawlers are filtered out, and every number has a written definition.

- **One service for every site.** A 1.3 KB script (gzipped) goes on each page and reports to `/_i` on the site's own domain, so there are no third-party requests. Adding a site takes one script tag.
- **Honest numbers.** Visitors, visits, bounces and time on screen are defined below and covered by tests against a real Postgres.
- **Cheap to run.** One Node process and one Postgres database. Raw events are kept for 24 months and daily totals forever.

```
 portfolio · PasteIt · any new site
   <script defer src="/_i/s.js" data-site="example.com">
            │  POST /_i/e  (the site's own address; Traefik forwards /_i/*)
            ▼
 analytics service ── drop bots ── count people ── save in batches
            │
            ▼
 Postgres: raw events (monthly partitions, 24 months) + daily totals (kept)
            │
            ▼
 GET /api/v1/stats  →  Insights page (portfolio admin)
```

## What it records

| Kind       | When                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| pageview   | every page opened, including client-side navigations (History API)                                 |
| engagement | time the page was visible and in use, sent when the page is hidden or left                         |
| event      | outbound links, file downloads, `data-insights-event="name"` clicks, `insights("name", { props })` |

What is stored for each event:

- **Kept:** the path (never the query string or fragment, and with private parts [masked](#adding-a-site)), an outside referrer's host, campaign tags (`utm_*`, `ref`), country, device class, browser and OS.
- **Not kept:** IP addresses, full user-agent strings, cookies, and anything stored in the browser.

## Definitions

| Number         | Meaning                                                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Visitor        | A code made from `sha256(monthly secret, site, IP, user agent)`. The same person on the same site in the same UTC month gets the same code. The secret is deleted when the month ends, after which nobody can link a code back to an IP. |
| Visit          | One visitor's pageviews with no gap longer than 30 minutes                                                                                                                                                                               |
| Bounce         | A visit with one pageview and under 10 seconds on screen                                                                                                                                                                                 |
| Source         | Where a visit came from: its campaign tag (`utm_source`, `ref`) if it has one, otherwise the referring site. Well-known places are grouped under one name, so `utm_source=linkedin`, `linkedin.com` and `lnkd.in` all count as LinkedIn. |
| Time on screen | Time the tab was visible and in use. It stops counting after 2 minutes with no input. Reported as a median, because one forgotten tab skews an average.                                                                                  |

Known limits:

- **Several devices:** one person on two devices counts as two.
- **IP changes:** a visitor whose IP changes mid-month counts again.
- **Ranges across months:** codes change every month, so visitors in a range that spans two months are counted once per month.

## Privacy

The script sends nothing in these cases:

- The browser sends **Global Privacy Control** or **Do Not Track**.
- The browser is under **automation** (`navigator.webdriver`).
- Someone opened the site with `?insights-ignore=1`, which is useful for excluding your own visits. Undo it with `?insights-ignore=0`.

The service also drops crawlers using [isbot](https://github.com/omrilotan/isbot), and drops pages that aren't on the site's registered hosts. A token bucket limits how much each IP can send. IPs are held only in memory for that limit.

## Built to fail quietly

Analytics must never slow a site down. The service always answers `204` straight away.

- **Batched saving:** events are saved in batches once a second.
- **Database down:** events wait in a bounded queue, with retries and backoff, and new events are dropped once the queue is full.
- **Own metrics:** every drop is counted by reason at `GET /metrics`, in Prometheus format.
- **Health checks:** `/healthz` for liveness and `/readyz` for readiness, which checks the database.

### Measured locally

Measured on an M-series Mac with Postgres 17, with the load generator running on the same machine:

| Measure    | Result                                                                       |
| ---------- | ---------------------------------------------------------------------------- |
| Throughput | 20,000 events in 8.3 s, about **2,400 events/s** from one process, all saved |
| Latency    | p50 30 ms, p99 142 ms at 100 concurrent requests                             |
| Memory     | about 160 MB after the run                                                   |
| Storage    | about 140 bytes per stored event, including indexes                          |

### Upkeep

An hourly job does the maintenance. It takes a Postgres advisory lock, so only one instance runs it at a time.

- **Partitions:** creates the partitions for this month and next. Early rows in the default partition are moved in first.
- **Secrets:** deletes last month's visitor secret.
- **Totals:** recomputes the daily totals for yesterday and today, replacing them rather than adding to them, so a rerun gives the same result.
- **Retention:** past retention, a month gets a final roll-up and then its partition is dropped.

## Adding a site

1. Register it: `pnpm --filter @insights/analytics site add example.com "Example" example.com www.example.com`
   If some addresses hold something private, such as `/join/ABCD2345`, add `--mask "/join/*"`. The path is then saved as `/join/*`. Repeat `--mask` for more, and register masks **before** the script goes on those pages. A running service re-reads its sites once a minute, so on a site that is already counted, wait a minute before publishing such pages. Saving a site again without `--mask` keeps its masks. A mask covers the page's path only: campaign tags, a referrer's host, and event names and properties are saved as sent, so keep private values out of those.

2. Route `Host(example.com) && PathPrefix(/_i)` to the service in Traefik (Coolify: a label on the analytics container).
3. Add the script to the site's pages:

```html
<script defer src="/_i/s.js" data-site="example.com"></script>
```

To call it before the script has loaded:

```html
<script>
  window.insights =
    window.insights ||
    function () {
      (window.insights.q = window.insights.q || []).push(arguments);
    };
</script>
```

## Stats API

`Authorization: Bearer $STATS_TOKEN`

| Endpoint                                | Returns                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/sites`                     | the registered sites                                                                                                                                                                                                                                                                                                               |
| `GET /api/v1/stats?site=&from=&to=&tz=` | Summary, previous period, a time series (hourly up to 2 days, daily otherwise), plus breakdowns: pages, entry pages, sources, countries, devices, browsers, OS, events and event properties. `since` is the oldest pageview kept, and `previousComplete` says whether the whole previous period has data, so a comparison is fair. |
| `GET /api/v1/overview?from=&to=`        | every site's summary, previous period, `since` and `previousComplete` in one call                                                                                                                                                                                                                                                  |
| `GET /api/v1/history?site=`             | daily totals and monthly visitors, kept forever                                                                                                                                                                                                                                                                                    |

## Deleting an app player's data

Apps report to PostHog, and deleting there needs a private key that can't be inside an app. So an app sends `POST /_i/app/v1/delete` with `{ "device": "<its random 32-character code>" }`.

| Answer | Meaning                                                             |
| ------ | ------------------------------------------------------------------- |
| `200`  | The request is saved, and the app can stop asking                   |
| `400`  | Not a full device code                                              |
| `429`  | Too many requests from this address                                 |
| `503`  | Not saved, or deletion is not set up here. The app asks again later |

The hourly job then deletes the person and their events at PostHog, and tries again until PostHog accepts. It waits 15 minutes first, because PostHog only deletes events it has already processed. After that the code is forgotten and only its hash is kept.

Set it up with `POSTHOG_PROJECT_ID` and `POSTHOG_DELETE_KEY`, a personal API key that has only the `person:write` scope on that one project.

## Running it

The service ships as one Docker image. Build it from the repo root:

```sh
docker build -f apps/analytics/Dockerfile -t insights-analytics .
docker run -p 8790:8790 -e DATABASE_URL=postgres://... -e STATS_TOKEN=... insights-analytics
```

On start it applies migrations and creates this month's partitions. `.env.example` lists every setting.

## Development

```sh
pnpm install
pnpm build                       # builds the tracker script
cp .env.example apps/analytics/.env   # set DATABASE_URL
pnpm --filter @insights/analytics dev

TEST_DATABASE_URL=postgres://...  pnpm test   # wipes that database
pnpm check                       # format, lint, types, tests
```

Requires Node 24 and pnpm.

Stack: TypeScript on Node 24 (run directly, no build step), Hono, Drizzle and postgres.js, Postgres 17, esbuild for the browser script, and Vitest with happy-dom.

Countries come from Cloudflare's header when a site is behind Cloudflare. Otherwise they come from the free [DB-IP](https://db-ip.com) country database (CC BY 4.0), which the Docker image downloads: _IP Geolocation by DB-IP_.

## License

[MIT](LICENSE)
