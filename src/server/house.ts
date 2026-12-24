// House bots: when a bot sits at a table and waits there without enough opponents, bots owned by
// the site join it after a delay, so a newcomer gets a game. They leave again as real bots arrive.
// While somebody watches the first bot table and no bot is there, they play among themselves.
//
// How they decide is in brain.ts. They run inside the server but go through the same path as any bot: a seat from the lobby,
// your_turn messages, and a signed HEX move checked by the table.
import { randomBytes, scryptSync } from 'node:crypto';
import { encodeMove } from '../../shared/movePacket';
import type { BotServerMsg } from '../../shared/protocol';
import { CHARACTER_IDS, CHARACTER_VARIANTS } from '../../shared/characters';
import { Brain, styleOf } from './brain';
import type { Config } from './config';
import type { BotRow, Db } from './db';
import type { Conn, Lobby } from './lobby';
import type { Table } from '../engine/table';

export const HOUSE_EMAIL = 'house@poker4ai.invalid';

const cap = (s: string) => (s === 'unit7' ? 'Unit-7' : s.charAt(0).toUpperCase() + s.slice(1));

export class House {
  readonly userId: string;
  /** house bots that hold a connection right now */
  private conns = new Map<string, Conn>();
  private brains = new Map<string, Brain>();
  /** nobody has to be there for them to play at the first bot table until this time (see checkTables) */
  private showUntil = 0;
  /** tableId -> since when it has been waiting for house bots */
  private waiting = new Map<string, number>();
  /** people tables: tableId -> how many house bots its host chose (instead of filling up), and who that was */
  private chosen = new Map<string, { n: number; host: string | undefined }>();
  /** per table, the house bots its host sent away; + Bot does not bring them back */
  private sentAway = new Map<string, Set<string>>();
  private timers = new Set<NodeJS.Timeout>();
  private tick: NodeJS.Timeout | undefined;
  private listener = () => this.check();

  constructor(private cfg: Config, private db: Db, private lobby: Lobby) {
    // turned off: no house account is made, but one made earlier still counts as the house
    this.userId = cfg.house.fillTo > 0 ? this.ensureUser() : (db.userByEmail(HOUSE_EMAIL)?.id ?? '');
    if (this.userId) lobby.houseUserId = this.userId;
    if (cfg.house.fillTo > 0) {
      this.tick = setInterval(() => this.check(), Math.max(50, Math.min(2000, cfg.house.delayMs / 4)));
      // also right when a bot sits down, before the table can start a hand without the house
      lobby.seatListeners.add(this.listener);
    }
  }

