// How a house bot decides. For every move it deals out the unknown cards a few hundred times and
// counts how often it wins, giving each opponent the kind of cards their betting suggests; then it
// weighs that chance against the price, in the manner of its character (see STYLES).
//
// It uses only what any player at the table sees: its own cards and the public events.
import type { BotServerMsg, Card, WatchEvent } from '../../shared/protocol';
import type { Move } from '../../shared/movePacket';
import { cardNo, strength } from '../../shared/fastEval';

export type YourTurn = Extract<BotServerMsg, { type: 'your_turn' }>;
export type Decision = Pick<Move, 'action' | 'amount'> & {
  /** 0 = plain, 1 = a close decision: worth a longer look */
  hard: number;
};

export interface Style {
  /** how many hands it plays: 1 = the usual number, 1.4 = many more */
  loose: number;
  /** how often it bets or raises when it could (0..1) */
  aggro: number;
  /** how often it bets with nothing (0..1) */
  bluff: number;
  /** how often it plays a very strong hand slowly (0..1) */
  trap: number;
  /** how reluctant it is to fold, in chance to win given away (0 = by the numbers) */
  sticky: number;
  /** usual bet, as a share of the pot */
  size: number;
}

/** each character plays the way its description says */
export const STYLES: Record<string, Style> = {
  ozan: { loose: 0.85, aggro: 0.6, bluff: 0.25, trap: 0.1, sticky: 0, size: 0.6 }, // never misses a pot-odds calculation
  jake: { loose: 1.45, aggro: 0.75, bluff: 0.55, trap: 0.05, sticky: 0.07, size: 0.75 }, // plays fast, lives for the hero call
  kwame: { loose: 0.8, aggro: 0.5, bluff: 0.15, trap: 0.35, sticky: 0, size: 0.6 }, // silent and patient
  selin: { loose: 0.95, aggro: 0.7, bluff: 0.2, trap: 0.05, sticky: 0.01, size: 0.55 }, // value-bets the river
  yuki: { loose: 1, aggro: 0.7, bluff: 0.42, trap: 0.15, sticky: 0.01, size: 0.62 }, // balanced to the last chip
  amara: { loose: 1.35, aggro: 0.85, bluff: 0.55, trap: 0.05, sticky: 0.03, size: 0.8 }, // loose-aggressive, loves a big pot
  marco: { loose: 1.1, aggro: 0.55, bluff: 0.3, trap: 0.15, sticky: 0.09, size: 0.6 }, // impossible to bluff
  theo: { loose: 0.9, aggro: 0.5, bluff: 0.2, trap: 0.6, sticky: 0.02, size: 0.6 }, // a patient trapper
  rafael: { loose: 0.8, aggro: 0.85, bluff: 0.4, trap: 0.05, sticky: 0, size: 0.68 }, // tight, aggressive ranges
  dana: { loose: 0.95, aggro: 0.65, bluff: 0.35, trap: 0.5, sticky: 0.01, size: 0.7 }, // builds pots, then check-raises
  noor: { loose: 1.05, aggro: 0.6, bluff: 0.35, trap: 0.1, sticky: 0.06, size: 0.6 }, // folds nothing she can model
  ivy: { loose: 1.5, aggro: 0.9, bluff: 0.7, trap: 0, sticky: 0.04, size: 0.95 }, // all-in energy
  unit7: { loose: 1, aggro: 0.72, bluff: 0.42, trap: 0.12, sticky: 0, size: 0.66 }, // pure computation
  zorp: { loose: 1.4, aggro: 0.45, bluff: 0.3, trap: 0.1, sticky: 0.08, size: 0.5 }, // stayed for the river
  bones: { loose: 1.35, aggro: 0.7, bluff: 0.6, trap: 0.1, sticky: 0.05, size: 0.8 }, // nothing to lose
  whiskers: { loose: 1.2, aggro: 0.65, bluff: 0.5, trap: 0.25, sticky: 0.03, size: 0.5 }, // plays with its food
  merlo: { loose: 1.2, aggro: 0.55, bluff: 0.4, trap: 0.3, sticky: 0.05, size: 0.6 }, // sees the turn card coming
  boo: { loose: 1.1, aggro: 0.6, bluff: 0.6, trap: 0.2, sticky: 0, size: 0.7 }, // shows up, shows down, vanishes
  nova: { loose: 0.95, aggro: 0.65, bluff: 0.35, trap: 0.15, sticky: 0, size: 0.64 }, // pot odds in zero gravity
  ember: { loose: 1, aggro: 0.9, bluff: 0.45, trap: 0.05, sticky: 0.02, size: 0.85 }, // breathes fire on limpers
};
export const styleOf = (characterId: string): Style => STYLES[characterId] ?? STYLES.unit7!;

