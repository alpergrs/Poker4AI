import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createMailer } from '../src/server/mailer';
import { confirmMail } from './helpers';
import { bustLoss, doubleGain, expected, milestonesPassed, share } from '../src/server/elo';
import type { HandRecord } from '../src/engine/table';
import type { WatchEvent } from '../shared/protocol';

let app: App;
let base = '';
let dir = '';
const sockets: WebSocket[] = [];

const until = async (f: () => boolean | Promise<boolean>, ms = 20000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-people-'));
  const cfg = loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), house: { fillTo: 5, delayMs: 200 } });
  // house bots think for at most turnMs / 2 of the bot tables
  cfg.table = { ...cfg.table, turnMs: 60 };
  cfg.people = {
    ...cfg.people,
    table: { ...cfg.people.table, turnMs: 1500, actionDelayMs: 1, streetDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1, sitOutAfter: 2 },
    refillCooldownMs: 300,
    graceMs: 60000,
    dailyPairCap: 48,
  };
  app = createApp(cfg, undefined, createMailer({}, true));
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const s of sockets) s.terminate();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

/** a confirmed account, signed in */
async function person(name: string) {
  const email = `${name.toLowerCase()}@example.test`;
  await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, name, password: 'correct horse' }) });
  await confirmMail(app, base, email);
  const login = await (await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'correct horse' }) })).json() as any;
  const token = login.token as string;
  const call = async (p: string, body?: unknown) => {
    const r = await fetch(base + p, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() as any };
  };
  return { name, token, userId: login.user.userId as string, call, state: async () => (await call('/api/play')).data };
}
type Person = Awaited<ReturnType<typeof person>>;

/**
 * A page for this person: watches their table, follows them when they are moved, and (if `play`)
 * checks, calls small bets or folds whenever it is their turn (so nobody busts during the test).
 */
function page(p: Person, play: boolean) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/watch?table=p1', { headers: { Authorization: `Bearer ${p.token}` } });
  sockets.push(ws);
  const seen: WatchEvent[] = [];
  const follow = async () => {
    const s = await p.state();
    if (s.seat && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'watch', tableId: s.seat.tableId }));
  };
  ws.on('message', (raw) => {
    const ev = JSON.parse(raw.toString()) as WatchEvent;
    seen.push(ev);
    if (ev.type === 'my_status') follow().catch(() => {});
    if (ev.type === 'my_turn' && play) p.call('/api/play/move', { action: ev.canCheck ? 'check' : ev.toCall <= 100 ? 'call' : 'fold' }).catch(() => {});
  });
  return { ws, seen, follow, open: new Promise((r) => ws.once('open', r)) };
}

describe('ELO numbers', () => {
  it('bust and doubling at par, sharing in whole points, milestones', () => {
    expect(expected(1000, 1000)).toBe(0.5);
    expect(bustLoss(1000, [1000, 1000])).toBe(16);
    expect(doubleGain(1000, [1000])).toBe(8);
    expect(bustLoss(1000, [])).toBe(0);
    expect(bustLoss(1200, [1000])).toBeGreaterThan(16); // a strong player busting to a weaker one loses more
    expect(doubleGain(1000, [1200])).toBeGreaterThan(8); // doubling against a stronger table pays more
    expect(Object.fromEntries(share(16, ['a', 'b']))).toEqual({ a: 8, b: 8 });
    expect(Object.fromEntries(share(17, ['a', 'b', 'c'], ['c']))).toEqual({ c: 6, a: 6, b: 5 });
    expect(Object.fromEntries(share(16, ['a', 'b'], [], (id) => (id === 'a' ? 3 : Infinity)))).toEqual({ a: 3, b: 8 });
    expect(milestonesPassed(3999, 4000)).toBe(0);
    expect(milestonesPassed(4000, 4000)).toBe(1);
    expect(milestonesPassed(9000, 4000)).toBe(2);
  });
});

