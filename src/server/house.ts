// House bots: when a bot sits at a table and waits there without enough opponents, bots owned by
// the site join it after a delay, so a newcomer gets a game. They leave again as real bots arrive.
//
// They run inside the server but go through the same path as any bot: a seat from the lobby,
// your_turn messages, and a signed HEX move checked by the table.
import { randomBytes, scryptSync } from 'node:crypto';
import { encodeMove } from '../../shared/movePacket';
import type { BotServerMsg } from '../../shared/protocol';
import { CHARACTER_IDS, CHARACTER_VARIANTS } from '../../shared/characters';
import { simpleDecide } from '../../shared/strategy';
import type { Config } from './config';
import type { BotRow, Db } from './db';
import type { Conn, Lobby } from './lobby';
import type { Table } from '../engine/table';

export const HOUSE_EMAIL = 'house@poker4ai.invalid';

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export class House {
  readonly userId: string;
  /** house bots that hold a connection right now */
  private conns = new Map<string, Conn>();
  /** tableId -> since when it has been waiting for house bots */
  private waiting = new Map<string, number>();
  /** people tables: tableId -> how many house bots its host chose (instead of filling up) */
  private chosen = new Map<string, number>();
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

  /** a house bot that is not playing anywhere, preferably with a character not yet at that table */
  private idleBot(avoid: Set<string>, opts: { random?: boolean; not?: Set<string> } = {}): BotRow {
    const mine = this.db.botsOf(this.userId);
    const free = mine.filter((b) => !this.conns.has(b.id) && !this.lobby.tableOf(b.id));
    const fits = free.filter((b) => !avoid.has(b.character_id) && !opts.not?.has(b.id));
    const pick = opts.random ? fits[Math.floor(Math.random() * fits.length)] : fits[0];
    if (pick) return pick;
    // the host asked for a bot and every idle one was sent away from this table: a new character comes
    const fresh = CHARACTER_IDS.some((c) => !mine.some((b) => b.character_id === c) && !avoid.has(c));
    if (!(opts.random && fresh) && free[0]) return free.find((b) => !avoid.has(b.character_id)) ?? free[0];
    const used = new Set(mine.map((b) => b.character_id));
    const characterId = CHARACTER_IDS.find((c) => !used.has(c) && !avoid.has(c)) ?? CHARACTER_IDS[mine.length % CHARACTER_IDS.length];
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
    this.chosen.set(t.id, this.houseCount(t) - 1);
    // remembered, so + Bot brings someone else
    if (!this.sentAway.has(t.id)) this.sentAway.set(t.id, new Set());
    this.sentAway.get(t.id)!.add(s.botId);
    this.lobby.leave(s.botId, 'removed');
    this.waiting.delete(t.id);
    this.check();
    return true;
  }

  /** the host of a people table seats a house bot in this empty chair, now */
  add(t: Table, seat: number) {
    if (t.snapshot().seats.some((x) => x.seat === seat)) return false;
    // a random idle bot, not one already at the table nor one the host sent away from it
    const b = this.idleBot(new Set(t.snapshot().seats.map((s) => s.characterId)), { random: true, not: this.sentAway.get(t.id) });
    // the count first: sitting down runs check(), which would send the extra bot away again
    this.chosen.set(t.id, this.houseCount(t) + 1);
    this.sit(b, t.id, seat);
    this.chosen.set(t.id, this.houseCount(t));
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
    for (const t of this.lobby.tables.values()) {
      const seats = t.snapshot().seats;
      // a house bot that stands up after this hand no longer counts
      const house = seats.filter((s) => s.ownerId === this.userId && !t.isLeaving(s.botId));
      const real = seats.filter((s) => s.ownerId !== this.userId && s.botConnected);
      let want = real.length ? Math.max(0, this.cfg.house.fillTo - real.length) : 0;
      if (!real.length) { this.chosen.delete(t.id); this.sentAway.delete(t.id); }
      else if (this.chosen.has(t.id)) want = this.chosen.get(t.id)!;

      if (house.length < want && t.freeSeats > 0) {
        const since = this.waiting.get(t.id) ?? now;
        this.waiting.set(t.id, since);
        if (now - since >= this.cfg.house.delayMs) {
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
      for (const s of keep.slice(want).reverse()) this.lobby.leave(s.botId);

      // While the first house bots are due, real bots do not start without them: two bots that sit
      // down within the delay wait for the first one's countdown and then play with the house.
      // Once house bots sit at the table, a later top-up never pauses a running game.
      const seatedHouse = t.snapshot().seats.some((s) => s.ownerId === this.userId);
      t.setHold(want > 0 && !seatedHouse && t.freeSeats > 0);
    }
  }

  private sit(b: BotRow, tableId: string, seat?: number) {
    const conn: Conn = { send: (m) => this.onMessage(b.id, m as BotServerMsg) };
    this.lobby.attachBot(b.id, conn);
    this.conns.set(b.id, conn);
    const r = this.lobby.join(b, tableId, seat);
    if ('error' in r) this.stand(b.id);
  }

  private stand(botId: string) {
    const conn = this.conns.get(botId);
    if (!conn) return;
    this.conns.delete(botId);
    this.lobby.detachBot(botId, conn);
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  private onMessage(botId: string, m: BotServerMsg) {
    if (m.type === 'left') return this.later(0, () => this.stand(botId));
    if (m.type !== 'your_turn') return;
    // think for a moment, like a bot on the network would; never close to the deadline
    // (superfast: at once)
    const think = this.lobby.tableOf(botId)?.fast ? 0 : Math.min(800 + Math.random() * 1700, this.cfg.table.turnMs / 2);
    this.later(think, () => {
      const b = this.db.bot(botId);
      const t = this.lobby.tableOf(botId);
      if (!b || !t) return;
      const d = simpleDecide(m);
      t.handleMove(botId, encodeMove({ ...d, handId: m.handId, turnSeq: m.turnSeq }, b.secret, m.nonce));
    });
  }
}