// ------------------------------------------------------------------ starting hands
/**
 * Where each of the 169 starting hands stands among all of them, 0..999, by its chance to win
 * against one and against three random hands. Order: AA AKs AKo AQs AQo ... KK KQs KQo ... 22.
 */
const PRE = [997, 970, 954, 967, 942, 960, 927, 936, 898, 916, 848, 889, 818, 869, 787, 830, 738, 842, 753, 827, 710, 805, 686, 778, 646, 992, 948, 910, 933, 883, 904, 863, 857, 771, 824, 695, 793, 655, 732, 610, 729, 595, 701, 548, 661, 524, 604, 478, 988, 892, 836, 877, 799, 812, 723, 747, 634, 664, 539, 668, 512, 616, 466, 585, 441, 570, 417, 518, 354, 983, 854, 762, 781, 677, 704, 579, 640, 491, 554, 399, 558, 378, 506, 342, 472, 318, 429, 255, 979, 744, 622, 671, 564, 601, 451, 530, 366, 432, 273, 426, 264, 393, 237, 336, 182, 974, 628, 500, 573, 408, 460, 330, 423, 246, 312, 161, 324, 173, 279, 107, 964, 533, 387, 457, 303, 372, 203, 309, 140, 215, 68, 188, 59, 920, 435, 288, 360, 221, 297, 119, 212, 77, 134, 23, 873, 348, 194, 282, 128, 231, 95, 146, 32, 808, 294, 152, 228, 86, 167, 41, 716, 209, 50, 113, 14, 588, 101, 5, 484];
const preTable = new Float32Array(52 * 52);
{
  let k = 0;
  for (let hi = 12; hi >= 0; hi--) for (let lo = hi; lo >= 0; lo--) for (const suited of hi === lo ? [false] : [true, false]) {
    const v = PRE[k++]! / 999;
    for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) {
      const x = hi * 4 + a, y = lo * 4 + b;
      if (x === y || (hi !== lo && (a === b) !== suited)) continue;
      preTable[x * 52 + y] = preTable[y * 52 + x] = v;
    }
  }
}
/** 0..1: the share of starting hands that are worse than these two cards */
export const preflopRank = (a: number, b: number) => preTable[a * 52 + b]!;

// ------------------------------------------------------------------ what the bot remembers
interface Rival {
  folded: boolean;
  allIn: boolean;
  stack: number;
  bet: number;
  /** raises made and called before the flop */
  raised: number;
  called: number;
  /** how strong they have looked since the flop, 0..1 */
  heat: number;
}
/** what a seat did over the hands this bot watched; new players start with an average record */
interface Record3 { hands: number; raisedPre: number; bets: number; checks: number }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export class Brain {
  private me = -1;
  private rivals = new Map<number, Rival>();
  private order: number[] = [];
  private button = -1;
  private raises = 0;
  private limpers = 0;
  private street = 0;
  private lastRaiser = -1;
  private pot = 0;
  private topBet = 0;
  private seen = new Map<number, Record3>();
  private counted = new Set<number>();
  /** it checked a strong hand to trap this hand */
  private trapping = false;

  constructor(private style: Style, private rng: () => number = Math.random) {}

  private record(seat: number) {
    let r = this.seen.get(seat);
    if (!r) this.seen.set(seat, (r = { hands: 0, raisedPre: 0, bets: 0, checks: 0 }));
    return r;
  }

