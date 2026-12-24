// People tables: signed-in people play, not bots. Each person has their own chips (kept between
// visits) and an ELO rating that moves only when other people are at the table. See elo.ts.
//
// A person sits on a hidden "player" seat identity (a bots row with kind 'player'), so the
// table engine, hand history and house bots work exactly as for bots. The person's moves come
// from the web page over HTTP; this file signs them with the seat's secret and gives them to the
// table like any other move.
import { randomBytes } from 'node:crypto';
import { encodeMove, type MoveAction } from '../../shared/movePacket';
import type { BotServerMsg, WatchEvent } from '../../shared/protocol';
import { CHARACTER_IDS } from '../../shared/characters';
import type { HandRecord, Table } from '../engine/table';
import type { Config } from './config';
import type { BotRow, Db, PlayerRow, UserRow } from './db';
import type { Conn, Lobby } from './lobby';
import { K, START_ELO, bustLoss, doubleGain, milestonesPassed, share } from './elo';

type YourTurn = Extract<BotServerMsg, { type: 'your_turn' }>;

export class PlayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const ACTIONS: readonly MoveAction[] = ['fold', 'check', 'call', 'raise', 'allin'];

export class People {
  /** userId -> the server-side connection of their seat */
  private conns = new Map<string, Conn>();
  /** userId -> the turn waiting for them */
  private turns = new Map<string, { msg: YourTurn; seat: number; tableId: string }>();
  /** userId -> table they sit down at as soon as a seat is free */
  private waiting = new Map<string, string>();
  /** userId -> table they move to after this hand (fewer tables when people fit in fewer) */
  private moving = new Map<string, string>();
  /** userId -> timer that stands them up when all their pages stay closed */
  private offline = new Map<string, NodeJS.Timeout>();
  /** people who were seated when the server stopped: they get a seat again when their page is back */
  private returning = new Map<string, { until: number; fast: boolean }>();
  /** somebody got their seat back at this table: the house bots need not wait */
  onReturn?: (tableId: string) => void;
  /** messages to a seat during handleMove, so the HTTP answer can say what happened */
  private capture: BotServerMsg[] | null = null;
  private tick: NodeJS.Timeout;
  private closed = false;
  private listener = () => queueMicrotask(() => { if (!this.closed) this.balance(); });

  constructor(private cfg: Config, private db: Db, private lobby: Lobby) {
    lobby.onHandComplete = (rec) => this.settle(rec);
    lobby.onPresence = (userId, online) => this.presence(userId, online);
    lobby.onWatch = (conn) => {
      const t = conn.userId && this.turns.get(conn.userId);
      if (t && t.tableId === conn.tableId) conn.send(this.turnEvent(t));
    };
    for (const p of db.playersSeated()) {
      let fast = false;
      try { fast = !!JSON.parse(p.seat_state ?? '{}').fast; } catch { /* only a nicety */ }
      this.returning.set(p.user_id, { until: Date.now() + cfg.people.returnMs, fast });
    }
    lobby.seatListeners.add(this.listener);
    this.tick = setInterval(() => this.balance(), 1000);
  }

  close() {
    this.closed = true;
    clearInterval(this.tick);
    this.lobby.seatListeners.delete(this.listener);
    this.lobby.onPresence = this.lobby.onHandComplete = this.lobby.onWatch = undefined;
    for (const t of this.offline.values()) clearTimeout(t);
  }

  private get seats() { return this.cfg.people.table.seats; }
  private get buyIn() { return this.cfg.people.table.buyIn; }

  // ------------------------------------------------------------------ accounts
  /** the person's chips and rating, and their hidden seat identity; made on first use */
  ensure(u: UserRow): { p: PlayerRow; b: BotRow } {
    let p = this.db.player(u.id);
    if (!p) {
      const b: BotRow = {
        id: 'pl_' + randomBytes(6).toString('hex'), user_id: u.id, name: '~' + u.id, secret: randomBytes(32).toString('hex'),
        character_id: CHARACTER_IDS[Math.floor(Math.random() * CHARACTER_IDS.length)], variant: 0, model_hash: null, rebuys: 0,
        created: Date.now(), kind: 'player',
      };
      this.db.createBot(b);
      p = { user_id: u.id, bot_id: b.id, chips: this.buyIn, elo: START_ELO, next_milestone: this.buyIn * 2, busted_at: null, refills: 0, hands: 0, created: Date.now() };
      this.db.createPlayer(p);
    }
    return { p, b: this.db.bot(p.bot_id)! };
  }

