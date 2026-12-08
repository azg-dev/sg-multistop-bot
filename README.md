# sg-router-bot

Multi-stop, salesman-style route planner for Singapore, as a Telegram bot on
Telegram Serverless (tgcloud). Most SG transport apps route point to point;
this bot takes a whole list of stops, orders them (the traveling-salesman
part), and routes every leg by MRT/bus with OneMap (SLA) data.

Sibling project: [sg-gov-mcp](https://github.com/azjhf-dev/sg-gov-mcp) — same
data sources and the same rate-limit house rules (pace well under documented
limits, honor 429 `Retry-After`, one paced retry, never probe limits).

## Use

Send stops one per line:

```
Harbourfront
Farrer Park MRT
218703
1.3521,103.8198
```

The bot geocodes each line (building, road, bus stop number or postal code),
orders the stops, and answers with the ordered route: every leg's walk / MRT /
bus steps, per-leg time and fare, and the total.

- Several lines in one message: plan right away.
- One line or a location pin: add a stop, then `/go`.
- `/mode transit|bus|rail|drive|walk|cycle` — transit is MRT + bus.
- `/roundtrip` — end back at the first stop (classic salesman loop).
- `/optimize` — order by real travel time instead of straight-line distance
  (one routing call per pair, paced; up to 8 stops).
- `/list`, `/clear`, `/go`, `/help`.

First run needs OneMap credentials: `/maplogin email password` (the bot then
mints ~3-day tokens itself) or `/maptoken TOKEN`. `/forgetmap` wipes them.
Free OneMap account: https://www.onemap.gov.sg/apidocs/register

## How it works

- Telegram Serverless (`@tgcloud/cli` 0.2.x): plain-JS modules in a V8
  isolate, no npm packages, no filesystem; SQLite via the sdk, outbound HTTP
  via sdk `fetch`. https://core.telegram.org/bots/serverless
- OneMap search API geocodes stops; OneMap routing API (`routeType=pt`,
  `mode=TRANSIT|BUS|RAIL`, plus drive/walk/cycle) returns real itineraries
  with legs, durations and fares. https://www.onemap.gov.sg/apidocs/routing
- Ordering: nearest neighbor + 2-opt on straight-line distance (default), or
  NN + relocate on a directed travel-time matrix (`/optimize`; relocate
  because 2-opt reversal is invalid on asymmetric costs). Written in-house:
  no JS TSP library clears the project's reuse bars (the 130-star
  Google-Maps-TSP-Solver is coupled to the Google Maps API).
- PT routing is schedule-dependent: the bot sends the current Singapore
  date/time (fixed UTC+8 arithmetic, no tz database in the isolate).

## Layout

```
tgcloud/
  schema.js            chats (settings), stops, kv (OneMap creds)
  handlers/message.js  commands + planning glue
  lib/geo.js           haversine, NN, 2-opt, relocate (pure)
  lib/sgtime.js        UTC -> SGT parts (pure)
  lib/onemap.js        OneMap client, fetch injected (testable)
  lib/planner.js       geocode -> order -> legs -> format (testable)
test/                  node:test, offline, no network
```

## Develop and deploy

```bash
npm install
npm test                 # 24 offline tests

tgcloud login            # links the project to the bot (token from @BotFather)
npx tgcloud push         # deploy modules
npx tgcloud migrate      # create the tables
```

## Known limits (prototype)

- No published tgcloud quotas or per-invocation time limits; `/optimize` is
  capped at 8 stops (56 paced routing calls, about a minute) so one run stays
  well inside any sane limit. Geographic ordering allows 25 stops.
- OneMap regular-API quota is 300 calls/minute per the signup email; the
  client paces at 300 ms (~200/min ceiling, realistically far less) and
  retries a 429 once, honoring `Retry-After`.
- OneMap tokens lapse (~3 days); with `/maplogin` the bot re-mints them
  itself. The OneMap password sits in the bot's SQLite DB — that's the
  prototype tradeoff; `/forgetmap` wipes it.
- No map UI yet. Next step: a Mini App front-end (hosted by tgcloud since
  Oct 2026) drawing the legs' encoded polylines.
- OneMap also launched an official hosted MCP server (beta) with a routing
  tool: https://www.onemap.gov.sg/apidocs/mcp — the bot talks to the REST API
  directly, but sg-gov-mcp could bridge to it.

## Deployment (Render)

The live bot ([@sgmultistopbot](https://t.me/sgmultistopbot)) runs as a free
Render web service. `server.js` is a zero-framework `node:http` app:

- `POST /telegram/<WEBHOOK_SECRET>` — Telegram webhook. Acks 200 immediately
  and processes asynchronously, so Telegram never waits on OneMap. Dedupes
  `update_id` for 10 minutes because Telegram retries a webhook that timed
  out during a cold start and the original still processes after spin-up.
- `GET /health` — liveness; also the target for an external warm-ping.
- `GET /smoke/<WEBHOOK_SECRET>` — live OneMap check (login + fixed 2-stop
  plan), for deploy verification only.

Environment variables: `TELEGRAM_BOT_TOKEN`, `WEBHOOK_SECRET`,
`ONEMAP_EMAIL`, `ONEMAP_PASSWORD` (agent account, used as the global token
seed), optional `REDIS_URL` (Render Key Value, free tier: stop lists survive
web-service spin-downs; free KV itself loses data on maintenance restarts).

Free-tier shape: the service spins down after 15 idle minutes and the first
message after that takes ~60-90s while Render spins it back up (Telegram
retries, so nothing is lost). An hourly warm-ping to `/health` (GitHub
Actions cron or an external monitor) cuts cold starts to the minutes between
pings; keep it hourly at most — 750 free instance-hours/month are shared
across the whole workspace, and hourly works out to ~186h for this bot.

## Telegram Serverless (tgcloud) port

`tgcloud/` is the same bot for Telegram Serverless: same `lib/` code, with
`handlers/message.js` + `schema.js` replacing `server.js`/`bot.js`/`store.js`
and the tgcloud db as the store. Deploy that variant with
`npx tgcloud push` once Serverless access is enabled for the bot in BotFather.
