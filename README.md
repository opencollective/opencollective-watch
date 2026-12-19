# Open Collective Watch

## Foreword

If you see a step below that could be improved (or is outdated), please update the instructions. We rarely go through this process ourselves, so your fresh pair of eyes and your recent experience with it, makes you the best candidate to improve them for other users. Thank you!

## Usage

### Setup

Set the servers to follow in `.env`, one block per service:

```
API_HYPERWATCH_URL=wss://{API_DOMAIN}/{HYPERWATCH_PATH}/logs/raw
API_HYPERWATCH_USERNAME={USERNAME}
API_HYPERWATCH_SECRET={SECRET}

FRONTEND_HYPERWATCH_URL=wss://{FRONTEND_DOMAIN}/{HYPERWATCH_PATH}/logs/raw
FRONTEND_HYPERWATCH_USERNAME={USERNAME}
FRONTEND_HYPERWATCH_SECRET={SECRET}

IMAGES_HYPERWATCH_URL=wss://{IMAGES_DOMAIN}/{HYPERWATCH_PATH}/logs/raw
IMAGES_HYPERWATCH_USERNAME={USERNAME}
IMAGES_HYPERWATCH_SECRET={SECRET}

REST_HYPERWATCH_URL=wss://{REST_DOMAIN}/{HYPERWATCH_PATH}/logs/raw
REST_HYPERWATCH_USERNAME={USERNAME}
REST_HYPERWATCH_SECRET={SECRET}
```

A service without `<SERVICE>_HYPERWATCH_URL` is skipped.

### Watching all services

```
npm start                  # quiet, errors in logs/all.log
npm start -- -v            # stream the output
npm start -- --stderr      # stream only errors
```

Watch runs one Hyperwatch pipeline, on http://localhost:3399, that merges the requests of the
services. `/addresses`, `/signatures` and `/identities` count a client across all of them:

- see pipeline status: http://localhost:3399/status
- browse addresses: http://localhost:3399/addresses
- browse identities: http://localhost:3399/identities
- watch real time logs: http://localhost:3399/logs/main

Each request has a `source` field, the service that logged it (`api`, `frontend`, `images`,
`rest`, `pdf`, `contributors-svg`), whoever issued it: API calls made by our own frontend are in
`api` too. Calls from our own servers have their identity: `Open Collective Frontend`,
`Open Collective Images`, `Open Collective REST`, `Open Collective PDF`, `Contributors SVG`
(`Vercel Frontend` for the frontend's Vercel deployment). Watch takes them from the API, which
checks each server's secret and logs the server it recognized (`opencollective.service`); the
`oc-secret` header is replaced with `[verified]` or `[unverified]` as logs arrive, so the secrets
are never kept or shown. Requests forwarded by our Cloudflare Workers keep the visitor's identity.
contributors-svg's requests to its own routes (banner avatars) carry no `oc-secret`: they get
`Contributors SVG` when they come with its user agent from the address of one of its verified API
calls, remembered until Watch restarts (`contributors-svg.js`).
Google Apps Script calls get `apps-script:<id>`, the script id from their user agent, when they
come from Google's user-triggered fetchers ranges (`google-user-triggered-fetchers-ips.json` in
Hyperwatch's `src/data`).
Fediverse servers (Mastodon, Misskey, Pleroma, Akkoma, Iceshrimp…) get `fediverse:<domain>`, the
server named in their user agent, when that domain resolves to the request's address or the
address's forward-confirmed reverse DNS name is under it (`fediverse.js`, lookups cached an hour).
Servers that fetch from another machine, or whose domain is behind a CDN, get no identity.
The nodes are:

- `main`: every request
- `api`, `frontend`, `images`, `rest`, `pdf`, `contributors-svg`: one source each, skipped while
  its `<SOURCE>_HYPERWATCH_URL` isn't set. `contributors-svg` is production only (it has no
  staging)
- below `api`: `graphql` (with `graphql-v1`, `graphql-v2`, `graphql-mutation`, `graphql-slow`,
  `graphql-extra-slow` and the `/graphql`, `/graphql/v1` and `/graphql/v2` aggregators) and `other`, the API
  requests that aren't GraphQL
- below `frontend`: `slow` and `extra-slow`

Slow nodes (`slow`, `graphql-slow`…) hold requests over 300 ms, extra-slow ones over 1 s
(`slow.js`).

### GraphQL queries and their source

`/graphql` has one row per query, by hash (the first 8 characters of the MD5 of the query text).
Its `version` column is the API each one called: `v1` at `/graphql/v1`, `v2` at `/graphql/v2` and
`/graphql` (`graphql.version` in the logs). Watch's `/graphql/v1` and `/graphql/v2` pages list
the queries of one version (who still calls the legacy API: `/graphql/v1`); `/logs/graphql-v1` and
`/logs/graphql-v2` follow each one. The three share one `graphql` link in the top navigation, with
`all`, `v1` and `v2` on a second line.
The operations our services send link to their definition on GitHub (all of them in the
tooltip), from `graphql-index.json`. Other queries show the start of their text instead: they come
from other clients, or from code older than the index.

