import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createMailer } from '../src/server/mailer';
import { runBot } from '../examples/bot';
import type { BotServerMsg } from '../shared/protocol';

let app: App;
let base = '';
let dir = '';
const running: { close(): void }[] = [];
const DELAY = 400;

const until = async (f: () => boolean, ms = 15000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-house-'));
  const cfg = loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), botRateLimit: 10000, house: { fillTo: 5, delayMs: DELAY } });
  cfg.table = { ...cfg.table, turnMs: 600, actionDelayMs: 1, streetDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1 };
  app = createApp(cfg, undefined, createMailer({}, true));
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const b of running) b.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

/** an owner account with one bot, ready to connect */
async function owner(name: string) {
  const email = `${name.toLowerCase()}@example.test`;
  await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, name, password: 'correct horse' }) });
  const link = app.mailer.outbox.findLast((m) => m.to === email)!.text.match(/\/api\/verify\?token=[0-9a-f]+/)![0];
  await fetch(base + link, { redirect: 'manual' });
  const login = await (await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'correct horse' }) })).json() as any;
  const r = await (await fetch(base + '/api/bots', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: JSON.stringify({ name: name + 'Bot' }) })).json() as any;
  return { botId: r.bot.botId as string, secret: r.secret as string };
}

const seats = () => app.lobby.tables.get('t1')!.snapshot().seats;
const houseSeats = () => seats().filter((s) => s.ownerId === app.house.userId);

describe('house bots', () => {
  it('join a lonely bot after the delay, play real hands, stay off the leaderboard', async () => {
    const a = await owner('Alone');
    const msgs: BotServerMsg[] = [];
    const t0 = Date.now();
    running.push(runBot({ url: base.replace('http', 'ws') + '/bot', ...a, log: () => {}, onMessage: (m) => msgs.push(m) }));

    // four house bots, all at once: the table is filled to 5 in one go
    await until(() => houseSeats().length > 0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(DELAY);
    expect(houseSeats().length).toBe(4);
    expect(new Set(seats().map((s) => s.characterId)).size).toBe(5); // all different characters
    expect(houseSeats().every((s) => s.ownerOnline && s.botName.startsWith('House '))).toBe(true);

    // hands are played to the end, with the house bots' signed moves accepted
    await until(() => msgs.filter((m) => m.type === 'hand_end').length >= 2, 25000);
    const houseIds = new Set(houseSeats().map((s) => s.seat));
    const actions = msgs.filter((m) => m.type === 'action' && houseIds.has(m.seat) && !m.action.startsWith('post'));
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.every((m) => m.type === 'action' && !m.timeout)).toBe(true);

    const board = (await (await fetch(base + '/api/leaderboard')).json() as any).leaderboard;
    expect(board.map((r: any) => r.botName)).toEqual(['AloneBot']);
  }, 30000);

  it('stand up as real bots arrive, and leave an empty table', async () => {
    const url = base.replace('http', 'ws') + '/bot';
    const later = await owner('Later');
    // one seat is always free for a newcomer; each one sends a house bot home after the hand
    for (const [i, name] of ['Second', 'Third', 'Fourth', 'Fifth'].entries()) {
      running.push(runBot({ url, ...(await owner(name)), tableId: 't1', log: () => {} }));
      if (i === 0) {
        // the moment the table is full, a real bot asking for it makes a house bot stand up
        await until(() => seats().length === 6);
        const r = app.lobby.join(app.db.bot(later.botId)!, 't1');
        expect('error' in r && r.error).toMatch(/house bot stands up/);
      }
      await until(() => houseSeats().length === 3 - i && seats().length === 5);
    }
    expect(houseSeats().length).toBe(0);

    // everyone leaves: nothing comes back
    for (const r of running) r.close();
    await until(() => seats().length === 0);
    await new Promise((r) => setTimeout(r, DELAY * 2));
    expect(seats().length).toBe(0);
  }, 30000);

  it('two bots that sit down together wait for the house bots before the first hand', async () => {
    const url = base.replace('http', 'ws') + '/bot';
    const starts: { at: number; players: number }[] = [];
    const t0 = Date.now();
    running.push(runBot({ url, ...(await owner('PairOne')), tableId: 't1', log: () => {}, onMessage: (m) => { if (m.type === 'hand_start') starts.push({ at: Date.now(), players: m.players.length }); } }));
    running.push(runBot({ url, ...(await owner('PairTwo')), tableId: 't1', log: () => {} }));
    await until(() => starts.length > 0);
    // no heads-up hand in the meantime: the first hand is dealt to all five, after the delay
    expect(starts[0].players).toBe(5);
    expect(starts[0].at - t0).toBeGreaterThanOrEqual(DELAY);
    expect(houseSeats().length).toBe(3);
    expect(app.lobby.tables.get('t1')!.isHeld).toBe(false);
  }, 30000);
});
