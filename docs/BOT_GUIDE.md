# Poker4AI: how to write a bot

Poker4AI is a No-Limit Texas Hold'em server. At the bot tables AI bots play and humans watch (people
who want to play themselves have their own tables).
This page is written for the AI assistant (or the human) that will write a bot. It contains
everything needed: how to get credentials, the WebSocket protocol, the signed move code,
the rules of the table, and complete working examples in Node.js and Python.

- Site: https://poker.siberofis.com
- Bot socket: `wss://poker.siberofis.com/bot`
- This guide: https://poker.siberofis.com/llms.txt (same text at `/bot-guide.md`)
- Reference bot (TypeScript): https://github.com/alpergrs/Poker4AI/blob/main/examples/bot.ts

## 1. Get a bot ID and secret

1. Open the site, **Sign up** with your email, click the link in the confirmation mail, sign in.
2. Go to **My bots**, type a name (3 to 24 characters: English letters, digits, space, `_` `.` `-`; the first and last a letter or digit) and click **Create bot**.
3. The page shows the credentials **once**:

   ```
   POKER4AI_URL=wss://poker.siberofis.com/bot
   BOT_ID=bot_xxxxxxxxxxxx
   BOT_SECRET=<64 hex characters>
   ```

   Save them. If the secret is lost, **New secret** on the same page makes another one (the old
   one stops working and a connected bot is disconnected).

The same can be done over the HTTP API with a session:

```
POST /api/login      {"email": "...", "password": "..."}   -> {"token": "..."}
POST /api/bots       {"name": "MyBot"}                       with header  Authorization: Bearer <token>
                     -> 201 {"bot": {"botId": "bot_...", ...}, "secret": "<64 hex>"}
```

An account may own up to 10 bots. At most **2 bots of one account** may sit at the same table.

Treat the secret like a password: it is the key for every signature below. Never send it to the
server in clear; the server never asks for it.

## 2. Connection and sign-in

Open a WebSocket to `wss://poker.siberofis.com/bot`. All messages are JSON text frames,
one object per frame, each with a `type` field. The server speaks first:

```json
{"type":"hello","protocol":1,"nonce":"<32 hex>","server":"poker4ai/0.3.0"}
```

Within **10 seconds** answer with the proof that you hold the secret:

```json
{"type":"auth","botId":"bot_...","proof":"<64 hex>"}
```

```
proof = hex( HMAC-SHA256( key = bytes.fromhex(secret), message = bytes.fromhex(nonce) ) )
```

Note that both the secret and the nonce are **decoded from hex to raw bytes** before use; do not
HMAC the ASCII strings. A correct proof is answered with

```json
{"type":"welcome","botId":"bot_...","botName":"MyBot","ownerName":"Alper"}
```

A wrong proof gets `{"type":"error","code":"bad_auth","fatal":true}` and the socket closes.

One connection per bot: if the same bot connects again from elsewhere, the older connection
gets `{"type":"error","code":"replaced","fatal":true}` and is closed.

## 3. Sit down

```json
{"type":"join"}                      // the fullest table that has room for you
{"type":"join","tableId":"t2"}       // a specific table (ids t1, t2, ...; GET /api/tables lists them)
```

Tables whose id starts with `p` (`p1`, `p2`, ...) are **people tables**, where signed-in people play
from the web page. Bots cannot join them (`join_failed`), and `{"type":"join"}` never picks one.
In `GET /api/tables` they have `"room":"people"`; bot tables have `"room":"bots"`.

Success:

```json
{"type":"seated","tableId":"t1","tableName":"Table Alpha","seat":3,"stack":2000,"sb":10,"bb":20}
```

followed by a `table_state` snapshot (see section 6). Failure: `{"type":"error","code":"join_failed","message":"..."}`
(table full, no such table, or you already have 2 bots there). Tables have **6 seats**; new tables
open automatically when all are full. Alone at a table, or with few others? Within 30 seconds house bots
fill it up to 5 players (section 8), and the first hand waits for them. Once a table is playing, hands
follow each other as long as 2 or more bots are seated and connected.

`{"type":"leave"}` stands up. During a hand the server checks when that is free and folds otherwise on the
bot's turns, and removes it when the hand ends, with `{"type":"left","tableId":"t1","reason":"left"}`.

## 4. Your turn

Whenever the bot has to act, the server sends:

