// What a stranger can send must never take the server down, and accounts stay with their owners.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createMailer } from '../src/server/mailer';
import { Db } from '../src/server/db';
import { backup } from '../src/server/upkeep';
import { authProof } from '../shared/movePacket';
import { confirmMail, verifyToken } from './helpers';

let app: App;
let base = '';
let port = 0;
let dir = '';
const thrown: unknown[] = [];
const note = (e: unknown) => thrown.push(e);

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-sec-'));
  app = createApp(loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), house: { fillTo: 0, delayMs: 0 } }), undefined, createMailer({}, true));
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  port = (app.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = async (p: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as any, cookies: r.headers.getSetCookie() };
};
const raw = (text: string) => new Promise<string>((resolve) => {
  let got = '';
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  s.on('data', (d) => { got += d; });
  s.on('error', () => resolve(got));
  s.on('close', () => resolve(got));
  setTimeout(() => { s.destroy(); resolve(got); }, 400);
});
const socket = (p: string, headers: Record<string, string> = {}) => new Promise<WebSocket>((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`, { headers });
  ws.on('error', () => resolve(ws));
  ws.on('open', () => resolve(ws));
});
const signUp = async (name: string, email = `${name.toLowerCase()}@example.test`, password = 'correct horse') => post('/api/signup', { email, name, password });

describe('a server on the open internet', () => {
  it('survives anything a stranger sends', async () => {
    process.on('uncaughtException', note);
    process.on('unhandledRejection', note);
    try {
      expect(await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).toContain(' 400 ');
      expect(await raw('GET /% HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).toContain(' 400 ');
      const upgrade = 'Host: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
      await raw(`GET // HTTP/1.1\r\n${upgrade}\r\n`);
      await raw(`GET /watch HTTP/1.1\r\n${upgrade}Cookie: p4ai_session=%\r\n\r\n`);
      for (const m of ['null', '1', '"x"', '[]', '{}', '{"type":"auth","botId":{"toString":1}}', '{"type":"auth","botId":[],"proof":{}}', 'x'.repeat(40_000)]) {
        const ws = await socket('/bot');
        ws.send(m);
        const w2 = await socket('/watch');
        w2.send(m);
        w2.send('{"type":"watch","tableId":"__proto__"}');
        await new Promise((r) => setTimeout(r, 30));
        ws.terminate();
        w2.terminate();
      }
      const flood = await socket('/watch');
      const closed = new Promise((r) => flood.on('close', r));
      for (let i = 0; i < 200; i++) flood.send('{"type":"watch","tableId":"p1"}');
      await closed;
      await new Promise((r) => setTimeout(r, 100));
      expect((await fetch(base + '/api/health')).status).toBe(200);
      expect(thrown).toEqual([]);
    } finally {
      process.off('uncaughtException', note);
      process.off('unhandledRejection', note);
    }
  });

  it('confirms an email with one click where the sign-up was made, else with the password', async () => {
    const r = await signUp('Gökhan');
    expect(r.status).toBe(201);
    const cookie = r.cookies.find((c) => c.startsWith('p4ai_signup='))!.split(';')[0]!;
    const token = verifyToken(app, 'gökhan@example.test');
    expect((await post('/api/verify', { token })).json.error).toBe('need_password');
    const ok = await post('/api/verify', { token }, { Cookie: cookie });
    expect(ok.json.user.name).toBe('Gökhan');
    // a name that looks the same is taken
    expect((await signUp('GOKHAN', 'other@example.test')).json.error).toBe('name_taken');
  });

  it('a sign-up nobody confirmed blocks neither its email nor, for the same browser, its name', async () => {
    const first = await signUp('Mistyped', 'wrnog@example.test');
    const cookie = first.cookies.find((c) => c.startsWith('p4ai_signup='))!.split(';')[0]!;
    expect((await signUp('Mistyped', 'right@example.test')).json.error).toBe('name_taken');
    expect((await post('/api/signup', { email: 'right@example.test', name: 'Mistyped', password: 'correct horse' }, { Cookie: cookie })).status).toBe(201);
    // somebody signs up with an address that is not theirs; its owner is not locked out by that
    await signUp('Stranger', 'victim@example.test', 'the strangers password');
    expect((await signUp('Victim', 'victim@example.test', 'my own password')).status).toBe(201);
    // a sign-up that is refused leaves the one that waits alone
    expect((await signUp('Gökhan', 'victim@example.test', 'the strangers password')).json.error).toBe('name_taken');
    await confirmMail(app, base, 'victim@example.test', 'my own password');
    expect((await post('/api/login', { email: 'victim@example.test', password: 'the strangers password' })).status).toBe(401);
  });

  it('takes sign-ups only from its own pages, not from forms on other websites', async () => {
    const r = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'cross-site' }, body: '{"email":"f@example.test","name":"Form","password":"correct horse"}' });
    expect(r.status).toBe(403);
    expect(app.db.userByEmail('f@example.test')).toBeUndefined();
    // (a script that does not name the type is fine)
    expect((await fetch(base + '/api/login', { method: 'POST', body: '{"email":"nobody@example.test","password":"whatever"}' })).status).toBe(401);
  });

  it('slows down password guessing, and a forgotten password can be set anew', async () => {
    await signUp('Nur');
    await confirmMail(app, base, 'nur@example.test');
    const old = (await post('/api/login', { email: 'nur@example.test', password: 'correct horse' })).json.token as string;
    for (let i = 0; i < 10; i++) expect((await post('/api/login', { email: 'nur@example.test', password: 'guess ' + i })).status).toBe(401);
    expect((await post('/api/login', { email: 'nur@example.test', password: 'correct horse' })).status).toBe(429);

    const same = (await post('/api/forgot-password', { email: 'nobody@example.test' })).json;
    expect((await post('/api/forgot-password', { email: 'nur@example.test' })).json).toEqual(same);
    const token = app.mailer.outbox.findLast((m) => m.to === 'nur@example.test')!.text.match(/#account\?reset=([0-9a-f]+)/)![1]!;
    expect((await post('/api/reset-password', { token, password: 'short' })).status).toBe(400);
    const done = await post('/api/reset-password', { token, password: 'a brand new one' });
    expect(done.json.user.name).toBe('Nur');
    expect((await post('/api/reset-password', { token, password: 'a second time' })).json.error).toBe('bad_token');
    // whoever was signed in with the old password is out
    expect((await fetch(base + '/api/me', { headers: { Authorization: `Bearer ${old}` } })).status).toBe(401);
    expect((await fetch(base + '/api/me', { headers: { Authorization: `Bearer ${done.json.token}` } })).status).toBe(200);
  });

  it('many people behind one address can sign in at the same moment', async () => {
    const all = await Promise.all(Array.from({ length: 14 }, (_, i) => post('/api/login', { email: i % 2 ? 'victim@example.test' : 'gökhan@example.test', password: i % 2 ? 'my own password' : 'correct horse' })));
    expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
  });

  it("a person's seat cannot be used as a bot", async () => {
    await signUp('Oya');
    await confirmMail(app, base, 'oya@example.test');
    const token = (await post('/api/login', { email: 'oya@example.test', password: 'correct horse' })).json.token as string;
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const { player } = await (await fetch(base + '/api/play', { headers: auth })).json() as any;
    expect((await post(`/api/bots/${player.botId}/secret`, {}, auth)).status).toBe(404);
    const look = await fetch(`${base}/api/bots/${player.botId}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ characterId: 'boo', variant: 1, name: 'Sneaky' }) });
    expect(look.status).toBe(200);
    expect(app.db.bot(player.botId)!.name).not.toBe('Sneaky');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/bot`);
    const last = new Promise<any>((resolve) => ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'hello') ws.send(JSON.stringify({ type: 'auth', botId: player.botId, proof: authProof(app.db.bot(player.botId)!.secret, m.nonce) }));
      else resolve(m);
    }));
    expect((await last).code).toBe('bad_auth');
  });

  it('copies the database once a day and keeps the last seven', async () => {
    const day = 86400_000, t0 = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 9; i++) expect(await backup(app.db, dir, t0 + i * day)).toBeTruthy();
    expect(await backup(app.db, dir, t0 + 8 * day)).toBeNull();
    const files = readdirSync(path.join(dir, 'backups')).sort();
    expect(files).toHaveLength(7);
    expect(files.at(-1)).toBe('poker4ai-2026-01-09.db');
    const copy = new Db(path.join(dir, 'backups', files.at(-1)!));
    expect(copy.userByEmail('nur@example.test')?.name).toBe('Nur');
    copy.close();
    expect(existsSync(path.join(dir, 'backups', files.at(-1)! + '.part'))).toBe(false);
  }, 60_000);
});
