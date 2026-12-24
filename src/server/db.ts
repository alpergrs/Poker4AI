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
  /** hash of a cookie of the browser that signed up */
  signup_hash?: string | null;
}
export interface BotRow {
  id: string; user_id: string; name: string; secret: string; character_id: string; variant: number;
  model_hash: string | null; rebuys: number; created: number;
  /** 'bot', or 'player': the hidden seat identity of a person at the people tables */
  kind?: string;
}
export interface PlayerRow {
  user_id: string; bot_id: string; chips: number; elo: number; next_milestone: number;
  busted_at: number | null; refills: number; hands: number; created: number;
  /** JSON while they sit at a table ({"fast": superfast on}), else null */
  seat_state?: string | null;
}
export interface EloEvent { id: number; at: number; user_id: string; delta: number; kind: string; hand_id: number | null; detail: string }

const SCHEMA = `
pragma journal_mode = wal;
pragma synchronous = normal;
pragma busy_timeout = 2000;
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
create table if not exists players (
  user_id text primary key references users(id), bot_id text not null unique references bots(id),
  chips integer not null, elo integer not null, next_milestone integer not null, busted_at integer,
  refills integer not null default 0, hands integer not null default 0, created integer not null);
create table if not exists elo_events (
  id integer primary key autoincrement, at integer not null, user_id text not null references users(id),
  delta integer not null, kind text not null, hand_id integer, detail text not null default '');
create table if not exists elo_pairs (
  day text not null, from_user text not null, to_user text not null, points integer not null,
  primary key (day, from_user, to_user));
create index if not exists hand_players_bot on hand_players(bot_id, hand_id);
create index if not exists elo_events_user on elo_events(user_id, id);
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
    const botCols = this.sql.prepare("select name from pragma_table_info('bots')").all() as { name: string }[];
    if (!botCols.some((c) => c.name === 'kind')) this.sql.exec("alter table bots add column kind text not null default 'bot'");
    this.addColumn('users', 'signup_hash', 'text');
    this.addColumn('users', 'reset_token', 'text');
    this.addColumn('users', 'reset_expires', 'integer');
    // where a person sat when the server stopped, so a restart gives them their seat back
    this.addColumn('players', 'seat_state', 'text');
  }

  private addColumn(table: string, name: string, type: string) {
    const cols = this.sql.prepare(`select name from pragma_table_info('${table}')`).all() as { name: string }[];
    if (!cols.some((c) => c.name === name)) this.sql.exec(`alter table ${table} add column ${name} ${type}`);
  }

  /** forget ended sessions, and hands older than `age` in which only the site's own bots played */
  prune(now: number, age: number) {
    this.tx(() => {
      this.deleteSessionsBefore(now - 30 * 86400_000);
      // sign-ups nobody confirmed for a week
      this.sql.prepare(`delete from users where verified = 0 and created < ? and coalesce(verify_expires, 0) < ? and coalesce(reset_expires, 0) < ?
        and not exists (select 1 from bots where user_id = users.id)`).run(now - 7 * 86400_000, now, now);
      const old = this.sql.prepare(`select h.id from hands h where h.started < ? and not exists (
        select 1 from hand_players hp join bots b on b.id = hp.bot_id join users u on u.id = b.user_id
        where hp.hand_id = h.id and u.email <> 'house@poker4ai.invalid') limit 20000`).all(now - age) as { id: number }[];
      for (const t of ['actions', 'hand_players']) {
        const del = this.sql.prepare(`delete from ${t} where hand_id = ?`);
        for (const h of old) del.run(h.id);
      }
      const del = this.sql.prepare('delete from hands where id = ?');
      for (const h of old) del.run(h.id);
    });
  }

  close() { this.sql.close(); }

  // ---- users & sessions
  createUser(u: UserRow) {
    this.sql.prepare(`insert into users (id, email, name, pass_hash, created, verified, is_admin, verify_token, verify_expires)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(u.id, u.email, u.name, u.pass_hash, u.created, u.verified, u.is_admin, u.verify_token, u.verify_expires);
  }
  userByName(name: string) { return this.sql.prepare('select * from users where name = ?').get(name) as UserRow | undefined; }
  userNames() { return this.sql.prepare('select id, name from users').all() as { id: string; name: string }[]; }
  userByEmail(email: string) { return this.sql.prepare('select * from users where email = ?').get(email) as UserRow | undefined; }
  userByVerifyToken(token: string) { return this.sql.prepare('select * from users where verify_token = ?').get(token) as UserRow | undefined; }
  updateUser(id: string, patch: Partial<Pick<UserRow, 'verified' | 'is_admin' | 'verify_token' | 'verify_expires' | 'pass_hash' | 'signup_hash'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.sql.prepare(`update users set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...keys.map((k) => patch[k] ?? null), id);
  }
  users() {
    return this.sql.prepare(`select u.id, u.email, u.name, u.verified, u.is_admin, u.created, count(b.id) bots
      from users u left join bots b on b.user_id = u.id and b.kind = 'bot' group by u.id order by u.created`).all() as unknown as
      { id: string; email: string; name: string; verified: number; is_admin: number; created: number; bots: number }[];
  }
  /** remove a sign-up that was never confirmed (it owns nothing yet) */
  deleteUnconfirmed(id: string) { this.sql.prepare('delete from users where id = ? and verified = 0 and not exists (select 1 from bots where user_id = users.id)').run(id); }
  userById(id: string) { return this.sql.prepare('select * from users where id = ?').get(id) as UserRow | undefined; }
  createSession(token: string, userId: string) {
    this.sql.prepare('insert into sessions (token, user_id, created) values (?, ?, ?)').run(token, userId, Date.now());
  }
  /** the account of a session started after `since` */
  sessionUser(token: string, since = 0) {
    return this.sql.prepare('select u.* from sessions s join users u on u.id = s.user_id where s.token = ? and s.created > ?').get(token, since) as UserRow | undefined;
  }
  deleteSession(token: string) { this.sql.prepare('delete from sessions where token = ?').run(token); }
  /** count a session older than `before` as new again; false when it is young enough (or gone) */
  renewSession(token: string, before: number) {
    return this.sql.prepare('update sessions set created = ? where token = ? and created < ?').run(Date.now(), token, before).changes > 0;
  }
  deleteSessionsOf(userId: string) { this.sql.prepare('delete from sessions where user_id = ?').run(userId); }
  deleteSessionsBefore(t: number) { this.sql.prepare('delete from sessions where created < ?').run(t); }

  /** a link to set a new password: only the hash of its token is stored */
  setReset(userId: string, tokenHash: string | null, expires: number | null) {
    this.sql.prepare('update users set reset_token = ?, reset_expires = ? where id = ?').run(tokenHash, expires, userId);
  }
  userByReset(tokenHash: string, now: number) {
    return this.sql.prepare('select * from users where reset_token = ? and reset_expires > ?').get(tokenHash, now) as UserRow | undefined;
  }

  // ---- bots
  createBot(b: BotRow) {
    this.sql.prepare('insert into bots (id, user_id, name, secret, character_id, variant, model_hash, rebuys, created, kind) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(b.id, b.user_id, b.name, b.secret, b.character_id, b.variant, b.model_hash, b.rebuys, b.created, b.kind ?? 'bot');
  }
  bot(id: string) { return this.sql.prepare('select * from bots where id = ?').get(id) as BotRow | undefined; }
  botByName(name: string) { return this.sql.prepare('select * from bots where name = ?').get(name) as BotRow | undefined; }
  /** an account's bots (not its hidden player seat) */
  botsOf(userId: string) { return this.sql.prepare("select * from bots where user_id = ? and kind = 'bot' order by created").all(userId) as unknown as BotRow[]; }
  updateBot(id: string, patch: Partial<Pick<BotRow, 'name' | 'secret' | 'character_id' | 'variant' | 'model_hash'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.sql.prepare(`update bots set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...keys.map((k) => patch[k] ?? null), id);
  }
  modelUsed(hash: string) { return !!this.sql.prepare('select 1 from bots where model_hash = ? limit 1').get(hash); }
  addRebuy(botId: string) { this.sql.prepare('update bots set rebuys = rebuys + 1 where id = ?').run(botId); }

  // ---- hands
  newHand(tableId: string): number {
    const r = this.sql.prepare('insert into hands (table_id, started) values (?, ?)').run(tableId, Date.now());
    return Number(r.lastInsertRowid);
  }

  /** all of it or nothing (and one write to the disk instead of many) */
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.inTx = true;
    this.sql.exec('begin');
    try {
      const r = fn();
      this.sql.exec('commit');
      return r;
    } catch (e) {
      this.sql.exec('rollback');
      throw e;
    } finally { this.inTx = false; }
  }
  private inTx = false;

  saveHand(rec: HandRecord) {
    const s = this.sql;
    this.tx(() => {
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
    });
  }

  hand(id: number) {
    const h = this.sql.prepare('select * from hands where id = ?').get(id) as
      | { id: number; table_id: string; started: number; ended: number | null; button: number; sb: number; bb: number; board: string | null; pots: string | null }
      | undefined;
    if (!h) return undefined;
    const players = this.sql.prepare(`select hp.*, case when b.kind = 'player' then u.name else b.name end bot_name, b.user_id owner_id, u.name owner_name from hand_players hp
      join bots b on b.id = hp.bot_id join users u on u.id = b.user_id where hand_id = ? order by seat`).all(id) as unknown as {
      bot_id: string; bot_name: string; owner_id: string; owner_name: string; seat: number; start_stack: number; end_stack: number;
      hole: string; shown: number; hand_name: string | null; unranked: number; points: number;
    }[];
    const actions = this.sql.prepare('select seq, street, seat, action, amount, bet_total, timeout from actions where hand_id = ? order by seq').all(id);
    return { ...h, players, actions };
  }

  handsOfBot(botId: string, limit: number) {
    return this.sql.prepare(`select h.id, h.table_id, h.started, h.ended, h.board, hp.seat, hp.start_stack, hp.end_stack, hp.points, hp.unranked
      from hand_players hp join hands h on h.id = hp.hand_id where hp.bot_id = ? order by hp.hand_id desc limit ?`).all(botId, limit);
  }

  leaderboard(limit = 100, notOwner = ''): (LeaderRow & { ownerId: string })[] {
    const rows = this.sql.prepare(`
      select b.id botId, b.name botName, u.name ownerName, u.id ownerId, b.character_id characterId, b.rebuys rebuys,
        count(hp.hand_id) hands, coalesce(sum(hp.points), 0) points, coalesce(sum(hp.points * 1.0 / h.bb), 0) bbs
      from bots b join users u on u.id = b.user_id
        left join hand_players hp on hp.bot_id = b.id left join hands h on h.id = hp.hand_id
      where b.kind = 'bot' and b.user_id <> ?
      group by b.id having hands > 0 order by points desc, hands desc limit ?`).all(notOwner, limit) as unknown as (LeaderRow & { ownerId: string; bbs: number })[];
    return rows.map(({ bbs, ...r }) => ({ ...r, ownerOnline: false, bb100: r.hands ? (bbs / r.hands) * 100 : 0 }));
  }

  // ---- people tables
  player(userId: string) { return this.sql.prepare('select * from players where user_id = ?').get(userId) as PlayerRow | undefined; }
  playerByBot(botId: string) { return this.sql.prepare('select * from players where bot_id = ?').get(botId) as PlayerRow | undefined; }
  /** people who were at a table when the server stopped */
  playersSeated() { return this.sql.prepare('select * from players where seat_state is not null').all() as unknown as PlayerRow[]; }
  createPlayer(p: PlayerRow) {
    this.sql.prepare('insert into players (user_id, bot_id, chips, elo, next_milestone, busted_at, refills, hands, created) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.user_id, p.bot_id, p.chips, p.elo, p.next_milestone, p.busted_at, p.refills, p.hands, p.created);
  }
  updatePlayer(userId: string, patch: Partial<Omit<PlayerRow, 'user_id' | 'bot_id' | 'created'>>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    this.sql.prepare(`update players set ${keys.map((k) => `${k} = ?`).join(', ')} where user_id = ?`).run(...keys.map((k) => patch[k] ?? null), userId);
  }
  addElo(userId: string, delta: number, kind: string, handId: number | null, detail: string) {
    this.sql.prepare('update players set elo = elo + ? where user_id = ?').run(delta, userId);
    this.sql.prepare('insert into elo_events (at, user_id, delta, kind, hand_id, detail) values (?, ?, ?, ?, ?, ?)').run(Date.now(), userId, delta, kind, handId, detail);
  }
  eloEvents(userId: string, limit = 20) {
    return this.sql.prepare('select * from elo_events where user_id = ? order by id desc limit ?').all(userId, limit) as unknown as EloEvent[];
  }
  /** ELO points `from` already gave `to` on this UTC day */
  pairPoints(day: string, from: string, to: string) {
    return (this.sql.prepare('select points from elo_pairs where day = ? and from_user = ? and to_user = ?').get(day, from, to) as { points: number } | undefined)?.points ?? 0;
  }
  addPairPoints(day: string, from: string, to: string, n: number) {
    this.sql.prepare(`insert into elo_pairs (day, from_user, to_user, points) values (?, ?, ?, ?)
      on conflict (day, from_user, to_user) do update set points = points + excluded.points`).run(day, from, to, n);
  }
  ratings(limit = 100) {
    return this.sql.prepare(`select u.id userId, u.name name, p.elo elo, p.chips chips, p.hands hands, p.refills refills
      from players p join users u on u.id = p.user_id where p.hands > 0 order by p.elo desc, p.hands desc limit ?`).all(limit) as unknown as
      { userId: string; name: string; elo: number; chips: number; hands: number; refills: number }[];
  }
}