  state(u: UserRow) {
    const { p, b } = this.ensure(u);
    const t = this.lobby.tableOf(b.id);
    const seat = t ? t.seatOf(b.id) : -1;
    const chips = t && seat >= 0 ? t.seatInfo(seat).stack : p.chips;
    const refillInMs = p.chips === 0 && p.busted_at ? Math.max(0, p.busted_at + this.cfg.people.refillCooldownMs - Date.now()) : 0;
    const turn = this.turns.get(u.id);
    return {
      player: {
        botId: b.id, name: u.name, characterId: b.character_id, variant: b.variant, chips, elo: p.elo,
        nextMilestone: p.next_milestone, refills: p.refills, hands: p.hands,
      },
      seat: t && seat >= 0 ? { tableId: t.id, tableName: t.name, seat, leaving: t.isLeaving(b.id), moving: this.moving.has(u.id) } : null,
      waitingFor: this.waiting.get(u.id) ?? this.moving.get(u.id) ?? null,
      returning: this.returning.has(u.id),
      canRefill: !t && p.chips === 0 && refillInMs === 0,
      refillInMs,
      turn: turn ? this.turnEvent(turn) : null,
      next: !!t && t.waitsFor(b.id),
      opponents: t ? t.opponentsOf(b.id) : 0,
      host: !!t && t.hostBotId() === b.id,
      fast: t ? t.fastFor(b.id) : null,
      history: this.db.eloEvents(u.id, 15).map((e) => ({ at: e.at, delta: e.delta, kind: e.kind, handId: e.hand_id, detail: e.detail })),
      rules: {
        buyIn: this.buyIn, turnMs: this.cfg.people.table.turnMs, aloneTurnMs: this.cfg.people.table.aloneTurnMs ?? 0, refillCooldownMs: this.cfg.people.refillCooldownMs,
        dailyPairCap: this.cfg.people.dailyPairCap, k: K, startElo: START_ELO, sitOutAfter: this.cfg.people.table.sitOutAfter ?? 0,
      },
    };
  }

  ratings() {
    return this.db.ratings().map((r) => ({ ...r, online: this.lobby.isOnline(r.userId) }));
  }

  // ------------------------------------------------------------------ sitting and leaving
  sit(u: UserRow) {
    const { p, b } = this.ensure(u);
    const cur = this.lobby.tableOf(b.id);
    if (cur) {
      // Stay, or back from a short absence: take the seat again (a move to another table still happens)
      if (!this.moving.has(u.id)) {
        this.lobby.join(b);
        this.remember(u.id, cur);
      }
      return;
    }
    this.returning.delete(u.id);
    if (this.waiting.has(u.id) || this.moving.has(u.id)) return;
    if (p.chips <= 0) throw new PlayError(400, 'no_chips', 'you have no chips left: refill first');
    const t = this.pickTable();
    if (!t) throw new PlayError(503, 'tables_full', 'every people table is full, try again in a minute');
    this.place(u.id, b, t);
    // sat down from somewhere without an open page (an API call): the grace timer starts now
    if (!this.lobby.isOnline(u.id)) this.presence(u.id, false);
  }

  leave(u: UserRow) {
    const { b } = this.ensure(u);
    const seated = !!this.lobby.tableOf(b.id);
    this.returning.delete(u.id);
    // they want to go: a restart must not sit them down again
    this.db.updatePlayer(u.id, { seat_state: null });
    this.waiting.delete(u.id);
    this.moving.delete(u.id);
    // "you stand up when this hand is over": they still play it
    this.lobby.leave(b.id, 'left', true);
    // seated and out of a hand: the table answers with 'left' at once; in a hand: after it
    if (!seated) this.notify(u.id, 'left');
    else if (this.lobby.tableOf(b.id)) this.notify(u.id, 'leaving');
  }

  refill(u: UserRow) {
    const { p, b } = this.ensure(u);
    if (this.lobby.tableOf(b.id)) throw new PlayError(400, 'seated', 'you are still at a table');
    if (p.chips > 0) throw new PlayError(400, 'has_chips', 'you can refill only when your chips are gone');
    const left = p.busted_at ? p.busted_at + this.cfg.people.refillCooldownMs - Date.now() : 0;
    if (left > 0) throw new PlayError(429, 'cooldown', `you can refill in ${Math.ceil(left / 1000)} seconds`);
    this.db.updatePlayer(u.id, { chips: this.buyIn, next_milestone: this.buyIn * 2, busted_at: null, refills: p.refills + 1 });
  }

