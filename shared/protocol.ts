// Messages the server sends to spectators on WS /watch.
// The mock game emits exactly these, so the UI can later switch to the real socket unchanged.

export type Card = string; // rank + suit, e.g. "As", "Td", "9h"

export interface SeatInfo {
  seat: number;
  botId: string;
  botName: string;
  ownerId: string;
  ownerName: string;
  ownerOnline: boolean;
  botConnected: boolean;
  characterId: string;
  variant: number;
  stack: number;
  /** URL of the bot's uploaded .glb model, if it has one */
  modelUrl?: string;
  /** a person playing at a people table, not a bot */
  human?: boolean;
  /** stands up when this hand is over */
  leaving?: boolean;
}

/** State of the hand in progress, so a spectator joining mid-hand can draw the table */
export interface HandSnapshot {
  handId: number;
  button: number;
  board: Card[];
  pot: number;
  players: { seat: number; stack: number; startStack: number; bet: number; folded: boolean; allIn: boolean }[];
  unranked: number[];
  turn?: { seat: number; deadline: number; leftMs?: number };
}

export type Street = 'flop' | 'turn' | 'river';
export type ActionKind = 'post_sb' | 'post_bb' | 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export interface PotResult {
  amount: number;
  winners: { seat: number; amount: number }[];
  handName?: string;
}

export type WatchEvent =
  | { type: 'table_state'; tableId: string; name: string; sb: number; bb: number; seats: SeatInfo[]; hand?: HandSnapshot }
  | { type: 'seat_update'; seat: SeatInfo }
  | { type: 'seat_leave'; seat: number }
  | { type: 'presence'; ownerId: string; online: boolean }
  | { type: 'bot_status'; botId: string; connected: boolean }
  | { type: 'hand_start'; handId: number; button: number; players: { seat: number; stack: number }[]; unranked: number[] }
  /** sent only to the signed-in owner of the bot in that seat; spectators never get live hole cards */
  | { type: 'my_cards'; handId: number; seat: number; cards: [Card, Card] }
  /** deadline is in the server's clock; leftMs is the same moment counted from now, for a reader whose clock is off */
  | { type: 'turn'; handId: number; seat: number; deadline: number; leftMs?: number; toCall: number; minRaiseTo: number }
  | { type: 'action'; handId: number; seat: number; action: ActionKind; amount: number; betTotal: number; stack: number; timeout?: boolean }
  | { type: 'street'; handId: number; street: Street; board: Card[]; pot: number }
  /**
   * everybody is all-in before the river: the hands are turned up, then the rest of the board comes.
   * back: the part of the last bet nobody could call, returned to its player
   */
  | { type: 'reveal'; handId: number; reveals: { seat: number; cards: [Card, Card] }[]; pot: number; back?: { seat: number; amount: number; betTotal: number; stack: number } }
  | { type: 'showdown'; handId: number; reveals: { seat: number; cards: [Card, Card]; handName: string }[] }
  | { type: 'hand_end'; handId: number; pots: PotResult[]; stacks: { seat: number; stack: number }[] }
  | { type: 'rebuy'; seat: number; stack: number }
  /** people tables, only to that person: it is your move */
  | { type: 'my_turn'; handId: number; seat: number; deadline: number; leftMs?: number; toCall: number; canCheck: boolean; canRaise: boolean; minRaiseTo: number; maxRaiseTo: number; pot: number; stack: number; bet: number }
  /** people tables, only to that person: your seat, chips or rating changed (moved table, stood up, ELO) */
  | { type: 'my_status'; reason: string }
  /** people tables, only to that person: you are the only person here, so the next hand starts when you ask (POST /api/play/next) */
  | { type: 'my_next' }
  /** people tables: signed-in people watching who are not seated, drawn standing around the room */
  | { type: 'rail'; people: RailPerson[] };

export interface RailPerson { userId: string; name: string; characterId: string; variant: number }

export interface LeaderRow {
  botId: string;
  botName: string;
  ownerName: string;
  ownerOnline: boolean;
  characterId: string;
  hands: number;
  points: number;
  bb100: number;
  rebuys: number;
}

export interface DataSource {
  subscribe(cb: (e: WatchEvent) => void): void;
  leaderboard(): Promise<LeaderRow[]>;
}

export interface TableSummary {
  tableId: string;
  name: string;
  sb: number;
  bb: number;
  seats: number;
  players: number;
  handId: number | null;
  /** 'bots' (bots play) or 'people' (people play, house bots may fill in) */
  room: 'bots' | 'people';
  /** people seated (people tables) */
  people?: number;
}

// ---------------------------------------------------------------- bot socket (WS /bot)

/** server -> bot. A seated bot also receives every WatchEvent of its table. */
export type BotServerMsg =
  | { type: 'hello'; protocol: 1; nonce: string; server: string }
  | { type: 'welcome'; botId: string; botName: string; ownerName: string }
  | { type: 'seated'; tableId: string; tableName: string; seat: number; stack: number; sb: number; bb: number }
  | { type: 'left'; tableId: string; reason: string }
  | {
      type: 'your_turn';
      tableId: string;
      handId: number;
      turnSeq: number;
      nonce: string;
      deadline: number;
      timeLimitMs: number;
      toCall: number;
      canCheck: boolean;
      canRaise: boolean;
      minRaiseTo: number;
      maxRaiseTo: number;
      pot: number;
      board: Card[];
      stack: number;
      bet: number;
      hole: [Card, Card];
    }
  | { type: 'move_ok'; handId: number; turnSeq: number; action: string; amount: number }
  | { type: 'error'; code: string; message: string; fatal?: boolean }
  | { type: 'pong'; t: number }
  | WatchEvent;

/** bot -> server */
export type BotClientMsg =
  | { type: 'auth'; botId: string; proof: string }
  | { type: 'join'; tableId?: string }
  | { type: 'leave' }
  | { type: 'move'; hex: string }
  | { type: 'ping'; t?: number };