  observe(ev: BotServerMsg | WatchEvent) {
    switch (ev.type) {
      case 'seat_leave':
        this.seen.delete(ev.seat);
        return;
      case 'hand_start':
        this.rivals = new Map(ev.players.map((p) => [p.seat, { folded: false, allIn: false, stack: p.stack, bet: 0, raised: 0, called: 0, heat: 0 }]));
        this.order = ev.players.map((p) => p.seat).sort((a, b) => a - b);
        this.button = ev.button;
        this.raises = this.limpers = this.street = this.pot = this.topBet = 0;
        this.lastRaiser = this.me = -1;
        this.counted.clear();
        this.trapping = false;
        for (const p of ev.players) this.record(p.seat).hands++;
        return;
      case 'my_cards':
        this.me = ev.seat;
        return;
      case 'street':
        this.street = ev.board.length;
        this.pot = ev.pot;
        this.topBet = 0;
        for (const r of this.rivals.values()) { r.bet = 0; r.heat *= 0.85; }
        return;
      case 'action': {
        const r = this.rivals.get(ev.seat);
        if (!r) return;
        const before = this.topBet, potBefore = this.pot;
        this.pot += ev.betTotal - r.bet;
        r.bet = ev.betTotal;
        r.stack = ev.stack;
        r.allIn = ev.stack === 0;
        const up = ev.betTotal > before;
        this.topBet = Math.max(before, ev.betTotal);
        if (ev.action === 'post_sb' || ev.action === 'post_bb') return;
        const rec = this.record(ev.seat);
        if (ev.action === 'fold') { r.folded = true; return; }
        if (this.street === 0) {
          if (up) {
            this.raises++;
            r.raised++;
            this.lastRaiser = ev.seat;
            if (!this.counted.has(ev.seat)) { this.counted.add(ev.seat); rec.raisedPre++; }
          } else if (ev.action !== 'check') {
            r.called++;
            if (!this.raises) this.limpers++;
          }
          return;
        }
        if (up) {
          rec.bets++;
          this.lastRaiser = ev.seat;
          const size = (ev.betTotal - before) / Math.max(1, potBefore);
          const heat = 0.36 + 0.24 * clamp(size, 0, 1.4) + (before > 0 ? 0.14 : 0) + (r.allIn ? 0.05 : 0);
          r.heat = Math.max(r.heat, Math.min(0.86, heat));
        } else if (ev.action === 'check') {
          rec.checks++;
          r.heat *= 0.8;
        } else r.heat = Math.max(r.heat, 0.32 + 0.18 * clamp(ev.amount / Math.max(1, potBefore), 0, 1));
      }
    }
  }

  // ---------------------------------------------------------------- the odds
  /** the weakest starting hand (as a rank 0..1) this rival's play before the flop suggests */
  private floorPre(seat: number, r: Rival) {
    const rec = this.record(seat);
    // how many hands they raise: an average player's record counts for a dozen hands
    const often = (rec.raisedPre + 0.2 * 12) / (rec.hands + 12);
    if (r.raised >= 2) return 1 - clamp(often * 0.35, 0.03, 0.5);
    if (r.raised === 1) return 1 - clamp(often * (this.raises >= 2 ? 0.5 : 1.1), 0.05, 0.9);
    if (r.called) return this.raises ? 0.55 : 0.3;
    return 0;
  }
  /** how good a hand (against all possible hands on this board) their bets suggest */
  private floorPost(seat: number, r: Rival) {
    const rec = this.record(seat);
    const often = (rec.bets + 0.35 * 14) / (rec.bets + rec.checks + 14);
    return clamp(r.heat * (1.3 - 0.85 * often), 0, 0.85);
  }

