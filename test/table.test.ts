// The table loop on its own: seats, chips and turns, without sockets or a database.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Table, type BotIdentity, type HandRecord, type TableConfig, type TableHooks } from '../src/engine/table';
import { encodeMove, type MoveAction } from '../shared/movePacket';
import type { BotServerMsg, WatchEvent } from '../shared/protocol';

const CFG: TableConfig = {
  sb: 10, bb: 20, buyIn: 2000, seats: 6, turnMs: 30_000, actionDelayMs: 700, streetDelayMs: 1400, handEndDelayMs: 3500, betweenHandsMs: 2000,
  maxStrikes: 3, sitOutAfter: 2, aloneTurnMs: 600_000,
};
const SECRET = 'ab'.repeat(32);

function table(over: Partial<TableConfig> = {}, room: 'bots' | 'people' = 'people', hooks: Partial<TableHooks> = {}) {
  const events: WatchEvent[] = [];
  const records: HandRecord[] = [];
  const left: { botId: string; reason: string }[] = [];
  const turns = new Map<string, Extract<BotServerMsg, { type: 'your_turn' }>>();
  const errors: string[] = [];
  let n = 0;
  const t = new Table('p1', 'Test', { ...CFG, ...over }, {
    nextHandId: () => ++n,
    publish: (e) => events.push(e),
    toBot: (botId, m) => {
      if (m.type === 'your_turn') turns.set(botId, m);
      if (m.type === 'left') left.push({ botId, reason: m.reason });
      if (m.type === 'error') errors.push(m.code);
    },
    toOwner: () => {}, ownerOnline: () => true, handComplete: (r) => records.push(r), rebuy: () => {},
    ...hooks,
  }, room);
  const id = (name: string, human = true): BotIdentity => ({ botId: name, botName: name, ownerId: human ? 'u_' + name : 'house', ownerName: name, characterId: 'ozan', variant: 0, secret: SECRET, ...(human ? { human } : {}) });
  const act = (botId: string, action: MoveAction, amount = 0) => {
    const y = turns.get(botId)!;
    t.handleMove(botId, encodeMove({ action, amount, handId: y.handId, turnSeq: y.turnSeq }, SECRET, y.nonce));
  };
  /** who has to act now */
  const toAct = () => { const s = t.snapshot(); const seat = s.hand?.turn?.seat; return s.seats.find((x) => x.seat === seat)?.botId; };
  const stack = (botId: string) => t.snapshot().seats.find((s) => s.botId === botId)?.stack;
  return { t, events, records, left, turns, errors, id, act, toAct, stack };
}

afterEach(() => { vi.useRealTimers(); });

