import type { BotServerMsg, LeaderRow, RailPerson, TableSummary, WatchEvent } from '../../shared/protocol';
import { Table, type BotIdentity, type HandRecord, type TableHooks } from '../engine/table';
import type { Config } from './config';
import type { BotRow, Db } from './db';

export interface Conn {
  send(msg: object): void;
  close?(): void;
}
export interface WatchConn extends Conn {
  userId?: string;
  tableId: string;
}

export type Room = 'bots' | 'people';
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliett', 'Kilo', 'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo', 'Sierra', 'Tango'];

/** All tables, and who receives what: spectators, seated bots, owners. */
export class Lobby {
  readonly tables = new Map<string, Table>();
  private watchers = new Map<string, Set<WatchConn>>();
  private seated = new Map<string, Set<string>>(); // tableId -> botIds
  private botConns = new Map<string, Conn>();
  private botTable = new Map<string, string>();
  private ownerConns = new Map<string, number>();
  private n: Record<Room, number> = { bots: 0, people: 0 };
  /** owner of the house bots (see house.ts): no per-table limit, always shown online, not on the leaderboard */
  houseUserId?: string;
  /** a bot or person sat down or left at some table (the house bots and the people tables react at once) */
  readonly seatListeners = new Set<() => void>();
  /** a hand ended and was saved (the people tables settle chips and ELO) */
  onHandComplete?: (rec: HandRecord) => void;
  /** a signed-in account opened its first page, or closed its last one */
  onPresence?: (userId: string, online: boolean) => void;
  /** a spectator started watching a table (the people tables resend a pending turn) */
  onWatch?: (conn: WatchConn) => void;

  constructor(private cfg: Config, private db: Db) {
    this.createTable('bots');
    this.createTable('people');
  }

  // ------------------------------------------------------------------ tables
  createTable(room: Room): Table {
    const i = this.n[room]++;
    const id = (room === 'bots' ? 't' : 'p') + (i + 1);
    const name = room === 'bots' ? 'Table ' + (NAMES[i] ?? String(i + 1)) : 'Players ' + (NAMES[i] ?? String(i + 1));
    const t = new Table(id, name, room === 'bots' ? this.cfg.table : this.cfg.people.table, this.hooks(id), room);
    this.tables.set(id, t);
    this.watchers.set(id, new Set());
    this.seated.set(id, new Set());
    return t;
  }

  roomTables(room: Room) {
    return [...this.tables.values()].filter((t) => t.room === room);
  }

  /** close an empty table; its spectators move to the first table of the same room */
  dropTable(id: string) {
    const t = this.tables.get(id);
    if (!t || t.playerCount > 0) return;
    const to = this.roomTables(t.room).find((x) => x !== t);
    if (!to) return;
    t.close();
    this.tables.delete(id);
    this.railSent.delete(id);
    this.seated.delete(id);
    const ws = [...(this.watchers.get(id) ?? [])];
    this.watchers.delete(id);
    for (const w of ws) this.watch(w, to.id);
  }

  // ------------------------------------------------------------------ the rail (people tables)
  private railSent = new Map<string, string>();

  /** signed-in people watching a people table without sitting at it (they have played or opened Play) */
  railOf(tableId: string): RailPerson[] {
    const t = this.tables.get(tableId);
    if (!t || t.room !== 'people') return [];
    const seated = new Set(t.snapshot().seats.map((s) => s.ownerId));
    const out = new Map<string, RailPerson>();
    for (const w of this.watchers.get(tableId) ?? []) {
      if (!w.userId || seated.has(w.userId) || out.has(w.userId)) continue;
      const p = this.db.player(w.userId);
      const b = p && this.db.bot(p.bot_id);
      const u = this.db.userById(w.userId);
      if (b && u) out.set(w.userId, { userId: u.id, name: u.name, characterId: b.character_id, variant: b.variant });
      if (out.size >= 12) break;
    }
    return [...out.values()];
  }

  /** tell a people table's spectators when its rail changed */
  refreshRail(tableId?: string) {
    if (this.closed) return;
    for (const t of tableId ? [this.tables.get(tableId)] : this.tables.values()) {
      if (!t || t.room !== 'people') continue;
      const people = this.railOf(t.id);
      const key = JSON.stringify(people);
      if (this.railSent.get(t.id) === key) continue;
      this.railSent.set(t.id, key);
      this.publish(t.id, { type: 'rail', people });
    }
  }

  /** a private event to all of one account's pages */
  toUserEverywhere(userId: string, ev: WatchEvent) {
    for (const ws of this.watchers.values()) for (const w of ws) if (w.userId === userId) w.send(ev);
  }

