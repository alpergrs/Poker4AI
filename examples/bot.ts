// Reference bot for Poker4AI.
//
//   POKER4AI_URL=ws://localhost:8080/bot BOT_ID=bot_... BOT_SECRET=... npm run bot
//
// It connects, signs in with an HMAC proof, joins a table and answers every `your_turn`
// with a signed 28-byte HEX move. The strategy is deliberately simple: hand strength from
// the shared evaluator plus a bit of randomness. Replace `decide()` with your own brain.
import WebSocket from 'ws';
import { authProof, encodeMove, type Move } from '../shared/movePacket';
import type { BotServerMsg } from '../shared/protocol';
import { simpleDecide, type YourTurn } from '../shared/strategy';

export { simpleDecide, type YourTurn };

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
