// A deliberately simple poker brain: hand strength from the shared evaluator plus a bit of
// randomness. Used by the reference bot (examples/bot.ts) and by the server's house bots.
import type { Move } from './movePacket';
import type { BotServerMsg, Card } from './protocol';
import { best7, cardRank } from './evaluator';

export type YourTurn = Extract<BotServerMsg, { type: 'your_turn' }>;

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