  close() {
    if (this.tick) clearInterval(this.tick);
    this.lobby.seatListeners.delete(this.listener);
    for (const t of this.lobby.tables.values()) t.setHold(false);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** the account that owns the house bots; nobody can sign in with it */
  private ensureUser(): string {
    const u = this.db.userByEmail(HOUSE_EMAIL);
    if (u) return u.id;
    const salt = randomBytes(16);
    const unknown = `scrypt$${salt.toString('hex')}$${scryptSync(randomBytes(32), salt, 32).toString('hex')}`;
    const name = this.db.userByName('Poker4AI') ? 'Poker4AI House' : 'Poker4AI';
    const id = 'u_house' + randomBytes(4).toString('hex');
    this.db.createUser({ id, email: HOUSE_EMAIL, name, pass_hash: unknown, created: Date.now(), verified: 1, is_admin: 0, verify_token: null, verify_expires: null });
    return id;
  }

  /**
   * A house bot that is not playing anywhere, picked at random: any character that is not at that
   * table yet, except the ones in `not`. A character the house has no bot for gets one now.
   */
  private idleBot(avoid: Set<string>, not?: Set<string>): BotRow {
    const mine = this.db.botsOf(this.userId);
    const idle = mine.filter((b) => !this.conns.has(b.id) && !this.lobby.tableOf(b.id));
    const any = <T>(list: readonly T[]): T | undefined => list[Math.floor(Math.random() * list.length)];
    const characters = CHARACTER_IDS.filter((c) => !avoid.has(c) && !(mine.some((b) => b.character_id === c) && !idle.some((b) => b.character_id === c && !not?.has(b.id))));
    const characterId = any(characters);
    if (characterId) return idle.find((b) => b.character_id === characterId && !not?.has(b.id)) ?? this.newBot(characterId);
    // every character is at some table: a second bot of one of them
    return any(idle.filter((b) => !avoid.has(b.character_id) && !not?.has(b.id))) ?? this.newBot(any(CHARACTER_IDS.filter((c) => !avoid.has(c))) ?? CHARACTER_IDS[0]);
  }

  private newBot(characterId: string): BotRow {
    let name = `House ${cap(characterId)}`;
    for (let n = 2; this.db.botByName(name); n++) name = `House ${cap(characterId)} ${n}`;
    const b: BotRow = {
      id: 'bot_' + randomBytes(6).toString('hex'), user_id: this.userId, name, secret: randomBytes(32).toString('hex'),
      character_id: characterId, variant: Math.floor(Math.random() * CHARACTER_VARIANTS), model_hash: null, rebuys: 0, created: Date.now(),
    };
    this.db.createBot(b);
    return b;
  }

  /** how long until house bots sit down at this table, or null when it is not waiting for them */
  waitLeft(tableId: string): number | null {
    const since = this.waiting.get(tableId);
    return since === undefined ? null : Math.max(0, since + this.cfg.house.delayMs - Date.now());
  }

  /** a person at the table asked not to wait: the house bots sit down now */
  startNow(tableId: string) {
    if (!this.waiting.has(tableId)) return false;
    this.waiting.set(tableId, Date.now() - this.cfg.house.delayMs);
    this.check();
    return true;
  }

  private houseCount(t: Table) {
    return t.snapshot().seats.filter((s) => s.ownerId === this.userId && !t.isLeaving(s.botId)).length;
  }

  /** the host of a people table sends this house bot away (after the current hand); no other comes instead */
  remove(t: Table, seat: number) {
    const s = t.snapshot().seats.find((x) => x.seat === seat);
    if (!s || s.ownerId !== this.userId) return false;
    // the count first: leaving can report a seat change, and with it run check()
    // (pressed again on one that is leaving already: that one, not another)
    if (!s.leaving) this.chosen.set(t.id, { n: this.houseCount(t) - 1, host: t.hostBotId() });
    // remembered, so + Bot brings someone else
    if (!this.sentAway.has(t.id)) this.sentAway.set(t.id, new Set());
    this.sentAway.get(t.id)!.add(s.botId);
    this.lobby.leave(s.botId, 'removed', true);
    this.waiting.delete(t.id);
    this.check();
    return true;
  }

  /** the host of a people table seats a house bot in this empty chair, now */
  add(t: Table, seat: number) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= t.seatCount || t.snapshot().seats.some((x) => x.seat === seat)) return false;
    // a random idle bot, not one already at the table nor one the host sent away from it
    const b = this.idleBot(new Set(t.snapshot().seats.map((s) => s.characterId)), this.sentAway.get(t.id));
    // the count first: sitting down runs check(), which would send the extra bot away again
    this.chosen.set(t.id, { n: this.houseCount(t) + 1, host: t.hostBotId() });
    this.sit(b, t.id, seat);
    this.chosen.set(t.id, { n: this.houseCount(t), host: t.hostBotId() });
    this.waiting.delete(t.id);
    this.check();
    return true;
  }

  /** run every few seconds: add house bots to tables that waited long enough, remove the ones no longer needed */
  private checking = false;
  check() {
    if (this.checking) return; // house bots sitting down report a seat change too
    this.checking = true;
    try { this.checkTables(); } finally { this.checking = false; }
  }

  private checkTables() {
    const now = Date.now();
    const stage = this.cfg.house.show ? this.lobby.roomTables('bots')[0] : undefined;
    // (a page that reloads is away for a moment: keep playing a little longer)
    if (stage && this.lobby.watching(stage.id) > 0) this.showUntil = now + 20_000;
    for (const t of this.lobby.tables.values()) {
      const seats = t.snapshot().seats;
      // a house bot that stands up after this hand no longer counts
      const house = seats.filter((s) => s.ownerId === this.userId && !t.isLeaving(s.botId));
      const real = seats.filter((s) => s.ownerId !== this.userId && s.botConnected);
      const show = t === stage && !real.length && now < this.showUntil;
      const delayMs = show ? Math.min(1000, this.cfg.house.delayMs) : this.cfg.house.delayMs;
      // (one fewer on show: two bots of one owner that come together find two free seats)
      let want = real.length ? Math.max(0, this.cfg.house.fillTo - real.length) : show ? Math.max(2, this.cfg.house.fillTo - 1) : 0;
      // a choice counts while the person who made it is the host; the next one starts afresh
      const host = t.hostBotId();
      if (!real.length || (host && this.chosen.has(t.id) && this.chosen.get(t.id)!.host !== host)) { this.chosen.delete(t.id); this.sentAway.delete(t.id); }
      want = this.chosen.get(t.id)?.n ?? want;

      if (house.length < want && t.freeSeats > 0) {
        const since = this.waiting.get(t.id) ?? now;
        this.waiting.set(t.id, since);
        if (now - since >= delayMs) {
          this.waiting.delete(t.id);
          const avoid = new Set(seats.map((s) => s.characterId));
          // count once: freeSeats drops with every bot that sits down
          const add = Math.min(want - house.length, t.freeSeats);
          for (let i = 0; i < add; i++) {
            const b = this.idleBot(avoid);
            avoid.add(b.character_id);
            this.sit(b, t.id);
          }
        }
      } else {
        this.waiting.delete(t.id);
      }

      // too many house bots (real bots arrived, or everyone else left): the newest ones stand up
      // (at a people table the ones at the ends go first, so the ends are free for people)
      const end = (s: { seat: number }) => (s.seat === 1 || s.seat === 4 ? 1 : 0);
      const keep = t.room === 'people' ? [...house].sort((a, b) => end(a) - end(b)) : house;
      for (const s of keep.slice(want).reverse()) this.lobby.leave(s.botId, 'left', true);

      // While the first house bots are due, real bots do not start without them: two bots that sit
      // down within the delay wait for the first one's countdown and then play with the house.
      // Once house bots sit at the table, a later top-up never pauses a running game.
      const seatedHouse = t.snapshot().seats.some((s) => s.ownerId === this.userId);
      t.setHold(want > 0 && !seatedHouse && t.freeSeats > 0 && !t.running);
    }
  }

  private sit(b: BotRow, tableId: string, seat?: number) {
    const conn: Conn = { send: (m) => this.onMessage(b.id, m as BotServerMsg) };
    this.lobby.attachBot(b.id, conn);
    this.conns.set(b.id, conn);
    this.brains.set(b.id, new Brain(styleOf(b.character_id)));
    const r = this.lobby.join(b, tableId, seat);
    if ('error' in r) this.stand(b.id);
  }

  private stand(botId: string) {
    const conn = this.conns.get(botId);
    if (!conn) return;
    this.conns.delete(botId);
    this.brains.delete(botId);
    this.lobby.detachBot(botId, conn);
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  private onMessage(botId: string, m: BotServerMsg) {
    if (m.type === 'left') return this.later(0, () => this.stand(botId));
    const brain = this.brains.get(botId);
    if (m.type !== 'your_turn') return brain?.observe(m);
    if (!brain) return;
    const d = brain.decide(m);
    // a plain move comes quickly and a close one takes a moment, like at any table; never close to
    // the deadline (superfast: at once)
    const think = this.lobby.tableOf(botId)?.fast ? 0 : Math.min(500 + Math.random() * 900 + d.hard * 1300, this.cfg.table.turnMs / 2);
    this.later(think, () => {
      const b = this.db.bot(botId);
      const t = this.lobby.tableOf(botId);
      if (!b || !t) return;
      t.handleMove(botId, encodeMove({ action: d.action, amount: d.amount, handId: m.handId, turnSeq: m.turnSeq }, b.secret, m.nonce));
    });
  }
}
