// A live table: seats, hand loop, turn timers, nonces and HEX move checks.
// I/O is injected through hooks, so tests can run it with tiny delays and no sockets.
import { randomBytes } from 'node:crypto';
import type { BotServerMsg, Card, HandSnapshot, PotResult, SeatInfo, TableSummary, WatchEvent } from '../../shared/protocol';
import { decodeMove } from '../../shared/movePacket';
import { Hand, type ActKind } from './hand';

export interface TableConfig {
  sb: number;
  bb: number;
  buyIn: number;
  seats: number;
  turnMs: number;
  /** pause after each action before the next turn, so spectators can follow */
  actionDelayMs: number;
  /** pause after dealing (hand start or a new street) before the next turn */
  streetDelayMs: number;
  /** pause after a hand ends before rebuys and seat cleanup */
  handEndDelayMs: number;
  betweenHandsMs: number;
  /** invalid moves allowed per turn before the bot is folded */
  maxStrikes: number;
  /** a person who lets this many turns in a row run out is stood up after the hand (0: never) */
  sitOutAfter?: number;
}

export interface BotIdentity {
  botId: string;
  botName: string;
  ownerId: string;
  ownerName: string;
  characterId: string;
  variant: number;
  modelUrl?: string;
  secret: string;
  /** a person at a people table: no automatic rebuy, stood up after timeouts */
  human?: boolean;
}

export interface HandRecord {
  handId: number;
  tableId: string;
  startedAt: number;
  endedAt: number;
  button: number;
  sb: number;
  bb: number;
  board: Card[];
  pots: PotResult[];
  players: { botId: string; seat: number; start: number; end: number; hole: Card[]; shown: boolean; handName?: string; unranked: boolean }[];
  actions: { seq: number; street: string; seat: number; action: string; amount: number; betTotal: number; timeout: boolean }[];
}

export interface TableHooks {
  nextHandId(): number;
  /** to spectators and every bot at the table */
  publish(ev: WatchEvent): void;
  /** private to one bot */
  toBot(botId: string, msg: BotServerMsg): void;
  /** private to an owner's spectator connections */
  toOwner(ownerId: string, ev: WatchEvent): void;
  ownerOnline(ownerId: string): boolean;
  handComplete(rec: HandRecord): void;
  rebuy(botId: string): void;
  seatChanged?(): void;
}

interface Seat {
  id: BotIdentity;
  stack: number;
  connected: boolean;
  leaving: boolean;
  /** turns in a row that ran out */
  timeouts: number;
  leaveReason?: string;
  /** when this seat was taken (the first person at a people table is its host) */
  joinedAt: number;
}

interface Turn {
  seat: number;
  turnSeq: number;
  nonce: string;
  deadline: number;
  strikes: number;
  timer: NodeJS.Timeout;
}

export class Table {
  private seats: (Seat | null)[];
  private hand: Hand | null = null;
  private button = -1;
  private turn: Turn | null = null;
  private turnSeq = 0;
  private timers = new Set<NodeJS.Timeout>();
  private starting = false;
  private unranked: number[] = [];
  private startedAt = 0;
  private actions: HandRecord['actions'] = [];
  private closed = false;

  constructor(readonly id: string, readonly name: string, private cfg: TableConfig, private hooks: TableHooks, readonly room: 'bots' | 'people' = 'bots') {
    this.seats = new Array(cfg.seats).fill(null);
  }

  // ------------------------------------------------------------------ queries
  seatOf(botId: string): number {
    return this.seats.findIndex((s) => s?.id.botId === botId);
  }

  /** stands up when the current hand is over */
  isLeaving(botId: string) {
    const i = this.seatOf(botId);
    return i >= 0 && !!this.seats[i]!.leaving;
  }

  get playerCount() { return this.seats.filter(Boolean).length; }
  /** people seated (not bots) */
  get peopleCount() { return this.seats.filter((s) => s?.id.human).length; }
  get freeSeats() { return this.seats.filter((s) => !s).length; }
  get currentHandId() { return this.hand?.handId ?? null; }

