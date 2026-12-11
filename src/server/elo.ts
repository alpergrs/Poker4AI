// ELO for the people tables. Pure functions: the numbers only, no database.
//
// Everyone starts at 1000. A rating moves only when other people (not bots) are at the table.
//  - Bust: you lose K x your expected score against the average of the others. The loss is shared
//    evenly by the others; leftover points go to whoever took your chips, so the total is zero.
//  - Doubling your stack (4000, 8000, 16000, ...): you gain K/2 x (1 - expected score). Nobody loses.

export const START_ELO = 1000;
export const K = 32;

/** chance-like score of `r` against an opponent rated `vs` (0..1) */
export function expected(r: number, vs: number) {
  return 1 / (1 + 10 ** ((vs - r) / 400));
}

const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** points a player rated `r` loses on a bust against people rated `others` */
export function bustLoss(r: number, others: number[]) {
  if (!others.length) return 0;
  return Math.round(K * expected(r, avg(others)));
}

/** points a player rated `r` gains per doubling against people rated `others` */
export function doubleGain(r: number, others: number[]) {
  if (!others.length) return 0;
  return Math.round((K / 2) * (1 - expected(r, avg(others))));
}

/**
 * Split `total` points evenly over `ids`, in whole points. The leftover points go one each to
 * the ids in `priority` order (those who took the chips first), then in list order.
 * `cap` limits what one id may receive (the daily cap between two people); what a cap holds
 * back is not handed to anyone else, so the loser loses less.
 */
export function share(total: number, ids: string[], priority: string[] = [], cap: (id: string) => number = () => Infinity): Map<string, number> {
  const out = new Map<string, number>();
  if (!ids.length || total <= 0) return out;
  const base = Math.floor(total / ids.length);
  let rest = total - base * ids.length;
  const order = [...priority.filter((p) => ids.includes(p)), ...ids.filter((i) => !priority.includes(i))];
  for (const id of order) {
    const want = base + (rest > 0 ? 1 : 0);
    if (rest > 0) rest--;
    const got = Math.max(0, Math.min(want, cap(id)));
    if (got > 0) out.set(id, got);
  }
  return out;
}

/** the next stack size that counts as a doubling, for a buy-in of `buyIn` */
export function nextMilestone(chips: number, buyIn: number, current: number) {
  let m = Math.max(current, buyIn * 2);
  while (m <= chips) m *= 2;
  return m;
}

/** how many doublings a stack of `chips` passed, starting from `milestone` */
export function milestonesPassed(chips: number, milestone: number) {
  let n = 0;
  for (let m = milestone; chips >= m; m *= 2) n++;
  return n;
}
