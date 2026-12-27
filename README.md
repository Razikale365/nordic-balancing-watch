# Nordic Balancing Watch

A small static site that shows when Nordic balancing prices first become available and how
they change afterwards. Nordic price APIs only expose the current value — when a
price is revised, the earlier value is gone — so a collector polls the sources and keeps every
version it sees.

Live site: https://nordic-balancing-watch.pages.dev/

Collection started on 24 October 2026, so the history is still short and the findings are
early observations from that sample, not established market patterns. In the first days the
same imbalance price usually appeared on one source well before another, and some first values
were replaced later. The site computes every figure from the current data and states how much
history it rests on.

## What the site shows

- An explorer for one bidding zone and one UTC quarter-hour. A map of the 12 zones, shaded by
  each zone's eSett price at the chosen interval, or a list picks the zone; every source's latest
  imbalance price is shown side by side, with the first value and time the collector observed
  where the public files record them, each change it observed afterwards, and the three hours
  either side. The address names the zone and interval (`/#explore?zone=SE3&start=2026-11-30T12:15Z`),
  so a link reopens the same view, and the view downloads as CSV. An interval outside the 7 days
  the files keep is named as such, never replaced by another.
- Headline figures and a short list of findings, computed from the current data. The page
  states when collection started and keeps the two scopes apart: the figures use a rolling
  7-day window (plus up to 30 closed UTC days in the daily view), while the collector keeps
  the full history since collection started.
- Imbalance prices: minutes from the end of each interval until the first price appears, per
  zone and source (median and 95th percentile), the share of first prices changed later, and
  what those changes were.
- Reserve capacity: how many hours before delivery each product's price appears, and how often
  it is re-priced.
- Revision log: an hourly timeline and a table of the most recent recorded price changes (the
  data file keeps the newest 500).
- Every table can be searched, filtered, sorted, reordered, trimmed to chosen columns and
  downloaded as CSV. Times can be shown in UTC or Nordic time.
- A waitlist form ("get revision alerts and API access") backed by a Cloudflare D1 table
  through one Pages Function. No tracking, no cookies, no accounts. Each sign-up gets a private
  link (`/#remove=<token>`) that removes the address; only a SHA-256 hash of the token is stored.

The page is plain HTML, CSS and JavaScript with inline SVG charts: no build step and no
third-party scripts.

## How the data gets there

