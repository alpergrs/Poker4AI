import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { authProof, encodeMove, uploadSignature } from '../shared/movePacket';
import { runBot } from '../examples/bot';
import type { BotServerMsg, WatchEvent } from '../shared/protocol';
import { makeGlb } from './glb';

let app: App;
let base = '';
let dir = '';
const bots: { close(): void }[] = [];

async function api(p: string, init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string>; raw?: Buffer } = {}) {
  const res = await fetch(base + p, {
    method: init.method ?? (init.body || init.raw ? 'POST' : 'GET'),
    headers: { ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    body: init.raw ?? (init.body ? JSON.stringify(init.body) : undefined),
  });
  return { status: res.status, json: (await res.json()) as any, headers: res.headers };
}
const until = async (f: () => boolean, ms = 20000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-'));
  const cfg = loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), botRateLimit: 10000 });
  cfg.table = { ...cfg.table, turnMs: 600, actionDelayMs: 1, streetDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1 };
  app = createApp(cfg);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const b of bots) b.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('server end to end', () => {
  const users: Record<string, string> = {};
  const created: Record<string, { botId: string; secret: string }> = {};

  it('signs up owners and creates bots', async () => {
    expect((await api('/api/health')).json.ok).toBe(true);
    for (const name of ['Alper', 'Bora', 'Ceren']) {
      const r = await api('/api/signup', { body: { name, password: 'correct horse' } });
      expect(r.status).toBe(201);
      expect(r.headers.get('set-cookie')).toContain('HttpOnly');
      users[name] = r.json.token;
    }
    expect((await api('/api/signup', { body: { name: 'alper', password: 'correct horse' } })).status).toBe(409);
    expect((await api('/api/login', { body: { name: 'Alper', password: 'wrong pass' } })).status).toBe(401);
    expect((await api('/api/bots', { body: { name: 'NoAuth' } })).status).toBe(401);
    expect((await api('/api/bots', { token: users.Alper, body: { name: 'Bad', characterId: 'nobody' } })).status).toBe(400);

    for (const [owner, name] of [['Alper', 'AlperBot'], ['Alper', 'AlperBot-2'], ['Bora', 'BoraBot'], ['Ceren', 'CerenBot']]) {
      const r = await api('/api/bots', { token: users[owner], body: { name, characterId: 'ember', variant: 1 } });
      expect(r.status).toBe(201);
      expect(r.json.secret).toMatch(/^[0-9a-f]{64}$/);
      created[name] = { botId: r.json.bot.botId, secret: r.json.secret };
    }
    const me = await api('/api/me', { token: users.Alper });
    expect(me.json.bots.map((b: any) => b.name)).toEqual(['AlperBot', 'AlperBot-2']);
    expect(JSON.stringify(me.json)).not.toContain(created.AlperBot.secret);
  });

  it('rejects a bad auth proof', async () => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/bot');
    const msgs: BotServerMsg[] = [];
    ws.on('message', (m) => {
      const msg = JSON.parse(m.toString());
      msgs.push(msg);
      if (msg.type === 'hello') ws.send(JSON.stringify({ type: 'auth', botId: created.BoraBot.botId, proof: authProof('ab'.repeat(32), msg.nonce) }));
    });
    await new Promise((r) => ws.on('close', r));
    expect(msgs.at(-1)).toMatchObject({ type: 'error', code: 'bad_auth', fatal: true });
  });

  it('plays hands; owner sees own cards; same-owner bots are unranked; bad hex and timeouts handled', async () => {
    // owner Alper watches (makes Alper online)
    const watch = new WebSocket(base.replace('http', 'ws') + '/watch?table=t1', { headers: { Cookie: `p4ai_session=${users.Alper}` } });
    const seen: WatchEvent[] = [];
    watch.on('message', (m) => seen.push(JSON.parse(m.toString())));

    const ws = base.replace('http', 'ws') + '/bot';
    for (const name of ['AlperBot', 'AlperBot-2', 'BoraBot']) bots.push(runBot({ url: ws, ...created[name], log: () => {} }));

    // CerenBot is hand-written: first turn sends junk hex, second turn never answers (timeout), then plays properly
    const c = new WebSocket(ws);
    const cMsgs: BotServerMsg[] = [];
    let turns = 0;
    c.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as BotServerMsg;
      cMsgs.push(m);
      if (m.type === 'hello') c.send(JSON.stringify({ type: 'auth', botId: created.CerenBot.botId, proof: authProof(created.CerenBot.secret, m.nonce) }));
      if (m.type === 'welcome') c.send(JSON.stringify({ type: 'join', tableId: 't1' }));
      if (m.type === 'your_turn') {
        turns++;
        if (turns === 1) {
          c.send(JSON.stringify({ type: 'move', hex: 'deadbeef' }));
          // and a replayed/forged one signed with the wrong nonce
          c.send(JSON.stringify({ type: 'move', hex: encodeMove({ action: 'fold', amount: 0, handId: m.handId, turnSeq: m.turnSeq }, created.CerenBot.secret, '00'.repeat(16)) }));
        }
        if (turns === 2) return; // let it time out
        const action = m.canCheck ? 'check' : 'call';
        c.send(JSON.stringify({ type: 'move', hex: encodeMove({ action, amount: 0, handId: m.handId, turnSeq: m.turnSeq }, created.CerenBot.secret, m.nonce) }));
      }
    });
    bots.push({ close: () => c.close() });

    const ended = () => seen.filter((e) => e.type === 'hand_end').length;
    await until(() => ended() >= 200, 60000);

    // bad hex and forged mac produced errors, not a crash
    const errs = cMsgs.filter((m) => m.type === 'error').map((m) => (m as any).code);
    expect(errs).toContain('bad_format');
    expect(errs).toContain('bad_mac');
    // the ignored turn timed out
    expect(seen.some((e) => e.type === 'action' && (e as any).timeout)).toBe(true);

    // owner gets my_cards only for their bots
    const mine = seen.filter((e) => e.type === 'my_cards') as Extract<WatchEvent, { type: 'my_cards' }>[];
    expect(mine.length).toBeGreaterThan(0);
    const snap = seen.find((e) => e.type === 'table_state') as Extract<WatchEvent, { type: 'table_state' }>;
    expect(snap).toBeTruthy();
    const alperSeats = new Set(seen.flatMap((e) => (e.type === 'seat_update' && e.seat.ownerName === 'Alper' ? [e.seat.seat] : [])));
    for (const m of mine) expect(alperSeats.has(m.seat)).toBe(true);
    expect(seen.some((e) => e.type === 'hand_start' && (e as any).unranked?.length)).toBe(true);

    // database: chips conserved per hand, same-owner bots never gain points
    const rows = app.db.sql.prepare('select hand_id, bot_id, start_stack, end_stack, unranked, points from hand_players').all() as any[];
    const byHand = new Map<number, any[]>();
    for (const r of rows) byHand.set(r.hand_id, [...(byHand.get(r.hand_id) ?? []), r]);
    for (const ps of byHand.values()) expect(ps.reduce((a, p) => a + p.end_stack - p.start_stack, 0)).toBe(0);
    const alperIds = [created.AlperBot.botId, created['AlperBot-2'].botId];
    for (const r of rows) {
      if (r.unranked) expect(alperIds).toContain(r.bot_id);
      if (r.unranked) expect(r.points).toBeLessThanOrEqual(0);
      else expect(r.points).toBe(r.end_stack - r.start_stack);
    }

    const lb = (await api('/api/leaderboard')).json.leaderboard;
    expect(lb.length).toBe(4);
    expect(lb.find((r: any) => r.botName === 'AlperBot').ownerOnline).toBe(true);
    expect(lb.find((r: any) => r.botName === 'BoraBot').ownerOnline).toBe(false);

    // hand history hides unshown hole cards from strangers but not from the owner
    const handId = [...byHand.keys()][0];
    const pub = (await api(`/api/hands/${handId}`, { token: users.Bora })).json.hand;
    const own = (await api(`/api/hands/${handId}`, { token: users.Alper })).json.hand;
    for (const p of own.players) if (p.ownerName === 'Alper') expect(p.hole).toHaveLength(2);
    for (const p of pub.players) if (p.ownerName === 'Alper' && !p.handName) expect(p.hole).toBeNull();
    expect((await api('/api/tables')).json.tables[0].players).toBeGreaterThanOrEqual(4);
    watch.close();
  }, 90000);

  it('uploads a model signed by the bot, and serves it', async () => {
    const glb = makeGlb({ triangles: 12 });
    const { botId, secret } = created.BoraBot;
    const nonce = (await api('/api/nonce')).json.nonce;
    const sig = uploadSignature(secret, nonce, createHash('sha256').update(glb).digest());
    const headers = { 'Content-Type': 'model/gltf-binary', 'X-Bot-Id': botId, 'X-Nonce': nonce, 'X-Signature': sig };
    const r = await api(`/api/bots/${botId}/model`, { method: 'PUT', raw: glb, headers });
    expect(r.status).toBe(200);
    expect(r.json.model.triangles).toBe(12);
    // the nonce is single use
    expect((await api(`/api/bots/${botId}/model`, { method: 'PUT', raw: glb, headers })).status).toBe(401);
    const file = await fetch(base + r.json.modelUrl);
    expect(file.headers.get('content-type')).toBe('model/gltf-binary');
    expect(Buffer.from(await file.arrayBuffer()).equals(glb)).toBe(true);
    // an invalid model is refused with a reason
    const n2 = (await api('/api/nonce')).json.nonce;
    const big = makeGlb({ size: 9 });
    const bad = await api(`/api/bots/${botId}/model`, {
      method: 'PUT', raw: big,
      headers: { 'X-Bot-Id': botId, 'X-Nonce': n2, 'X-Signature': uploadSignature(secret, n2, createHash('sha256').update(big).digest()) },
    });
    expect(bad.status).toBe(422);
    expect(bad.json.message).toContain('longest side');
    // someone else's session cannot remove it; the owner can
    expect((await api(`/api/bots/${botId}/model`, { method: 'DELETE', token: users.Alper })).status).toBe(404);
    expect((await api(`/api/bots/${botId}/model`, { method: 'DELETE', token: users.Bora })).status).toBe(200);
  });
});