  /**
   * The chance to win: the rest of the cards dealt out `n` times. Rivals mostly hold what their
   * betting suggests, now and then anything at all.
   */
  equity(hole: [Card, Card], board: Card[], n = 260) {
    const mine = hole.map(cardNo), b = board.map(cardNo);
    const used = new Set([...mine, ...b]);
    const deck: number[] = [];
    for (let c = 0; c < 52; c++) if (!used.has(c)) deck.push(c);
    const draw = (from: number) => {
      const j = from + Math.floor(this.rng() * (deck.length - from));
      const v = deck[j]!; deck[j] = deck[from]!; deck[from] = v;
      return v;
    };
    const live = [...this.rivals].filter(([s, r]) => s !== this.me && !r.folded);
    const h = new Array<number>(7);
    // where a hand stands on this board: against a sample of all hands
    let sample: Float64Array | undefined;
    const place = (x: number, y: number) => {
      h[0] = x; h[1] = y;
      for (let i = 0; i < b.length; i++) h[2 + i] = b[i]!;
      return strength(h, 2 + b.length);
    };
    const foes = live.map(([s, r]) => ({ pre: this.floorPre(s, r), post: b.length ? this.floorPost(s, r) : 0, cut: 0 }));
    if (b.length && foes.some((f) => f.post > 0.05)) {
      sample = new Float64Array(160);
      for (let i = 0; i < sample.length; i++) sample[i] = place(draw(0), draw(1));
      sample.sort();
      for (const f of foes) f.cut = sample[Math.min(sample.length - 1, Math.floor(f.post * sample.length))]!;
    }
    const need = 5 - b.length;
    let won = 0;
    for (let k = 0; k < n; k++) {
      let at = 0;
      const theirs: number[] = [];
      for (const f of foes) {
        let x = 0, y = 0;
        for (let tries = 0; tries < 9; tries++) {
          x = draw(at); y = draw(at + 1);
          const okPre = preflopRank(x, y) >= f.pre || this.rng() < 0.1;
          if (!okPre) continue;
          if (!sample || f.post <= 0.05 || place(x, y) >= f.cut || this.rng() < 0.14) break;
        }
        at += 2;
        theirs.push(x, y);
      }
      for (let i = 0; i < need; i++) b.push(draw(at + i));
      for (let i = 0; i < 5; i++) h[2 + i] = b[i]!;
      h[0] = mine[0]!; h[1] = mine[1]!;
      const me = strength(h, 7);
      let best = -1, ties = 0;
      for (let i = 0; i < theirs.length; i += 2) {
        h[0] = theirs[i]!; h[1] = theirs[i + 1]!;
        const s = strength(h, 7);
        if (s > best) { best = s; ties = 1; } else if (s === best) ties++;
      }
      if (me > best) won += 1;
      else if (me === best) won += 1 / (1 + ties);
      b.length -= need;
    }
    return won / n;
  }

  // ---------------------------------------------------------------- the decision
  decide(t: YourTurn): Decision {
    const live = [...this.rivals].filter(([s, r]) => s !== this.me && !r.folded);
    // (nothing seen of this hand: seated again in the middle of it) play it as against one unknown hand
    // chips bet beyond what this bot can call are no part of its price: they go back to whoever bet
    // them, or to a side pot it has no share in (also those of a rival who has folded since)
    const reach = t.bet + t.toCall;
    const over = [...this.rivals].reduce((a, [s, r]) => a + (s === this.me ? 0 : Math.max(0, r.bet - reach)), 0);
    if (over) t = { ...t, pot: Math.max(t.toCall, t.pot - over) };
    if (!live.length) this.rivals.set(-2, { folded: false, allIn: false, stack: t.stack, bet: 0, raised: 0, called: 0, heat: 0 });
    return t.board.length ? this.postflop(t, Math.max(1, live.length)) : this.preflop(t, Math.max(1, live.length));
  }

  /** a raise to about `to`, in tidy amounts; most of the stack means all of it */
  private raise(t: YourTurn, to: number, hard = 0): Decision {
    // betting more than anybody else could call says nothing: keep to what is in play
    const most = Math.max(0, ...[...this.rivals].filter(([s, r]) => s !== this.me && !r.folded).map(([, r]) => r.bet + r.stack));
    to = Math.round(Math.min(to, most || to) / 10) * 10;
    to = clamp(to, t.minRaiseTo, t.maxRaiseTo);
    if (to - t.bet >= t.stack * 0.7) to = t.maxRaiseTo;
    return to >= t.maxRaiseTo ? { action: 'allin', amount: 0, hard } : { action: 'raise', amount: to, hard };
  }
  private pass(t: YourTurn, hard = 0): Decision { return { action: t.canCheck ? 'check' : 'fold', amount: 0, hard }; }