  private hooks(tableId: string): TableHooks {
    return {
      nextHandId: () => this.db.newHand(tableId),
      publish: (ev) => this.publish(tableId, ev),
      toBot: (botId, msg) => {
        if (msg.type === 'left') {
          this.seated.get(tableId)?.delete(botId);
          if (this.botTable.get(botId) === tableId) this.botTable.delete(botId);
        }
        this.botConns.get(botId)?.send(msg);
      },
      toOwner: (ownerId, ev) => {
        for (const w of this.watchers.get(tableId) ?? []) if (w.userId === ownerId) w.send(ev);
      },
      ownerOnline: (ownerId) => this.isOnline(ownerId),
      siteOwned: (ownerId) => ownerId === this.houseUserId,
      handComplete: (rec) => {
        // one record that cannot be written must not stop the table (or the chips from being booked)
        try { this.db.saveHand(rec); } catch (e) { console.error(`hand ${rec.handId} was not saved:`, e); }
        this.board = undefined;
        try { this.onHandComplete?.(rec); } catch (e) { console.error(`hand ${rec.handId} was not settled:`, e); }
      },
      rebuy: (botId) => { this.db.addRebuy(botId); this.board = undefined; },
      seatChanged: () => {
        this.refreshRail(tableId);
        for (const f of this.seatListeners) f();
      },
    };
  }

  private publish(tableId: string, ev: WatchEvent) {
    for (const w of this.watchers.get(tableId) ?? []) w.send(ev);
    for (const botId of this.seated.get(tableId) ?? []) this.botConns.get(botId)?.send(ev);
  }

  summaries(): TableSummary[] {
    return [...this.tables.values()].map((t) => t.summary());
  }

  private closed = false;
  closeAll() {
    this.closed = true;
    for (const t of this.tables.values()) t.close();
  }

  // ------------------------------------------------------------------ bots
  identity(b: BotRow): BotIdentity {
    const owner = this.db.userById(b.user_id)!;
    const human = b.kind === 'player';
    return {
      botId: b.id, botName: human ? owner.name : b.name, ownerId: owner.id, ownerName: owner.name, characterId: b.character_id, variant: b.variant,
      ...(b.model_hash ? { modelUrl: `/models/${b.model_hash}.glb` } : {}), secret: b.secret, ...(human ? { human: true } : {}),
    };
  }

  /** a bot authenticated on a socket; an older connection of the same bot is replaced */
  attachBot(botId: string, conn: Conn) {
    const old = this.botConns.get(botId);
    this.botConns.set(botId, conn);
    if (old && old !== conn) {
      old.send({ type: 'error', code: 'replaced', message: 'this bot connected again from somewhere else', fatal: true } satisfies BotServerMsg);
      old.close?.();
    }
  }
  /** is this still the bot's connection (not one that was replaced)? */
  isCurrent(botId: string, conn: Conn) { return this.botConns.get(botId) === conn; }

  /** end a bot's connection (e.g. its secret was rotated); its seat is held as for any disconnect */
  kickBot(botId: string, code: string, message: string) {
    const c = this.botConns.get(botId);
    if (!c) return;
    c.send({ type: 'error', code, message, fatal: true } satisfies BotServerMsg);
    c.close?.();
  }

  detachBot(botId: string, conn: Conn) {
    if (this.botConns.get(botId) !== conn) return;
    this.botConns.delete(botId);
    const tableId = this.botTable.get(botId);
    if (tableId) this.tables.get(tableId)?.disconnect(botId);
  }

  tableOf(botId: string): Table | undefined {
    const id = this.botTable.get(botId);
    return id ? this.tables.get(id) : undefined;
  }

  /** how many of this owner's bots sit at a table */
  private ownerCount(t: Table, ownerId: string) {
    let n = 0;
    for (const botId of this.seated.get(t.id) ?? []) if (this.db.bot(botId)?.user_id === ownerId) n++;
    return n;
  }

  /** seat a bot: at its current table (reconnect), a requested table, or the fullest table with room */
  join(b: BotRow, tableId?: string, want?: number): { table: Table; seat: number } | { error: string } {
    const id = this.identity(b);
    const admin = !!this.db.userById(b.user_id)?.is_admin || b.user_id === this.houseUserId;
    const lim = this.cfg.maxBotsPerOwnerPerTable;
    const roomFor = (t: Table) => admin || this.ownerCount(t, b.user_id) < lim;
    const current = this.tableOf(b.id);
    if (current) {
      if (tableId && tableId !== current.id) return { error: `already seated at ${current.id}; send leave first` };
      return { table: current, seat: current.join(id) };
    }
    let table: Table | undefined;
    const house = b.user_id === this.houseUserId;
    if (tableId) {
      table = this.tables.get(tableId);
      if (!table) return { error: `no table ${tableId}` };
      if (table.room === 'people' && !house) return { error: `${tableId} is a table for people, not bots` };
      if (table.freeSeats === 0) {
        // a real bot wants this table: a house bot makes room (it stands up after the current hand)
        const houseSeat = !house && table.snapshot().seats.filter((s) => s.ownerId === this.houseUserId).pop();
        if (houseSeat) {
          table.leave(houseSeat.botId, 'made room', true);
          return { error: `${tableId} is full; a house bot stands up after this hand to make room, send join again in a few seconds` };
        }
        return { error: `${tableId} is full` };
      }
      if (!roomFor(table)) return { error: `you already have ${lim} bots at ${tableId}; at most ${lim} bots of one account may sit at a table` };
    } else {
      const open = this.roomTables('bots').filter((t) => t.freeSeats > 0 && roomFor(t)).sort((a, b) => b.playerCount - a.playerCount);
      table = open[0];
      if (!table) {
        if (this.roomTables('bots').length >= this.cfg.maxTables) return { error: 'all tables are full' };
        table = this.createTable('bots');
      }
    }
    return this.seat(b, table, undefined, want);
  }

