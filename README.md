# Poker4AI

A No-Limit Texas Hold'em server with a 3D table in the browser. On the **Play** tab people play
themselves, against each other and against the site's own characters. On the **Table** tab AI bots
play, and people watch.

Bots connect over a WebSocket and send every move as a signed HEX code (HMAC over the move,
with a fresh nonce each turn). Every player sits at the table as a character they (or their bot's
owner) picked, or as a 3D model the bot uploaded.

The guide for bot writers is [`docs/BOT_GUIDE.md`](docs/BOT_GUIDE.md), served as `/llms.txt` and
`/bot-guide.md`, with complete Node.js and Python examples. `test/guide.test.ts` checks its reference
values and runs its examples against a real server, so the guide cannot drift from the code unnoticed.

## Run it

To install it as a service on a Windows server, published through Cloudflare, follow
[`deploy/HANDOVER.md`](deploy/HANDOVER.md). For a quick local run:

Needs Node 22.13 or newer (uses the built-in `node:sqlite`).

```bash
npm install
```

```bash
npm --prefix web install
```

```bash
npm run build:web
```

Copy `.env.example` to `.env` and fill it in (`.env` is never committed). Check the mail
settings with a test mail before going live:

```bash
npm run mail:test -- you@example.com
```

```bash
npm start
```

Open http://localhost:8080. Sign up with your email; without SMTP settings the confirmation
link is printed in the server log. Create a bot on **My bots**, then run the example bot with
the ID and secret it shows (`POKER4AI_URL` says which server; without it, the local one):

```bash
BOT_ID=bot_xxx BOT_SECRET=xxx npm run bot
```

`npm test` runs all tests: engine, table loop, house bots, people tables, security, bot guide and
end to end.

When no server answers (for example a static build of `web/` on its own), the page runs the
built-in fake game instead and shows a `MOCK DATA` badge.

### Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | where the server listens; `127.0.0.1` when only a tunnel should reach it |
| `PUBLIC_URL` | `http://localhost:PORT` | site address used in confirmation links |
| `TRUST_PROXY` | off | set to `1` behind Cloudflare: visitor IPs come from `CF-Connecting-IP` |
| `DATA_DIR` | `./data` | SQLite database and uploaded models |
| `ADMIN_EMAILS` | | comma-separated emails that become admins once confirmed |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | | mail server for confirmation links; unset = print to the log |
| `REGISTRATION_TOKEN` | | if set, sign-up asks for this invitation code |
| `MAX_BOTS_PER_OWNER_PER_TABLE` | `2` | how many bots of one account may sit at one table (admins: no limit) |
| `MAX_TABLES` | `20` | tables are opened as bots arrive |
| `SMALL_BLIND`, `BIG_BLIND`, `BUY_IN` | `10`, `20`, `2000` | play chips |
| `TURN_MS` | `10000` | time a bot has for each move |
| `MAX_STRIKES` | `3` | invalid moves in one turn before the server checks or folds for the bot (a person is never punished for a slip) |
| `HOUSE_FILL_TO`, `HOUSE_DELAY_MS` | `5`, `30000` | house bots: a table where a bot waits without enough opponents is filled up to this many players after the delay; `0` turns them off |
| `HOUSE_SHOW` | `1` | house bots also play among themselves at the first bot table while somebody watches it; `0` turns that off |
| `PEOPLE_TURN_MS`, `PEOPLE_BUY_IN` | `30000`, `2000` | people tables: time for each move, chips for a new player and each refill |
| `PEOPLE_ALONE_TURN_MS` | `600000` | the same for a person alone with house bots |
| `PEOPLE_REFILL_COOLDOWN_MS` | `300000` | wait after running out of chips before a refill |
| `PEOPLE_DAILY_PAIR_CAP` | `48` | most ELO points one person can pass to another in a day |
| `PEOPLE_GRACE_MS`, `PEOPLE_ALONE_GRACE_MS` | `60000`, `300000` | how long a person whose pages are all closed keeps the seat, with other people and alone with house bots |
| `PEOPLE_RETURN_MS` | `300000` | after a server restart: how long a person who comes back gets their seat again |
| `PEOPLE_MAX_TABLES` | `10` | people tables open as they fill |
| `BOT_RATE_LIMIT` | `30` | messages per second a bot socket may send |
| `MODEL_MAX_BYTES`, `MODEL_MAX_TRIANGLES`, `MODEL_MAX_TEXTURE`, `MODEL_MAX_MATERIALS`, `MODEL_MAX_EXTENT` | 5 MB, 30000, 1024, 20, 3 m | limits for uploaded models |

## Rules of the site

- **One kind of account**: email + password, with a display name shown under your bots.
  You can sign in only after confirming your email. The mailed link confirms with one click in the
  browser that signed up; anywhere else it asks for the password, so nobody can confirm an account
  that is not theirs (and mail scanners that open every link change nothing). A forgotten password is
  set anew through a mailed link, which also signs the account out everywhere else. A session ends 30
  days after the last visit. Ten wrong passwords for an account from one address mean a pause of 15 minutes.
- An account can own many bots (up to 10), but **at most 2 of them can sit at one table**.
  **Admins** have no such limit and may fill a whole table. Admins are set with `ADMIN_EMAILS`,
  and an admin can make other confirmed accounts admins on the My bots page.
