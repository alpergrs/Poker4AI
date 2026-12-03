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
  // best 5-card hand out of 5, 6 or 7 cards
  let best = -1;
  const n = cards.length;
  const pick: string[] = [];
  const rec = (start: number) => {
    if (pick.length === 5) { best = Math.max(best, score5(pick)); return; }
    for (let i = start; i <= n - (5 - pick.length); i++) { pick.push(cards[i]); rec(i + 1); pick.pop(); }
  };
  rec(0);
  const category = Math.floor(best / 15 ** 5);
  let name = HAND_NAMES[category];
  if (category === 8 && Math.floor(best / 15 ** 4) % 15 === 14) name = 'Royal Flush';
  return { score: best, name, category };
}

const NAME: Record<number, [string, string]> = {
  2: ['Two', 'Twos'], 3: ['Three', 'Threes'], 4: ['Four', 'Fours'], 5: ['Five', 'Fives'], 6: ['Six', 'Sixes'],
  7: ['Seven', 'Sevens'], 8: ['Eight', 'Eights'], 9: ['Nine', 'Nines'], 10: ['Ten', 'Tens'], 11: ['Jack', 'Jacks'],
  12: ['Queen', 'Queens'], 13: ['King', 'Kings'], 14: ['Ace', 'Aces'],
};

/** Readable strength of a holding: "Pocket Kings", "A-K suited", "Kings and Sevens", "Flush, Ace high"... */
export function describeHand(hole: string[], board: string[]): string {
  if (board.length < 3) {
    const [a, b] = hole.map(cardRank).sort((x, y) => y - x);
    if (a === b) return `Pocket ${NAME[a][1]}`;
    const r = (n: number) => '23456789TJQKA'[n - 2].replace('T', '10');
    return `${r(a)}-${r(b)} ${hole[0][1] === hole[1][1] ? 'suited' : 'offsuit'}`;
  }
  const { score, category } = best7([...hole, ...board]);
  const tb = (i: number) => Math.floor(score / 15 ** (4 - i)) % 15;
  const one = (i: number) => NAME[tb(i)][0];
  const many = (i: number) => NAME[tb(i)][1];
  switch (category) {
    case 0: return `${one(0)} high`;
    case 1: return `Pair of ${many(0)}`;
    case 2: return `${many(0)} and ${many(1)}`;
    case 3: return `Three ${many(0)}`;
    case 4: return `Straight, ${one(0)} high`;
    case 5: return `Flush, ${one(0)} high`;
    case 6: return `${many(0)} full of ${many(1)}`;
    case 7: return `Four ${many(0)}`;
    default: return tb(0) === 14 ? 'Royal Flush' : `Straight Flush, ${one(0)} high`;
  }
}
