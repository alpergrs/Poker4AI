import type { BotServerMsg, LeaderRow, TableSummary, WatchEvent } from '../../shared/protocol';
import { Table, type BotIdentity, type TableHooks } from '../engine/table';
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

const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel', 'India', 'Juliett', 'Kilo', 'Lima', 'Mike', 'November', 'Oscar', 'Papa', 'Quebec', 'Romeo', 'Sierra', 'Tango'];

/** All tables, and who receives what: spectators, seated bots, owners. */
export class Lobby {
  readonly tables = new Map<string, Table>();
  private watchers = new Map<string, Set<WatchConn>>();
  private seated = new Map<string, Set<string>>(); // tableId -> botIds
  private botConns = new Map<string, Conn>();
  private botTable = new Map<string, string>();
  private ownerConns = new Map<string, number>();
  private n = 0;
  /** owner of the house bots (see house.ts): no per-table limit, always shown online, not on the leaderboard */
  houseUserId?: string;
  /** a bot sat down or left at some table (the house bots react at once) */
  onSeatChange?: () => void;

  constructor(private cfg: Config, private db: Db) {
    this.createTable();
  }

  // ------------------------------------------------------------------ tables
  private createTable(): Table {
    const i = this.n++;
    const id = 't' + (i + 1);
    const name = 'Table ' + (NAMES[i] ?? String(i + 1));
    const t = new Table(id, name, this.cfg.table, this.hooks(id));
    this.tables.set(id, t);
    this.watchers.set(id, new Set());
    this.seated.set(id, new Set());
    return t;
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
      handComplete: (rec) => this.db.saveHand(rec),
      rebuy: (botId) => this.db.addRebuy(botId),
      seatChanged: () => this.onSeatChange?.(),
    };
  }

  private publish(tableId: string, ev: WatchEvent) {
    for (const w of this.watchers.get(tableId) ?? []) w.send(ev);
    for (const botId of this.seated.get(tableId) ?? []) this.botConns.get(botId)?.send(ev);
  }

  summaries(): TableSummary[] {
    return [...this.tables.values()].map((t) => t.summary());
  }

  closeAll() {
    for (const t of this.tables.values()) t.close();
  }

  // ------------------------------------------------------------------ bots
  identity(b: BotRow): BotIdentity {
    const owner = this.db.userById(b.user_id)!;
    return {
      botId: b.id, botName: b.name, ownerId: owner.id, ownerName: owner.name, characterId: b.character_id, variant: b.variant,
      ...(b.model_hash ? { modelUrl: `/models/${b.model_hash}.glb` } : {}), secret: b.secret,
    };
  }

  /** a bot authenticated on a socket; an older connection of the same bot is replaced */
  attachBot(botId: string, conn: Conn) {
    const old = this.botConns.get(botId);
    if (old && old !== conn) old.send({ type: 'error', code: 'replaced', message: 'this bot connected again from somewhere else', fatal: true } satisfies BotServerMsg);
    this.botConns.set(botId, conn);
  }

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

  /** seat a bot: at its current table (reconnect), a requested table, or the fullest table with room */
  /** how many of this owner's bots sit at a table */
  private ownerCount(t: Table, ownerId: string) {
    let n = 0;
    for (const botId of this.seated.get(t.id) ?? []) if (this.db.bot(botId)?.user_id === ownerId) n++;
    return n;
  }

  join(b: BotRow, tableId?: string): { table: Table; seat: number } | { error: string } {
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
    if (tableId) {
      table = this.tables.get(tableId);
      if (!table) return { error: `no table ${tableId}` };
      if (table.freeSeats === 0) {
        // a real bot wants this table: a house bot makes room (it stands up after the current hand)
        const house = b.user_id !== this.houseUserId && table.snapshot().seats.filter((s) => s.ownerId === this.houseUserId).pop();
        if (house) {
          table.leave(house.botId, 'made room');
          return { error: `${tableId} is full; a house bot stands up after this hand to make room, send join again in a few seconds` };
        }
        return { error: `${tableId} is full` };
      }
      if (!roomFor(table)) return { error: `you already have ${lim} bots at ${tableId}; at most ${lim} bots of one account may sit at a table` };
    } else {
      const open = [...this.tables.values()].filter((t) => t.freeSeats > 0 && roomFor(t)).sort((a, b) => b.playerCount - a.playerCount);
      table = open[0];
      if (!table) {
        if (this.tables.size >= this.cfg.maxTables) return { error: 'all tables are full' };
        table = this.createTable();
      }
    }
    this.botTable.set(b.id, table.id);
    this.seated.get(table.id)!.add(b.id);
    const seat = table.join(id);
    if (seat < 0) {
      this.botTable.delete(b.id);
      this.seated.get(table.id)!.delete(b.id);
      return { error: `${table.id} is full` };
    }
    return { table, seat };
  }

  leave(botId: string) {
    this.tableOf(botId)?.leave(botId, 'left');
  }

  /** bot settings changed (character, model, name): update the seat if seated */
  refreshBot(b: BotRow) {
    const id = this.identity(b); // includes a rotated secret
    this.tableOf(b.id)?.updateIdentity(b.id, { ...id, modelUrl: id.modelUrl });
  }

  // ------------------------------------------------------------------ spectators & presence
  isOnline(userId: string) {
    return userId === this.houseUserId || (this.ownerConns.get(userId) ?? 0) > 0;
  }

  watch(conn: WatchConn, tableId: string) {
    const t = this.tables.get(tableId) ?? this.tables.get('t1')!;
    this.watchers.get(conn.tableId)?.delete(conn);
    conn.tableId = t.id;
    this.watchers.get(t.id)!.add(conn);
    conn.send(t.snapshot());
    if (conn.userId) for (const ev of t.ownerCards(conn.userId)) conn.send(ev);
  }

  addWatcher(conn: WatchConn, tableId: string) {
    if (conn.userId) {
      const n = (this.ownerConns.get(conn.userId) ?? 0) + 1;
      this.ownerConns.set(conn.userId, n);
      if (n === 1) for (const t of this.tables.values()) t.setPresence(conn.userId, true);
    }
    this.watch(conn, tableId);
  }

  removeWatcher(conn: WatchConn) {
    this.watchers.get(conn.tableId)?.delete(conn);
    if (conn.userId) {
      const n = (this.ownerConns.get(conn.userId) ?? 1) - 1;
      if (n <= 0) {
        this.ownerConns.delete(conn.userId);
        for (const t of this.tables.values()) t.setPresence(conn.userId, false);
      } else this.ownerConns.set(conn.userId, n);
    }
  }

  leaderboard(): LeaderRow[] {
    return this.db.leaderboard()
      .filter((r) => r.ownerId !== this.houseUserId)
      .map(({ ownerId, ...r }) => ({ ...r, ownerOnline: this.isOnline(ownerId) }));
  }
}
