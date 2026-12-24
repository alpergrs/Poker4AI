// A fast hand evaluator on card numbers, for simulations: thousands of hands per decision.
// Same order of hands as best7() in evaluator.ts (test/brain.test.ts compares the two); the score
// itself is a different number.
import type { Card } from './protocol';

/** rank (0 = two .. 12 = ace) * 4 + suit */
export const cardNo = (c: Card) => '23456789TJQKA'.indexOf(c[0]!) * 4 + 'shdc'.indexOf(c[1]!);

const counts = new Uint8Array(13);
const suitMask = new Uint16Array(4);
const suitCount = new Uint8Array(4);

/** highest card of a straight in this set of ranks, or -1 (the wheel A-2-3-4-5 counts as five high) */
function straight(mask: number) {
  for (let hi = 12; hi >= 4; hi--) if (((mask >> (hi - 4)) & 31) === 31) return hi;
  return (mask & 0x100f) === 0x100f ? 3 : -1;
}
const top = (mask: number) => 31 - Math.clz32(mask);

/** the best five of the first `n` cards (5 to 7) in `cards`: a bigger number is a better hand */
export function strength(cards: ArrayLike<number>, n = cards.length): number {
  counts.fill(0);
  suitMask.fill(0);
  suitCount.fill(0);
  let mask = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i]!, r = c >> 2, s = c & 3;
    counts[r]!++;
    suitCount[s]!++;
    suitMask[s]! |= 1 << r;
    mask |= 1 << r;
  }
  let flush = 0;
  for (let s = 0; s < 4; s++) if (suitCount[s]! >= 5) flush = suitMask[s]!;
  if (flush) {
    const h = straight(flush);
    if (h >= 0) return (8 << 20) | (h << 16);
  }
  let four = -1, three = -1, three2 = -1, pair = -1, pair2 = -1;
  for (let r = 12; r >= 0; r--) {
    const k = counts[r]!;
    if (k === 4) { if (four < 0) four = r; }
    else if (k === 3) { if (three < 0) three = r; else if (three2 < 0) three2 = r; }
    else if (k === 2) { if (pair < 0) pair = r; else if (pair2 < 0) pair2 = r; }
  }
  /** the `k` highest ranks left in `m`, four bits each, into the low part of the score */
  const kick = (m: number, k: number, shift: number) => {
    let v = 0;
    for (; k > 0 && m; k--, shift -= 4) { const r = top(m); v |= r << shift; m &= ~(1 << r); }
    return v;
  };
  if (four >= 0) return (7 << 20) | (four << 16) | kick(mask & ~(1 << four), 1, 12);
  if (three >= 0 && (pair >= 0 || three2 >= 0)) return (6 << 20) | (three << 16) | (Math.max(pair, three2) << 12);
  if (flush) return (5 << 20) | kick(flush, 5, 16);
  const st = straight(mask);
  if (st >= 0) return (4 << 20) | (st << 16);
  if (three >= 0) return (3 << 20) | (three << 16) | kick(mask & ~(1 << three), 2, 12);
  if (pair >= 0 && pair2 >= 0) return (2 << 20) | (pair << 16) | (pair2 << 12) | kick(mask & ~(1 << pair) & ~(1 << pair2), 1, 8);
  if (pair >= 0) return (1 << 20) | (pair << 16) | kick(mask & ~(1 << pair), 3, 12);
  return kick(mask, 5, 16);
}
