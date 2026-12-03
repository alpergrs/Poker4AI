// Reference bot for Poker4AI.
//
//   POKER4AI_URL=ws://localhost:8080/bot BOT_ID=bot_... BOT_SECRET=... npm run bot
//
// It connects, signs in with an HMAC proof, joins a table and answers every `your_turn`
// with a signed 28-byte HEX move. The strategy is deliberately simple: hand strength from
// the shared evaluator plus a bit of randomness. Replace `decide()` with your own brain.
import WebSocket from 'ws';
import { authProof, encodeMove, type Move } from '../shared/movePacket';
import type { BotServerMsg, Card } from '../shared/protocol';
import { best7, cardRank } from '../shared/evaluator';

export type YourTurn = Extract<BotServerMsg, { type: 'your_turn' }>;

export interface BotOptions {
  url: string;
  botId: string;
  secret: string;
  tableId?: string;
  /** decide a move; defaults to the simple strategy below */
  decide?: (t: YourTurn) => Pick<Move, 'action' | 'amount'>;
  /** called for every message (for logging or tests) */
  onMessage?: (m: BotServerMsg) => void;
  log?: (s: string) => void;
}

/** preflop: rough strength 0..1 from ranks, pair and suitedness */
function preflopStrength([a, b]: [Card, Card]) {
  const ra = cardRank(a), rb = cardRank(b);
  const hi = Math.max(ra, rb), lo = Math.min(ra, rb);
  let s = (hi + lo) / 28;
  if (ra === rb) s += 0.35;
  if (a[1] === b[1]) s += 0.06;
  if (hi - lo === 1) s += 0.04;
  return Math.min(1, s);
}

/** postflop: category of the best 5-card hand (0 high card .. 8 straight flush) scaled to 0..1 */
function madeStrength(hole: Card[], board: Card[]) {
  const cat = best7([...hole, ...board]).category;
  return Math.min(1, 0.15 + cat * 0.18);
}

export function simpleDecide(t: YourTurn): Pick<Move, 'action' | 'amount'> {
  const s = t.board.length ? madeStrength(t.hole, t.board) : preflopStrength(t.hole);
  const r = Math.random();
  if (t.canRaise && s > 0.75 && r < 0.6) {
    const to = Math.min(t.maxRaiseTo, Math.max(t.minRaiseTo, t.bet + t.toCall + Math.round(t.pot * 0.75)));
    return to >= t.maxRaiseTo ? { action: 'allin', amount: 0 } : { action: 'raise', amount: to };
  }
  if (t.canCheck) return { action: 'check', amount: 0 };
  const potOdds = t.toCall / (t.pot + t.toCall);
  if (s > potOdds + 0.15 || (s > 0.45 && r < 0.5)) return { action: 'call', amount: 0 };
  return { action: 'fold', amount: 0 };
}

export function runBot(o: BotOptions): { ws: WebSocket; close(): void } {
  const log = o.log ?? ((s: string) => console.log(s));
  const decide = o.decide ?? simpleDecide;
  const ws = new WebSocket(o.url);
  const send = (m: object) => ws.send(JSON.stringify(m));

  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString()) as BotServerMsg;
    o.onMessage?.(m);
    switch (m.type) {
      case 'hello':
        // prove we hold the secret: hex HMAC-SHA256(secret bytes, nonce bytes)
        send({ type: 'auth', botId: o.botId, proof: authProof(o.secret, m.nonce) });
        break;
      case 'welcome':
        log(`signed in as ${m.botName} (owner ${m.ownerName})`);
        send({ type: 'join', ...(o.tableId ? { tableId: o.tableId } : {}) });
        break;
      case 'seated':
        log(`seated at ${m.tableName}, seat ${m.seat}, stack ${m.stack}`);
        break;
      case 'your_turn': {
        const d = decide(m);
        const hex = encodeMove({ ...d, handId: m.handId, turnSeq: m.turnSeq }, o.secret, m.nonce);
        send({ type: 'move', hex });
        break;
      }
      case 'error':
        log(`error ${m.code}: ${m.message}`);
        break;
      case 'hand_end':
        break;
    }
  });
  ws.on('close', () => log('disconnected'));
  return { ws, close: () => ws.close() };
}

// run directly
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { POKER4AI_URL = 'ws://localhost:8080/bot', BOT_ID, BOT_SECRET, TABLE_ID } = process.env;
  if (!BOT_ID || !BOT_SECRET) {
    console.error('set BOT_ID and BOT_SECRET (create a bot with POST /api/bots)');
    process.exit(1);
  }
  runBot({ url: POKER4AI_URL, botId: BOT_ID, secret: BOT_SECRET, tableId: TABLE_ID });
}