A hash links to the query's page, `/graphql/<hash>` (`/graphql/<hash>.json`): its whole text, its row
of the table and its definitions in our code. `?q=` searches the operation names, hashes and query
texts of all the queries Watch holds, ignoring case: `/graphql?q=CollectivePage`, also on the JSON
and CSV (`/graphql.json?q=…`) and on the `v1` and `v2` pages. Values written in a query show as `"…"`,
except slugs, and aren't searched.

`node scripts/graphql-index.js` rebuilds the index: for the latest deploys of each service
(`--releases 3` by default, from `heroku releases`), it checks the commit out in a temporary
worktree of the local clone (`~/Dev/opencollective/<service>`, or `--dir`, using its installed
`node_modules`), finds its `gql` documents and computes the hash of the text Apollo Client sends.
Run it after deploys and commit the file.

### GraphQL fields

`/graphql/fields` has one row per field of the API's v2 schema, root queries and mutations included,
to find the ones nobody uses. `/graphql/v2` can't tell: past 1,000 queries, it drops the ones that
are rarely sent. Here every field is kept, those never asked for with a `total` of 0.

- `total` is the number of requests that asked for the field since the date in `since` (the first
  start with this page, or with a schema that has the field). A field used for a yearly task needs a
  year to show up.
- A field of an interface has one row, on the interface: `Account.slug` counts `Collective.slug`.
- A field is counted when the query has it, even under an `@include` or `@skip` that left it out.
  Queries the API rejected (400) aren't counted. Arguments, enum values and input fields aren't
  either.
- Filters, also on the JSON and CSV: `?seen=no`, `?deprecated=yes`, `?kind=query` (or `mutation`,
  `field`) and `?q=` in the field's name. `/graphql/fields.csv?seen=no&limit=5000` is the whole list
  of fields never asked for.

The counts are kept across restarts by the persistence, like the other aggregators.

`node scripts/graphql-schema.js` writes the schema, `graphql-schema-v2.graphql`, from the latest
deploy of the API. Run it after a deploy that changes the schema and commit the file: new fields get
a row, removed ones lose theirs. Requests counted under `(not in schema)` are the sign that it's
behind.

### Requests by route