describe('table loop', () => {
  it('nobody gets the chips of somebody else by standing up or sitting down just after the last fold', () => {
    vi.useFakeTimers();
    const x = table();
    x.t.join(x.id('ann'), 2000, 0);
    x.t.join(x.id('bob'), 5000, 1);
    x.t.join(x.id('cem'), 3000, 2);
    vi.advanceTimersByTime(2000 + 1400);
    for (let i = 0; i < 2; i++) { x.act(x.toAct()!, 'fold'); vi.advanceTimersByTime(i === 0 ? 700 : 100); }
    // the hand is won, but its chips are booked only after a short pause: exactly now everybody moves
    expect(x.records).toHaveLength(0);
    x.t.leave('bob');
    expect(x.t.join(x.id('dee'), 9000, 1)).not.toBe(1); // bob's chair is not free yet
    vi.advanceTimersByTime(700);
    const end = Object.fromEntries(x.records[0]!.players.map((p) => [p.botId, p.end]));
    expect(end.ann! + end.bob! + end.cem!).toBe(10_000);
    expect(x.stack('dee')).toBe(9000);
    expect(x.stack('ann')).toBe(end.ann);
    vi.advanceTimersByTime(3500);
    expect(x.left).toContainEqual({ botId: 'bob', reason: 'left' });
    expect(x.stack('dee')).toBe(9000);
  });

  it('the big blind goes round one player at a time, also when somebody sits down or leaves', () => {
    vi.useFakeTimers();
    const x = table({ streetDelayMs: 1, actionDelayMs: 1, handEndDelayMs: 1, betweenHandsMs: 1 }, 'bots');
    for (const [i, name] of ['a', 'b', 'c', 'd'].entries()) x.t.join(x.id(name, false), 2000, i);
    const bigBlinds: number[] = [];
    let hand = 0;
    for (let guard = 0; guard < 4000 && bigBlinds.length < 12; guard++) {
      vi.advanceTimersByTime(1);
      const id = x.t.currentHandId;
      if (id && id !== hand) {
        hand = id;
        bigBlinds.push((x.events.findLast((e) => e.type === 'action' && e.action === 'post_bb') as { seat: number }).seat);
        if (hand === 3) x.t.join(x.id('e', false), 2000, 4);
        if (hand === 8) x.t.leave('b');
      }
      const who = x.toAct();
      if (who) x.act(who, 'fold');
    }
    // seat 4 joins during the third hand, seat 1 leaves during the eighth
    expect(bigBlinds).toEqual([0, 1, 2, 3, 4, 0, 1, 2, 3, 4, 0, 2]);
  });

  it('a person who presses Stand up plays the hand to its end first', () => {
    vi.useFakeTimers();
    const x = table();
    x.t.join(x.id('ann'), 2000, 0);
    x.t.join(x.id('bob'), 2000, 1);
    vi.advanceTimersByTime(3400);
    const first = x.toAct()!;
    x.act(first, 'call');
    vi.advanceTimersByTime(700);
    const second = x.toAct()!;
    x.t.leave(second, 'left', true);
    expect(x.toAct()).toBe(second); // still their move
    x.act(second, 'raise', 60);
    vi.advanceTimersByTime(700);
    x.act(first, 'fold');
    vi.advanceTimersByTime(700 + 3500);
    expect(x.left).toEqual([{ botId: second, reason: 'left' }]);
    expect(x.records[0]!.players.find((p) => p.botId === second)!.end).toBe(2020);
    // without that wish (the page is gone, or a bot leaves) the hand is folded for them
  });

  it('alone with the bots there is no rush, until somebody else sits down', () => {
    vi.useFakeTimers();
    const x = table();
    x.t.join(x.id('ann'), 2000, 4);
    x.t.join(x.id('h1', false), 2000, 5);
    vi.advanceTimersByTime(3400);
    if (x.toAct() !== 'ann') { x.act('h1', 'call'); vi.advanceTimersByTime(700); }
    expect(x.toAct()).toBe('ann');
    vi.advanceTimersByTime(120_000);
    expect(x.toAct()).toBe('ann');
    x.t.join(x.id('bob'), 2000);
    expect(x.turns.get('ann')!.timeLimitMs).toBeLessThanOrEqual(30_000);
    vi.advanceTimersByTime(30_100);
    expect(x.events.some((e) => e.type === 'action' && e.seat === 4 && e.timeout)).toBe(true);
  });

  it('Next hand starts it at once, and Superfast shortens the pauses', () => {
    vi.useFakeTimers();
    const x = table();
    x.t.join(x.id('ann'), 2000, 4);
    x.t.join(x.id('h1', false), 2000, 5);
    x.t.setFast('ann', true);
    vi.advanceTimersByTime(3400);
    x.act(x.toAct()!, 'fold');
    vi.advanceTimersByTime(400); // (700 at the normal pace)
    expect(x.records).toHaveLength(1);
    expect(x.t.waitsFor('ann')).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(x.t.currentHandId).toBeNull();
    x.t.next('ann');
    vi.advanceTimersByTime(200);
    expect(x.t.currentHandId).toBe(2);
    // and also while the end of the last hand is still shown
    vi.advanceTimersByTime(1400);
    x.act(x.toAct()!, 'fold');
    vi.advanceTimersByTime(400);
    x.t.next('ann');
    vi.advanceTimersByTime(200);
    expect(x.t.currentHandId).toBe(3);
    vi.advanceTimersByTime(5000);
    expect(x.t.currentHandId).toBe(3);
  });

  it('a slip on the page never folds a person; a bot has three tries', () => {
    vi.useFakeTimers();
    const x = table();
    x.t.join(x.id('ann'), 2000, 4);
    x.t.join(x.id('h1', false), 2000, 5);
    vi.advanceTimersByTime(3400);
    for (let i = 0; i < 12 && x.errors.length < 8; i++) {
      const who = x.toAct();
      if (!who) { vi.advanceTimersByTime(700); continue; }
      if (who === 'ann') for (let k = 0; k < 4; k++) x.act('ann', 'raise', 1);
      if (who === 'ann') expect(x.toAct()).toBe('ann');
      x.act(who, 'call');
      vi.advanceTimersByTime(1500);
    }
    expect(x.errors.filter((e) => e === 'raise_too_small').length).toBeGreaterThan(3);
  });

  it('a hand that cannot be started or finished is called off, and the game goes on', () => {
    vi.useFakeTimers();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail = true, n = 0;
    const x = table({}, 'bots', { nextHandId: () => { if (fail) throw new Error('database is locked'); return ++n; } });
    x.t.join(x.id('a', false), 2000);
    x.t.join(x.id('b', false), 2000);
    vi.advanceTimersByTime(2100);
    expect(x.t.currentHandId).toBeNull();
    expect(quiet).toHaveBeenCalled();
    fail = false;
    vi.advanceTimersByTime(5000 + 2100);
    expect(x.t.currentHandId).toBe(1);
    quiet.mockRestore();
  });
});
