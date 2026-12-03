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
}

export type Street = 'flop' | 'turn' | 'river';
export type ActionKind = 'post_sb' | 'post_bb' | 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'allin';

export interface PotResult {
  amount: number;
  winners: { seat: number; amount: number }[];
  handName?: string;
}

export type WatchEvent =
  | { type: 'table_state'; tableId: string; name: string; sb: number; bb: number; seats: SeatInfo[] }
  | { type: 'seat_update'; seat: SeatInfo }
  | { type: 'seat_leave'; seat: number }
  | { type: 'presence'; ownerId: string; online: boolean }
  | { type: 'bot_status'; botId: string; connected: boolean }
  | { type: 'hand_start'; handId: number; button: number; players: { seat: number; stack: number }[]; unranked: number[] }
  /** sent only to the signed-in owner of the bot in that seat; spectators never get live hole cards */
  | { type: 'my_cards'; handId: number; seat: number; cards: [Card, Card] }
  | { type: 'turn'; handId: number; seat: number; deadline: number; toCall: number; minRaiseTo: number }
  | { type: 'action'; handId: number; seat: number; action: ActionKind; amount: number; betTotal: number; stack: number; timeout?: boolean }
  | { type: 'street'; handId: number; street: Street; board: Card[]; pot: number }
  | { type: 'showdown'; handId: number; reveals: { seat: number; cards: [Card, Card]; handName: string }[] }
  | { type: 'hand_end'; handId: number; pots: PotResult[]; stacks: { seat: number; stack: number }[] }
  | { type: 'rebuy'; seat: number; stack: number };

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