  /** a person's move from the page: sign it with the seat's secret and give it to the table */
  move(u: UserRow, action: string, amount: number, handId?: number) {
    const { b } = this.ensure(u);
    if (!(ACTIONS as readonly string[]).includes(action)) throw new PlayError(400, 'bad_action', `action must be one of ${ACTIONS.join(', ')}`);
    const turn = this.turns.get(u.id);
    const t = this.lobby.tableOf(b.id);
    if (!turn || !t || t.id !== turn.tableId || (handId !== undefined && handId !== turn.msg.handId)) throw new PlayError(409, 'not_your_turn', 'it is not your turn');
    const hex = encodeMove({ action: action as MoveAction, amount: Math.max(0, Math.floor(amount || 0)), handId: turn.msg.handId, turnSeq: turn.msg.turnSeq }, b.secret, turn.msg.nonce);
    this.capture = [];
    let got: BotServerMsg[];
    try {
      t.handleMove(b.id, hex);
    } finally {
      got = this.capture;
      this.capture = null;
    }
    const err = got.find((m) => m.type === 'error');
    if (err && err.type === 'error') throw new PlayError(400, err.code, err.message);
    const ok = got.find((m) => m.type === 'move_ok');
    return ok && ok.type === 'move_ok' ? { action: ok.action, amount: ok.amount } : { action, amount };
  }

  /** Superfast on or off: house bots answer at once, while this person is alone at the table */
  fast(u: UserRow, on: boolean) {
    const { b } = this.ensure(u);
    const t = this.lobby.tableOf(b.id);
    if (!t || t.fastFor(b.id) === null) throw new PlayError(400, 'not_alone', 'superfast works only while you are the only person at your table');
    t.setFast(b.id, on);
    this.remember(u.id, t);
  }

  /** the table where this person is the host (the first person to sit down there) */
  hostTable(u: UserRow) {
    const { b } = this.ensure(u);
    const t = this.lobby.tableOf(b.id);
    if (!t || t.hostBotId() !== b.id) throw new PlayError(403, 'not_host', 'only the first person at the table can choose the bots');
    return t;
  }

  /** the only person at the table asks for the next hand (it starts when the bots sit, if they are due) */
  next(u: UserRow, botsDue = false) {
    const { b } = this.ensure(u);
    const t = this.lobby.tableOf(b.id);
    if (!t?.waitsFor(b.id)) return;
    if (!t.opponentsOf(b.id) && !botsDue) throw new PlayError(400, 'nobody', 'nobody to play against yet');
    t.next(b.id);
  }

  /** the people table with the most people that still has room for one more, or a new one */
  private pickTable(exclude?: Table, create = true): Table | undefined {
    const incoming = (t: Table) => [...this.waiting.values(), ...this.moving.values()].filter((id) => id === t.id).length;
    const load = (t: Table) => t.peopleCount + incoming(t);
    const open = this.lobby.roomTables('people').filter((t) => t !== exclude && load(t) < this.seats).sort((a, b) => load(b) - load(a));
    if (open[0]) return open[0];
    if (!create || this.lobby.roomTables('people').length >= this.cfg.people.maxTables) return undefined;
    return this.lobby.createTable('people');
  }

  /** seat now, or wait for a seat while a house bot stands up after this hand */
  private place(userId: string, b: BotRow, t: Table) {
    if (!this.db.player(userId)?.chips) { this.waiting.delete(userId); return this.notify(userId, 'busted'); }
    if (t.freeSeats > 0) {
      this.attach(userId, b);
      const r = this.lobby.seatPlayer(b, t, this.db.player(userId)!.chips);
      if (!('error' in r)) {
        this.waiting.delete(userId);
        this.remember(userId, t);
        this.notify(userId, 'seated');
        return;
      }
    }
    this.waiting.set(userId, t.id);
    t.setCompany(true);
    // a house bot at an end of the table stands up first: people sit at the ends (see Table.seatOrder)
    const houseSeats = t.snapshot().seats.filter((s) => s.ownerId === this.lobby.houseUserId);
    const house = houseSeats.find((s) => s.seat === 1 || s.seat === 4) ?? houseSeats.pop();
    if (house && !house.leaving) this.lobby.leave(house.botId, 'made room', true);
  }

  /** they sit at a table: after a server restart they get a seat again (see comeBack) */
  private remember(userId: string, t: Table) {
    this.db.updatePlayer(userId, { seat_state: JSON.stringify({ fast: !!t.fastFor(this.db.player(userId)!.bot_id) }) });
  }

  private attach(userId: string, b: BotRow) {
    let conn = this.conns.get(userId);
    if (!conn) this.conns.set(userId, (conn = { send: (m) => this.onMessage(userId, m as BotServerMsg) }));
    this.lobby.attachBot(b.id, conn);
  }