describe('people tables', () => {
  it('settles busts, doublings, the daily cap and refills', async () => {
    const [x, y, z] = await Promise.all(['Xena', 'Yuri', 'Zoe'].map(person));
    const bot = async (p: Person) => (await p.state()).player.botId as string;
    const [bx, by, bz] = await Promise.all([x, y, z].map(bot));
    const settle = (players: [string, number, number][]) => (app.people as any).settle({
      handId: 0, tableId: 'p1', startedAt: 0, endedAt: 0, button: 0, sb: 10, bb: 20, board: [], pots: [], actions: [],
      players: players.map(([botId, start, end], seat) => ({ botId, seat, start, end, hole: [], shown: false, unranked: false })),
    } satisfies HandRecord);
    const elo = (p: Person) => app.db.player(p.userId)!.elo;

    // Xena busts; Yuri and Zoe share 16 points
    settle([[bx, 2000, 0], [by, 2000, 3200], [bz, 2000, 2800]]);
    expect([elo(x), elo(y), elo(z)]).toEqual([984, 1008, 1008]);
    expect(app.db.player(x.userId)!.chips).toBe(0);
    expect((await x.state()).history[0]).toMatchObject({ delta: -16, kind: 'bust' });

    // Yuri doubles past 4000: he gains, Zoe loses nothing
    const gain = doubleGain(1008, [1008]);
    settle([[by, 3200, 4100], [bz, 2800, 1900]]);
    expect([elo(y), elo(z)]).toEqual([1008 + gain, 1008]);
    expect(app.db.player(y.userId)!.next_milestone).toBe(8000);
    settle([[by, 4100, 4200], [bz, 1900, 1800]]); // the same milestone pays once
    expect(elo(y)).toBe(1008 + gain);

    // alone with house bots: the milestone passes, the rating does not move
    settle([[by, 4200, 9000]]);
    expect(elo(y)).toBe(1008 + gain);
    expect(app.db.player(y.userId)!.next_milestone).toBe(16000);

    // the daily cap: Xena can pass Zoe at most 48 points a day (8 went to Zoe in the first bust)
    const before = elo(x);
    for (let i = 0; i < 5; i++) settle([[bx, 2000, 0], [bz, 2000, 4000 - 1]]);
    expect(before - elo(x)).toBe(40);
    expect(app.db.pairPoints(new Date().toISOString().slice(0, 10), x.userId, z.userId)).toBe(48);

    // refill: only with no chips, after the cooldown, and the milestone starts over
    expect((await y.call('/api/play/refill', {})).data.error).toBe('has_chips');
    app.db.updatePlayer(x.userId, { busted_at: Date.now() });
    const early = await x.call('/api/play/refill', {});
    expect(early.status).toBe(429);
    await new Promise((r) => setTimeout(r, 350));
    const ok = await x.call('/api/play/refill', {});
    expect(ok.status).toBe(200);
    expect(ok.data.player).toMatchObject({ chips: 2000, nextMilestone: 4000, refills: 1 });
  });

  it('shows people who watch without sitting on the rail, and says when a stand-up waits for the hand', async () => {
    const r = await person('Rana');
    await r.state(); // opening Play makes the person's seat identity
    const pr = page(r, true);
    await pr.open;
    const rails = () => pr.seen.filter((e) => e.type === 'rail').map((e) => (e.type === 'rail' ? e.people.map((p) => p.name) : []));
    await until(() => rails().at(-1)?.includes('Rana') === true);
    await r.call('/api/play/sit', {});
    await until(() => rails().at(-1)?.includes('Rana') === false);
    // a hand with the house bots: standing up waits for it, then Rana is back on the rail
    await until(() => app.lobby.tables.get('p1')!.currentHandId !== null);
    const s = (await r.call('/api/play/leave', {})).data;
    if (s.seat) {
      expect(s.seat.leaving).toBe(true);
      expect(pr.seen.some((e) => e.type === 'my_status' && e.reason === 'leaving')).toBe(true);
    }
    await until(() => rails().at(-1)?.includes('Rana') === true);
    expect(pr.seen.some((e) => e.type === 'my_status' && e.reason === 'left')).toBe(true);
    pr.ws.close();
    await until(() => rails().length > 0 && !app.lobby.railOf('p1').some((p) => p.name === 'Rana'));
  });

  it('with one person at the table, the next hand waits until they ask for it', async () => {
    const d = await person('Deniz');
    await d.state();
    const pd = page(d, true);
    await pd.open;
    await d.call('/api/play/sit', {});
    const t = app.lobby.tables.get('p1')!;
    const starts = () => pd.seen.filter((e) => e.type === 'hand_start').length;
    await until(() => pd.seen.some((e) => e.type === 'my_next'));
    const n = starts();
    expect((await d.state()).next).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(starts()).toBe(n);
    expect(t.currentHandId).toBeNull();
    expect((await d.call('/api/play/next', {})).status).toBe(200);
    await until(() => starts() > n);
    expect((await d.state()).next).toBe(false);
    await d.call('/api/play/leave', {});
    await until(() => !t.snapshot().seats.some((x) => x.human));
    pd.ws.close();
  });

  it('lets the first person choose the house bots, and turn on superfast while alone', async () => {
    const e = await person('Emre');
    await e.state();
    const pe = page(e, true);
    await pe.open;
    await e.call('/api/play/sit', {});
    const t = app.lobby.tables.get('p1')!;
    const house = () => t.snapshot().seats.filter((x) => !x.human);
    await until(() => house().length >= 2);
    const st = await e.state();
    expect(st.host).toBe(true);
    expect(st.fast).toBe(false);
    expect((await e.call('/api/play/fast', { on: true })).data.fast).toBe(true);
    expect(t.fast).toBe(true);

    // one bot is sent away: it stands up after the hand and nobody comes instead
    const n = house().length;
    const gone = house()[0]!;
    expect((await e.call('/api/play/bot-remove', { seat: gone.seat })).status).toBe(200);
    await until(() => !t.snapshot().seats.some((x) => x.botId === gone.botId));
    await new Promise((r) => setTimeout(r, 600));
    expect(house().length).toBe(n - 1);

    // a bot sits in the chosen empty chair at once
    const free = [0, 1, 2, 3, 4, 5].find((i) => !t.snapshot().seats.some((x) => x.seat === i))!;
    expect((await e.call('/api/play/bot-add', { seat: free })).status).toBe(200);
    expect(t.snapshot().seats.some((x) => x.seat === free && !x.human)).toBe(true);
    // not the bot that was just sent away
    expect(t.snapshot().seats.find((x) => x.seat === free)!.botId).not.toBe(gone.botId);
    expect((await e.call('/api/play/bot-add', { seat: free })).status).toBe(400);
    await new Promise((r) => setTimeout(r, 600));
    expect(t.snapshot().seats.some((x) => x.seat === free && !x.human)).toBe(true);
    expect(house().length).toBe(n);

    // a second person: not the host, and superfast stops while they are here
    const f = await person('Fikret');
    await f.state();
    expect((await f.call('/api/play/sit', {})).data.seat.tableId).toBe('p1');
    expect((await f.state()).host).toBe(false);
    expect((await f.call('/api/play/bot-remove', { seat: house()[0]!.seat })).status).toBe(403);
    expect((await e.state()).fast).toBeNull();
    expect(t.fast).toBe(false);

    await e.call('/api/play/leave', {});
    await f.call('/api/play/leave', {});
    await until(() => !t.snapshot().seats.some((x) => x.human), 30000);
    pe.ws.close();
  });

  it('seats people with house bots, takes their moves, keeps their chips, sits out the idle', async () => {
    const [a, b, c] = await Promise.all(['Ayla', 'Bora', 'Cem'].map(person));
    const pa = page(a, true);
    const pb = page(b, true);
    await Promise.all([pa.open, pb.open]);
    const sa = (await a.call('/api/play/sit', {})).data.seat;
    expect(sa.tableId).toBe('p1');
    expect((await b.call('/api/play/sit', {})).data.seat.tableId).toBe('p1');
    const t = app.lobby.tables.get('p1')!;
    // three house bots make five players; both people play whole hands through the API
    await until(() => t.snapshot().seats.length === 5);
    expect(t.peopleCount).toBe(2);
    await until(async () => (await a.state()).player.hands >= 2 && (await b.state()).player.hands >= 2, 30000);
    expect(pa.seen.some((e) => e.type === 'my_turn')).toBe(true);
    expect(pa.seen.some((e) => e.type === 'my_cards')).toBe(true);
    const myActs = pa.seen.filter((e) => e.type === 'action' && e.seat === sa.seat && !e.action.startsWith('post'));
    expect(myActs.length).toBeGreaterThan(0);
    expect(myActs.every((e) => e.type === 'action' && !e.timeout)).toBe(true);

    // a move when it is not your turn is refused
    const s0 = await a.state();
    if (!s0.turn) expect((await a.call('/api/play/move', { action: 'call' })).status).toBe(409);

    // standing up keeps the chips; sitting down again brings them back
    await a.call('/api/play/leave', {});
    await until(async () => !(await a.state()).seat);
    const chips = (await a.state()).player.chips;
    expect(app.db.player(a.userId)!.chips).toBe(chips);
    const again = (await a.call('/api/play/sit', {})).data;
    expect(again.seat).not.toBeNull();
    // (a blind of the next hand may be in already)
    const stack = t.seatInfo(again.seat.seat).stack;
    expect(chips - stack).toBeGreaterThanOrEqual(0);
    expect(chips - stack).toBeLessThanOrEqual(20);

    // someone who lets two turns run out is stood up after the hand
    const pc = page(c, false);
    await pc.open;
    await c.call('/api/play/sit', {});
    await until(async () => !!(await c.state()).seat);
    await until(async () => !(await c.state()).seat, 40000);
    expect(pc.seen.some((e) => e.type === 'my_status' && e.reason === 'sat out')).toBe(true);
    expect(app.db.player(c.userId)!.chips).toBeGreaterThan(0);
  }, 90000);

  it('opens a second table only when the first is full of people, and merges them again', async () => {
    const more = await Promise.all(['Deniz', 'Ece', 'Fuat', 'Gul', 'Hakan'].map(person));
    const pages = more.map((p) => page(p, true));
    await Promise.all(pages.map((p) => p.open));
    const p1 = app.lobby.tables.get('p1')!;
    // Ayla and Bora are at p1: four more fill it with people (house bots stand up to make room)
    for (const p of more.slice(0, 4)) await p.call('/api/play/sit', {});
    await until(() => p1.peopleCount === 6, 30000);
    expect(app.lobby.roomTables('people').length).toBe(1);
    // the seventh person opens a second table
    const h = more[4];
    await h.call('/api/play/sit', {});
    await until(async () => (await h.state()).seat?.tableId === 'p2');
    // one person stands up at p1: everybody fits at one table, so Hakan moves over after his hand
    await more[0].call('/api/play/leave', {});
    await until(async () => (await h.state()).seat?.tableId === 'p1', 40000);
    await until(() => !app.lobby.tables.has('p2'));
    expect(p1.peopleCount).toBe(6);
  }, 120000);
});

