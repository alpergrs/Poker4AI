// One No-Limit Hold'em hand as a pure state machine: no timers, no I/O.
// The table drives it: start(), then act() while state === 'betting',
// advance() while state === 'between', until state === 'done'.
import { randomInt } from 'node:crypto';
import type { ActionKind, Card, PotResult, Street, WatchEvent } from '../../shared/protocol';
import { best7 } from '../../shared/evaluator';

export type ActKind = 'fold' | 'check' | 'call' | 'raise' | 'allin';

export interface HandPlayerIn {
  seat: number;
  botId: string;
  stack: number;
}

export interface HP extends HandPlayerIn {
  start: number;
  hole: Card[];
  bet: number;
  contrib: number;
  folded: boolean;
  allIn: boolean;
  /** acted since the last full raise; such a player may only call or fold after a short all-in */
  actedSinceFull: boolean;
  shown: boolean;
  handName?: string;
}

export interface Legal {
  seat: number;
  toCall: number;
  canCheck: boolean;
  canRaise: boolean;
  minRaiseTo: number;
  maxRaiseTo: number;
}

export type ActResult = { ok: true } | { ok: false; code: string; message: string };

export function newDeck(): Card[] {
  const d: Card[] = [];
  for (const r of '23456789TJQKA') for (const s of 'shdc') d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

type HandEvent = Extract<WatchEvent, { type: 'action' | 'street' | 'reveal' | 'showdown' | 'hand_end' }>;

export class Hand {
  readonly players: HP[];
  readonly board: Card[] = [];
  street: 'preflop' | Street = 'preflop';
  state: 'betting' | 'between' | 'done' = 'between';
  toAct = -1;
  currentBet = 0;
  minRaise: number;
  pots: PotResult[] = [];
  /** events produced since the last drain() */
  private out: HandEvent[] = [];
  private pending = new Set<number>();
  private deck: Card[];
  private sbSeat = -1;
  private bbSeat = -1;

  constructor(
    readonly handId: number,
    players: HandPlayerIn[],
    readonly button: number,
    readonly sb: number,
    readonly bb: number,
    deck?: Card[],
  ) {
    if (players.length < 2) throw new Error('a hand needs at least 2 players');
    this.players = [...players]
      .sort((a, b) => a.seat - b.seat)
      .map((p) => ({ ...p, start: p.stack, hole: [], bet: 0, contrib: 0, folded: false, allIn: false, actedSinceFull: false, shown: false }));
    if (!this.players.some((p) => p.seat === button)) throw new Error('button must be on a player in the hand');
    this.deck = deck ? [...deck] : newDeck();
    this.minRaise = bb;
  }

  p(seat: number): HP {
    const p = this.players.find((x) => x.seat === seat);
    if (!p) throw new Error('no player in seat ' + seat);
    return p;
  }

  /** players clockwise starting after `seat` */
  private after(seat: number): HP[] {
    const i = this.players.findIndex((p) => p.seat > seat);
    const k = i < 0 ? 0 : i;
    return [...this.players.slice(k), ...this.players.slice(0, k)];
  }

  private live() { return this.players.filter((p) => !p.folded); }
  /** the most any other player still in the hand has put in on this street */
  private bestOther(p: HP) { return Math.max(0, ...this.live().filter((q) => q !== p).map((q) => q.bet)); }
  private canAct() { return this.players.filter((p) => !p.folded && !p.allIn); }
  get pot() { return this.players.reduce((a, p) => a + p.contrib, 0); }
  get sbPosition() { return this.sbSeat; }
  get bbPosition() { return this.bbSeat; }

  /** events produced since the last drain(), without consuming them */
  peek(): readonly HandEvent[] {
    return this.out;
  }

  drain(): HandEvent[] {
    const o = this.out;
    this.out = [];
    return o;
  }

  private put(p: HP, amount: number) {
    const a = Math.min(amount, p.stack);
    p.stack -= a;
    p.bet += a;
    p.contrib += a;
    if (p.stack === 0) p.allIn = true;
    return a;
  }

  private emitAction(p: HP, action: ActionKind, amount: number, timeout?: boolean) {
    this.out.push({ type: 'action', handId: this.handId, seat: p.seat, action, amount, betTotal: p.bet, stack: p.stack, ...(timeout ? { timeout: true } : {}) });
  }

  start() {
    const headsUp = this.players.length === 2;
    const order = this.after(this.button);
    const sbP = headsUp ? this.p(this.button) : order[0];
    const bbP = headsUp ? order[0] : order[1];
    this.sbSeat = sbP.seat;
    this.bbSeat = bbP.seat;
    this.emitAction(sbP, 'post_sb', this.put(sbP, this.sb));
    this.emitAction(bbP, 'post_bb', this.put(bbP, this.bb));
    for (let r = 0; r < 2; r++) for (const p of order) p.hole.push(this.deck.pop()!);
    this.currentBet = this.bb;
    this.minRaise = this.bb;
    // preflop action starts left of the big blind (heads-up: the button/small blind)
    this.openRound(headsUp ? sbP.seat : this.after(bbP.seat)[0].seat);
  }

  /** set up a betting round; first = the first seat to consider */
  private openRound(first: number) {
    for (const p of this.players) p.actedSinceFull = false;
    this.pending = new Set(this.canAct().map((p) => p.seat));
    // nobody needs to act if at most one player can act and nobody has bet more than he has
    // (a big blind who is all-in for less than the blind does not make him add chips)
    const can = this.canAct();
    if (can.length === 0 || (can.length === 1 && can[0].bet >= this.bestOther(can[0]))) {
      this.pending.clear();
    }
    if (this.pending.size === 0) {
      this.state = 'between';
      this.toAct = -1;
      return;
    }
    this.state = 'betting';
    const ordered = [this.p(first), ...this.after(first).filter((p) => p.seat !== first)];
    this.toAct = ordered.find((p) => this.pending.has(p.seat))!.seat;
  }

  legal(): Legal {
    const p = this.p(this.toAct);
    const toCall = Math.min(this.currentBet - p.bet, p.stack);
    const maxRaiseTo = p.bet + p.stack;
    const othersCanAct = this.canAct().some((q) => q !== p);
    // after acting, only a full raise opens the betting again: one, or several short all-ins that
    // together come to one
    const reopened = !p.actedSinceFull || this.currentBet - p.bet >= this.minRaise;
    const canRaise = reopened && maxRaiseTo > this.currentBet && othersCanAct;
    return {
      seat: p.seat,
      toCall,
      canCheck: toCall === 0,
      canRaise,
      minRaiseTo: canRaise ? Math.min(maxRaiseTo, this.currentBet + this.minRaise) : 0,
      maxRaiseTo: canRaise ? maxRaiseTo : 0,
    };
  }

  /** Apply the action of the player to act. amount = total bet to raise to (for 'raise'). */
  act(seat: number, kind: ActKind, amount = 0, timeout = false): ActResult {
    if (this.state !== 'betting') return { ok: false, code: 'not_betting', message: 'no betting is open' };
    if (seat !== this.toAct) return { ok: false, code: 'not_your_turn', message: 'it is not your turn' };
    const p = this.p(seat);
    const L = this.legal();

    if (kind === 'call' && L.toCall === 0) kind = 'check'; // calling nothing is a check
    if (kind === 'allin') {
      // all-in is always accepted: it becomes a call when a raise is not possible or not allowed
      if (p.bet + p.stack <= this.currentBet || !L.canRaise) kind = 'call';
      else { kind = 'raise'; amount = p.bet + p.stack; }
    }

    let label: ActionKind;
    let put = 0;
    switch (kind) {
      case 'fold':
        p.folded = true;
        label = 'fold';
        break;
      case 'check':
        if (!L.canCheck) return { ok: false, code: 'cannot_check', message: `you must call ${L.toCall}, raise or fold` };
        label = 'check';
        break;
      case 'call':
        put = this.put(p, L.toCall);
        label = p.allIn ? 'allin' : 'call';
        break;
      case 'raise': {
        if (!L.canRaise) return { ok: false, code: 'cannot_raise', message: 'raising is not allowed for you now: call or fold' };
        if (!Number.isInteger(amount)) return { ok: false, code: 'bad_amount', message: 'amount must be a whole number of chips' };
        if (amount > L.maxRaiseTo) return { ok: false, code: 'bad_amount', message: `you can raise to at most ${L.maxRaiseTo}` };
        const allIn = amount === L.maxRaiseTo;
        if (amount < L.minRaiseTo && !allIn) return { ok: false, code: 'raise_too_small', message: `minimum raise is to ${L.minRaiseTo}` };
        const wasBet = this.currentBet;
        put = this.put(p, amount - p.bet);
        const raiseBy = p.bet - wasBet;
        if (raiseBy >= this.minRaise) {
          // full raise: reopens betting for everyone
          this.minRaise = raiseBy;
          for (const q of this.players) q.actedSinceFull = false;
        }
        this.currentBet = p.bet;
        this.pending = new Set(this.canAct().filter((q) => q !== p).map((q) => q.seat));
        label = p.allIn ? 'allin' : wasBet === 0 ? 'bet' : 'raise';
        break;
      }
      default:
        return { ok: false, code: 'bad_action', message: 'unknown action' };
    }
    p.actedSinceFull = true;
    this.pending.delete(seat);
    this.emitAction(p, label, put, timeout);
    this.afterAction();
    return { ok: true };
  }

  private afterAction() {
    if (this.live().length === 1) return this.finish();
    // drop players who can no longer act
    for (const s of [...this.pending]) {
      const q = this.p(s);
      if (q.folded || q.allIn) this.pending.delete(s);
    }
    // a lone remaining actor whose bet is matched has nothing to do
    const can = this.canAct();
    if (this.pending.size === 1 && can.length === 1 && can[0].bet >= this.bestOther(can[0])) this.pending.clear();
    if (this.pending.size === 0) {
      this.state = 'between';
      this.toAct = -1;
      return;
    }
    this.toAct = this.after(this.toAct).find((q) => this.pending.has(q.seat))!.seat;
  }

  private revealed = false;
  /** the board is running out after an all-in */
  get isRunout() { return this.revealed; }
  /** the betting is over with cards still to come: every hand goes face up before they are dealt */
  get mustReveal() {
    return this.state === 'between' && !this.revealed && this.street !== 'river' && this.live().length > 1 && this.canAct().length <= 1;
  }
  reveal() {
    if (!this.mustReveal) return;
    this.revealed = true;
    // chips nobody could call go back first, so the pot shown during the run-out is what is played for
    const back = this.returnUncalled();
    this.out.push({ type: 'reveal', handId: this.handId, reveals: this.live().map((p) => ({ seat: p.seat, cards: [p.hole[0], p.hole[1]] })), pot: this.pot, ...(back ? { back } : {}) });
  }

  /** the part of the biggest bet that nobody matched goes back to its player */
  private returnUncalled() {
    const [top, second] = [...this.players].sort((a, b) => b.contrib - a.contrib);
    const amount = top.contrib - second.contrib;
    if (amount <= 0) return undefined;
    top.contrib -= amount;
    top.stack += amount;
    top.bet -= Math.min(amount, top.bet);
    if (top.stack > 0) top.allIn = false;
    return { seat: top.seat, amount, betTotal: top.bet, stack: top.stack };
  }

  /** Deal the next street (or settle the showdown) after a betting round. */
  advance() {
    if (this.state !== 'between') throw new Error('advance() only between betting rounds');
    if (this.street === 'river') return this.finish();
    for (const p of this.players) p.bet = 0;
    this.currentBet = 0;
    this.minRaise = this.bb;
    const next: Record<string, [Street, number]> = { preflop: ['flop', 3], flop: ['turn', 1], turn: ['river', 1] };
    const [street, n] = next[this.street];
    this.deck.pop(); // burn
    for (let i = 0; i < n; i++) this.board.push(this.deck.pop()!);
    this.street = street;
    this.out.push({ type: 'street', handId: this.handId, street, board: [...this.board], pot: this.pot });
    this.openRound(this.after(this.button)[0].seat);
  }

  private finish() {
    this.state = 'done';
    this.toAct = -1;
    this.returnUncalled();
    const live = this.live();
    if (live.length === 1) {
      this.pots = [{ amount: this.pot, winners: [{ seat: live[0].seat, amount: this.pot }] }];
    } else {
      // run out the board if players were all-in before the river
      while (this.board.length < 5) {
        this.deck.pop();
        const n = this.board.length === 0 ? 3 : 1;
        for (let i = 0; i < n; i++) this.board.push(this.deck.pop()!);
        this.street = this.board.length === 3 ? 'flop' : this.board.length === 4 ? 'turn' : 'river';
        this.out.push({ type: 'street', handId: this.handId, street: this.street as Street, board: [...this.board], pot: this.pot });
      }
      for (const p of live) {
        p.shown = true;
        p.handName = best7([...p.hole, ...this.board]).name;
      }
      this.out.push({ type: 'showdown', handId: this.handId, reveals: live.map((p) => ({ seat: p.seat, cards: [p.hole[0], p.hole[1]], handName: p.handName! })) });
      this.pots = this.sidePots();
    }
    for (const pot of this.pots) for (const w of pot.winners) this.p(w.seat).stack += w.amount;
    this.out.push({ type: 'hand_end', handId: this.handId, pots: this.pots, stacks: this.players.map((p) => ({ seat: p.seat, stack: p.stack })) });
  }

  private sidePots(): PotResult[] {
    const levels = [...new Set(this.live().map((p) => p.contrib))].sort((a, b) => a - b);
    const clockwise = this.after(this.button);
    const result: PotResult[] = [];
    let prev = 0;
    for (const lvl of levels) {
      const amount = this.players.reduce((a, p) => a + Math.max(0, Math.min(p.contrib, lvl) - prev), 0);
      const eligible = this.live().filter((p) => p.contrib >= lvl);
      prev = lvl;
      if (amount === 0) continue;
      const scored = eligible.map((p) => ({ p, h: best7([...p.hole, ...this.board]) }));
      const top = Math.max(...scored.map((x) => x.h.score));
      const winners = scored.filter((x) => x.h.score === top).sort((a, b) => clockwise.indexOf(a.p) - clockwise.indexOf(b.p));
      const share = Math.floor(amount / winners.length);
      const odd = amount - share * winners.length;
      result.push({ amount, handName: winners[0].h.name, winners: winners.map((w, i) => ({ seat: w.p.seat, amount: share + (i < odd ? 1 : 0) })) });
    }
    // chips above the highest live contribution (should not happen after the refund) go to the last pot
    const leftover = this.pot - result.reduce((a, p) => a + p.amount, 0);
    if (leftover > 0 && result.length) {
      result[result.length - 1].amount += leftover;
      result[result.length - 1].winners[0].amount += leftover;
    }
    return result;
  }
}