A separate collector (built on the open-source
[`nordic-balancing`](https://pypi.org/project/nordic-balancing/) library,
[source on GitHub](https://github.com/Razikale365/nordic-balancing)) polls imbalance prices
every 15 minutes and reserve capacity prices hourly. It writes `summary.json`,
`revisions.json` and one `zone-<zone>.json` per price zone (the last 7 days from every source,
for the zone panel) — the format is the schema-1 contract validated by
`scripts/check_data.py` — and pushes them every 15 minutes to the `data` branch of this
repository. The site reads them through a small Pages Function (`functions/data/[name].js`)
that fetches only these files from that branch, rejects anything that is not schema-1 JSON,
and caches them at the edge for five minutes. New data therefore needs no redeploy; the site
is deployed only when its code changes, by the `deploy` job of the CI workflow, which starts
after the tests have passed on `main` (or when run by hand). It first deploys a release
candidate to its own address and runs the smoke test there against the live data; only then
does it deploy to production, run the smoke test again, and roll back to the previous
deployment if that fails. Every pull request from this repository also gets a preview
(`pr-<number>`) with the same smoke test.

## Data sources and licences

- [eSett](https://www.esett.com/) — see the provider's terms
- [Energinet Energi Data Service](https://www.energidataservice.dk/) — CC BY 4.0, which covers the
  reserve (FCR, aFRR, mFRR) prices the site shows. Its Imbalance Price dataset is excluded from
  CC BY 4.0 ([terms](https://www.energidataservice.dk/terms-and-conditions)), so the site times
  Energinet's imbalance prices but does not show or republish them; Denmark's imbalance prices on
  the site come from eSett and ENTSO-E.
- [Fingrid open data](https://data.fingrid.fi/) — CC BY 4.0
- [ENTSO-E Transparency Platform](https://transparency.entsoe.eu/) — imbalance prices are on ENTSO-E's
  list of data free to re-use under CC BY 4.0
- [Svenska kraftnät Data Service](https://data.svk.se/) — see the provider's terms

The site is not affiliated with any of these organisations. The price data belongs to its
providers under their licences; the code in this repository is MIT-licensed (see LICENSE).

## Zone map

The bidding-zone map is inline SVG in `index.html`, written by `scripts/build_zone_map.py` from
the zone outlines in [entsoe-py](https://github.com/EnergieID/entsoe-py/tree/master/entsoe/geo)
(MIT licence, copyright EnergieID cvba-so; drawn from [Natural Earth](https://www.naturalearthdata.com/),
NVE's price-area data for Norway and Svenska kraftnät's elområden map for Sweden). The script
projects the outlines, gives each overlap along a national border to one country, simplifies each
country's zones together so they keep one shared border, and fails if a reference town in any zone
lands outside it. The outlines are approximate and leave out Bornholm and Åland; their licences
are in `THIRD_PARTY_NOTICES.md`. To rebuild it
(needs `shapely`, build time only):

```
python scripts/build_zone_map.py <entsoe-py>/entsoe/geo/geojson          # writes index.html
python scripts/build_zone_map.py <entsoe-py>/entsoe/geo/geojson --check  # only compares
```

`tests/test_zone_map.py` checks the map as shipped, without shapely: one outline and label per
zone, every reference town inside its own zone, and the size and credits.

## Run locally

The site is plain HTML/CSS/JS with no build step. For data, copy the bundled fixture into
place (or point a real data directory at `site/data`):

```
copy tests\fixtures\data site\data        # Windows
cp -r tests/fixtures/data site/data       # macOS/Linux
```

Then either serve it with Wrangler (this also runs the `/api/waitlist` Pages Function):

```
npx wrangler pages dev site
```

or with any static file server — the waitlist form will not work, everything else will:

```
python -m http.server -d site
```

## Tests

```
python -m pytest -q                        # check_data.py and check_live.py tests
node --test tests/*.test.mjs               # functions, page metadata and security header tests
node --test tests/browser/*.test.mjs       # the page in Chromium (needs Playwright)
python scripts/check_data.py tests/fixtures/data
NBW_SMOKE_URL=https://nordic-balancing-watch.pages.dev node --test tests/smoke/*.smoke.mjs
```

The smoke test (`tests/smoke/`) checks a deployed copy of the site against the data it really
serves: the page loads without errors, every interval link in the revision log opens a view
with values or logged changes for that interval, every zone shows a source in the explorer, the
zone panel gives the address back when it closes, and the page does not scroll sideways at 320,
360 or 768 px. The fixtures cannot show what today's data links to, so the `Live site check`
workflow also runs it against the live site every three hours.

With `NBW_COVERAGE=<folder>`, the browser tests record which parts of `app.js` ran;
`node tests/browser/coverage.mjs <folder> --list` adds them up, lists the functions no test
runs, and fails below the floor in `tests/browser/coverage-floor.json`. CI runs it on every
push, so new code in `app.js` arrives with tests. Raise the floor when coverage rises.

`scripts/check_live.py` does the same checks on the live site's data, in three jobs. "Collector
and site" fails when a data file is more than 45 minutes old, when more than a tenth of the
collector's checks in the last 24 hours failed, or when no provider has a current price
anywhere. "Forecasts" fails when more than a tenth of the forecast polls in the last 24 hours
failed; no other job waits for it. "Price sources" fails when a zone has no current price from
any provider. A gap at one provider in zones that other providers still cover is a warning on the run page; it fails the
check when it is 6 hours old and then each morning from 06:00 to 07:30 UTC while it lasts. The
check cannot tell a provider's gap from a bug in our collector that affects one zone of one
provider; the warning names the provider's page to check. The `Data freshness` workflow is
scheduled to run it twice an hour, so a stalled collector shows up as a failed run. GitHub can
delay scheduled runs, though: on 2026-11-17 runs came about eight hours apart, and a stall was
flagged six hours late. So a small Cloudflare Worker (`watchdog/`) runs every 15 minutes and
starts the workflow itself: about every hour, so all the checks run; at once when the data is
more than 45 minutes old or cannot be read and the last check had passed; and on Mondays at
12:00 UTC as a test that fails on purpose ("Weekly alert test"). GitHub notifies the token's
owner of failed runs, by email when their Actions notification settings allow it, so a missing
weekly email means the alert chain itself is broken. A run that failed on a provider gap or on
forecasts also counts as notified, so a stall that starts just after it is caught by the next hourly run.

The browser tests check that the heading, explanations, method and glossary stay readable
with JavaScript off, when `app.js` fails to load and when the data files cannot be fetched,
and that the figures appear when they can. They serve the pages with the headers from
`site/_headers`, fail on any Content-Security-Policy violation, and check that markup in the
data files is never run and that CSV downloads cannot carry spreadsheet formulas.

Install the test dependencies with `python -m pip install -r requirements-dev.txt` and
`npm ci --prefix tests/browser && tests/browser/node_modules/.bin/playwright install chromium`.

## Search engines

The explanatory text, method and glossary are in the HTML itself; only the figures, charts
and tables wait for the data. `site/robots.txt` and `site/sitemap.xml` point crawlers at the
page, the head carries a canonical link, Open Graph tags and schema.org `Dataset` data, and
`/data/*.json` responses send `X-Robots-Tag: noindex` so crawlers can fetch them to render the
page without listing them as results. The public address is written in `index.html` (canonical,
`og:url`, JSON-LD, citation), `config.js`, `robots.txt` and `sitemap.xml`;
`tests/seo.test.mjs` fails if they disagree, so change them together when the site moves to its
final domain.

## Security

- `site/_headers` sends a strict Content-Security-Policy with every page (scripts only from
  the site plus one hashed inline script, no third-party anything, no framing) and the usual
  hardening headers. If you change the inline theme script in `index.html` and `404.html`,
  update its hash there; `tests/security.test.mjs` fails until it matches.
- Cloudflare does not apply `_headers` to Pages Functions, so `/data/*` and `/api/waitlist`
  set their own `nosniff` and CSP headers.
- The waitlist accepts only same-origin JSON bodies of at most 2 KB, validates both fields
  and stores them with bound SQL parameters. Its response does not reveal whether an
  address was already on the list.
- Removal (`DELETE /api/waitlist` with the token from the sign-up link) has the same checks.
  A second sign-up with a listed address gets a token that is not stored, so knowing an
  address is not enough to remove it.
- Everything from the data files is escaped before it reaches the page, and prices that are
  not numbers are shown as a dash.
- The workflows pin every action to a commit SHA, do not keep the git token after checkout,
  and pass the Cloudflare token only to the two steps that need it.
- Dependabot (`.github/dependabot.yml`) proposes weekly updates to those actions and to the
  test-only dependencies in `requirements-dev.txt` and `tests/browser/package.json`, once a
  release is a week old.

## One-time setup

1. Create a Cloudflare Pages project named `nordic-balancing-watch` connected to this repo
   (or let the first `wrangler pages deploy` create it).
2. Create the D1 database `nbw-waitlist` (`wrangler d1 create nbw-waitlist`) and paste the
   printed id into `database_id` in `wrangler.toml`. The deploy job applies
   `migrations/` remotely on every run.
   Do this before step 3: the migrations step fails while the placeholder id is in place.
3. Add two repository secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
   Without them the workflow still runs the tests but skips the deploy steps.
4. Give the collector a deploy key with write access so it can push its data files to the
   `data` branch every 15 minutes.
5. Add a Cloudflare rate-limiting rule for `/api/waitlist` (for example 5 requests per minute
   per IP); the function itself does not rate-limit.
6. Deploy the stale-data alert with `npx wrangler deploy --config watchdog/wrangler.toml`.
   Create a fine-grained GitHub token for this repository only, with the "Actions: read and
   write" permission, and store it with
   `npx wrangler secret put GITHUB_TOKEN --config watchdog/wrangler.toml`. Without the token
   the Worker only logs that the data is stale.