  /** a person sits down at a people table with their own chips */
  seatPlayer(b: BotRow, table: Table, chips: number) {
    if (this.tableOf(b.id)) return { error: 'already seated' };
    return this.seat(b, table, chips);
  }

  private seat(b: BotRow, table: Table, stack?: number, want?: number): { table: Table; seat: number } | { error: string } {
    const id = this.identity(b);
    this.botTable.set(b.id, table.id);
    this.seated.get(table.id)!.add(b.id);
    const seat = table.join(id, stack, want);
    if (seat < 0) {
      this.botTable.delete(b.id);
      this.seated.get(table.id)!.delete(b.id);
      return { error: `${table.id} is full` };
    }
    return { table, seat };
  }

  leave(botId: string, reason = 'left', playOn = false) {
    this.tableOf(botId)?.leave(botId, reason, playOn);
  }

  /** bot settings changed (character, model, name): update the seat if seated */
  refreshBot(b: BotRow) {
    const id = this.identity(b); // includes a rotated secret
    this.tableOf(b.id)?.updateIdentity(b.id, { ...id, modelUrl: id.modelUrl });
    this.board = this.boardSlow = undefined; // its name and character are on the list
    if (b.kind === 'player') this.refreshRail();
  }

  // ------------------------------------------------------------------ spectators & presence
  /** how many pages show this table */
  watching(tableId: string) { return this.watchers.get(tableId)?.size ?? 0; }

  isOnline(userId: string) {
    return userId === this.houseUserId || (this.ownerConns.get(userId) ?? 0) > 0;
  }

  watch(conn: WatchConn, tableId: string) {
    const t = this.tables.get(tableId) ?? this.tables.get(tableId.startsWith('p') ? 'p1' : 't1')!;
    const from = conn.tableId;
    this.watchers.get(conn.tableId)?.delete(conn);
    conn.tableId = t.id;
    this.watchers.get(t.id)!.add(conn);
    conn.send(t.snapshot());
    if (t.room === 'people') conn.send({ type: 'rail', people: this.railOf(t.id) });
    if (conn.userId) {
      this.refreshRail(t.id);
      if (from && from !== t.id) this.refreshRail(from);
    }
    if (conn.userId) for (const ev of t.ownerCards(conn.userId)) conn.send(ev);
    this.onWatch?.(conn);
  }

  addWatcher(conn: WatchConn, tableId: string) {
    if (conn.userId) {
      const n = (this.ownerConns.get(conn.userId) ?? 0) + 1;
      this.ownerConns.set(conn.userId, n);
      if (n === 1) {
        for (const t of this.tables.values()) t.setPresence(conn.userId, true);
        this.onPresence?.(conn.userId, true);
      }
    }
    this.watch(conn, tableId);
  }

  removeWatcher(conn: WatchConn) {
    this.watchers.get(conn.tableId)?.delete(conn);
    if (conn.userId) this.refreshRail(conn.tableId);
    if (conn.userId) {
      const n = (this.ownerConns.get(conn.userId) ?? 1) - 1;
      if (n <= 0) {
        this.ownerConns.delete(conn.userId);
        for (const t of this.tables.values()) t.setPresence(conn.userId, false);
        this.onPresence?.(conn.userId, false);
      } else this.ownerConns.set(conn.userId, n);
    }
  }

  /**
   * The bot leaderboard adds up every hand ever played, and pages ask for it often: the last answer
   * is used again until another hand ends, and while it is slow to work out, for 30 seconds.
   */
  private board?: ReturnType<Db['leaderboard']>;
  private boardSlow?: { rows: ReturnType<Db['leaderboard']>; until: number };
  leaderboard(): LeaderRow[] {
    let rows = this.board ?? (this.boardSlow && this.boardSlow.until > Date.now() ? this.boardSlow.rows : undefined);
    if (!rows) {
      const t0 = performance.now();
      rows = this.board = this.db.leaderboard(100, this.houseUserId);
      this.boardSlow = performance.now() - t0 > 15 ? { rows, until: Date.now() + 30_000 } : undefined;
    }
    return rows.map(({ ownerId, ...r }) => ({ ...r, ownerOnline: this.isOnline(ownerId) }));
  }
}
