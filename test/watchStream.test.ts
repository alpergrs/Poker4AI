import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createMailer } from '../src/server/mailer';
import { runBot } from '../examples/bot';
import type { WatchEvent } from '../shared/protocol';

// The spectator feed as Server-Sent Events: the fallback for browsers whose WebSocket is blocked.

let app: App;
let base = '';
let dir = '';
const running: { close(): void }[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-sse-'));
  const cfg = loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), botRateLimit: 10000, house: { fillTo: 0, delayMs: 0 } });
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

/** read events from /watch/stream until `stop` says enough */
async function stream(token: string | undefined, stop: (evs: WatchEvent[]) => boolean, ctl = new AbortController()) {
  const res = await fetch(base + '/watch/stream?table=t1', { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: ctl.signal });
  expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  const evs: WatchEvent[] = [];
  let buf = '';
  while (!stop(evs)) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of block.split('\n')) if (line.startsWith('data: ')) evs.push(JSON.parse(line.slice(6)));
    }
  }
  ctl.abort();
  return evs;
}

describe('watch stream (Server-Sent Events)', () => {
  it('sends the table and the hands, and the owner their own cards', async () => {
    const email = 'sse@example.test';
    const j = (p: string, body: unknown, token?: string) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json() as any);
    await j('/api/signup', { email, name: 'Streamer', password: 'correct horse' });
    await fetch(base + app.mailer.outbox.findLast((m) => m.to === email)!.text.match(/\/api\/verify\?token=[0-9a-f]+/)![0], { redirect: 'manual' });
    const { token } = await j('/api/login', { email, password: 'correct horse' });
    for (const name of ['Hale', 'Jale']) {
      const r = await j('/api/bots', { name }, token);
      running.push(runBot({ url: base.replace('http', 'ws') + '/bot', botId: r.bot.botId, secret: r.secret, log: () => {} }));
    }

    const evs = await stream(token, (e) => e.filter((x) => x.type === 'my_cards').length >= 2 && e.some((x) => x.type === 'hand_end'));
    const first = evs[0];
    expect(first.type).toBe('table_state');
    expect(evs.some((e) => e.type === 'table_state' && e.seats.length === 2) || evs.some((e) => e.type === 'seat_update')).toBe(true);
    // the owner is online while the stream is open
    expect(evs.some((e) => e.type === 'presence' && e.online) || (first.type === 'table_state' && first.seats.every((s) => s.ownerOnline))).toBe(true);

    // a spectator without a session sees the hands but no hole cards
    const anon = await stream(undefined, (e) => e.some((x) => x.type === 'hand_end'));
    expect(anon.some((e) => e.type === 'my_cards')).toBe(false);
  }, 20000);

  it('forgets the watcher when the stream closes', async () => {
    const before = app.lobby.tables.get('t1')!;
    const evs = await stream(undefined, (e) => e.length > 0);
    expect(evs[0].type).toBe('table_state');
    await new Promise((r) => setTimeout(r, 100));
    expect((app.lobby as any).watchers.get(before.id).size).toBe(0);
  });
});
