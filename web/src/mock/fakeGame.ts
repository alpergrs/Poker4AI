// Mock table: plays plausible NLHE hands between 6 fake bots and emits the same
// WatchEvents the real server will send. Mock-grade rules; the real engine lives on the server.
import type { ActionKind, DataSource, LeaderRow, PotResult, SeatInfo, Street, WatchEvent } from '../../../shared/protocol';
import { best7, cardRank } from '../../../shared/evaluator';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** playback speed of the mock: 0.5 = half speed. The 10 s turn deadline stays real time. */
const PACE = 0.5;
const wait = (ms: number) => sleep(ms / PACE);
const rnd = Math.random;
const BUYIN = 2000;

function newDeck(): string[] {
  const d: string[] = [];
  for (const r of '23456789TJQKA') for (const s of 'shdc') d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

interface P {
  info: SeatInfo;
  hole: string[];
  bet: number;
  contrib: number;
  folded: boolean;
  allIn: boolean;
  inHand: boolean;
  start: number;
}

export interface MockBot {
  botName: string;
  ownerName: string;
  characterId: string;
  variant: number;
  stack: number;
}

type Scenario = 'normal' | 'shove' | 'split';

export class FakeGame implements DataSource {
  private subs: ((e: WatchEvent) => void)[] = [];
  private seats: P[];
  private handId = 1041;
  private button = -1;
  private sb = 10;
  private bb = 20;
  private turnMs = 10000;
  private board: string[] = [];
  private stats = new Map<string, { hands: number; points: number; rebuys: number }>();
  private reconnectAt = new Map<string, number>();
  private me = 'alper';

  constructor(bots: MockBot[]) {
    this.seats = bots.map((b, i) => ({
      info: {
        seat: i,
        botId: 'b' + i,
        botName: b.botName,
        ownerId: b.ownerName.toLowerCase(),
        ownerName: b.ownerName,
        ownerOnline: b.ownerName === 'Alper' || i % 3 !== 2,
        botConnected: true,
        characterId: b.characterId,
        variant: b.variant,
        stack: b.stack,
      },
      hole: [], bet: 0, contrib: 0, folded: false, allIn: false, inHand: false, start: 0,
    }));
    for (const p of this.seats) this.stats.set(p.info.botId, { hands: 0, points: 0, rebuys: 0 });
  }

  subscribe(cb: (e: WatchEvent) => void) {
    this.subs.push(cb);
    cb({
      type: 'table_state', tableId: 't1', name: 'Table Alpha', sb: this.sb, bb: this.bb,
      seats: this.seats.map((p) => ({ ...p.info })),
    });
  }

  async leaderboard(): Promise<LeaderRow[]> {
    return this.seats
      .map((p) => {
        const s = this.stats.get(p.info.botId)!;
        return {
          botId: p.info.botId, botName: p.info.botName, ownerName: p.info.ownerName,
          ownerOnline: p.info.ownerOnline, characterId: p.info.characterId,
          hands: s.hands, points: s.points, rebuys: s.rebuys,
          bb100: s.hands ? (s.points / this.bb / s.hands) * 100 : 0,
        };
      })
      .sort((a, b) => b.points - a.points);
  }

  setCharacter(botId: string, characterId: string, variant: number) {
    const p = this.seats.find((s) => s.info.botId === botId);
    if (!p) return;
    p.info.characterId = characterId;
    p.info.variant = variant;
    this.emit({ type: 'seat_update', seat: { ...p.info } });
  }

  start() {
    void this.loop();
    setInterval(() => this.togglePresence(), 8000);
  }

  private emit(e: WatchEvent) {
    for (const s of this.subs) s(e);
  }

  private togglePresence() {
    const owners = [...new Set(this.seats.map((p) => p.info.ownerId))].filter((o) => o !== 'alper');
    const o = owners[Math.floor(rnd() * owners.length)];
    const online = !this.seats.find((p) => p.info.ownerId === o)!.info.ownerOnline;
    for (const p of this.seats) if (p.info.ownerId === o) p.info.ownerOnline = online;
    this.emit({ type: 'presence', ownerId: o, online });
  }

  private async loop() {
    await wait(1200);
    for (;;) {
      await this.playHand();
      await wait(3200);
    }
  }

  private next(from: number, pred: (p: P) => boolean): number {
    for (let k = 1; k <= this.seats.length; k++) {
      const i = (from + k + this.seats.length) % this.seats.length;
      if (pred(this.seats[i])) return i;
    }
    return -1;
  }

  private canAct = (p: P) => p.inHand && !p.folded && !p.allIn;
  private live = (p: P) => p.inHand && !p.folded;

  private async playHand() {
    // reconnect bots whose break is over, occasionally drop one
    for (const [botId, at] of this.reconnectAt) {
      if (this.handId >= at) {
        const p = this.seats.find((s) => s.info.botId === botId)!;
        p.info.botConnected = true;
        this.reconnectAt.delete(botId);
        this.emit({ type: 'bot_status', botId, connected: true });
      }
    }

    const eligible = (p: P) => p.info.botConnected && p.info.stack > 0;
    if (this.seats.filter(eligible).length < 2) return;
    this.handId++;
    const handId = this.handId;
    this.button = this.next(this.button, eligible);
    for (const p of this.seats) {
      Object.assign(p, { hole: [], bet: 0, contrib: 0, folded: false, allIn: false, inHand: eligible(p), start: p.info.stack });
    }
    const players = this.seats.filter((p) => p.inHand);
    const headsUp = players.length === 2;
    const sbSeat = headsUp ? this.button : this.next(this.button, (p) => p.inHand);
    const bbSeat = this.next(sbSeat, (p) => p.inHand);

    const byOwner = new Map<string, number[]>();
    for (const p of players) byOwner.set(p.info.ownerId, [...(byOwner.get(p.info.ownerId) ?? []), p.info.seat]);
    const unranked = [...byOwner.values()].filter((s) => s.length > 1).flat();

    const scenario: Scenario = handId % 5 === 0 ? 'split' : handId % 4 === 1 ? 'shove' : 'normal';
    let deck = newDeck();
    let preset: string[] = [];
    if (scenario === 'split') {
      preset = ['As', 'Kd', 'Qh', 'Jc', 'Ts'];
      deck = deck.filter((c) => !preset.includes(c));
    }
    this.board = [];

    this.emit({ type: 'hand_start', handId, button: this.button, players: players.map((p) => ({ seat: p.info.seat, stack: p.info.stack })), unranked });
    await wait(700);
    this.post(handId, sbSeat, this.sb, 'post_sb');
    this.post(handId, bbSeat, this.bb, 'post_bb');
    for (let r = 0; r < 2; r++) for (const p of players) p.hole.push(deck.pop()!);
    // the signed-in owner (Alper in the mock) receives his own bots' hole cards
    for (const p of players) {
      if (p.info.ownerId === this.me) this.emit({ type: 'my_cards', handId, seat: p.info.seat, cards: [p.hole[0], p.hole[1]] });
    }
    await wait(1400);

    await this.bettingRound(handId, headsUp ? sbSeat : this.next(bbSeat, (p) => p.inHand), this.bb, scenario);

    const streets: [Street, number][] = [['flop', 3], ['turn', 1], ['river', 1]];
    for (const [street, n] of streets) {
      if (this.seats.filter(this.live).length <= 1) break;
      for (const p of this.seats) p.bet = 0;
      for (let i = 0; i < n; i++) this.board.push(preset.length ? preset.shift()! : deck.pop()!);
      this.emit({ type: 'street', handId, street, board: [...this.board], pot: this.pot() });
      await wait(1300);
      if (this.seats.filter(this.canAct).length >= 2) {
        await this.bettingRound(handId, this.next(this.button, (p) => p.inHand), 0, scenario);
      } else {
        await wait(900);
      }
    }

    // return an uncalled bet
    const contribs = this.seats.filter((p) => p.inHand).map((p) => p.contrib).sort((a, b) => b - a);
    const top = this.seats.find((p) => p.inHand && p.contrib === contribs[0] && !p.folded);
    if (top && contribs[0] > contribs[1]) {
      const back = contribs[0] - contribs[1];
      top.contrib -= back;
      top.info.stack += back;
    }

    const live = this.seats.filter(this.live);
    let pots: PotResult[];
    if (live.length === 1) {
      pots = [{ amount: this.pot(), winners: [{ seat: live[0].info.seat, amount: this.pot() }] }];
    } else {
      // run out the board if everyone is all-in early
      while (this.board.length < 5) this.board.push(preset.length ? preset.shift()! : deck.pop()!);
      const reveals = live.map((p) => ({ seat: p.info.seat, cards: [p.hole[0], p.hole[1]] as [string, string], handName: best7([...p.hole, ...this.board]).name }));
      this.emit({ type: 'showdown', handId, reveals });
      await wait(2200);
      pots = this.sidePots();
    }
    for (const pot of pots) for (const w of pot.winners) this.seats[w.seat].info.stack += w.amount;
    this.emit({ type: 'hand_end', handId, pots, stacks: players.map((p) => ({ seat: p.info.seat, stack: p.info.stack })) });

    for (const p of players) {
      const s = this.stats.get(p.info.botId)!;
      s.hands++;
      const delta = p.info.stack - p.start;
      s.points += unranked.includes(p.info.seat) && delta > 0 ? 0 : delta; // same-owner rule
    }
    await wait(1800);
    for (const p of players) {
      if (p.info.stack === 0) {
        p.info.stack = BUYIN;
        this.stats.get(p.info.botId)!.rebuys++;
        this.emit({ type: 'rebuy', seat: p.info.seat, stack: BUYIN });
      }
    }
    if (rnd() < 0.15 && this.reconnectAt.size === 0) {
      const cand = this.seats.filter((p) => p.info.ownerId !== 'alper');
      const p = cand[Math.floor(rnd() * cand.length)];
      p.info.botConnected = false;
      this.reconnectAt.set(p.info.botId, this.handId + 2);
      this.emit({ type: 'bot_status', botId: p.info.botId, connected: false });
    }
  }

  private pot() {
    return this.seats.reduce((a, p) => a + p.contrib, 0);
  }

  private post(handId: number, seat: number, amt: number, action: ActionKind) {
    const p = this.seats[seat];
    const a = Math.min(amt, p.info.stack);
    p.info.stack -= a;
    p.bet += a;
    p.contrib += a;
    if (p.info.stack === 0) p.allIn = true;
    this.emit({ type: 'action', handId, seat, action, amount: a, betTotal: p.bet, stack: p.info.stack });
  }

  private strength(p: P): number {
    if (this.board.length === 0) {
      const [a, b] = p.hole.map(cardRank).sort((x, y) => y - x);
      let s = a === b ? 0.5 + a / 28 : (a + b) / 32;
      if (p.hole[0][1] === p.hole[1][1]) s += 0.05;
      return Math.min(1, s);
    }
    return Math.min(1, 0.22 + best7([...p.hole, ...this.board]).category * 0.16 + rnd() * 0.08);
  }

  private async bettingRound(handId: number, start: number, currentBetIn: number, scenario: Scenario) {
    let currentBet = Math.max(currentBetIn, ...this.seats.map((p) => p.bet));
    let minRaise = this.bb;
    let pending = new Set(this.seats.filter(this.canAct).map((p) => p.info.seat));
    let i = start;
    let guard = 0;
    while (pending.size > 0 && guard++ < 60) {
      if (this.seats.filter(this.live).length <= 1) return;
      const p = this.seats[i];
      i = (i + 1) % this.seats.length;
      if (!pending.has(p.info.seat)) continue;
      const othersCanAct = this.seats.filter((q) => q !== p && this.canAct(q)).length;
      if (othersCanAct === 0 && p.bet >= currentBet) { pending.delete(p.info.seat); continue; }

      const toCall = Math.min(currentBet - p.bet, p.info.stack);
      const now = Date.now();
      this.emit({ type: 'turn', handId, seat: p.info.seat, deadline: now + this.turnMs, toCall, minRaiseTo: currentBet + minRaise });

      const timeout = rnd() < 0.03;
      let kind: ActionKind;
      let raiseTo = 0;
      if (timeout) {
        await sleep(this.turnMs);
        kind = toCall === 0 ? 'check' : 'fold';
      } else {
        await wait(450 + rnd() * 1100);
        [kind, raiseTo] = this.decide(p, toCall, currentBet, minRaise, scenario);
      }

      let amt = 0;
      if (kind === 'fold') p.folded = true;
      else if (kind === 'call') amt = toCall;
      else if (kind === 'bet' || kind === 'raise') amt = Math.min(raiseTo - p.bet, p.info.stack);
      else if (kind === 'allin') amt = p.info.stack;
      p.info.stack -= amt;
      p.bet += amt;
      p.contrib += amt;
      if (amt > 0 && p.info.stack === 0) { p.allIn = true; kind = 'allin'; }
      pending.delete(p.info.seat);
      if (p.bet > currentBet) {
        const raise = p.bet - currentBet;
        if (raise >= minRaise) minRaise = raise;
        currentBet = p.bet;
        pending = new Set(this.seats.filter((q) => q !== p && this.canAct(q)).map((q) => q.info.seat));
      }
      this.emit({ type: 'action', handId, seat: p.info.seat, action: kind, amount: amt, betTotal: p.bet, stack: p.info.stack, timeout: timeout || undefined });
    }
  }

  private decide(p: P, toCall: number, currentBet: number, minRaise: number, scenario: Scenario): [ActionKind, number] {
    const s = this.strength(p);
    const r = rnd();
    const pot = this.pot();
    const round10 = (x: number) => Math.max(this.bb, Math.round(x / 10) * 10);
    if (scenario === 'split') return [toCall === 0 ? 'check' : 'call', 0];
    const aggr = scenario === 'shove' ? 0.45 : 0.035;
    if (toCall === 0) {
      if (r < aggr * s) return ['allin', 0];
      if (r < 0.12 + 0.3 * s) return [currentBet === 0 ? 'bet' : 'raise', currentBet + round10(Math.max(minRaise, pot * (0.5 + rnd() * 0.5)))];
      return ['check', 0];
    }
    const odds = toCall / (pot + toCall);
    if (s < odds + 0.12 && rnd() < 0.7 && scenario !== 'shove') return ['fold', 0];
    if (scenario === 'shove' && s < 0.35 && rnd() < 0.5) return ['fold', 0];
    if (r < aggr * s) return ['allin', 0];
    if (r < 0.16 * s) return ['raise', currentBet + round10(Math.max(minRaise, currentBet * (1.5 + rnd())))];
    return ['call', 0];
  }

  private sidePots(): PotResult[] {
    const inHand = this.seats.filter((p) => p.inHand);
    const levels = [...new Set(inHand.filter((p) => !p.folded).map((p) => p.contrib))].sort((a, b) => a - b);
    const result: PotResult[] = [];
    let prev = 0;
    for (const lvl of levels) {
      const amount = inHand.reduce((a, p) => a + Math.max(0, Math.min(p.contrib, lvl) - prev), 0);
      const eligible = inHand.filter((p) => !p.folded && p.contrib >= lvl);
      prev = lvl;
      if (amount === 0) continue;
      const scored = eligible.map((p) => ({ p, h: best7([...p.hole, ...this.board]) }));
      const bestScore = Math.max(...scored.map((x) => x.h.score));
      const winners = scored.filter((x) => x.h.score === bestScore);
      // order winners clockwise from the button for the odd chip
      winners.sort((a, b) => ((a.p.info.seat - this.button + 6) % 6) - ((b.p.info.seat - this.button + 6) % 6));
      const share = Math.floor(amount / winners.length);
      const odd = amount - share * winners.length;
      result.push({
        amount,
        handName: winners[0].h.name,
        winners: winners.map((w, k) => ({ seat: w.p.info.seat, amount: share + (k === 0 ? odd : 0) })),
      });
    }
    // chips above the highest live contribution (folded over-bets) go to the last pot
    const leftover = inHand.reduce((a, p) => a + p.contrib, 0) - result.reduce((a, p) => a + p.amount, 0);
    if (leftover > 0 && result.length) {
      const last = result[result.length - 1];
      last.amount += leftover;
      last.winners[0].amount += leftover;
    }
    return result;
  }
}
