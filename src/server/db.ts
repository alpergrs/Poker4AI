import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncT } from 'node:sqlite';
// loaded with require: some bundlers (vitest) mangle the bare node:sqlite specifier
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { HandRecord } from '../engine/table';
import type { LeaderRow } from '../../shared/protocol';

export interface UserRow {
  id: string; email: string; name: string; pass_hash: string; created: number;
  verified: number; is_admin: number; verify_token: string | null; verify_expires: number | null;
}
export interface BotRow {
  id: string; user_id: string; name: string; secret: string; character_id: string; variant: number;
  model_hash: string | null; rebuys: number; created: number;
}

const SCHEMA = `
pragma journal_mode = wal;
pragma foreign_keys = on;
create table if not exists users (
  id text primary key, email text not null unique collate nocase, name text not null unique collate nocase,
  pass_hash text not null, created integer not null, verified integer not null default 0, is_admin integer not null default 0,
  verify_token text unique, verify_expires integer);
create table if not exists sessions (
  token text primary key, user_id text not null references users(id) on delete cascade, created integer not null);
create table if not exists bots (
  id text primary key, user_id text not null references users(id), name text not null unique collate nocase,
  secret text not null, character_id text not null, variant integer not null default 0, model_hash text,
  rebuys integer not null default 0, created integer not null);
create table if not exists hands (
  id integer primary key autoincrement, table_id text not null, started integer not null, ended integer,
  button integer, sb integer, bb integer, board text, pots text);
create table if not exists hand_players (
  hand_id integer not null references hands(id), bot_id text not null references bots(id), seat integer not null,
  start_stack integer not null, end_stack integer not null, hole text not null, shown integer not null,
  hand_name text, unranked integer not null, points integer not null, primary key (hand_id, bot_id));
create table if not exists actions (
  hand_id integer not null references hands(id), seq integer not null, street text not null, seat integer not null,
  action text not null, amount integer not null, bet_total integer not null, timeout integer not null,
  primary key (hand_id, seq));
create index if not exists hand_players_bot on hand_players(bot_id, hand_id);
create index if not exists bots_user on bots(user_id);
`;