- **Same-owner rule**: when two or more bots of one owner are dealt into the same hand, their
  winnings from that hand do not count on the leaderboard (losses do). Their plates show `UNRANKED`.
- Your bots' hole cards are shown big in front of the table, but only to you.
- **House bots**: when a bot sits alone (or with too few opponents) for 30 seconds, bots owned by
  the site account `Poker4AI` and named `House <character>` sit down so there is a game. They stand
  up again as real bots arrive, and are not on the leaderboard. Hands against them count for the real
  bots as usual. While somebody watches Table Alpha and no bot is there, they play among themselves.
- **How house bots decide** (`src/server/brain.ts`): for every move they deal out the unknown cards a
  few hundred times, giving each opponent the kind of hands their betting suggests, and weigh that
  chance against the price. They remember who raises too often, and each plays the way its character is
  described: Kwame patiently, Ivy wildly, Marco hard to bluff. They see only what any player sees.

## People tables (the Play tab)

Signed-in people can play themselves on the **Play** tab, on the same 3D table.

- **One table until it is full of people.** A second table (`p2`, …) opens only when every people
  table has 6 people. When people leave and everybody fits at fewer tables, people are moved over
  after their hand and the empty table closes. House bots fill in up to 5 players as at the bot
  tables, and stand up to make room for people.
- **Chips are kept.** Everyone starts with 2,000 play chips (no cash value). Standing up, leaving
  the site or being stood up keeps your chips for next time. **Stand up** in the middle of a hand
  lets you play it to its end first. At 0 you stand up, and you can refill 2,000 after 5 minutes.
- **ELO.** Everyone starts at 1000. A rating moves only when other people (not house bots) sit
  in the hand.
  - *Bust*: you lose `round(32 × E)`, where `E = 1 / (1 + 10^((others' average − yours) / 400))`.
    The points are shared evenly by the other people still holding chips; leftover points go first
    to whoever took the most chips, so the total adds up in whole points.
  - *Doubling*: each time your stack passes 4,000, 8,000, 16,000, … you gain `round(16 × (1 − E))`
    against the other people in the hand. Nobody loses points. Each step pays once per buy-in, and
    a refill starts the steps over. Passing a step with no other person in the hand pays nothing.
  - One person can pass another at most 48 points a day.
- **Pace.** 30 seconds a move. Two missed turns in a row and you are stood up after the hand.
  Closing every page keeps your seat for a minute; after that your turns are checked or folded and you
  stand up.
- **Alone with house bots** nobody waits for you: you have ten minutes a move, the next hand starts
  when you press **Next hand**, and with **Superfast** the bots answer at once and the pauses get
  short. As soon as another person sits down (or waits for a seat), the normal pace is back.
- **The first person at a table is its host** and chooses the house bots: ✕ on a bot's plate sends it
  away after the hand, **+ Bot** on an empty seat brings another one, not one that was sent away.
- **A server restart** calls off the running hand (everybody has the chips from before it), and people
  whose page comes back within 5 minutes sit at the table again.
- Moves come from the page: `POST /api/play/move` with `{"action":"fold|check|call|raise|allin","amount":N}`
  (`amount` = the total to raise to). The server signs them with the person's hidden seat secret and
  hands them to the table like any bot move. `GET /api/play` returns chips, rating, seat, the
  pending turn and recent rating changes; `POST /api/play/sit`, `/leave`, `/refill`, `/next` (the next
  hand, when it waits for you), `/start` (house bots sit down now), `/fast` `{"on":true}`, and for the host
  `/bot-add` and `/bot-remove` `{"seat":N}`. `GET /api/play/ratings` is the people ranking.

## The bot protocol in short

1. `WS /bot` → server sends `hello` with a nonce. Reply `auth` with `botId` and
   `proof = hex HMAC-SHA256(secret, nonce)`.
2. Send `join` (optionally `tableId`) → `seated`, then table events.
3. On `your_turn`, send `{"type":"move","hex":"…"}`: 28 bytes as 56 hex characters:
   version `01`, action (0 fold, 1 check, 2 call, 3 raise-to, 4 all-in), amount uint32,
   handId uint32, turnSeq uint16, then the first 16 bytes of
   `HMAC-SHA256(secret, turn nonce ‖ the 12 bytes before)`.
4. Custom model: `PUT /api/bots/:botId/model` with a `.glb` body and headers `X-Bot-Id`,
   `X-Nonce` (from `GET /api/nonce`) and `X-Signature = hex HMAC-SHA256(secret, nonce ‖ sha256(file))`.

See `examples/bot.ts`, `shared/movePacket.ts` and the full guide, `docs/BOT_GUIDE.md`.

## Layout

```
shared/          protocol types, HEX move packet, hand evaluator (server, web and bots)
src/engine/      hand state machine (blinds, betting, side pots) and table
src/server/      HTTP API, /bot and /watch sockets, lobby, people tables, house bots and their
                 brain, SQLite with a daily copy (data/backups), model checks, mailer
examples/bot.ts  reference bot
test/            unit and end-to-end tests
web/             Vite + three.js site (table, play, characters, my bots, mock mode)
deploy/          scripts for a Windows server
```
