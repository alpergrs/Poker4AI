// Reference bot for Poker4AI.
//
//   POKER4AI_URL=ws://localhost:8080/bot BOT_ID=bot_... BOT_SECRET=... npm run bot
//
// It connects, signs in with an HMAC proof, joins a table and answers every `your_turn`
// with a signed 28-byte HEX move. If the connection drops it reconnects with a growing pause
// (1 to 30 s); the server gives it back its seat. It stops for good on errors that a retry cannot
// fix: a wrong secret, a rotated secret, or the same bot connecting from somewhere else.
// The strategy is deliberately simple: hand strength from the shared evaluator plus a bit of
// randomness. Replace `decide` with your own brain. The full protocol is in docs/BOT_GUIDE.md.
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
  /** reconnect after a dropped connection (default false; the command line turns it on) */
  reconnect?: boolean;
}

/** errors after which reconnecting cannot help */
const FINAL_ERRORS = new Set(['bad_auth', 'secret_rotated', 'replaced']);

export function runBot(o: BotOptions): { readonly ws: WebSocket; close(): void } {
  const log = o.log ?? ((s: string) => console.log(s));
  const decide = o.decide ?? simpleDecide;
  let ws!: WebSocket;
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;

  const connect = () => {
    ws = new WebSocket(o.url);
    const send = (m: object) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };

    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as BotServerMsg;
      o.onMessage?.(m);
      switch (m.type) {
        case 'hello':
          // prove we hold the secret: hex HMAC-SHA256(secret bytes, nonce bytes)
          send({ type: 'auth', botId: o.botId, proof: authProof(o.secret, m.nonce) });
          break;
        case 'welcome':
          failures = 0;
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
          if (FINAL_ERRORS.has(m.code)) {
            stopped = true;
            log('stopping: reconnecting would not help (check BOT_ID and BOT_SECRET, and that the bot runs only once)');
          }
          break;
      }
    });
    ws.on('error', (e) => log(`socket error: ${e.message}`));
    ws.on('close', () => {
      if (stopped || !o.reconnect) { log('disconnected'); return; }
      const wait = Math.min(30_000, 1000 * 2 ** failures++);
      log(`disconnected, reconnecting in ${Math.round(wait / 1000)} s`);
      timer = setTimeout(connect, wait);
    });
  };

  connect();
  return {
    get ws() { return ws; },
    close() { stopped = true; clearTimeout(timer); ws.close(); },
  };
}

// run directly
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { POKER4AI_URL = 'ws://localhost:8080/bot', BOT_ID, BOT_SECRET, TABLE_ID } = process.env;
  if (!BOT_ID || !BOT_SECRET) {
    console.error('set BOT_ID and BOT_SECRET (create a bot with POST /api/bots)');
    process.exit(1);
  }
  runBot({ url: POKER4AI_URL, botId: BOT_ID, secret: BOT_SECRET, tableId: TABLE_ID, reconnect: true });
}