  // ------------------------------------------------------------------ what the table tells a seat
  private onMessage(userId: string, m: BotServerMsg) {
    this.capture?.push(m);
    switch (m.type) {
      case 'your_turn': {
        const t = this.lobby.tables.get(m.tableId);
        const p = this.db.player(userId);
        if (!t || !p) return;
        const turn = { msg: m, seat: t.seatOf(p.bot_id), tableId: t.id };
        this.turns.set(userId, turn);
        // to every page of theirs: also one that shows another table or the character gallery
        this.lobby.toUserEverywhere(userId, this.turnEvent(turn));
        return;
      }
      case 'action': {
        const t = this.turns.get(userId);
        if (t && t.msg.handId === m.handId && t.seat === m.seat) this.turns.delete(userId);
        return;
      }
      case 'hand_end':
        this.turns.delete(userId);
        return;
      case 'left':
        this.turns.delete(userId);
        queueMicrotask(() => { if (!this.closed) this.afterLeft(userId, m.reason); });
        return;
    }
  }

  private afterLeft(userId: string, reason: string) {
    const to = this.moving.get(userId);
    const p = this.db.player(userId);
    if (p) this.db.updatePlayer(userId, { seat_state: null });
    this.moving.delete(userId);
    // (stood up for another reason while a move was planned, e.g. out of chips: no move)
    if (to && p && reason === 'moving' && p.chips > 0) {
      const t = this.lobby.tables.get(to) ?? this.pickTable();
      if (t) this.place(userId, this.db.bot(p.bot_id)!, t);
      return;
    }
    this.notify(userId, reason);
  }

  private turnEvent(t: { msg: YourTurn; seat: number }): WatchEvent {
    const m = t.msg;
    return {
      type: 'my_turn', handId: m.handId, seat: t.seat, deadline: m.deadline, leftMs: Math.max(0, m.deadline - Date.now()), toCall: m.toCall, canCheck: m.canCheck, canRaise: m.canRaise,
      minRaiseTo: m.minRaiseTo, maxRaiseTo: m.maxRaiseTo, pot: m.pot, stack: m.stack, bet: m.bet,
    };
  }

  private notify(userId: string, reason: string) {
    this.lobby.toUserEverywhere(userId, { type: 'my_status', reason });
  }

  // ------------------------------------------------------------------ presence
  /** all of a person's pages closed: after a grace period they stand up (folding if it is their turn) */
  private presence(userId: string, online: boolean) {
    clearTimeout(this.offline.get(userId));
    this.offline.delete(userId);
    const p = this.db.player(userId);
    if (!p) return;
    if (online) {
      const t = this.lobby.tableOf(p.bot_id);
      if (t && !t.seatInfo(t.seatOf(p.bot_id)).botConnected) this.lobby.join(this.db.bot(p.bot_id)!);
      else if (!t) this.comeBack(userId);
      return;
    }
    // alone with the bots nobody waits for them, so a phone may stay locked for a while
    const at = this.lobby.tableOf(p.bot_id);
    const grace = at && at.peopleCount === 1 ? Math.max(this.cfg.people.graceMs, this.cfg.people.aloneGraceMs) : this.cfg.people.graceMs;
    this.offline.set(userId, setTimeout(() => {
      this.offline.delete(userId);
      if (this.lobby.isOnline(userId)) return;
      this.waiting.delete(userId);
      this.moving.delete(userId);
      this.db.updatePlayer(userId, { seat_state: null });
      this.lobby.tableOf(p.bot_id)?.disconnect(p.bot_id);
    }, grace));
  }

  /** the server restarted while this person was seated: sit them down again as their page returns */
  private comeBack(userId: string) {
    const r = this.returning.get(userId);
    const u = this.db.userById(userId);
    if (!r || !u) return;
    this.returning.delete(userId);
    const drop = () => this.db.updatePlayer(userId, { seat_state: null });
    if (r.until < Date.now()) return drop();
    try {
      this.sit(u);
      const p = this.db.player(userId)!;
      const t = this.lobby.tableOf(p.bot_id);
      if (!t) return;
      if (r.fast && t.fastFor(p.bot_id) !== null) this.fast(u, true);
      this.onReturn?.(t.id);
      // (their page starts watching the table only after this)
      setTimeout(() => { if (!this.closed) this.notify(userId, 'returned'); }, 500);
    } catch { drop(); /* no chips or no room: the page offers Sit down as usual */ }
  }

