// Small 7-card evaluator for the mock game (best 5 of 7). The real server gets its own tested one.
const RANKS = '23456789TJQKA';
export const cardRank = (c: string) => RANKS.indexOf(c[0]) + 2;

export const HAND_NAMES = [
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight',
  'Flush', 'Full House', 'Four of a Kind', 'Straight Flush',
];

function score5(cs: string[]): number {
  const r = cs.map(cardRank).sort((a, b) => b - a);
  const flush = cs.every((c) => c[1] === cs[0][1]);
  let straightHigh = 0;
  if (new Set(r).size === 5) {
    if (r[0] - r[4] === 4) straightHigh = r[0];
    else if (r[0] === 14 && r[1] === 5) straightHigh = 5;
  }
  const counts = new Map<number, number>();
  for (const x of r) counts.set(x, (counts.get(x) ?? 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const kick = groups.map((g) => g[0]);
  let cat: number;
  let tb: number[];
  if (straightHigh && flush) { cat = 8; tb = [straightHigh]; }
  else if (groups[0][1] === 4) { cat = 7; tb = kick; }
  else if (groups[0][1] === 3 && groups[1][1] === 2) { cat = 6; tb = kick; }
  else if (flush) { cat = 5; tb = r; }
  else if (straightHigh) { cat = 4; tb = [straightHigh]; }
  else if (groups[0][1] === 3) { cat = 3; tb = kick; }
  else if (groups[0][1] === 2 && groups[1][1] === 2) { cat = 2; tb = kick; }
  else if (groups[0][1] === 2) { cat = 1; tb = kick; }
  else { cat = 0; tb = r; }
  let s = cat;
  for (let i = 0; i < 5; i++) s = s * 15 + (tb[i] ?? 0);
  return s;
}

export function best7(cards: string[]): { score: number; name: string; category: number } {
  let best = -1;
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const five = cards.filter((_, k) => k !== i && k !== j);
      const s = five.length === 5 ? score5(five) : -1;
      if (s > best) best = s;
    }
  }
  if (cards.length === 5) best = score5(cards);
  const category = Math.floor(best / 15 ** 5);
  let name = HAND_NAMES[category];
  if (category === 8 && Math.floor(best / 15 ** 4) % 15 === 14) name = 'Royal Flush';
  return { score: best, name, category };
}