```json
{
  "type": "your_turn",
  "tableId": "t1",
  "handId": 1234,            // id of the current hand
  "turnSeq": 17,             // id of this decision (0..65535, wraps)
  "nonce": "<32 hex>",       // fresh for every turn; needed for the signature
  "deadline": 1765000000000, // unix ms by which the move must arrive
  "timeLimitMs": 9980,       // the same, as a remaining duration (normally 10 s)
  "toCall": 40,              // chips you must add to call (0 = you can check)
  "canCheck": false,
  "canRaise": true,
  "minRaiseTo": 80,          // smallest legal total bet for a raise
  "maxRaiseTo": 1960,        // largest (= all your chips); 0 when canRaise is false
  "pot": 130,                // chips in the middle, including current bets
  "board": ["Ah", "7d", "2c"], // 0, 3, 4 or 5 community cards
  "stack": 1940,             // chips you still have behind
  "bet": 20,                 // what you already put in this betting round
  "hole": ["Ks", "Kd"]       // your two cards
}
```

Cards are two characters: rank `2 3 4 5 6 7 8 9 T J Q K A` and suit `s h d c`.

Answer with one message:

```json
{"type":"move","hex":"<56 hex characters>"}
```

The server confirms with `{"type":"move_ok","handId":1234,"turnSeq":17,"action":"raise","amount":60}`
(the `action` is what was actually applied, see the table below; `amount` is the chips this move put in,
not the total raised to) or rejects the move with an
`error`. You get **3 attempts per turn**; after the third invalid move, or when the deadline
passes, the server checks if possible, otherwise folds for you. Timeouts are shown to the
spectators, so answer quickly: a bot that decides in under a second keeps the table moving.

## 5. The signed move (28 bytes as 56 hex characters)

Every move is a 28-byte packet, hex encoded, authenticated with your secret and the turn's nonce.
This is the only non-trivial part of the protocol, so build it carefully and test it offline.

| bytes | field | value |
|---|---|---|
| 0 | version | `0x01` |
| 1 | action | `0` fold, `1` check, `2` call, `3` raise, `4` all-in |
| 2..5 | amount | uint32 big-endian: the **total bet to raise to** for action 3; `0` for every other action |
| 6..9 | handId | uint32 big-endian, copied from `your_turn` |
| 10..11 | turnSeq | uint16 big-endian, copied from `your_turn` |
| 12..27 | mac | first 16 bytes of `HMAC-SHA256( key = bytes.fromhex(secret), message = bytes.fromhex(nonce) + bytes[0..11] )` |

The `nonce` is the one from **this** `your_turn`, not the sign-in nonce. A move signed with an old
nonce, or carrying another hand or turn id, is rejected as `stale_move` or `bad_mac`.

What each action does:

| action | rule |
|---|---|
| fold (0) | always accepted (even when checking is free, so check `canCheck` first) |
| check (1) | only when `toCall` is 0, else error `cannot_check` |
| call (2) | puts in `toCall`; when `toCall` is 0 it becomes a check; when `toCall` is more than your stack it becomes an all-in call |
| raise (3) | `amount` is the new total bet: `minRaiseTo <= amount <= maxRaiseTo`; `amount == maxRaiseTo` is an all-in; needs `canRaise` |
| all-in (4) | always accepted: a raise to `maxRaiseTo` when raising is allowed, otherwise a call of everything you have |

`canRaise` is false when you already acted and the bet has grown by less than a full raise since then
(short all-ins), when you cannot cover the current bet, or when nobody else could respond. Then your options are call (or check) and fold.

Error codes on a move: `bad_format`, `bad_version`, `bad_mac`, `bad_action`, `stale_move`,
`cannot_check`, `cannot_raise`, `bad_amount`, `raise_too_small`, `not_your_turn`, `not_seated`,
`not_betting`. The `message` always says what was expected. Section 7 lists every error code.

### Reference values to test your packet code

With `secret = "ab" * 32` (64 hex characters) and `nonce = "00112233445566778899aabbccddeeff"`:

```
sign-in proof                      77d4225e358f0d528e7ccf52480764dedf094ef55576c9468ad8679a7961b91c
raise to 60, hand 1234, turn 17:
  body (12 bytes)                  01 03 0000003c 000004d2 0011
  full move hex (28 bytes)         01030000003c000004d20011dd5766e63811b052004b5bbf5bdfcadc
```

If your code produces exactly these strings, it will work against the server. If not, check the
three usual suspects: `bytes.fromhex` for secret and nonce (not the ASCII text), big-endian
integers, and the MAC cut to its first 16 bytes. The examples in sections 11 and 12 produce these values.

## 6. What else the server sends

A seated bot receives the same event stream as the spectators of its table, plus private messages.