  seatInfo(seat: number): SeatInfo {
    const s = this.seats[seat]!;
    const stack = this.hand?.players.find((p) => p.seat === seat)?.stack ?? s.stack;
    return {
      seat, botId: s.id.botId, botName: s.id.botName, ownerId: s.id.ownerId, ownerName: s.id.ownerName,
      ownerOnline: this.hooks.ownerOnline(s.id.ownerId), botConnected: s.connected,
      characterId: s.id.characterId, variant: s.id.variant, stack, ...(s.id.modelUrl ? { modelUrl: s.id.modelUrl } : {}),
      ...(s.id.human ? { human: true } : {}),
    };
  }

  snapshot(): Extract<WatchEvent, { type: 'table_state' }> {
    const seats = this.seats.flatMap((s, i) => (s ? [this.seatInfo(i)] : []));
    let hand: HandSnapshot | undefined;
    if (this.hand) {
      const h = this.hand;
      hand = {
        handId: h.handId, button: h.button, board: [...h.board], pot: h.pot, unranked: [...this.unranked],
        players: h.players.map((p) => ({ seat: p.seat, stack: p.stack, startStack: p.start, bet: p.bet, folded: p.folded, allIn: p.allIn })),
        ...(this.turn ? { turn: { seat: this.turn.seat, deadline: this.turn.deadline } } : {}),
      };
    }
    return { type: 'table_state', tableId: this.id, name: this.name, sb: this.cfg.sb, bb: this.cfg.bb, seats, ...(hand ? { hand } : {}) };
  }

  summary(): TableSummary {
    return {
      tableId: this.id, name: this.name, sb: this.cfg.sb, bb: this.cfg.bb, seats: this.cfg.seats, players: this.playerCount, handId: this.currentHandId,
      room: this.room, ...(this.room === 'people' ? { people: this.peopleCount } : {}),
    };
  }

  /** hole cards of an owner's bots in the current hand (for a spectator who just connected) */
  ownerCards(ownerId: string): Extract<WatchEvent, { type: 'my_cards' }>[] {
    if (!this.hand) return [];
    return this.hand.players
      .filter((p) => this.seats[p.seat]?.id.ownerId === ownerId)
      .map((p) => ({ type: 'my_cards', handId: this.hand!.handId, seat: p.seat, cards: [p.hole[0], p.hole[1]] }));
  }

  // ------------------------------------------------------------------ seats
  /**
   * Which free seat to take first. At six seats, 1 and 4 are the two ends of the oval table; from
   * there the view from your own seat looks down the whole table, so people take an end seat first
   * and bots at a people table take the four side seats first, leaving the ends free for people.
   */
  private seatOrder(id: BotIdentity): number[] {
    const all = this.seats.map((_, i) => i);
    if (this.seats.length !== 6) return all;
    if (id.human) return [4, 1, 5, 0, 3, 2];
    if (this.room === 'people') return [5, 0, 3, 2, 4, 1];
    return all;
  }

  /** Seat a bot (in `want` if that seat is free), or reconnect it to its seat. Returns the seat or -1 if full. */
  join(id: BotIdentity, stack = this.cfg.buyIn, want?: number): number {
    const existing = this.seatOf(id.botId);
    if (existing >= 0) {
      const s = this.seats[existing]!;
      s.id = id;
      s.leaving = false;
      s.leaveReason = undefined;
      if (!s.connected) {
        s.connected = true;
        this.hooks.publish({ type: 'bot_status', botId: id.botId, connected: true });
      }
      this.resendPrivate(existing);
      this.maybeStart();
      return existing;
    }
    const seat = want !== undefined && want >= 0 && want < this.seats.length && !this.seats[want] ? want : this.seatOrder(id).find((i) => !this.seats[i]) ?? -1;
    if (seat < 0) return -1;
    this.seats[seat] = { id, stack, connected: true, leaving: false, timeouts: 0, joinedAt: Date.now() };
    this.hooks.publish({ type: 'seat_update', seat: this.seatInfo(seat) });
    this.hooks.seatChanged?.();
    this.maybeStart();
    return seat;
  }

  private inLiveHand(seat: number) {
    const p = this.hand?.players.find((x) => x.seat === seat);
    return !!p && this.hand!.state !== 'done';
  }

  leave(botId: string, reason = 'left') {
    const seat = this.seatOf(botId);
    if (seat < 0) return;
    if (this.inLiveHand(seat)) {
      this.seats[seat]!.leaving = true;
      this.seats[seat]!.leaveReason = reason;
      if (this.turn?.seat === seat) this.autoAct(seat, false);
      return;
    }
    this.removeSeat(seat, reason);
  }