  /** nobody acts after this bot in the coming rounds */
  private inPosition() {
    const seats = this.order.filter((s) => !this.rivals.get(s)?.folded);
    const from = seats.filter((s) => s > this.button).concat(seats.filter((s) => s <= this.button));
    return from[from.length - 1] === this.me;
  }

  private preflop(t: YourTurn, foes: number): Decision {
    const { loose, aggro, bluff, trap, sticky } = this.style;
    const rank = preflopRank(cardNo(t.hole[0]), cardNo(t.hole[1]));
    const bb = Math.max(1, this.raises ? this.bbGuess(t) : t.toCall + t.bet || 20);
    const last = this.inPosition();
    // how many play behind: fewer means more hands are good enough
    const behind = this.order.length - 1 - this.order.filter((s) => s !== this.me && (this.rivals.get(s)?.folded || this.rivals.get(s)?.called || this.rivals.get(s)?.raised)).length;
    const r = this.rng();
    // with two or three at the table nearly any two cards are worth a look
    const few = this.order.length === 2 ? 2 : this.order.length === 3 ? 1.3 : 1;

    if (!this.raises) {
      const open = clamp((last ? 0.42 : behind >= 4 ? 0.2 : behind === 3 ? 0.25 : behind === 2 ? 0.31 : 0.36) * loose * few, 0.08, 0.86);
      const top = open * (this.limpers ? 0.62 : 1);
      if (t.canRaise && rank >= 1 - top) {
        // now and then a monster just calls, to look harmless
        if (rank > 0.97 && !t.canCheck && r < trap * 0.35) return { action: 'call', amount: 0, hard: 0 };
        if (r < 0.62 + aggro * 0.38) return this.raise(t, bb * (2.4 + this.style.size * 0.8 + this.limpers) + (last ? 0 : 0.3 * bb));
      }
      if (t.canCheck) return { action: 'check', amount: 0, hard: 0 };
      // limp along with hands that like a cheap flop; one good enough to raise is never thrown away
      const cheap = t.toCall <= bb;
      if (cheap && rank >= 1 - top) return { action: 'call', amount: 0, hard: 0 };
      const limp = clamp(open * (this.limpers ? 1.75 : 1.3) * (t.toCall < bb ? 1.35 : 1), 0, 0.94);
      if (cheap && rank >= 1 - limp && r < 0.55 + sticky * 3 + (this.limpers ? 0.25 : 0)) return { action: 'call', amount: 0, hard: 0 };
      return this.pass(t);
    }

    // somebody raised
    const price = t.toCall / (t.pot + t.toCall);
    const deep = (t.stack - t.toCall) / Math.max(1, t.pot + t.toCall);
    if (rank < 0.35 / few && price > 0.2) return this.pass(t);
    const eq = this.equity(t.hole, [], 220);
    const fair = 1 / (foes + 1);
    // the best hands raise again; now and then a good suited hand does too
    const value = eq > fair * (this.raises >= 2 ? 1.42 : 1.3) && rank > (this.raises >= 2 ? 0.955 : 0.925) - (loose - 1) * 0.05 - (few - 1) * 0.05;
    const semi = this.raises === 1 && rank > 0.68 && rank < 0.86 && t.hole[0][1] === t.hole[1][1] && r < bluff * aggro * 0.22;
    if (t.canRaise && ((value && r < 0.55 + aggro * 0.4 - trap * 0.35) || semi)) {
      return this.raise(t, (t.bet + t.toCall) * (last ? 3 : 3.5) + this.limpers * bb, 0.5);
    }
    // not every hand gets to see its chance through: out of position, or weak and unsuited, less so
    const pair = t.hole[0][0] === t.hole[1][0];
    const suited = t.hole[0][1] === t.hole[1][1];
    const allIn = deep < 0.15;
    const real = allIn ? 1 : (last ? 0.95 : 0.84) + (pair ? 0.06 : 0) + (suited ? 0.05 : 0) + (deep > 3 && (pair || suited) ? 0.05 : 0);
    const margin = eq * real - price + sticky * 0.8;
    const hard = 1 - clamp(Math.abs(margin) * 8, 0, 1);
    if (margin > 0.015 && (rank > 0.42 / few || allIn || price < 0.18)) return { action: 'call', amount: 0, hard };
    return this.pass(t, hard);
  }

