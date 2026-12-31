# Insights

[![CI](https://github.com/zg0ul/insights/actions/workflows/ci.yml/badge.svg)](https://github.com/zg0ul/insights/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Insights counts website visitors without cookies and reports suuuperXO activity by device. Both reports read from a private Postgres database. The [game copy](#suuuperxo) is optional.

- **One service for every site.** A script under 2 KB (gzipped) goes on each page and reports to `/_i` on the site's own domain, so there are no third-party requests. Once a site is registered and routed, load one script tag.
- **Honest numbers.** Visitors, visits, bounces and time on screen are defined below and covered by tests against a real Postgres.
- **Cheap to run.** One Node process and one Postgres database. Raw website events are kept for 24 months and daily totals forever. Game history stays until deletion.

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

## What the website script records

| Kind       | When                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| pageview   | every page opened, including client-side navigations (History API)                                       |
| engagement | time the page was visible and in use, and how far down it was read, sent when the page is hidden or left |
| event      | outbound links, file downloads, `data-insights-event="name"` clicks, `insights("name", { props })`       |

What is stored for each event:

- **Kept:** the path (never the query string or fragment, and with private parts [masked](#adding-a-site)), an outside referrer's host, campaign tags (`utm_*`, `ref`), country, region, city, language, device class, browser, OS and the furthest point reached on the page.
- **Not kept:** IP addresses, full user-agent strings, cookies, and anything stored in the browser.

## Website definitions

| Number         | Meaning                                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Visitor        | A code made from `sha256(monthly secret, site, IP, user agent)`, with only the network half (/64) of an IPv6 address, because devices keep changing the rest. The same person on the same site in the same UTC month gets the same code. The secret is deleted when the month ends, after which nobody can link a code back to an IP. |
| Visit          | One visitor's pageviews with no gap longer than 30 minutes                                                                                                                                                                                                                                                                            |
| Bounce         | A visit with one pageview and under 10 seconds on screen                                                                                                                                                                                                                                                                              |
| Source         | Where a visit came from: its campaign tag (`utm_source`, `ref`) if it has one, otherwise the referring site. Well-known places are grouped under one name, so `utm_source=linkedin`, `linkedin.com` and `lnkd.in` all count as LinkedIn.                                                                                              |
| Reading depth  | The furthest point of the page that was on screen, as a percent of its height. Checked once a second and reported as a median.                                                                                                                                                                                                        |
| Time on screen | Time the tab was visible and in use. It stops counting after 2 minutes with no input. Reported as a median, because one forgotten tab skews an average.                                                                                                                                                                               |

Known limits:

- **Several devices:** one person on two devices counts as two.
- **IP changes:** a visitor whose IP changes mid-month counts again, for example when moving from Wi-Fi to mobile data.
- **Same browser, same network:** two people with identical browser versions behind one IPv4 address or IPv6 network count as one.
- **Ranges across months:** codes change every month, so visitors in a range that spans two months are counted once per month.

## Website privacy

The script sends nothing in these cases:

- The browser sends **Global Privacy Control** or **Do Not Track**.
- The browser is under **automation** (`navigator.webdriver`).
- Someone opened the site with `?insights-ignore=1`, which is useful for excluding your own visits. Undo it with `?insights-ignore=0`.

The service also drops crawlers using [isbot](https://github.com/omrilotan/isbot), and drops pages that aren't on the site's registered hosts. A token bucket limits how much each IP can send. IPs are held only in memory for that limit.

## Built to fail quietly

Analytics must never slow a site down. The website event endpoint answers `204` straight away.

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

1. Register it in the dashboard under **Projects → Add website**, or here: `pnpm --filter @insights/analytics site add example.com "Example" example.com www.example.com`
   If some addresses hold something private, such as `/join/ABCD2345`, add `--mask "/join/*"`. The path is then saved as `/join/*`. Repeat `--mask` for more, and register masks **before** the script goes on those pages. A running service re-reads its sites once a minute, so on a site that is already counted, wait a minute before publishing such pages. Saving a site again without `--mask` keeps its masks. A mask covers the page's path and, with `data-clicks`, where a clicked link leads and a download's file name. Everything else is saved as sent: campaign tags, a referrer's host, link labels, other event names and properties, and a download's file name without `data-clicks`. Keep private values out of those.

2. Route `Host(example.com) && PathPrefix(/_i)` to the service in Traefik (Coolify: a label on the analytics container).
3. Add the script to the site's pages:

```html
<script defer src="/_i/s.js" data-site="example.com"></script>
```

4. To record **every click**, add `data-clicks` to the script tag. Each link and button then sends its visible label (80 characters at most) and where it leads. Outbound links also keep the path on the other site. Leave it off where a label or an outside address can be private, such as a list of someone's files. Text a visitor types is never read, not even inside a clickable card, a `mailto:` or `tel:` link keeps only its kind, and a link to a masked page is masked too.
5. For **regions and cities**, the site has to be behind Cloudflare. In its dashboard open Rules → Settings → Managed Transforms and turn on **Add visitor location headers**. Without it, only countries are recorded. A city is an estimate from the IP address, and a VPN shows the VPN's city.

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

### Private website paths

Use this script alone on the suuuperXO website and PasteIt. Register each site and route `/_i/*` as above. Keep the server masks as a second safeguard.

```html
<script
  defer
  src="/_i/private.js"
  referrerpolicy="strict-origin"
  data-site="suuuperxo.zg0ul.com"
  data-paths="/ /privacy /delete-account /join/* /dev/join/* /staging/join/*"
></script>
```

For PasteIt use `data-site="pasteit.live"` on `pasteit.live`, with its own paths such as `/ /privacy /dashboard /dashboard/sites/*`. Only load the script on the production app. The tracker also recognizes its www alias. A customer domain must never load it. The script checks the origin and site again before tracking.

Keep the labels in `data-paths` static. Never build them from the current URL or user input. Exact paths take precedence. The first matching mask wins among masks. A mask like `/join/*` covers descendants at any depth. Trailing slashes on page URLs are ignored and unknown paths become `/other`. Missing or malformed configuration disables tracking.

Pageviews, engagement and automatic outbound and download counts use only the canonical site origin and the matching label for the page URL. Custom events are disabled. The script omits query strings, fragments, referrer data, destinations, filenames, event properties, the browser language and reading depth. `data-clicks` has no effect. The script tag limits the initial request’s referrer to the origin. Event requests omit credentials and use an origin-only referrer policy to keep the POST origin available for validation.

## Stats API

`Authorization: Bearer $STATS_TOKEN`

| Endpoint                                | Returns                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/sites`                     | the registered sites                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/v1/sites`                    | adds a site with `id`, `name`, `hosts` and `pathMasks`. Needs `STATS_WRITE_TOKEN`. Answers 204, 409 when the ID exists (nothing changes) or 400. Hosts are bare lowercase hostnames                                                                                                                                                                                      |
| `GET /api/v1/stats?site=&from=&to=&tz=` | Summary, previous period, a time series (hourly up to 2 days, daily otherwise), plus breakdowns: pages, entry pages, sources, campaigns, countries, cities, languages, devices, browsers, OS, clicks, events and event properties. `since` is the oldest pageview kept, and `previousComplete` says whether the whole previous period has data, so a comparison is fair. |
| `GET /api/v1/overview?from=&to=`        | every site's summary, previous period, `since` and `previousComplete`, plus an `apps` array with game summaries                                                                                                                                                                                                                                                          |
| `GET /api/v1/history?site=`             | daily totals and monthly visitors, kept forever                                                                                                                                                                                                                                                                                                                          |

## suuuperXO

### Connecting the game

The game sends events to PostHog. Insights uses the [file download API](https://posthog.com/docs/data-pipelines/file-download-exports) at startup and hourly. The dashboard only queries Insights. Before the first successful copy the app reports `connected: false`.

Keep these credentials on the server. Website reports work without game settings.

1. Set `POSTHOG_PROJECT_ID` and `POSTHOG_DELETE_KEY` together. Use a personal API key with only `person:write` on the game's project. `POSTHOG_HOST` defaults to `https://eu.posthog.com`.
2. To enable copying, set `POSTHOG_EXPORT_KEY` to a separate personal API key with only `batch_export:read` and `batch_export:write` on the same project. Copying requires deletion support.
3. Set `STATS_TOKEN` for reads. To allow player changes and adding sites, also set `STATS_WRITE_TOKEN` to a different random token. Each must be at least 32 characters. Run `openssl rand -hex 32` separately for each.
4. Until Android launches, Insights excludes new production Android devices as testers. Staging devices stay visible. Set `ANDROID_PUBLIC_FROM` to the launch time in UTC when known. This affects newly recorded devices. Existing exclusions can be changed through the API.

Each product sets its own earliest export time with `copyFrom`. For suuuperXO this is 2026-12-26 00:00 UTC. Each export covers at most a week by receipt time, so a match uploaded after a week offline still arrives. The job reads all JSON Lines files and overlaps the previous interval by up to 15 minutes, bounded by the product’s start date. It saves the next starting point only after a complete interval. An interrupted copy can leave some events visible. Retrying deduplicates by event ID per device, or by saved match ID for imports. `updatedAt` is the end of the last complete interval.

Each environment has its own checkpoint and player records. Existing player IDs and checkpoints survive the migration. The first sync catches up production first, then imports retained test events from the same start date. Once the request windows align, one export serves all environments. The overview always shows production. Monthly event counts are scoped to one environment.

### Product modules

The shared [importer](apps/analytics/src/app-data/) reads PostHog exports, checks each envelope and catalog, handles retries and persists approved fields. The [suuuperXO module](apps/analytics/src/products/suuuperxo/) owns its contracts, imported match IDs and dates, progress snapshots, Android tester policy and report queries. The importer calls `identity` during parsing and `exclude` before checking for duplicates. Both can run again when export intervals overlap, so keep them free of side effects. Only a new event triggers `afterInsert`. Use its transaction for progress updates so a failure rolls back both the event and its updates. A retry can then run `afterInsert` again.

Register a new product in [products/index.ts](apps/analytics/src/products/index.ts), supply its catalogs and reports, and seed one `apps` row per environment by migration. The unique pair `(product, environment)` identifies an event stream. Its internal key keeps existing device, event and checkpoint references intact. The importer verifies this mapping before copying. The tests use an unrelated reading app to verify isolation without deploying a second product.

This deployment serves **one PostHog project**. A full device code represents one identity for deletion across that project. Products needing independent deletion domains must use separate projects and queues. Website traffic continues through the independent cookieless tracker.

### Build compatibility

Deploy the importer before the dashboard and any new game build. Schema 2 always sends `app=suuuperxo` plus an explicit `environment` of `production`, `staging` or `development`. Missing or invalid environments are skipped. Schema 1 omits that field. The `suuuperxo` tag maps to production and `suuuperxo-dev` to Legacy tests, including TestFlight build 14. There is no reliable way to split that older test history. An older importer ignores schema 2 and may advance its checkpoint past those events, so restore the compatible reader and replay the affected export interval if a rollback occurs.

### Adding a game event

The [v2 catalog](apps/analytics/src/products/suuuperxo/contracts/analytics-v2.json) defines the 25 initial event names, required and optional properties, and supported values. A release adds events, enum values or optional fields here first. Keep the existing v1 reader for installed builds when introducing a breaking change under a new version. The importer skips unknown versions, unknown events and invalid required values. It discards extra properties and invalid optional fields while keeping the rest of the event. Breakdowns also require the separate reporting allowlist in `products/suuuperxo/reports.ts`.

1. Update the catalog and run `pnpm check`. CI compares it with the base revision and exercises the importer for every event. Deploy support before shipping a sender that uses the addition. Skipped rows do not automatically replay after a successful sync.
2. Copy this file unchanged into the game's `docs/`, pin the Insights file digest in the game's `tool/ci/analytics.test.mjs` and exercise the new output in its Flutter contract test. Check both checkouts together from Insights with `GAME_CATALOG=/absolute/path/to/game/docs/analytics-v2.json pnpm --filter @insights/analytics exec vitest run test/catalog.test.ts`.
3. Run the game's `tool/check.sh`. Compare a staging player's timeline with the actions taken before releasing to production.

### Game numbers

Excluded devices remain searchable and are omitted from player and gameplay totals. The selected period uses event time. Installs, progress and player history span all time.

| Number                 | Meaning                                                                                                                                                                                                    |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Players and installs   | One player per device code. Each distinct install code on that device counts once. Reinstalling can add an install without adding a player.                                                                |
| Active and new         | Active means at least one event in the period apart from imports. New means first seen in the period, which can include existing players who updated.                                                      |
| Played                 | One offline game per device and match ID with a first move in the period. Includes bots and two people sharing a device. Practice is excluded. Variants count those games and difficulty groups bot games. |
| Finished, won and quit | A finish event counts as finished even if it arrives later. Only a win against a bot counts as won. An abandoned game without a finish counts as quit.                                                     |
| In progress and closed | Without a finish or abandonment, a game stays in progress for 24 hours after its first move. Then it counts as closed until a later event corrects it.                                                     |
| Earlier games          | All imported matches, dated by when they were played. They appear in the timeline and stay separate from regular match totals.                                                                             |
| Online and puzzles     | Distinct online match IDs with activity in the period. Puzzle starts and solves count their respective events.                                                                                             |
| Current and best       | Current is the latest progress snapshot. Best keeps each counter's maximum and the union of achievements and items. Level totals count devices that reached at least that level.                           |
| Monthly events         | Copied events received this UTC month, including excluded devices. This estimate can fall below PostHog's billable count because it omits duplicates, deleted data and traffic outside the copy.           |

### Game API

For a separate dashboard, set `DASHBOARD_READ_TOKEN` to an independent random token of at least 32 characters. Use this as `INSIGHTS_STATS_TOKEN` in the dashboard. The portfolio can keep using its existing `STATS_TOKEN` for sites, stats, history and the aggregate overview. With separate credentials, only the dashboard reader can fetch individual player reports. Neither reader can make changes.

The three GET routes also work under `/api/v1/apps/suuuperxo/environments/staging`, `/api/v1/apps/suuuperxo/environments/development` and the legacy `/api/v1/apps/suuuperxo-dev` with `DASHBOARD_READ_TOKEN` only. There are no test-player write routes.

Production paths below start with `/api/v1/apps/suuuperxo`. Reads require `Authorization: Bearer $DASHBOARD_READ_TOKEN` (or `STATS_TOKEN` when the separate reader is unset). Changes require `Authorization: Bearer $STATS_WRITE_TOKEN`. Use the player's dashboard UUID for `:id`. Lists and timelines return up to 50 rows per page.

| Method and suffix                                        | Result                                                                                                                                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET ?from=&to=&tz=&q=&excluded=false&offset=0`          | Totals, trends and players. Optional `q` matches up to eight hexadecimal characters of the player code. `excluded=true` lists excluded players. These filters only affect the list. |
| `GET /events?from=&to=&event=match_end&property=outcome` | Up to 100 most common values for a permitted event property.                                                                                                                        |
| `GET /players/:id?offset=0`                              | Progress, installs, guest IDs, lifetime results and event timeline.                                                                                                                 |
| `POST /players/:id/exclude`                              | Send `{"excluded":true}` to exclude or `{"excluded":false}` to restore. Returns 204.                                                                                                |
| `DELETE /players/:id`                                    | Removes the local player and queues deletion at PostHog. Returns 204.                                                                                                               |

Supply ISO timestamps for `from` (inclusive) and `to` (exclusive), at most 400 days apart. The optional time zone for daily trends defaults to UTC.

### Game privacy and retention

Insights stores random device and install codes, online guest IDs when present, game events and progress, app and OS versions, platform, model, locale and country. It selects game properties explicitly and discards the raw export. Reports show the first eight characters of the device and install codes. The full device code authorizes deletion and must stay out of logs.

Game data has no automatic expiry. `RETENTION_MONTHS` applies only to websites. Review storage when `app_events` reaches ten million rows.

## Deleting an app player's data

Apps report to PostHog, and deleting there needs a private key that can't be inside an app. So an app sends `POST /_i/app/v1/delete` with `{ "device": "<its random 32-character code>" }`.

| Answer | Meaning                                                             |
| ------ | ------------------------------------------------------------------- |
| `200`  | The request is saved, and the app can stop asking                   |
| `400`  | Not a full device code                                              |
| `429`  | Too many requests from this address                                 |
| `503`  | Not saved, or deletion is not set up here. The app asks again later |

The request removes the local device, installs, guest IDs and events in one transaction across all environments for that full device code. All environments share the same PostHog identity for that code. The hourly job then deletes the person and their events at PostHog, and tries again until PostHog accepts. It waits 15 minutes first, because PostHog only deletes events it has already processed. After that the code is forgotten and only its hash is kept.

A later event matching that hash is discarded and queues another deletion at PostHog. This also covers a phone still sending after an email request. PostHog processes accepted deletions asynchronously. Backups lose the data when they expire.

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