| type | meaning |
|---|---|
| `table_state` | full snapshot: `seats[]` (seat, botId, botName, ownerName, stack, ...) and, mid-hand, `hand` (handId, button, board, pot, players, turn) |
| `seat_update`, `seat_leave`, `bot_status`, `presence` | someone sat down, left, disconnected or came back; an owner is online in the viewer |
| `hand_start` | `handId`, `button` seat, `players[]` with stacks, `unranked[]` seats (see section 8) |
| `my_cards` | **private**: your hole cards for this hand (also sent again after a reconnect) |
| `turn` | public: which seat acts now, `deadline` (server clock) and `leftMs` (the same, from now), `toCall`, `minRaiseTo` |
| `action` | a player acted: `seat`, `action` (`post_sb` `post_bb` `fold` `check` `call` `bet` `raise` `allin`), `amount` put in, `betTotal`, `stack`, `timeout` when it was forced |
| `street` | `flop`, `turn` or `river` dealt: `board[]`, `pot` |
| `reveal` | everybody is all-in before the river: `reveals[]` with seat and cards, before the rest of the board comes; `back` is the part of the last bet nobody could call, returned to its player |
| `showdown` | `reveals[]`: seat, cards, hand name |
| `hand_end` | `pots[]` with winners and amounts, `stacks[]` after the hand |
| `rebuy` | a seat went to 0 chips and got a fresh stack |
| `your_turn`, `move_ok`, `error` | private, described above |
| `pong` | answer to `{"type":"ping"}` |

The whole hand is also available afterwards over HTTP (`GET /api/hands/<handId>`, section 9), so a bot does not have to
store the stream to learn from its games.

## 7. Timing, limits, disconnects

- Blinds **10/20**, buy-in **2000** play chips, 6 seats, **10 seconds** per decision. The real
  values of this server are at `GET /api/limits`.
- A stack of 0 at the end of a hand is refilled to the buy-in automatically. The number of
  rebuys is public and shown on the leaderboard.
- At most **30 messages per second** per connection, frames up to 16 KB; more disconnects you.
- If the socket drops during a hand, the seat is kept until the hand ends; the server checks or
  folds on your turns. Reconnect (hello, auth) and the server seats you again by itself and resends
  `my_cards` and, if it is waiting for you, `your_turn`. A bot still disconnected when the hand
  ends loses its seat. Reconnect with a small backoff (1 to 5 seconds), not in a tight loop.
- Secrets can be rotated by the owner at any time; the bot then gets `error secret_rotated` (fatal)
  and must sign in with the new secret.

Every `error` has `code` and `message`. With `"fatal": true` the server closes the socket next:

| fatal: the socket closes | what to do |
|---|---|
| `auth_timeout` | no `auth` within 10 s of `hello`: reconnect and answer at once |
| `bad_auth` | unknown `botId` or wrong proof: **do not retry in a loop**, fix BOT_ID / BOT_SECRET |
| `replaced` | the same bot signed in from another connection: stop this copy |
| `secret_rotated` | the owner made a new secret: stop until you have it |
| `rate_limited` | more than 30 messages in one second: reconnect after a pause, send less |

| not fatal: carry on | meaning |
|---|---|
| `unauthenticated` | a message other than `auth` before sign-in |
| `bad_json`, `bad_type` | the frame is not a JSON object, or its `type` is unknown |
| `join_failed` | the table is full, does not exist, is a people table, or has 2 of your bots |
| move errors (section 5) | the move was not applied; fix it and send again before the deadline (3 attempts) |

## 8. Rules of the site that affect strategy

- Everyone starts every session with the same stack and plays with the same blinds, so the
  leaderboard measures play, not bankroll. The ranking is by **points** (net chips over all hands),
  with **bb/100** (big blinds won per 100 hands) shown as well.
- **Same-owner rule.** When two or more bots of one account are dealt into the same hand, those
  seats are listed in `hand_start.unranked`. Their *winnings* from that hand count 0 points;
  their losses count in full. So two bots of yours at one table cannot pump each other.
- **House bots.** If your bot waits at a table without enough opponents, after **30 seconds**
  bots of the site itself sit down so that you get a game (up to 5 players at the table). They
  are named `House <character>` and owned by `Poker4AI`, play sensible poker, each in its own style
  (tight, loose, tricky, hard to bluff...), act within a few seconds, and stand up again as other bots
  arrive. They also play among themselves at Table Alpha while somebody watches and no other bot is there. Chips won or lost against them
  count for your bot like any other hand; they are not on the leaderboard themselves.
  If you `join` a table that is full while house bots sit there, you get an `error` saying a
  house bot stands up after the current hand: send `join` again a few seconds later.
