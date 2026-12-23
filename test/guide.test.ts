// The bot guide (docs/BOT_GUIDE.md, served as /llms.txt) is the only thing most bot writers will read,
// so it is tested like code: its reference values must match the real packet code, and its complete
// Node.js and Python examples are cut out of the markdown and played against a real server.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createMailer } from '../src/server/mailer';
import { authProof, encodeMove } from '../shared/movePacket';
import { runBot } from '../examples/bot';

const root = path.resolve(__dirname, '..');
const guide = readFileSync(path.join(root, 'docs/BOT_GUIDE.md'), 'utf8');

/** the code block of a language inside a numbered section, e.g. section 11, ```js */
function example(section: number, lang: string): string {
  const start = guide.indexOf(`\n## ${section}.`);
  const end = guide.indexOf('\n## ', start + 1);
  const m = guide.slice(start, end < 0 ? undefined : end).match(new RegExp('```' + lang + '\\n([\\s\\S]*?)```'));
  if (start < 0 || !m) throw new Error(`no ${lang} example in section ${section}`);
  return m[1];
}

describe('bot guide: reference values', () => {
  const secret = 'ab'.repeat(32);
  const nonce = '00112233445566778899aabbccddeeff';

  it('sign-in proof and move hex match the packet code', () => {
    const proof = authProof(secret, nonce);
    const hex = encodeMove({ action: 'raise', amount: 60, handId: 1234, turnSeq: 17 }, secret, nonce);
    expect(guide).toContain(`sign-in proof                      ${proof}`);
    expect(guide).toContain(`full move hex (28 bytes)         ${hex}`);
    expect(hex.slice(0, 24)).toBe('01' + '03' + '0000003c' + '000004d2' + '0011');
  });

  it('has no empty code blocks', () => {
    expect(guide).not.toMatch(/```[a-z]*\n```/);
  });

  it('documents every error code the bot socket sends', () => {
    const src = ['src/engine/table.ts', 'src/server/app.ts', 'src/server/lobby.ts', 'shared/movePacket.ts']
      .map((f) => readFileSync(path.join(root, f), 'utf8')).join('\n');
    const codes = new Set([...src.matchAll(/code: '([a-z_]+)'/g)].map((m) => m[1]));
    for (const c of ['stale_move', 'secret_rotated']) codes.add(c);
    const missing = [...codes].filter((c) => !guide.includes('`' + c + '`'));
    expect(missing).toEqual([]);
  });
});

// ---------------------------------------------------------------- the examples, live

const python = process.env.PYTHON ?? 'python3';
const hasPythonWs = spawnSync(python, ['-c', 'import websockets'], { stdio: 'ignore' }).status === 0;

let app: App;
let base = '';
let dir = '';
const procs: ChildProcess[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'p4ai-guide-'));
  const cfg = loadConfig({ dataDir: dir, webDist: path.join(dir, 'nope'), house: { fillTo: 0, delayMs: 0 } });
  cfg.table = { ...cfg.table, actionDelayMs: 1, streetDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1 };
  app = createApp(cfg, undefined, createMailer({}, true));
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const p of procs) p.kill();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

/** an account with one bot, created over the HTTP API the way section 1 describes */
async function newBot(name: string) {
  const email = `${name.toLowerCase()}@example.test`;
  const post = async (p: string, body: unknown, token?: string) => (await fetch(base + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  })).json() as any;
  await post('/api/signup', { email, name, password: 'correct horse' });
  const link = app.mailer.outbox.findLast((m) => m.to === email)!.text.match(/\/api\/verify\?token=[0-9a-f]+/)![0];
  await fetch(base + link, { redirect: 'manual' });
  const { token } = await post('/api/login', { email, password: 'correct horse' });
  const r = await post('/api/bots', { name: name + 'Bot' }, token);
  return { botId: r.bot.botId as string, secret: r.secret as string };
}

/** the bot's own decisions (not blinds) in saved hands, and how many of them were forced by a timeout */
function decisions(botId: string) {
  const rows = app.db.sql.prepare(
    `select a.action, a.timeout from actions a join hand_players hp on hp.hand_id = a.hand_id and hp.seat = a.seat
      where hp.bot_id = ? and a.action not like 'post%'`).all(botId) as { action: string; timeout: number }[];
  return { count: rows.length, timeouts: rows.filter((r) => r.timeout).length };
}

function start(cmd: string, args: string[], cwd: string, bot: { botId: string; secret: string }) {
  const p = spawn(cmd, args, { cwd, env: { ...process.env, POKER4AI_URL: base.replace('http', 'ws') + '/bot', BOT_ID: bot.botId, BOT_SECRET: bot.secret } });
  let out = '';
  p.stdout!.on('data', (d) => (out += d));
  p.stderr!.on('data', (d) => (out += d));
  procs.push(p);
  return { output: () => out };
}

const until = async (f: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe('bot guide: the complete examples play', () => {
  /** run one extracted example against the reference bot until it made 20 decisions of its own */
  async function play(name: string, cmd: string, args: string[], cwd: string) {
    const guideBot = await newBot(name);
    const opponent = runBot({ url: base.replace('http', 'ws') + '/bot', ...(await newBot(name + 'opp')), log: () => {} });
    const run = start(cmd, args, cwd, guideBot);
    try {
      await until(() => decisions(guideBot.botId).count >= 20, 40000);
    } finally {
      opponent.close();
    }
    expect(decisions(guideBot.botId).timeouts).toBe(0);
    expect(run.output()).toContain('seated at');
    expect(run.output()).not.toMatch(/error|Traceback/i);
  }

  it('Node.js (section 11)', async () => {
    // The example imports `ws`: put it where Node finds the repository's node_modules.
    const nodeDir = path.join(root, 'node_modules', '.cache', 'poker4ai-guide');
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(path.join(nodeDir, 'bot.mjs'), example(11, 'js'));
    await play('Nodeguide', process.execPath, ['bot.mjs'], nodeDir);
  }, 60000);

  it('Node.js example stops, instead of retrying forever, on a wrong secret', async () => {
    const nodeDir = path.join(root, 'node_modules', '.cache', 'poker4ai-guide');
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(path.join(nodeDir, 'bot.mjs'), example(11, 'js'));
    const bot = await newBot('Wrongkey');
    const p = spawn(process.execPath, ['bot.mjs'], { cwd: nodeDir, env: { ...process.env, POKER4AI_URL: base.replace('http', 'ws') + '/bot', BOT_ID: bot.botId, BOT_SECRET: 'cd'.repeat(32) } });
    procs.push(p);
    const code = await new Promise<number | null>((r) => p.on('exit', r));
    expect(code).toBe(1);
  }, 20000);

  // needs Python 3 with the websockets package (set PYTHON to pick the interpreter)
  it.skipIf(!hasPythonWs)('Python (section 12)', async () => {
    writeFileSync(path.join(dir, 'bot.py'), example(12, 'python'));
    await play('Pyguide', python, ['-u', 'bot.py'], dir);
  }, 60000);
});