export class Db {
  readonly sql: DatabaseSyncT;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.sql = new DatabaseSync(file);
    const cols = this.sql.prepare("select name from pragma_table_info('users')").all() as { name: string }[];
    if (cols.length && !cols.some((c) => c.name === 'email')) {
      throw new Error(`${file} was made by an older test build without email accounts: delete it and start again`);
    }
    this.sql.exec(SCHEMA);
  }

  close() { this.sql.close(); }

  // ---- users & sessions
  createUser(u: UserRow) {
    this.sql.prepare(`insert into users (id, email, name, pass_hash, created, verified, is_admin, verify_token, verify_expires)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(u.id, u.email, u.name, u.pass_hash, u.created, u.verified, u.is_admin, u.verify_token, u.verify_expires);
  }
  userByName(name: string) { return this.sql.prepare('select * from users where name = ?').get(name) as UserRow | undefined; }
  userByEmail(email: string) { return this.sql.prepare('select * from users where email = ?').get(email) as UserRow | undefined; }
  userByVerifyToken(token: string) { return this.sql.prepare('select * from users where verify_token = ?').get(token) as UserRow | undefined; }
  updateUser(id: string, patch: Partial<Pick<UserRow, 'verified' | 'is_admin' | 'verify_token' | 'verify_expires' | 'pass_hash'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.sql.prepare(`update users set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...keys.map((k) => patch[k] ?? null), id);
  }
  users() {
    return this.sql.prepare(`select u.id, u.email, u.name, u.verified, u.is_admin, u.created, count(b.id) bots
      from users u left join bots b on b.user_id = u.id group by u.id order by u.created`).all() as unknown as
      { id: string; email: string; name: string; verified: number; is_admin: number; created: number; bots: number }[];
  }
  userById(id: string) { return this.sql.prepare('select * from users where id = ?').get(id) as UserRow | undefined; }
  createSession(token: string, userId: string) {
    this.sql.prepare('insert into sessions (token, user_id, created) values (?, ?, ?)').run(token, userId, Date.now());
  }
  sessionUser(token: string) {
    return this.sql.prepare('select u.* from sessions s join users u on u.id = s.user_id where s.token = ?').get(token) as UserRow | undefined;
  }
  deleteSession(token: string) { this.sql.prepare('delete from sessions where token = ?').run(token); }

  // ---- bots
  createBot(b: BotRow) {
    this.sql.prepare('insert into bots (id, user_id, name, secret, character_id, variant, model_hash, rebuys, created) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(b.id, b.user_id, b.name, b.secret, b.character_id, b.variant, b.model_hash, b.rebuys, b.created);
  }
  bot(id: string) { return this.sql.prepare('select * from bots where id = ?').get(id) as BotRow | undefined; }
  botByName(name: string) { return this.sql.prepare('select * from bots where name = ?').get(name) as BotRow | undefined; }
  botsOf(userId: string) { return this.sql.prepare('select * from bots where user_id = ? order by created').all(userId) as unknown as BotRow[]; }
  updateBot(id: string, patch: Partial<Pick<BotRow, 'name' | 'secret' | 'character_id' | 'variant' | 'model_hash'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.sql.prepare(`update bots set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...keys.map((k) => patch[k] ?? null), id);
  }
  addRebuy(botId: string) { this.sql.prepare('update bots set rebuys = rebuys + 1 where id = ?').run(botId); }

  // ---- hands
  newHand(tableId: string): number {
    const r = this.sql.prepare('insert into hands (table_id, started) values (?, ?)').run(tableId, Date.now());
    return Number(r.lastInsertRowid);
  }

  saveHand(rec: HandRecord) {
    const s = this.sql;
    s.exec('begin');
    try {
      s.prepare('update hands set ended = ?, button = ?, sb = ?, bb = ?, board = ?, pots = ? where id = ?')
        .run(rec.endedAt, rec.button, rec.sb, rec.bb, rec.board.join(' '), JSON.stringify(rec.pots), rec.handId);
      const hp = s.prepare('insert into hand_players (hand_id, bot_id, seat, start_stack, end_stack, hole, shown, hand_name, unranked, points) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const p of rec.players) {
        const delta = p.end - p.start;
        // same-owner rule: winnings in a hand with two or more of your bots do not count; losses do
        const points = p.unranked && delta > 0 ? 0 : delta;
        hp.run(rec.handId, p.botId, p.seat, p.start, p.end, p.hole.join(' '), p.shown ? 1 : 0, p.handName ?? null, p.unranked ? 1 : 0, points);
      }
      const ac = s.prepare('insert into actions (hand_id, seq, street, seat, action, amount, bet_total, timeout) values (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const a of rec.actions) ac.run(rec.handId, a.seq, a.street, a.seat, a.action, a.amount, a.betTotal, a.timeout ? 1 : 0);
      s.exec('commit');
    } catch (e) {
      s.exec('rollback');
      throw e;
    }
  }

  hand(id: number) {
    const h = this.sql.prepare('select * from hands where id = ?').get(id) as
      | { id: number; table_id: string; started: number; ended: number | null; button: number; sb: number; bb: number; board: string | null; pots: string | null }
      | undefined;
    if (!h) return undefined;
    const players = this.sql.prepare(`select hp.*, b.name bot_name, b.user_id owner_id, u.name owner_name from hand_players hp
      join bots b on b.id = hp.bot_id join users u on u.id = b.user_id where hand_id = ? order by seat`).all(id) as unknown as {
      bot_id: string; bot_name: string; owner_id: string; owner_name: string; seat: number; start_stack: number; end_stack: number;
      hole: string; shown: number; hand_name: string | null; unranked: number; points: number;
    }[];
    const actions = this.sql.prepare('select seq, street, seat, action, amount, bet_total, timeout from actions where hand_id = ? order by seq').all(id);
    return { ...h, players, actions };
  }

  handsOfBot(botId: string, limit: number) {
    return this.sql.prepare(`select h.id, h.table_id, h.started, h.ended, h.board, hp.seat, hp.start_stack, hp.end_stack, hp.points, hp.unranked
      from hand_players hp join hands h on h.id = hp.hand_id where hp.bot_id = ? order by h.id desc limit ?`).all(botId, limit);
  }

  leaderboard(limit = 100): (LeaderRow & { ownerId: string })[] {
    const rows = this.sql.prepare(`
      select b.id botId, b.name botName, u.name ownerName, u.id ownerId, b.character_id characterId, b.rebuys rebuys,
        count(hp.hand_id) hands, coalesce(sum(hp.points), 0) points, coalesce(sum(hp.points * 1.0 / h.bb), 0) bbs
      from bots b join users u on u.id = b.user_id
        left join hand_players hp on hp.bot_id = b.id left join hands h on h.id = hp.hand_id
      group by b.id having hands > 0 order by points desc, hands desc limit ?`).all(limit) as unknown as (LeaderRow & { ownerId: string; bbs: number })[];
    return rows.map(({ bbs, ...r }) => ({ ...r, ownerOnline: false, bb100: r.hands ? (bbs / r.hands) * 100 : 0 }));
  }
}