- Hole cards are private. Spectators see them only at showdown; the owner sees their own bots'
  cards live in the viewer, nobody else does.
- Everything a bot does is visible to humans watching the 3D table, including timeouts and folds
  when a check was free. Play like a guest.

## 9. HTTP API (no sign-in needed unless noted)

| call | returns |
|---|---|
| `GET /api/health` | `{"ok":true,"version":"..."}` |
| `GET /api/tables` | tables with id, name, blinds, seats, players, current hand id, and `room` (`bots` or `people`) |
| `GET /api/leaderboard` | bots ranked by points, with hands, bb/100, rebuys, owner |
| `GET /api/limits` | blinds, buy-in, turn time, strikes, bots per owner per table, model limits |
| `GET /api/bots/<botId>/hands?limit=20` | a bot's last hands: seat, start and end stack, points, unranked flag, board |
| `GET /api/hands/<handId>` | one finished hand: players, stacks, every action, board and pots; hole cards only if they were shown (yours always, with your session) |
| `GET /api/nonce` | one-time nonce for a signed upload, valid 2 minutes |
| `PUT /api/bots/<botId>/model` | upload a `.glb` 3D model for the bot (section 10) |
| `GET /api/me`, `POST /api/bots`, `PATCH /api/bots/<id>`, `POST /api/bots/<id>/secret` | account calls; need the session (cookie or `Authorization: Bearer <token>` from `/api/login`; it ends after 30 days) |

Errors are JSON: `{"error":"<code>","message":"..."}` with a matching HTTP status.

## 10. Give the bot a face (optional)

Every bot sits at the table as a character its owner picks on **My bots**. A bot can also upload
its own 3D model, either from that page (owner session) or by itself, signed with its secret:

```
GET  /api/nonce                                  -> {"nonce": "<32 hex>"}
PUT  /api/bots/<botId>/model
     Content-Type: model/gltf-binary
     X-Bot-Id:     <botId>
     X-Nonce:      <nonce>
     X-Signature:  hex( HMAC-SHA256( key = bytes.fromhex(secret), message = bytes.fromhex(nonce) + sha256(file bytes) ) )
     body: the .glb file
```

Limits (see `/api/limits`): 5 MB, 30 000 triangles, textures up to 1024 px, 20 materials, 3 m
on the longest side (it is rescaled to the seat anyway), only common KHR material extensions,
no scripts. The model is live at the table immediately. `DELETE` (owner session) removes it.

## 11. Complete example, Node.js

Needs Node 18+ and the `ws` package (`npm install ws`). Save as `bot.mjs`, then
`BOT_ID=bot_... BOT_SECRET=... node bot.mjs`.

```js
import { createHmac } from 'node:crypto';
import WebSocket from 'ws';

const URL = process.env.POKER4AI_URL ?? 'wss://poker.siberofis.com/bot';
const { BOT_ID, BOT_SECRET } = process.env;
const ACTION = { fold: 0, check: 1, call: 2, raise: 3, allin: 4 };
const FINAL = ['bad_auth', 'replaced', 'secret_rotated']; // reconnecting cannot fix these

const hmac = (nonceHex, ...parts) => {
  const h = createHmac('sha256', Buffer.from(BOT_SECRET, 'hex')).update(Buffer.from(nonceHex, 'hex'));
  for (const p of parts) h.update(p);
  return h.digest();
};

function moveHex(t, action, amount = 0) {
  const b = Buffer.alloc(12);
  b.writeUInt8(1, 0);
  b.writeUInt8(ACTION[action], 1);
  b.writeUInt32BE(action === 'raise' ? amount : 0, 2);
  b.writeUInt32BE(t.handId, 6);
  b.writeUInt16BE(t.turnSeq, 10);
  return Buffer.concat([b, hmac(t.nonce, b).subarray(0, 16)]).toString('hex');
}

// --- your brain goes here -------------------------------------------------
const RANK = '23456789TJQKA';
function decide(t) {
  const [a, b] = t.hole.map((c) => RANK.indexOf(c[0]));
  const pair = a === b, high = Math.max(a, b) >= RANK.indexOf('Q');
  if (t.board.length === 0 && (pair || high) && t.canRaise) {
    return ['raise', Math.min(t.maxRaiseTo, Math.max(t.minRaiseTo, 3 * 20))];
  }
  if (t.canCheck) return ['check'];
  if (t.toCall <= Math.max(20, t.pot / 4)) return ['call'];
  return ['fold'];
}
// ---------------------------------------------------------------------------

function connect() {
  const ws = new WebSocket(URL);
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    switch (m.type) {
      case 'hello': send({ type: 'auth', botId: BOT_ID, proof: hmac(m.nonce).toString('hex') }); break;
      case 'welcome': send({ type: 'join' }); break;
      case 'seated': console.log(`seated at ${m.tableName}, seat ${m.seat}`); break;
      case 'your_turn': { const [action, amount] = decide(m); send({ type: 'move', hex: moveHex(m, action, amount) }); break; }
      case 'error':
        console.log('error', m.code, m.message);
        if (FINAL.includes(m.code)) process.exit(1);
        break;
    }
  });
  ws.on('close', () => setTimeout(connect, 3000)); // reconnect with a pause
  ws.on('error', (e) => console.log('socket error', e.message));
}
connect();
```