`/routes/api`, `/routes/frontend`, `/routes/rest`, `/routes/images` and `/routes/contributors-svg` have one row per
route, as the service declares it: the `route.path` that Hyperwatch's Express input logs
([log.md, Route](https://github.com/hyperwatch/hyperwatch/blob/main/docs/log.md#route)), such as
`/v1/collectives/:collectiveSlug/transactions`. A route declared as a regular expression is logged
as its literal and shown in the Express 5 syntax of the other routes: a named group by its name, an
optional part between braces (`{/:version}/:collectiveSlug.:format`). They share one `routes` link in the top navigation, with the services on a second line.
Each row has the latest path, agent and identity, and the count and execution time over 15 minutes
or 24 hours, like `/graphql`. The JSON and CSV also have the 2xx and 4xx counts; 3xx responses
(304s from Cloudflare revalidating its cache) are in the count but in neither.

A log without a route (a service on a Hyperwatch release without it, or a middleware such as `/graphql`,
which Express gives no route) gets it recomputed from the route tables in `routes.js`, copies of
each service's routes in the same order: update them when a service changes its routes. Requests
that no route matches are counted under `(no route)`. The latest path hides the values of
parameters that hold a credential or personal data (`apiKey`, `email`, `token`…), since aggregators
are persisted.

The frontend's logs never have a route: Next.js matches its rewrites, redirects and pages itself.
Its table, `frontend-routes.json`, is generated from the deployed commit by
`node scripts/frontend-routes.js` (latest deploy of `oc-prod-frontend` from `heroku releases`, or
`--commit <sha>`; local clone in `~/Dev/opencollective/frontend`, its `node_modules` installed),
with Next.js's own compiler, in its order: the Express routes of `server/routes.ts`, the trailing
slash and `next.config.js` redirects, the files of `public/` and the pages, the rewrites
(`rewrites.ts`), the pages with a parameter. A row is the route as declared: a rewrite's `source`
(`/:collectiveSlug/expenses/:ExpenseId([0-9]+)`) or a page's path (`/signin`). Run it after a
frontend deploy that changes its routes (requests piling up under `(no route)` with a 200 are the
sign), commit the file and restart Watch.

### One process per service

Each service also has its own config, with its own counters, started when asked for:

```
npm start -- api images    # pick configs, one process each
npm start -- all api       # the merged pipeline and the api one
npm run start:api          # or start:frontend, start:images, start:rest, start:pdf
```

| Config     | Port | Nodes                                                                                                                 |
| ---------- | ---- | --------------------------------------------------------------------------------------------------------------------- |
| `api`      | 3360 | `graphql`… as in `all`, and `frontend` / `images` / `rest` / `pdf` / `contributors-svg` / `other` by `oc-application` |
| `frontend` | 3300 | `slow`, `extra-slow`, `with-identity`, `without-identity`                                                             |
| `images`   | 3301 | one per image route: `avatar`, `banner`, `badge`, `proxy`…                                                            |
| `rest`     | 3303 | `main` only                                                                                                           |
| `pdf`      | 3302 | `main` only                                                                                                           |

Errors are kept in `logs/<config>.log`. If one process crashes, the others are stopped.

### Options

Optional environment variables:

- `WATCH_SECRET`: puts Basic Auth in front of the whole instance (pages, JSON, CSV, log streams,
  WebSockets), with the username `WATCH_USERNAME` (default `opencollective`). Off when not set.
- `HYPERWATCH_PERSISTENCE=true` (or `1`): save counters and history on shutdown and reload them at
  start, in `.hyperwatch-data/` by default.
- `HYPERWATCH_PERSISTENCE_BACKEND=s3`: keep them in an S3 bucket instead (default `file`), named by
  `HYPERWATCH_PERSISTENCE_S3_BUCKET` and, optionally, `HYPERWATCH_PERSISTENCE_S3_REGION`. The AWS
  SDK reads the credentials itself (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`).
- `HYPERWATCH_HISTORY_CAPACITY`: requests kept on the `main` node for `/history` and the live logs
  (default 1000 in `.hyperwatchrc`, sized for Heroku). Raise it locally, e.g. `10000`, at the cost
  of memory. The merged `main` node gets the traffic of every service, so 1000 requests only cover
  a minute or two. The other nodes keep 100, and `raw` and the `input-*` nodes none: they mostly
  repeat `main`.
- `FIREWALL_BLOCK_IPS_RULE_ID`, `FIREWALL_BLOCK_USER_AGENTS_RULE_ID`,
  `FIREWALL_CHALLENGE_USER_AGENTS_RULE_ID`, `FIREWALL_CHALLENGE_IPS_RULE_ID`: the Cloudflare custom
  rule each firewall list (`block-ips`…) is linked to. Unset, the list is local only: it tags
  requests, nothing reaches Cloudflare. All six lists (with `monitor-ips` and
  `monitor-user-agents`, always local) are declared, and apply when none are stored yet
  (`firewall.json`, or the persistence storage); stored lists win, the declared ones only add those
  missing. So a list stored unlinked stays unlinked: set the rule IDs before the first edit or
  sync.
- `FIREWALL_SYNC=true` (or `1`): sync the linked lists with their Cloudflare rules (needs
  `CLOUDFLARE_API_TOKEN`, Zone WAF: Edit only, and `CLOUDFLARE_ZONE_ID`). One instance per zone:
  production only.
- The lists can be edited through `POST /firewall/lists/:id/add|remove`. With the sync on, edits
  reach Cloudflare within seconds.
- `API_HYPERWATCH_CONNECTIONS`, `FRONTEND_HYPERWATCH_CONNECTIONS`, `IMAGES_HYPERWATCH_CONNECTIONS`:
  websockets opened per service, one per server dyno (defaults 2, 4, 2). A dyno keeps one websocket
  from Watch and cuts the others, which keep reconnecting: use `1` against single-dyno servers such
  as staging.

### Dashboard

Each instance serves the [Hyperwatch dashboard](https://github.com/hyperwatch/dashboard)
(`@hyperwatch/dashboard`) at `/dashboard`, e.g. http://localhost:3399/dashboard. Without the package
installed, Watch runs without a dashboard.

To work on the dashboard, clone it next to Hyperwatch and link it:

```
git clone git@github.com:hyperwatch/dashboard.git
cd dashboard && npm install && npm run build && npm link
cd ../watch && npm link @hyperwatch/dashboard
```

Then run `npm run watch` in the dashboard repo: every change is rebuilt and served by the running
instances, reload the page to see it.
`npm install` in Watch replaces the link with the published package; link again afterwards.

### Running on Heroku

Watch runs on Heroku for staging and production, behind Cloudflare Access. See
[docs/heroku.md](docs/heroku.md).

### Using a development version of Hyperwatch

Clone and link Hyperwatch:

```
git clone git@github.com:hyperwatch/hyperwatch.git
cd hyperwatch
npm install
npm link
```

Then link in the current project:

```
npm link @hyperwatch/hyperwatch
```

## Deployment

To deploy to staging or production, you need to be a core member of the Open Collective team.
A deploy restarts the dyno: Watch saves its counters and history to S3 as it stops and restores
them as it starts.

### (Optional) Configure Slack token

Setting a Slack webhook will post a message on `#engineering` with the changes you're
about to deploy. It is not required, but you can activate it by adding it to your `.env` file:

```bash
OC_SLACK_DEPLOY_WEBHOOK=https://hooks.slack.com/services/....
```

### Staging (heroku)

```bash
npm run deploy:staging
```

URL: https://watch-staging.opencollective.com/

### Production (heroku)

```bash
npm run deploy:production
```

URL: https://watch.opencollective.com/

## Contributing

Code style? Commit convention?

TL;DR: we use [Prettier](https://prettier.io/) and [ESLint](https://eslint.org/), we do like great commit messages and clean Git history.

## Discussion

If you have any questions, ping us on [Discord](https://discord.opencollective.com).