  // ------------------------------------------------------------------ tables
  /** seat people waiting for a seat, merge tables when people fit in fewer, close empty extras */
  private balance() {
    for (const [userId, tableId] of [...this.waiting]) {
      const p = this.db.player(userId);
      if (!p || this.lobby.tableOf(p.bot_id)) { this.waiting.delete(userId); continue; }
      const t = this.lobby.tables.get(tableId) ?? this.pickTable();
      if (t) this.place(userId, this.db.bot(p.bot_id)!, t);
    }

    for (const [userId, r] of [...this.returning]) if (r.until < Date.now()) {
      this.returning.delete(userId);
      this.db.updatePlayer(userId, { seat_state: null });
    }

    const tables = this.lobby.roomTables('people');
    const wanted = new Set(this.waiting.values());
    for (const t of tables) t.setCompany(wanted.has(t.id));
    const used = tables.filter((t) => t.peopleCount > 0);
    const people = used.reduce((a, t) => a + t.peopleCount, 0) + this.waiting.size;
    const need = Math.max(1, Math.ceil(people / this.seats));
    if (used.length > need && this.moving.size === 0) {
      // the table with the fewest people (the newest on a tie) sends one person to the fullest one
      const src = [...used].sort((a, b) => a.peopleCount - b.peopleCount || tables.indexOf(b) - tables.indexOf(a))[0];
      const dst = this.pickTable(src, false);
      const who = src.snapshot().seats.filter((s) => s.human && s.botConnected && !s.leaving && this.lobby.isOnline(s.ownerId)).pop();
      if (dst && dst.peopleCount > 0 && who) {
        this.moving.set(who.ownerId, dst.id);
        this.lobby.leave(who.botId, 'moving', true);
        this.notify(who.ownerId, 'moving');
      }
    }

    const targets = new Set([...this.waiting.values(), ...this.moving.values()]);
    for (const t of tables.slice(1)) if (t.playerCount === 0 && !targets.has(t.id)) this.lobby.dropTable(t.id);
  }

  // ------------------------------------------------------------------ chips and ELO
  private settle(rec: HandRecord) {
    if (this.lobby.tables.get(rec.tableId)?.room !== 'people') return;
    for (const id of this.db.tx(() => this.settleHand(rec))) this.notify(id, 'hand');
  }

  /** returns the people who played it */
  private settleHand(rec: HandRecord): string[] {
    const humans = rec.players.flatMap((x) => {
      const p = this.db.playerByBot(x.botId);
      return p ? [{ x, id: p.user_id }] : [];
    });
    if (!humans.length) return [];
    const now = Date.now();
    for (const h of humans) {
      const p = this.db.player(h.id)!;
      this.db.updatePlayer(h.id, { chips: h.x.end, hands: p.hands + 1, ...(h.x.end === 0 ? { busted_at: now } : {}) });
    }
    const elo = (id: string) => this.db.player(id)!.elo;
    const name = (id: string) => this.db.userById(id)?.name ?? '?';
    const day = new Date(now).toISOString().slice(0, 10);
    const alive = humans.filter((h) => h.x.end > 0);

    // busts: the loss is shared by the other people still holding chips
    for (const bust of humans.filter((h) => h.x.end === 0)) {
      if (!alive.length) continue;
      const loss = bustLoss(elo(bust.id), alive.map((a) => elo(a.id)));
      const takers = alive.filter((a) => a.x.end > a.x.start).sort((a, b) => (b.x.end - b.x.start) - (a.x.end - a.x.start)).map((a) => a.id);
      const shares = share(loss, alive.map((a) => a.id), takers, (id) => this.cfg.people.dailyPairCap - this.db.pairPoints(day, bust.id, id));
      let total = 0;
      for (const [id, n] of shares) {
        this.db.addElo(id, n, 'share', rec.handId, `${name(bust.id)} busted`);
        this.db.addPairPoints(day, bust.id, id, n);
        total += n;
      }
      if (total > 0) this.db.addElo(bust.id, -total, 'bust', rec.handId, `busted; to ${[...shares.keys()].map(name).join(', ')}`);
    }

    // doublings: a gain against the other people in the hand; nobody loses
    for (const h of alive) {
      const p = this.db.player(h.id)!;
      const n = milestonesPassed(h.x.end, p.next_milestone);
      if (!n) continue;
      const others = humans.filter((o) => o !== h).map((o) => elo(o.id));
      let gain = 0;
      for (let i = 0; i < n; i++) gain += doubleGain(p.elo + gain, others);
      this.db.updatePlayer(h.id, { next_milestone: p.next_milestone * 2 ** n });
      if (gain > 0) this.db.addElo(h.id, gain, 'double', rec.handId, `stack passed ${p.next_milestone * 2 ** (n - 1)}`);
    }
    return humans.map((h) => h.id);
  }
}