describe('a server restart', () => {
  it('gives people their seat, chips and Superfast back when their page returns', async () => {
    const d2 = mkdtempSync(path.join(tmpdir(), 'p4ai-again-'));
    const open = async () => {
      const cfg = loadConfig({ dataDir: d2, webDist: path.join(d2, 'nope'), house: { fillTo: 4, delayMs: 60_000 } });
      cfg.people = { ...cfg.people, table: { ...cfg.people.table, actionDelayMs: 1, streetDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1 } };
      const a = createApp(cfg, undefined, createMailer({}, true));
      await new Promise<void>((r) => a.server.listen(0, '127.0.0.1', r));
      return { a, url: `http://127.0.0.1:${(a.server.address() as AddressInfo).port}` };
    };
    const one = await open();
    await fetch(one.url + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'lale@example.test', name: 'Lale', password: 'correct horse' }) });
    await confirmMail(one.a, one.url, 'lale@example.test');
    const token = ((await (await fetch(one.url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'lale@example.test', password: 'correct horse' }) })).json()) as any).token;
    const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const watch = (url: string) => new Promise<WebSocket>((r) => { const w = new WebSocket(url.replace('http', 'ws') + '/watch?table=p1', { headers: H }); sockets.push(w); w.on('error', () => {}); w.on('open', () => r(w)); });
    await fetch(one.url + '/api/play', { headers: H });
    await watch(one.url);
    await fetch(one.url + '/api/play/sit', { method: 'POST', headers: H, body: '{}' });
    await fetch(one.url + '/api/play/start', { method: 'POST', headers: H, body: '{}' });
    expect(((await (await fetch(one.url + '/api/play/fast', { method: 'POST', headers: H, body: '{"on":true}' })).json()) as any).fast).toBe(true);
    one.a.db.updatePlayer(one.a.db.userByName('Lale')!.id, { chips: 3210 });
    await one.a.close();

    const two = await open();
    expect(two.a.lobby.tables.get('p1')!.peopleCount).toBe(0);
    await watch(two.url);
    const st = (await (await fetch(two.url + '/api/play', { headers: H })).json()) as any;
    expect(st.seat).toMatchObject({ tableId: 'p1' });
    expect(st.fast).toBe(true);
    expect(st.player.chips).toBeGreaterThan(3000);
    // the house bots come at once instead of after their usual wait
    await until(() => two.a.lobby.tables.get('p1')!.playerCount === 4);
    await two.a.close();
    rmSync(d2, { recursive: true, force: true });
  }, 60000);
});