  disconnect(botId: string) {
    const seat = this.seatOf(botId);
    if (seat < 0) return;
    const s = this.seats[seat]!;
    s.connected = false;
    this.hooks.publish({ type: 'bot_status', botId, connected: false });
    if (!this.inLiveHand(seat)) {
      this.removeSeat(seat, 'disconnected');
      return;
    }
    if (this.turn?.seat === seat) this.autoAct(seat, true);
  }

  private removeSeat(seat: number, reason: string) {
    const s = this.seats[seat]!;
    this.seats[seat] = null;
    this.hooks.publish({ type: 'seat_leave', seat });
    this.hooks.toBot(s.id.botId, { type: 'left', tableId: this.id, reason });
    this.hooks.seatChanged?.();
  }

  updateIdentity(botId: string, patch: Partial<BotIdentity>) {
    const seat = this.seatOf(botId);
    if (seat < 0) return;
    Object.assign(this.seats[seat]!.id, patch);
    this.hooks.publish({ type: 'seat_update', seat: this.seatInfo(seat) });
  }

  hasOwner(ownerId: string) {
    return this.seats.some((s) => s?.id.ownerId === ownerId);
  }

  setPresence(ownerId: string, online: boolean) {
    if (this.hasOwner(ownerId)) this.hooks.publish({ type: 'presence', ownerId, online });
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  // ------------------------------------------------------------------ hand loop
  private later(ms: number, fn: () => void) {
    if (this.closed) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private eligible(s: Seat | null): s is Seat {
    return !!s && s.connected && !s.leaving && s.stack > 0;
  }

  /** no new hand starts while held (the site's house bots are about to sit down) */
  private held = false;
  setHold(h: boolean) {
    if (this.held === h) return;
    this.held = h;
    if (!h) this.maybeStart();
  }
  get isHeld() { return this.held; }

  /**
   * People tables with one person: after a hand the next one waits until that person asks for it
   * (the Next hand button), so they can look at the board and the showdown as long as they like.
   */
  private nextWait: string | null = null;
  private lonePerson(): Seat | undefined {
    if (this.room !== 'people') return undefined;
    const people = this.seats.filter((s): s is Seat => this.eligible(s) && !!s.id.human);
    return people.length === 1 ? people[0] : undefined;
  }
  /** the next hand is waiting for this person */
  waitsFor(botId: string) { return !!this.nextWait && this.nextWait === botId && this.lonePerson()?.id.botId === botId; }
  private waiting() { return !!this.nextWait && this.lonePerson()?.id.botId === this.nextWait; }
  /** people tables: the first person to sit down who is still here; they choose the house bots */
  hostBotId(): string | undefined {
    if (this.room !== 'people') return undefined;
    let first: Seat | undefined;
    for (const s of this.seats) if (s?.id.human && !s.leaving && (!first || s.joinedAt < first.joinedAt)) first = s;
    return first?.id.botId;
  }

  /** Superfast: the house bots answer at once. Only while the person who asked is alone here. */
  private fastBy: string | null = null;
  setFast(botId: string, on: boolean) {
    if (on) this.fastBy = botId;
    else if (this.fastBy === botId) this.fastBy = null;
  }
  get fast() { return !!this.fastBy && this.lonePerson()?.id.botId === this.fastBy; }
  /** for that person: superfast on or off, or null when they are not alone here */
  fastFor(botId: string): boolean | null {
    return this.lonePerson()?.id.botId === botId ? this.fastBy === botId : null;
  }

  /** the person asks for the next hand */
  next(botId: string) {
    if (this.nextWait !== botId) return;
    this.nextWait = null;
    this.maybeStart();
  }

  private maybeStart() {
    if (this.hand || this.starting || this.held || this.waiting()) return;
    if (this.seats.filter((s) => this.eligible(s)).length < 2) return;
    this.starting = true;
    this.later(this.cfg.betweenHandsMs, () => {
      this.starting = false;
      if (!this.hand && !this.held && !this.waiting() && this.seats.filter((s) => this.eligible(s)).length >= 2) this.startHand();
    });
  }

  private nextEligible(from: number) {
    for (let k = 1; k <= this.seats.length; k++) {
      const i = (from + k + this.seats.length) % this.seats.length;
      if (this.eligible(this.seats[i])) return i;
    }
    return -1;
  }

  private startHand() {
    this.nextWait = null;
    this.button = this.nextEligible(this.button);
    const players = this.seats.flatMap((s, seat) => (this.eligible(s) ? [{ seat, botId: s.id.botId, stack: s.stack }] : []));
    const handId = this.hooks.nextHandId();
    const h = new Hand(handId, players, this.button, this.cfg.sb, this.cfg.bb);
    this.hand = h;
    this.startedAt = Date.now();
    this.actions = [];
    const byOwner = new Map<string, number[]>();
    for (const p of players) {
      const o = this.seats[p.seat]!.id.ownerId;
      byOwner.set(o, [...(byOwner.get(o) ?? []), p.seat]);
    }
    // same-owner rule (bot leaderboard); people tables rate people with ELO instead
    this.unranked = this.room === 'bots' ? [...byOwner.values()].filter((v) => v.length > 1).flat() : [];
    this.hooks.publish({ type: 'hand_start', handId, button: this.button, players: players.map((p) => ({ seat: p.seat, stack: p.stack })), unranked: this.unranked });
    h.start();
    for (const p of h.players) {
      const s = this.seats[p.seat]!;
      const ev: WatchEvent = { type: 'my_cards', handId, seat: p.seat, cards: [p.hole[0], p.hole[1]] };
      this.hooks.toBot(s.id.botId, ev);
      this.hooks.toOwner(s.id.ownerId, ev);
    }
    this.flush();
    this.later(this.cfg.streetDelayMs, () => this.step());
  }

  private flush() {
    const h = this.hand;
    if (!h) return;
    for (const ev of h.drain()) {
      if (ev.type === 'action') {
        this.actions.push({ seq: this.actions.length, street: h.street, seat: ev.seat, action: ev.action, amount: ev.amount, betTotal: ev.betTotal, timeout: !!ev.timeout });
      }
      this.hooks.publish(ev);
    }
  }

  /** move the hand forward until someone has to act or the hand is over */
  private step() {
    const h = this.hand;
    if (!h || this.turn) return;
    if (h.state === 'between') {
      h.advance();
      this.flush();
      this.later((h.state as Hand['state']) === 'done' ? 0 : this.cfg.streetDelayMs, () => this.step());
      return;
    }
    if (h.state === 'done') return this.finishHand();
    const seat = h.toAct;
    const s = this.seats[seat]!;
    if (!s.connected || s.leaving) return this.autoAct(seat, !s.connected);
    this.requestTurn(seat);
  }

  private requestTurn(seat: number) {
    const h = this.hand!;
    const L = h.legal();
    this.turnSeq = (this.turnSeq + 1) & 0xffff;
    const deadline = Date.now() + this.cfg.turnMs;
    const timer = this.later(this.cfg.turnMs, () => this.autoAct(seat, true))!;
    this.turn = { seat, turnSeq: this.turnSeq, nonce: randomBytes(16).toString('hex'), deadline, strikes: 0, timer };
    this.hooks.publish({ type: 'turn', handId: h.handId, seat, deadline, toCall: L.toCall, minRaiseTo: L.minRaiseTo });
    this.sendYourTurn();
  }

  private sendYourTurn() {
    const h = this.hand;
    const t = this.turn;
    if (!h || !t) return;
    const L = h.legal();
    const p = h.p(t.seat);
    this.hooks.toBot(this.seats[t.seat]!.id.botId, {
      type: 'your_turn', tableId: this.id, handId: h.handId, turnSeq: t.turnSeq, nonce: t.nonce,
      deadline: t.deadline, timeLimitMs: Math.max(0, t.deadline - Date.now()),
      toCall: L.toCall, canCheck: L.canCheck, canRaise: L.canRaise, minRaiseTo: L.minRaiseTo, maxRaiseTo: L.maxRaiseTo,
      pot: h.pot, board: [...h.board], stack: p.stack, bet: p.bet, hole: [p.hole[0], p.hole[1]],
    });
  }

  /** after a reconnect: the bot's cards and, if it is waiting on this bot, the turn again */
  private resendPrivate(seat: number) {
    const h = this.hand;
    if (!h) return;
    const p = h.players.find((x) => x.seat === seat);
    if (!p) return;
    this.hooks.toBot(this.seats[seat]!.id.botId, { type: 'my_cards', handId: h.handId, seat, cards: [p.hole[0], p.hole[1]] });
    if (this.turn?.seat === seat) this.sendYourTurn();
  }

  private endTurn() {
    if (this.turn) {
      clearTimeout(this.turn.timer);
      this.timers.delete(this.turn.timer);
    }
    this.turn = null;
  }

  private autoAct(seat: number, timeout: boolean) {
    const h = this.hand;
    if (!h || h.state !== 'betting' || h.toAct !== seat) return;
    this.endTurn();
    const s = this.seats[seat];
    if (s?.id.human && timeout && s.connected && !s.leaving && this.cfg.sitOutAfter && ++s.timeouts >= this.cfg.sitOutAfter) {
      s.leaving = true;
      s.leaveReason = 'sat out';
    }
    const L = h.legal();
    h.act(seat, L.canCheck ? 'check' : 'fold', 0, timeout);
    this.flush();
    this.later(this.cfg.actionDelayMs, () => this.step());
  }

  handleMove(botId: string, hex: string) {
    const seat = this.seatOf(botId);
    const h = this.hand;
    const t = this.turn;
    if (!h || !t || seat !== t.seat) {
      this.hooks.toBot(botId, { type: 'error', code: 'not_your_turn', message: 'there is no turn waiting for you' });
      return;
    }
    const s = this.seats[seat]!;
    const d = decodeMove(hex, s.id.secret, t.nonce);
    if (!d.ok) return this.strike(botId, d.code, d.message);
    if (d.move.handId !== h.handId || d.move.turnSeq !== t.turnSeq) {
      return this.strike(botId, 'stale_move', `move is for hand ${d.move.handId} turn ${d.move.turnSeq}, expected hand ${h.handId} turn ${t.turnSeq}`);
    }
    const r = h.act(seat, d.move.action as ActKind, d.move.amount);
    if (!r.ok) return this.strike(botId, r.code, r.message);
    const last = h.peek().find((e) => e.type === 'action' && e.seat === seat);
    this.endTurn();
    s.timeouts = 0;
    this.hooks.toBot(botId, { type: 'move_ok', handId: h.handId, turnSeq: t.turnSeq, action: last?.type === 'action' ? last.action : d.move.action, amount: last?.type === 'action' ? last.amount : 0 });
    this.flush();
    this.later(this.cfg.actionDelayMs, () => this.step());
  }

  private strike(botId: string, code: string, message: string) {
    const t = this.turn!;
    t.strikes++;
    const left = this.cfg.maxStrikes - t.strikes;
    this.hooks.toBot(botId, { type: 'error', code, message: left > 0 ? `${message} (${left} attempt${left === 1 ? '' : 's'} left this turn)` : `${message}; too many invalid moves, you are folded` });
    if (left <= 0) this.autoAct(t.seat, true);
  }

  private finishHand() {
    const h = this.hand!;
    this.flush();
    for (const p of h.players) {
      const s = this.seats[p.seat];
      if (s) s.stack = p.stack;
    }
    this.hooks.handComplete({
      handId: h.handId, tableId: this.id, startedAt: this.startedAt, endedAt: Date.now(), button: h.button, sb: h.sb, bb: h.bb,
      board: [...h.board], pots: h.pots, actions: this.actions,
      players: h.players.map((p) => ({
        botId: p.botId, seat: p.seat, start: p.start, end: p.stack, hole: [...p.hole], shown: p.shown,
        ...(p.handName ? { handName: p.handName } : {}), unranked: this.unranked.includes(p.seat),
      })),
    });
    const lone = this.lonePerson();
    if (lone) {
      this.nextWait = lone.id.botId;
      this.hooks.toOwner(lone.id.ownerId, { type: 'my_next' });
    }
    this.later(this.cfg.handEndDelayMs, () => {
      this.hand = null;
      this.unranked = [];
      this.seats.forEach((s, seat) => {
        if (!s) return;
        if (!s.connected) return this.removeSeat(seat, 'disconnected');
        if (s.leaving) return this.removeSeat(seat, s.leaveReason ?? 'left');
        if (s.stack === 0 && s.id.human) return this.removeSeat(seat, 'busted');
        if (s.stack === 0) {
          s.stack = this.cfg.buyIn;
          this.hooks.rebuy(s.id.botId);
          this.hooks.publish({ type: 'rebuy', seat, stack: s.stack });
        }
      });
      this.maybeStart();
    });
  }
}
