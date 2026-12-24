import http from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BotClientMsg, BotServerMsg } from '../../shared/protocol';
import { checkAuthProof, uploadSignature } from '../../shared/movePacket';
import { CHARACTER_IDS, CHARACTER_VARIANTS } from '../../shared/characters';
import type { Config } from './config';
import { Db, type BotRow, type UserRow } from './db';
import { Lobby, type WatchConn } from './lobby';
import { checkGlb } from './models';
import { createMailer, type Mailer } from './mailer';
import { House } from './house';
import { People, PlayError } from './people';

export const VERSION = '0.3.0';

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'error') { super(message); }
}

/** bot names: plain letters */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.\-]{1,22}[A-Za-z0-9]$/;
/** people's names: letters with their accents too (Ayşe, Gökhan, José) */
const PERSON_RE = /^[\p{Script=Latin}0-9][\p{Script=Latin}0-9 _.\-]{1,22}[\p{Script=Latin}0-9]$/u;
/** names that look alike count as the same one: Gökhan, GOKHAN, gokhan */
const plain = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/ı/g, 'i').toLowerCase();
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.glb': 'model/gltf-binary', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

// off the main thread: a hash takes tens of milliseconds, and the tables run on that thread
// Two at a time per address, the rest wait their turn: a flood of sign-ins from one place slows down
// that place and nobody else.
const hashing = { now: new Map<string, number>(), queue: new Map<string, (() => void)[]>(), waiting: 0 };
async function derive(pw: string, salt: Buffer, ip: string): Promise<Buffer> {
  const { now, queue } = hashing;
  if ((now.get(ip) ?? 0) >= 2) {
    const q = queue.get(ip) ?? [];
    if (q.length >= 30 || hashing.waiting >= 300) throw new HttpError(503, 'too busy just now: try again in a moment', 'busy');
    hashing.waiting++;
    await new Promise<void>((go) => { q.push(go); queue.set(ip, q); });
    hashing.waiting--;
  } else now.set(ip, (now.get(ip) ?? 0) + 1);
  try {
    return await new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, 32, (e, k) => (e ? reject(e) : resolve(k))));
  } finally {
    const next = queue.get(ip)?.shift();
    if (next) next(); // takes over this place
    else {
      queue.delete(ip);
      const left = (now.get(ip) ?? 1) - 1;
      if (left > 0) now.set(ip, left); else now.delete(ip);
    }
  }
}
async function hashPassword(pw: string, ip: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${(await derive(pw, salt, ip)).toString('hex')}`;
}
async function checkPassword(pw: string, stored: string, ip: string) {
  const [, salt, hash] = stored.split('$');
  const want = Buffer.from(hash ?? '', 'hex');
  const h = await derive(pw, Buffer.from(salt ?? '', 'hex'), ip);
  return h.length === want.length && timingSafeEqual(h, want);
}
/** checked when the email is unknown, so a login takes as long either way */
const NO_USER = `scrypt$${'00'.repeat(16)}$${'00'.repeat(32)}`;
const id = (prefix: string, bytes = 6) => prefix + randomBytes(bytes).toString('hex');

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      // too much: say so, and let the rest run by unread (cutting the line would lose the answer)
      if (n > limit) { chunks.length = 0; reject(new HttpError(413, `that is larger than ${limit >= 1048576 ? `${Math.floor(limit / 1048576)} MB` : `${limit} bytes`}`, 'too_large')); }
      else chunks.push(c);
      if (n > limit + 100 * 1048576) req.destroy();
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const b = await readBody(req, 64 * 1024);
  if (!b.length) return {};
  try {
    const v = JSON.parse(b.toString('utf8'));
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'body must be a JSON object', 'bad_json');
  }
}

function cookie(req: http.IncomingMessage, name: string) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try { return decodeURIComponent(v.join('=')); } catch { return undefined; }
  }
  return undefined;
}

/** the address of a request; undefined when it is not a valid one (like "//") */
function urlOf(req: http.IncomingMessage): URL | undefined {
  try { return new URL(req.url ?? '/', 'http://x'); } catch { return undefined; }
}

/** counts events per key in a sliding window, e.g. failed sign-ins per address */
class Limiter {
  private seen = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {}
  private recent(key: string) {
    const from = Date.now() - this.windowMs;
    const list = (this.seen.get(key) ?? []).filter((t) => t > from);
    if (list.length) this.seen.set(key, list); else this.seen.delete(key);
    return list;
  }
  /** too many already */
  full(key: string) { return this.recent(key).length >= this.max; }
  add(key: string) { this.seen.set(key, [...this.recent(key), Date.now()]); }
  clear(key: string) { this.seen.delete(key); }
  /** forget keys with nothing recent */
  sweep() { for (const k of [...this.seen.keys()]) this.recent(k); }
}

export interface App {
  server: http.Server;
  db: Db;
  lobby: Lobby;
  mailer: Mailer;
  house: House;
  people: People;
  close(): Promise<void>;
}

const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}$/;
const VERIFY_TTL = 48 * 3600_000;
const RESET_TTL = 2 * 3600_000;
const SESSION_DAYS = 30;
/** bytes waiting for one reader before the server gives up on them */
const MAX_QUEUE = 1024 * 1024;

export function createApp(cfg: Config, dbFile = path.join(cfg.dataDir, 'poker4ai.db'), mailer: Mailer = createMailer()): App {
  const db = new Db(dbFile);
  const lobby = new Lobby(cfg, db);
  const house = new House(cfg, db, lobby);
  const people = new People(cfg, db, lobby);
  people.onReturn = (tableId) => { house.startNow(tableId); };
  const modelDir = path.join(cfg.dataDir, 'models');
  mkdirSync(modelDir, { recursive: true });
  const nonces = new Map<string, number>(); // upload nonces -> expiry
  const signups = new Limiter(20, 3600_000); // per address
  // failed sign-ins: per address, and per account from one address (never per account alone, or
  // anybody could lock a player out of their own account)
  const loginsByIp = new Limiter(30, 15 * 60_000);
  const loginsHere = new Limiter(10, 15 * 60_000);
  const resets = new Limiter(3, 3600_000); // reset mails per account
  const uploads = new Limiter(20, 3600_000); // 3D models per bot
  const badUploads = new Limiter(30, 3600_000); // uploads with a wrong signature, per address
  /** delete a model file no bot uses any more */
  const dropModel = (hash: string | null) => {
    if (hash && !db.modelUsed(hash)) rmSync(path.join(modelDir, hash + '.glb'), { force: true });
  };

  const tokenOf = (req: http.IncomingMessage) => {
    const auth = req.headers.authorization;
    return auth?.startsWith('Bearer ') ? auth.slice(7).trim() : cookie(req, 'p4ai_session');
  };
  const userOf = (req: http.IncomingMessage): UserRow | undefined => {
    const token = tokenOf(req);
    return token ? db.sessionUser(token, Date.now() - SESSION_DAYS * 86400_000) : undefined;
  };
  const needUser = (req: http.IncomingMessage) => {
    const u = userOf(req);
    if (!u) throw new HttpError(401, 'sign in first (session cookie or Authorization: Bearer <token>)', 'unauthorized');
    return u;
  };
  const needAdmin = (req: http.IncomingMessage) => {
    const u = needUser(req);
    if (!u.is_admin) throw new HttpError(403, 'admins only', 'forbidden');
    return u;
  };
  const sendMail = (u: UserRow, subject: string, text: string): Promise<boolean> =>
    mailer.send({ to: u.email, subject, text }).then(() => true, (e) => {
      const x = e as Error & { code?: string; response?: string };
      console.error(`mail to ${u.email} failed: ${[x.code, x.response, x.message].filter(Boolean).join(' · ') || String(e)}`);
      return false;
    });
  const sendVerification = (u: UserRow) => {
    const token = randomBytes(24).toString('hex');
    db.updateUser(u.id, { verify_token: token, verify_expires: Date.now() + VERIFY_TTL });
    return sendMail(u, 'Confirm your Poker4AI account',
      `Hi ${u.name},\n\nconfirm your email to start using Poker4AI:\n${cfg.publicUrl}/api/verify?token=${token}\n\nThe link works for 48 hours. If you did not sign up, ignore this mail: without your click nothing happens.`);
  };
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  /** the email belongs to them: the account can be used, and listed admins become admins */
  const confirmed = (u: UserRow) => {
    db.updateUser(u.id, { verified: 1, is_admin: cfg.adminEmails.includes(u.email.toLowerCase()) ? 1 : u.is_admin });
    return db.userById(u.id)!;
  };
  const sendReset = (u: UserRow) => {
    const token = randomBytes(24).toString('hex');
    db.setReset(u.id, sha(token), Date.now() + RESET_TTL);
    // the token sits after the #, so it is never sent to a server or a log by opening the link
    return sendMail(u, 'Set a new Poker4AI password',
      `Hi ${u.name},\n\nset a new password for Poker4AI here:\n${cfg.publicUrl}/#account?reset=${token}\n\nThe link works once, for 2 hours. If you did not ask for it, ignore this mail: your password stays as it is.`);
  };
  /** `seatToo`: also the person's own seat at the people tables (only its character can be changed) */
  const ownBot = (req: http.IncomingMessage, botId: string, seatToo = false) => {
    const u = needUser(req);
    const b = db.bot(botId);
    if (!b || b.user_id !== u.id || (b.kind === 'player' && !seatToo)) throw new HttpError(404, 'no such bot of yours', 'not_found');
    return b;
  };
  const publicBot = (b: BotRow) => ({
    botId: b.id, name: b.name, characterId: b.character_id, variant: b.variant,
    modelUrl: b.model_hash ? `/models/${b.model_hash}.glb` : null, rebuys: b.rebuys, created: b.created,
    tableId: lobby.tableOf(b.id)?.id ?? null,
  });
  const publicUser = (u: UserRow) => ({ userId: u.id, name: u.name, email: u.email, admin: !!u.is_admin });
  // behind a proxy every request comes from the proxy, so the visitor's IP is in a header
  const clientIp = (req: http.IncomingMessage) => {
    if (cfg.trustProxy) {
      const h = req.headers['cf-connecting-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',')[0];
      if (typeof h === 'string' && h.trim()) return h.trim();
    }
    return req.socket.remoteAddress ?? '';
  };
  // over https the session cookie must never travel over plain http
  const secure = cfg.publicUrl.startsWith('https://') ? '; Secure' : '';
  const sessionCookie = (res: http.ServerResponse, token: string) =>
    res.setHeader('Set-Cookie', `p4ai_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
  const session = (res: http.ServerResponse, u: UserRow) => {
    const token = randomBytes(32).toString('hex');
    db.createSession(token, u.id);
    sessionCookie(res, token);
    return { user: publicUser(u), token };
  };
  const checkNewPassword = (password: string) => {
    if (password.length < 8) throw new HttpError(400, 'password must be at least 8 characters', 'bad_password');
    if (password.length > 200) throw new HttpError(400, 'password must be at most 200 characters', 'bad_password');
  };
  const characterOf = (body: Record<string, unknown>, cur?: BotRow) => {
    const characterId = body.characterId === undefined ? cur?.character_id ?? 'unit7' : String(body.characterId);
    if (!(CHARACTER_IDS as readonly string[]).includes(characterId)) throw new HttpError(400, `characterId must be one of ${CHARACTER_IDS.join(', ')}`, 'bad_character');
    const variant = body.variant === undefined ? cur?.variant ?? 0 : Number(body.variant);
    if (!Number.isInteger(variant) || variant < 0 || variant >= CHARACTER_VARIANTS) throw new HttpError(400, `variant must be 0..${CHARACTER_VARIANTS - 1}`, 'bad_variant');
    return { characterId, variant };
  };

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<unknown> {
    const m = req.method ?? 'GET';
    const p = url.pathname;
    const seg = p.split('/').filter(Boolean); // ['api', ...]
    // browsers say when another website sends a request (a hidden form, say); scripts and bots do not
    // send this header, and the page's own calls say same-origin
    if (m !== 'GET' && req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'not from another website', 'forbidden');

    if (p === '/api/health') return { ok: true, version: VERSION };

    if (p === '/api/signup' && m === 'POST') {
      const ip = clientIp(req);
      if (signups.full(ip)) throw new HttpError(429, 'too many sign-ups from this address, try later', 'rate_limited');
      const body = await readJson(req);
      if (cfg.registrationToken && body.registrationToken !== cfg.registrationToken) throw new HttpError(403, 'an invitation code is needed to sign up here', 'registration_closed');
      const email = String(body.email ?? '').trim().toLowerCase();
      const name = String(body.name ?? '').normalize('NFC').trim().replace(/ +/g, ' ');
      const password = String(body.password ?? '');
      if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'enter a valid email address', 'bad_email');
      if (!PERSON_RE.test(name)) throw new HttpError(400, 'choose a name of 3 to 24 letters or digits (space, dot, _ and - only in between)', 'bad_name');
      checkNewPassword(password);
      signups.add(ip);
      // A sign-up nobody confirmed holds nothing. The same email starts again (only whoever knows the
      // new password can confirm it), and its name is free for the same browser, or once its link
      // has expired: somebody who mistyped their email is not locked out by their own name.
      const mine = cookie(req, 'p4ai_signup');
      const holders = () => {
        const byEmail = db.userByEmail(email);
        const byName = db.userById(db.userNames().find((x) => plain(x.name) === plain(name))?.id ?? '');
        if (byEmail?.verified) throw new HttpError(409, 'an account with this email exists: sign in, or set a new password', 'email_taken');
        const free = !byName || byName.id === byEmail?.id || (!byName.verified && ((byName.verify_expires ?? 0) < Date.now() || (!!mine && byName.signup_hash === sha(mine))));
        if (!free) throw new HttpError(409, 'that name is taken', 'name_taken');
        return [byEmail, byName].filter((o): o is UserRow => !!o);
      };
      holders();
      const passHash = await hashPassword(password, ip);
      // (asked again: somebody else may have signed up while the password was hashed)
      const replaced = holders();
      const u: UserRow = {
        id: id('u_'), email, name, pass_hash: passHash, created: Date.now(),
        verified: 0, is_admin: 0, verify_token: null, verify_expires: null,
      };
      // the old sign-up goes only now that the new one takes its place
      db.tx(() => {
        for (const o of replaced) db.deleteUnconfirmed(o.id);
        db.createUser(u);
      });
      // the browser that signed up confirms with one click; any other one is asked for the password
      const browser = randomBytes(24).toString('hex');
      db.updateUser(u.id, { signup_hash: sha(browser) });
      res.setHeader('Set-Cookie', `p4ai_signup=${browser}; HttpOnly; SameSite=Lax; Path=/api; Max-Age=${VERIFY_TTL / 1000}${secure}`);
      const sent = await sendVerification(u);
      res.statusCode = 201;
      return {
        ok: true,
        message: sent ? `We sent a confirmation link to ${email}. Open it to finish signing up.`
          : 'Your account is made, but the confirmation mail could not be sent just now. Try "Send the link again" in a minute.',
      };
    }
    // The mailed link. Opening it changes nothing (mail scanners open every link); it leads to the
    // page, which asks to confirm with POST.
    if (p === '/api/verify' && m === 'GET') {
      res.statusCode = 302;
      res.setHeader('Location', `/#account?confirm=${encodeURIComponent(String(url.searchParams.get('token') ?? ''))}`);
      return {};
    }
    if (p === '/api/verify' && m === 'POST') {
      const body = await readJson(req);
      const u = db.userByVerifyToken(String(body.token ?? ''));
      if (!u || (u.verify_expires ?? 0) < Date.now()) throw new HttpError(400, 'this link has expired or was replaced by a newer one', 'bad_token');
      if (u.verified) throw new HttpError(409, 'your email is confirmed already: sign in', 'already');
      const here = `verify|${u.id}`;
      if (loginsHere.full(here)) throw new HttpError(429, 'too many tries: wait 15 minutes, or set a new password', 'rate_limited');
      const mine = cookie(req, 'p4ai_signup');
      if (!mine || u.signup_hash !== sha(mine)) {
        // another browser, or somebody who never signed up: only the password shows it is their account
        if (body.password === undefined) throw new HttpError(401, `type the password you chose for ${u.name}`, 'need_password');
        if (!(await checkPassword(String(body.password), u.pass_hash, clientIp(req)))) { loginsHere.add(here); throw new HttpError(401, 'that is not the password you chose', 'bad_login'); }
      }
      return session(res, confirmed(u));
    }
    if (p === '/api/resend-verification' && m === 'POST') {
      const body = await readJson(req);
      const u = db.userByEmail(String(body.email ?? '').trim().toLowerCase());
      // same answer whether or not the address exists
      if (u && !u.verified && (u.verify_expires ?? 0) - VERIFY_TTL < Date.now() - 60_000) await sendVerification(u);
      return { ok: true, message: 'If that account is waiting for confirmation, a new link is on its way.' };
    }
    if (p === '/api/login' && m === 'POST') {
      const body = await readJson(req);
      const email = String(body.email ?? '').trim().toLowerCase();
      const ip = clientIp(req);
      const here = `${email}|${ip}`;
      if (loginsByIp.full(ip) || loginsHere.full(here)) throw new HttpError(429, 'too many failed sign-ins: wait 15 minutes, or set a new password', 'rate_limited');
      const u = db.userByEmail(email);
      if (!(await checkPassword(String(body.password ?? ''), u?.pass_hash ?? NO_USER, ip)) || !u) {
        loginsByIp.add(ip);
        loginsHere.add(here);
        throw new HttpError(401, 'wrong email or password', 'bad_login');
      }
      loginsHere.clear(here);
      if (!u.verified) throw new HttpError(403, 'confirm your email first: open the link we sent you', 'not_verified');
      // promote listed admins on login too, so ADMIN_EMAILS can be changed later
      if (!u.is_admin && cfg.adminEmails.includes(u.email.toLowerCase())) db.updateUser(u.id, { is_admin: 1 });
      return session(res, db.userById(u.id)!);
    }
    if (p === '/api/forgot-password' && m === 'POST') {
      const body = await readJson(req);
      const email = String(body.email ?? '').trim().toLowerCase();
      const u = db.userByEmail(email);
      // same answer whether or not the address exists; the house account has no mailbox
      if (u && u.id !== lobby.houseUserId && !resets.full(email)) {
        resets.add(email);
        void sendReset(u);
      }
      return { ok: true, message: 'If there is an account with that email, a link to set a new password is on its way.' };
    }
    if (p === '/api/reset-password' && m === 'POST') {
      const body = await readJson(req);
      const password = String(body.password ?? '');
      checkNewPassword(password);
      const hash = sha(String(body.token ?? ''));
      const owner = () => {
        const u = db.userByReset(hash, Date.now());
        if (!u) throw new HttpError(400, 'this link has expired or was already used: ask for a new one', 'bad_token');
        return u;
      };
      owner(); // before the work of hashing, and again after it: the link works once
      const passHash = await hashPassword(password, clientIp(req));
      const u = owner();
      db.updateUser(u.id, { pass_hash: passHash });
      db.setReset(u.id, null, null);
      if (!u.verified) confirmed(u); // the mail reached them, so the address is theirs
      // whoever knew the old password is signed out everywhere
      db.deleteSessionsOf(u.id);
      return session(res, db.userById(u.id)!);
    }
    if (p === '/api/logout' && m === 'POST') {
      const t = tokenOf(req);
      if (t) db.deleteSession(t);
      res.setHeader('Set-Cookie', `p4ai_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
      return { ok: true };
    }
    if (p === '/api/me') {
      const u = needUser(req);
      // a session ends 30 days after the last visit, not after the sign-in
      const token = cookie(req, 'p4ai_session');
      if (token && db.renewSession(token, Date.now() - 86400_000)) sessionCookie(res, token);
      return { user: publicUser(u), bots: db.botsOf(u.id).map(publicBot), limits: { botsPerTable: u.is_admin ? null : cfg.maxBotsPerOwnerPerTable } };
    }

    if (p === '/api/bots' && m === 'GET') return { bots: db.botsOf(needUser(req).id).map(publicBot) };
    if (p === '/api/bots' && m === 'POST') {
      const u = needUser(req);
      const body = await readJson(req);
      const name = String(body.name ?? '').trim();
      if (!NAME_RE.test(name)) throw new HttpError(400, 'name: 3-24 letters, digits, space, _ . -', 'bad_name');
      if (db.botByName(name)) throw new HttpError(409, 'that bot name is taken', 'name_taken');
      if (db.botsOf(u.id).length >= 10) throw new HttpError(400, 'at most 10 bots per account', 'too_many_bots');
      const { characterId, variant } = characterOf(body);
      const secret = randomBytes(32).toString('hex');
      const b: BotRow = { id: id('bot_'), user_id: u.id, name, secret, character_id: characterId, variant, model_hash: null, rebuys: 0, created: Date.now() };
      db.createBot(b);
      res.statusCode = 201;
      return { bot: publicBot(b), secret, note: 'store the secret now: it is shown only once' };
    }
    if (seg[1] === 'bots' && seg[2] && seg.length === 3 && m === 'PATCH') {
      const b = ownBot(req, seg[2], true);
      const body = await readJson(req);
      const patch: Parameters<Db['updateBot']>[1] = {};
      if (body.name !== undefined && b.kind !== 'player') {
        const name = String(body.name).trim();
        if (!NAME_RE.test(name)) throw new HttpError(400, 'name: 3-24 letters, digits, space, _ . -', 'bad_name');
        const other = db.botByName(name);
        if (other && other.id !== b.id) throw new HttpError(409, 'that bot name is taken', 'name_taken');
        patch.name = name;
      }
      if (body.characterId !== undefined || body.variant !== undefined) {
        const c = characterOf(body, b);
        patch.character_id = c.characterId;
        patch.variant = c.variant;
      }
      db.updateBot(b.id, patch);
      const nb = db.bot(b.id)!;
      lobby.refreshBot(nb);
      return { bot: publicBot(nb) };
    }
    if (seg[1] === 'bots' && seg[3] === 'secret' && m === 'POST') {
      const b = ownBot(req, seg[2]);
      const secret = randomBytes(32).toString('hex');
      db.updateBot(b.id, { secret });
      lobby.refreshBot(db.bot(b.id)!);
      lobby.kickBot(b.id, 'secret_rotated', 'the owner made a new secret: sign in again with it');
      return { secret, note: 'the old secret stops working now; a connected bot was disconnected' };
    }
    if (seg[1] === 'bots' && seg[3] === 'hands' && m === 'GET') {
      const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get('limit') ?? 20)) || 20));
      if (!db.bot(seg[2])) throw new HttpError(404, 'no such bot', 'not_found');
      return { hands: db.handsOfBot(seg[2], limit) };
    }

    if (p === '/api/nonce') {
      const nonce = randomBytes(16).toString('hex');
      // oldest first: drop the expired ones, and never keep more than a few thousand
      for (const [k, exp] of nonces) { if (exp >= Date.now() && nonces.size < 5000) break; nonces.delete(k); }
      nonces.set(nonce, Date.now() + 120_000);
      return { nonce, expiresInMs: 120_000 };
    }
    if (seg[1] === 'bots' && seg[3] === 'model' && m === 'PUT') {
      const botId = seg[2];
      const b = db.bot(botId);
      if (!b) throw new HttpError(404, 'no such bot', 'not_found');
      const sig = req.headers['x-signature'];
      if (b.kind === 'player') throw new HttpError(404, 'no such bot', 'not_found');
      if (sig === undefined) ownBot(req, botId); // owner session instead of a bot signature
      else if (badUploads.full(clientIp(req))) throw new HttpError(429, 'too many refused uploads from this address, try later', 'rate_limited');
      const buf = await readBody(req, cfg.model.maxBytes);
      if (sig !== undefined) {
        const nonce = String(req.headers['x-nonce'] ?? '');
        if (req.headers['x-bot-id'] !== botId) throw new HttpError(401, 'X-Bot-Id must match the bot in the URL', 'bad_signature');
        const exp = nonces.get(nonce);
        nonces.delete(nonce);
        if (!exp || exp < Date.now()) throw new HttpError(401, 'X-Nonce is unknown, used or expired: get a fresh one from /api/nonce', 'bad_nonce');
        const want = uploadSignature(b.secret, nonce, createHash('sha256').update(buf).digest());
        if (!/^[0-9a-f]{64}$/i.test(String(sig)) || !timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(String(sig), 'hex'))) {
          badUploads.add(clientIp(req));
          throw new HttpError(401, 'X-Signature does not match', 'bad_signature');
        }
      }
      // (counted only now that it is known to be the owner or the bot)
      if (uploads.full(botId)) throw new HttpError(429, 'too many uploads for this bot, try again in an hour', 'rate_limited');
      uploads.add(botId);
      const check = checkGlb(buf, cfg.model);
      if (!check.ok) throw new HttpError(422, check.error, 'bad_model');
      const file = path.join(modelDir, check.info.sha256 + '.glb');
      if (!existsSync(file)) writeFileSync(file, buf);
      db.updateBot(botId, { model_hash: check.info.sha256 });
      dropModel(b.model_hash);
      lobby.refreshBot(db.bot(botId)!);
      return { ok: true, modelUrl: `/models/${check.info.sha256}.glb`, model: check.info };
    }
    if (seg[1] === 'bots' && seg[3] === 'model' && m === 'DELETE') {
      const b = ownBot(req, seg[2]);
      db.updateBot(b.id, { model_hash: null });
      dropModel(b.model_hash);
      lobby.refreshBot(db.bot(b.id)!);
      return { ok: true };
    }

    // ---- admin
    if (p === '/api/admin/users' && m === 'GET') {
      needAdmin(req);
      return { users: db.users().map((u) => ({ userId: u.id, email: u.email, name: u.name, verified: !!u.verified, admin: !!u.is_admin, bots: u.bots, created: u.created })) };
    }
    if (seg[1] === 'admin' && seg[2] === 'users' && seg[3] && m === 'PATCH') {
      const me = needAdmin(req);
      const u = db.userById(seg[3]);
      if (!u) throw new HttpError(404, 'no such user', 'not_found');
      const body = await readJson(req);
      if (typeof body.admin !== 'boolean') throw new HttpError(400, 'send {"admin": true|false}', 'bad_request');
      if (u.id === me.id && !body.admin) throw new HttpError(400, 'you cannot remove your own admin rights', 'bad_request');
      if (!body.admin && cfg.adminEmails.includes(u.email.toLowerCase())) throw new HttpError(400, 'this admin is set in ADMIN_EMAILS on the server', 'bad_request');
      if (body.admin && !u.verified) throw new HttpError(400, 'the user has not confirmed their email yet', 'bad_request');
      db.updateUser(u.id, { is_admin: body.admin ? 1 : 0 });
      return { ok: true };
    }
    if (seg[1] === 'admin' && seg[2] === 'bots' && seg[3] && seg[4] === 'model' && m === 'DELETE') {
      needAdmin(req);
      const b = db.bot(seg[3]);
      if (!b) throw new HttpError(404, 'no such bot', 'not_found');
      db.updateBot(b.id, { model_hash: null });
      dropModel(b.model_hash);
      lobby.refreshBot(db.bot(b.id)!);
      return { ok: true };
    }

    // ---- people tables
    // the Play card also learns how long until house bots sit down (it offers to start now)
    const playState = (u: UserRow) => {
      const st = people.state(u);
      return { ...st, houseInMs: st.seat ? house.waitLeft(st.seat.tableId) : null };
    };
    if (p === '/api/play' && m === 'GET') return playState(needUser(req));
    if (p === '/api/play/ratings') return { ratings: people.ratings() };
    if (seg[1] === 'play' && seg.length === 3 && m === 'POST') {
      const u = needUser(req);
      const body = await readJson(req);
      try {
        if (seg[2] === 'sit') people.sit(u);
        else if (seg[2] === 'leave') people.leave(u);
        else if (seg[2] === 'refill') people.refill(u);
        else if (seg[2] === 'next') {
          const at = people.state(u).seat?.tableId;
          people.next(u, !!at && house.waitLeft(at) !== null);
        }
        else if (seg[2] === 'fast') people.fast(u, !!body.on);
        else if (seg[2] === 'bot-remove' || seg[2] === 'bot-add') {
          const t = people.hostTable(u);
          const seat = Number(body.seat);
          const ok = seg[2] === 'bot-remove' ? house.remove(t, seat) : house.add(t, seat);
          if (!ok) throw new PlayError(400, 'bad_seat', seg[2] === 'bot-remove' ? 'there is no house bot in that seat' : 'that seat is not empty');
        }
        else if (seg[2] === 'start') {
          const t = people.state(u).seat?.tableId;
          if (t) house.startNow(t);
        }
        else if (seg[2] === 'move') return { ok: true, move: people.move(u, String(body.action ?? ''), Number(body.amount ?? 0), typeof body.handId === 'number' ? body.handId : undefined) };
        else throw new HttpError(404, 'no such endpoint', 'not_found');
      } catch (e) {
        if (e instanceof PlayError) throw new HttpError(e.status, e.message, e.code);
        throw e;
      }
      return playState(u);
    }

    if (p === '/api/limits') return { model: cfg.model, table: { ...cfg.table }, botsPerOwnerPerTable: cfg.maxBotsPerOwnerPerTable, inviteOnly: !!cfg.registrationToken };
    if (p === '/api/tables') return { tables: lobby.summaries() };
    if (p === '/api/leaderboard') return { leaderboard: lobby.leaderboard() };
    if (seg[1] === 'hands' && seg[2]) {
      const h = db.hand(Number(seg[2]));
      if (!h || !h.ended) throw new HttpError(404, 'no such finished hand', 'not_found');
      const viewer = userOf(req);
      return {
        hand: {
          handId: h.id, tableId: h.table_id, started: h.started, ended: h.ended, button: h.button, sb: h.sb, bb: h.bb,
          board: h.board ? h.board.split(' ').filter(Boolean) : [], pots: h.pots ? JSON.parse(h.pots) : [],
          // hole cards are public only if shown at showdown, or to the bot's owner
          players: h.players.map((pl) => ({
            botId: pl.bot_id, botName: pl.bot_name, ownerName: pl.owner_name, seat: pl.seat, startStack: pl.start_stack, endStack: pl.end_stack,
            points: pl.points, unranked: !!pl.unranked, handName: pl.hand_name,
            hole: pl.shown || viewer?.id === pl.owner_id ? pl.hole.split(' ') : null,
          })),
          actions: h.actions,
        },
      };
    }
    throw new HttpError(404, 'no such endpoint', 'not_found');
  }

  function serveFile(res: http.ServerResponse, file: string, cache: string, type?: string) {
    res.setHeader('Content-Type', type ?? MIME[path.extname(file)] ?? 'application/octet-stream');
    res.setHeader('Cache-Control', cache);
    res.end(readFileSync(file));
  }

  const server = http.createServer(async (req, res) => {
    // the site is never shown inside another page, and files are only what they say they are
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      const url = urlOf(req);
      if (!url) throw new HttpError(400, 'bad address', 'bad_request');
      if (url.pathname.startsWith('/api/')) {
        const out = await api(req, res, url);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(out));
        return;
      }
      if (url.pathname === '/watch/stream') return watchStream(req, res, url);
      if (url.pathname.startsWith('/models/')) {
        const name = path.basename(url.pathname);
        if (!/^[0-9a-f]{64}\.glb$/.test(name) || !existsSync(path.join(modelDir, name))) throw new HttpError(404, 'no such model', 'not_found');
        return serveFile(res, path.join(modelDir, name), 'public, max-age=31536000, immutable');
      }
      if (url.pathname === '/llms.txt' || url.pathname === '/bot-guide.md') {
        // one source, two addresses: /llms.txt (plain text, for AI agents) and /bot-guide.md
        const f = path.join(cfg.docsDir, 'BOT_GUIDE.md');
        if (!existsSync(f)) throw new HttpError(404, 'guide not written yet', 'not_found');
        return serveFile(res, f, 'no-cache', url.pathname === '/llms.txt' ? 'text/plain; charset=utf-8' : undefined);
      }
      // the web app
      let asked = '';
      try { asked = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'bad address', 'bad_request'); }
      const rel = path.normalize(asked).replace(/^([/\\])+/, '');
      let file = path.join(cfg.webDist, rel);
      const known = !asked.includes('\0') && file.startsWith(cfg.webDist + path.sep) && existsSync(file) && !statSync(file).isDirectory();
      // a file of an older build is gone: say so, instead of sending the page in place of a script
      if (!known && asked.startsWith('/assets/')) throw new HttpError(404, 'no such file', 'not_found');
      if (!known) file = path.join(cfg.webDist, 'index.html');
      if (!existsSync(file)) throw new HttpError(404, 'web app not built: run npm run build:web', 'not_found');
      return serveFile(res, file, file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    } catch (e) {
      const err = e instanceof HttpError ? e : new HttpError(500, 'internal error', 'internal');
      if (!(e instanceof HttpError)) console.error(e);
      if (!res.headersSent) {
        res.statusCode = err.status;
        res.setHeader('Content-Type', 'application/json');
      }
      res.end(JSON.stringify({ error: err.code, message: err.message }));
    }
  });

  // ------------------------------------------------------------------ sockets
  const botWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const watchWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const p = urlOf(req)?.pathname;
    if (p === '/bot') botWss.handleUpgrade(req, socket, head, (ws) => onBot(ws));
    else if (p === '/watch') watchWss.handleUpgrade(req, socket, head, (ws) => onWatch(ws, req));
    else socket.destroy();
  });

  const alive = new WeakMap<WebSocket, boolean>();
  /** send, unless the other side has stopped reading: then the queue would only grow in memory */
  const push = (ws: WebSocket, m: object) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_QUEUE) return ws.terminate();
    ws.send(JSON.stringify(m));
  };
  /** open /watch/stream responses */
  const streams = new Set<http.ServerResponse>();
  const heartbeat = setInterval(() => {
    for (const l of [signups, loginsByIp, loginsHere, resets, uploads, badUploads]) l.sweep();
    for (const ws of [...botWss.clients, ...watchWss.clients]) {
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }, 20_000);

  function onBot(ws: WebSocket) {
    alive.set(ws, true);
    // a broken or oversized frame ends that connection (ws closes it), never the server
    ws.on('error', () => {});
    ws.on('pong', () => alive.set(ws, true));
    const send = (m: BotServerMsg) => push(ws, m);
    const conn = { send: (m: object) => send(m as BotServerMsg), close: () => ws.close() };
    const nonce = randomBytes(16).toString('hex');
    let bot: BotRow | undefined;
    let msgs = 0;
    const rate = setInterval(() => { msgs = 0; }, 1000);
    const authTimer = setTimeout(() => {
      if (!bot) { send({ type: 'error', code: 'auth_timeout', message: 'send auth within 10 seconds', fatal: true }); ws.close(); }
    }, 10_000);
    send({ type: 'hello', protocol: 1, nonce, server: `poker4ai/${VERSION}` });

    ws.on('message', (raw) => {
      if (++msgs > cfg.botRateLimit) { send({ type: 'error', code: 'rate_limited', message: `more than ${cfg.botRateLimit} messages per second`, fatal: true }); ws.close(); return; }
      let msg: BotClientMsg;
      try {
        msg = JSON.parse(raw.toString());
        if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) throw new Error('not an object');
      } catch { return send({ type: 'error', code: 'bad_json', message: 'messages must be JSON objects' }); }
      if (!bot) {
        if (msg.type !== 'auth') return send({ type: 'error', code: 'unauthenticated', message: 'first message must be auth' });
        const b = typeof msg.botId === 'string' ? db.bot(msg.botId) : undefined;
        // (a person's own seat is no bot: only the Play page moves it)
        if (!b || b.kind === 'player' || !checkAuthProof(b.secret, nonce, typeof msg.proof === 'string' ? msg.proof : '')) {
          send({ type: 'error', code: 'bad_auth', message: 'unknown botId or wrong proof: proof = hex HMAC-SHA256(secret bytes, nonce bytes)', fatal: true });
          ws.close();
          return;
        }
        bot = b;
        clearTimeout(authTimer);
        lobby.attachBot(b.id, conn);
        send({ type: 'welcome', botId: b.id, botName: b.name, ownerName: db.userById(b.user_id)!.name });
        // reconnecting to a held seat happens automatically
        if (lobby.tableOf(b.id)) joinTable();
        return;
      }
      if (!lobby.isCurrent(bot.id, conn)) return; // replaced by a newer connection
      switch (msg.type) {
        case 'join': return joinTable(typeof msg.tableId === 'string' ? msg.tableId : undefined);
        case 'leave': return lobby.leave(bot.id);
        case 'move': {
          const t = lobby.tableOf(bot.id);
          if (!t) return send({ type: 'error', code: 'not_seated', message: 'join a table first' });
          return t.handleMove(bot.id, typeof msg.hex === 'string' ? msg.hex : '');
        }
        case 'ping': return send({ type: 'pong', t: typeof msg.t === 'number' ? msg.t : Date.now() });
        default: return send({ type: 'error', code: 'bad_type', message: 'unknown message type' });
      }
    });

    function joinTable(tableId?: string) {
      const b = db.bot(bot!.id)!;
      const r = lobby.join(b, tableId);
      if ('error' in r) return send({ type: 'error', code: 'join_failed', message: r.error });
      const cfgT = cfg.table;
      send({ type: 'seated', tableId: r.table.id, tableName: r.table.name, seat: r.seat, stack: r.table.seatInfo(r.seat).stack, sb: cfgT.sb, bb: cfgT.bb });
      send(r.table.snapshot());
    }

    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(rate);
      if (bot) lobby.detachBot(bot.id, conn);
    });
  }

  /**
   * The spectator feed as Server-Sent Events, for browsers whose WebSocket is blocked on the way
   * (antivirus web shields, some proxies). Same events as WS /watch; to switch tables the page
   * opens a new stream.
   */
  function watchStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    // some filtering proxies hold back the first few KB of a response: push past them
    res.write(`:${' '.repeat(2048)}\n\nretry: 2000\n\n`);
    const conn: WatchConn = {
      userId: userOf(req)?.id,
      tableId: '',
      send: (m) => {
        if (res.writableEnded || res.destroyed) return;
        if (res.writableLength > MAX_QUEUE) return void res.destroy();
        res.write(`data: ${JSON.stringify(m)}\n\n`);
      },
    };
    lobby.addWatcher(conn, url.searchParams.get('table') ?? 't1');
    // Cloudflare closes a response that stays silent for 100 seconds
    const ping = setInterval(() => res.write(':\n\n'), 15_000);
    streams.add(res);
    const done = () => {
      clearInterval(ping);
      streams.delete(res);
      lobby.removeWatcher(conn);
    };
    res.on('error', () => {});
    req.on('close', done);
  }

  function onWatch(ws: WebSocket, req: http.IncomingMessage) {
    alive.set(ws, true);
    ws.on('error', () => {});
    ws.on('pong', () => alive.set(ws, true));
    const u = userOf(req);
    const url = urlOf(req)!; // (checked before the upgrade)
    const conn: WatchConn = {
      userId: u?.id,
      tableId: '',
      send: (m) => push(ws, m),
    };
    lobby.addWatcher(conn, url.searchParams.get('table') ?? 't1');
    let from = 0, msgs = 0;
    ws.on('message', (raw) => {
      // a page sends one message per click; every one makes the server send a whole table back
      if (Date.now() - from > 5000) { from = Date.now(); msgs = 0; }
      if (++msgs > 40) return ws.terminate();
      try {
        const m = JSON.parse(raw.toString());
        if (m?.type === 'watch' && typeof m.tableId === 'string') lobby.watch(conn, m.tableId);
      } catch { /* ignore */ }
    });
    ws.on('close', () => lobby.removeWatcher(conn));
  }

  return {
    server, db, lobby, mailer, house, people,
    close: () => new Promise<void>((resolve) => {
      clearInterval(heartbeat);
      house.close();
      people.close();
      lobby.closeAll();
      for (const ws of [...botWss.clients, ...watchWss.clients]) ws.terminate();
      for (const res of streams) res.end();
      server.close(() => { db.close(); resolve(); });
    }),
  };
}