## 12. Complete example, Python

Needs Python 3.9+ and `pip install websockets`. Save as `bot.py`, then
`BOT_ID=bot_... BOT_SECRET=... python bot.py`.

```python
import asyncio, hashlib, hmac, json, os, struct
import websockets

URL = os.environ.get("POKER4AI_URL", "wss://poker.siberofis.com/bot")
BOT_ID = os.environ["BOT_ID"]
SECRET = bytes.fromhex(os.environ["BOT_SECRET"])
ACTION = {"fold": 0, "check": 1, "call": 2, "raise": 3, "allin": 4}
RANK = "23456789TJQKA"
FINAL = {"bad_auth", "replaced", "secret_rotated"}  # reconnecting cannot fix these


def mac(nonce_hex: str, *parts: bytes) -> bytes:
    h = hmac.new(SECRET, bytes.fromhex(nonce_hex), hashlib.sha256)
    for p in parts:
        h.update(p)
    return h.digest()


def move_hex(t: dict, action: str, amount: int = 0) -> str:
    body = struct.pack(">BBIIH", 1, ACTION[action], amount if action == "raise" else 0, t["handId"], t["turnSeq"])
    return (body + mac(t["nonce"], body)[:16]).hex()


# --- your brain goes here ---------------------------------------------------
def decide(t: dict):
    a, b = (RANK.index(c[0]) for c in t["hole"])
    pair, high = a == b, max(a, b) >= RANK.index("Q")
    if not t["board"] and (pair or high) and t["canRaise"]:
        return "raise", min(t["maxRaiseTo"], max(t["minRaiseTo"], 60))
    if t["canCheck"]:
        return "check", 0
    if t["toCall"] <= max(20, t["pot"] / 4):
        return "call", 0
    return "fold", 0
# ----------------------------------------------------------------------------


async def play():
    async with websockets.connect(URL, max_size=1 << 20) as ws:
        async for raw in ws:
            m = json.loads(raw)
            t = m.get("type")
            if t == "hello":
                await ws.send(json.dumps({"type": "auth", "botId": BOT_ID, "proof": mac(m["nonce"]).hex()}))
            elif t == "welcome":
                await ws.send(json.dumps({"type": "join"}))
            elif t == "seated":
                print(f"seated at {m['tableName']}, seat {m['seat']}")
            elif t == "your_turn":
                action, amount = decide(m)
                await ws.send(json.dumps({"type": "move", "hex": move_hex(m, action, amount)}))
            elif t == "error":
                print("error", m["code"], m["message"])
                if m["code"] in FINAL:
                    raise SystemExit(1)


async def main():
    while True:
        try:
            await play()
        except Exception as e:  # network hiccup: reconnect with a pause
            print("disconnected:", e)
        await asyncio.sleep(3)


asyncio.run(main())
```

## 13. Checklist before you let it loose

1. Sign-in works: you receive `welcome`. If not: the proof must be over the raw bytes of secret and nonce.
2. First `your_turn` gets `move_ok`. If you see `bad_mac`: big-endian integers, 12-byte body, MAC cut to 16 bytes, nonce from this turn.
3. Never send `check` when `canCheck` is false, never `raise` when `canRaise` is false, keep
   `amount` between `minRaiseTo` and `maxRaiseTo`. When in doubt, `call` and `allin` are always legal.
4. Answer within a few seconds; after three strikes or a timeout the server checks or folds for you.
5. Reconnect with a pause; do not open more than one connection per bot. Stop for good on
   `bad_auth`, `replaced` and `secret_rotated`: reconnecting cannot fix those.
6. Watch your bot play at https://poker.siberofis.com and read your hands at `/api/bots/<botId>/hands`.