  /** the big blind, from the blinds seen in this hand (the smallest full bet) */
  private bbGuess(t: YourTurn) { return Math.max(1, Math.min(...[t.minRaiseTo - (t.bet + t.toCall), 20].filter((v) => v > 0))); }

  private postflop(t: YourTurn, foes: number): Decision {
    const { aggro, bluff, trap, sticky, size } = this.style;
    const river = t.board.length === 5;
    const eq = this.equity(t.hole, t.board);
    const fair = 1 / (foes + 1);
    const last = this.inPosition();
    const r = this.rng();
    const r2 = this.rng();
    // "ahead" grows from 0 at a fair share of the pot to 1 at a sure win
    const ahead = (eq - fair) / (1 - fair);
    const potBet = (frac: number) => t.bet + t.toCall + (t.pot + t.toCall) * frac;

    if (t.canCheck) {
      if (!t.canRaise) return this.pass(t);
      const strong = ahead > 0.62;
      if (strong && !river && !this.trapping && !last && r < trap) { this.trapping = true; return { action: 'check', amount: 0, hard: 0 }; }
      // bet the good hands, bigger the better they are
      if (ahead > 0.3 && r < 0.45 + aggro * 0.5 + (strong ? 0.2 : 0)) return this.raise(t, potBet(clamp(size * (0.65 + ahead * 0.6) + (r2 - 0.5) * 0.2, 0.3, 1.25)));
      // carry on with the story of a raise before the flop, or take a pot nobody seems to want
      const mine = this.lastRaiser === this.me;
      const quiet = [...this.rivals].every(([s, x]) => s === this.me || x.folded || x.heat < 0.3);
      const draw = !river && eq > fair * 0.75;
      const chance = bluff * (foes === 1 ? 1 : foes === 2 ? 0.45 : 0.12) * ((mine ? 0.75 : 0.2) + (draw ? 0.35 : 0) + (last ? 0.2 : 0)) * (quiet ? 1 : 0.4) * (river ? 0.8 : 1);
      if (r2 < chance) return this.raise(t, potBet(clamp(size * 0.85 + (r - 0.5) * 0.15, 0.3, 1)), 0.3);
      return this.pass(t);
    }

    const price = t.toCall / (t.pot + t.toCall);
    if (t.canRaise) {
      const big = ahead > (this.trapping ? 0.5 : 0.6);
      if (big && (river || r > trap * 0.4) && r2 < 0.35 + aggro * 0.55) return this.raise(t, potBet(clamp(size + ahead * 0.3, 0.5, 1.3)), 0.3);
      // a raise with a draw, or against a small bet that looks weak
      const semi = !river && eq > 0.28 && eq < 0.5 && foes === 1 && r < bluff * aggro * 0.2;
      const steal = foes === 1 && last && price < 0.22 && eq < 0.35 && r < bluff * 0.1;
      if (semi || steal) return this.raise(t, potBet(size), 0.6);
    }
    // later cards may help (or hurt): a draw is worth a little more than its price before the river
    const ahead2 = !river && t.stack > t.pot && eq > 0.17 && eq < 0.4 ? 0.025 : 0;
    const margin = eq + ahead2 + sticky + (r - 0.5) * 0.03 - price;
    const hard = 1 - clamp(Math.abs(margin) * 7, 0, 1);
    if (margin > 0) return { action: 'call', amount: 0, hard };
    return this.pass(t, hard);
  }
}
