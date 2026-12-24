import { describe, expect, it } from 'vitest';
import { best7 } from '../shared/evaluator';
import { cardNo, strength } from '../shared/fastEval';
import { CHARACTER_IDS } from '../shared/characters';
import { Hand } from '../src/engine/hand';
import { Brain, STYLES, preflopRank, styleOf, type YourTurn } from '../src/server/brain';
import type { Card } from '../shared/protocol';

/** a repeatable random number generator, so these tests always play the same hands */
function seeded(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function deckOf(rng: () => number) {
  const d: Card[] = [];
  for (const r of '23456789TJQKA') for (const s of 'shdc') d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [d[i], d[j]] = [d[j]!, d[i]!]; }
  return d;
}

type Move = { action: 'fold' | 'check' | 'call' | 'raise' | 'allin'; amount: number };
type Player = Brain | ((t: YourTurn) => Move);
/** whole hands between these players, everybody with 100 big blinds; what each won per hand, and the moves made */
function play(players: Player[], hands: number, rng: () => number) {
  const net = players.map(() => 0);
  const moves: Record<string, number> = {};
  let showdowns = 0;
  for (let k = 0; k < hands; k++) {
    const h = new Hand(k + 1, players.map((_, seat) => ({ seat, botId: 'b' + seat, stack: 2000 })), k % players.length, 10, 20, deckOf(rng));
    const tell = (ev: any) => players.forEach((p) => p instanceof Brain && p.observe(ev));
    tell({ type: 'hand_start', handId: k + 1, button: k % players.length, players: h.players.map((p) => ({ seat: p.seat, stack: 2000 })), unranked: [] });
    h.start();
    h.players.forEach((p) => { const b = players[p.seat]!; if (b instanceof Brain) b.observe({ type: 'my_cards', handId: k + 1, seat: p.seat, cards: [p.hole[0]!, p.hole[1]!] }); });
    h.drain().forEach(tell);
    while (h.state !== 'done') {
      if (h.state === 'between') { h.advance(); h.drain().forEach(tell); continue; }
      const L = h.legal(), p = h.p(L.seat), who = players[L.seat]!;
      const t = {
        type: 'your_turn', tableId: 't', handId: k + 1, turnSeq: 0, nonce: '', deadline: 0, timeLimitMs: 0, toCall: L.toCall, canCheck: L.canCheck, canRaise: L.canRaise,
        minRaiseTo: L.minRaiseTo, maxRaiseTo: L.maxRaiseTo, pot: h.pot, board: [...h.board], stack: p.stack, bet: p.bet, hole: [p.hole[0]!, p.hole[1]!],
      } as YourTurn;
      const m = who instanceof Brain ? who.decide(t) : who(t);
      const r = h.act(L.seat, m.action, m.amount);
      expect(r, `${JSON.stringify(m)} with ${JSON.stringify(L)}`).toEqual({ ok: true });
      if (who instanceof Brain) moves[m.action] = (moves[m.action] ?? 0) + 1;
      h.drain().forEach(tell);
    }
    if (h.players.filter((p) => !p.folded).length > 1) showdowns++;
    h.players.forEach((p) => { net[p.seat]! += (p.stack - 2000) / hands; });
  }
  return { net, moves, showdowns: showdowns / hands };
}

describe('house bot brain', () => {
  it('its fast evaluator orders hands exactly like the one that decides the pots', () => {
    const rng = seeded(1);
    for (let k = 0; k < 6000; k++) {
      const d = deckOf(rng), n = 5 + (k % 3);
      const a = d.slice(0, n), b = [...d.slice(0, n - 2), ...d.slice(10, 12)];
      expect(Math.sign(strength(a.map(cardNo)) - strength(b.map(cardNo))), `${a} v ${b}`).toBe(Math.sign(best7(a).score - best7(b).score));
    }
  });

  it('knows good starting hands from bad ones, and has a style for every character', () => {
    const r = (x: Card, y: Card) => preflopRank(cardNo(x), cardNo(y));
    expect(r('As', 'Ah')).toBeGreaterThan(r('Ks', 'Kh'));
    expect(r('As', 'Ks')).toBeGreaterThan(r('As', 'Kh'));
    expect(r('As', 'Kh')).toBeGreaterThan(0.9);
    expect(r('7s', '2h')).toBeLessThan(0.15);
    for (const c of CHARACTER_IDS) expect(STYLES[c], c).toBeDefined();
  });

  it('plays only legal moves, bets as well as checks, and mostly settles hands before the showdown', () => {
    const rng = seeded(2);
    const r = play(['ozan', 'jake', 'selin', 'ivy', 'theo', 'boo'].map((c) => new Brain(styleOf(c), rng)), 250, rng);
    expect(r.moves.raise).toBeGreaterThan(200);
    expect(r.moves.fold).toBeGreaterThan(500);
    expect(r.showdowns).toBeLessThan(0.55);
    expect(r.showdowns).toBeGreaterThan(0.12);
  });

  /** what this bot does in one spot before the flop, many times over: how often it folds */
  const folds = (style: string, hole: [Card, Card], spot: 'unopened' | 'shoved on', bigStack: number) => {
    const rng = seeded(4);
    let n = 0;
    for (let k = 0; k < 150; k++) {
      const b = new Brain(styleOf(style), rng);
      const ev = (seat: number, action: string, amount: number, betTotal: number, stack: number) => b.observe({ type: 'action', handId: 1, seat, action, amount, betTotal, stack } as any);
      b.observe({ type: 'hand_start', handId: 1, button: 0, players: [{ seat: 0, stack: 2000 }, { seat: 1, stack: bigStack }, { seat: 2, stack: 2000 }], unranked: [] });
      const me = spot === 'unopened' ? 0 : 2;
      ev(1, 'post_sb', 10, 10, bigStack - 10);
      ev(2, 'post_bb', 20, 20, 1980);
      b.observe({ type: 'my_cards', handId: 1, seat: me, cards: hole });
      if (spot === 'shoved on') { ev(0, 'fold', 0, 0, 2000); ev(1, 'allin', bigStack - 10, bigStack, 0); }
      const t = { type: 'your_turn', tableId: 't', handId: 1, turnSeq: 0, nonce: '', deadline: 0, timeLimitMs: 0, board: [], hole, canCheck: false } as any;
      const d = b.decide(spot === 'unopened'
        ? { ...t, toCall: 20, canRaise: true, minRaiseTo: 40, maxRaiseTo: 2000, pot: 30, stack: 2000, bet: 0 }
        : { ...t, toCall: 1980, canRaise: false, minRaiseTo: 0, maxRaiseTo: 0, pot: bigStack + 20, stack: 1980, bet: 20 });
      if (d.action === 'fold') n++;
    }
    return n / 150;
  };
  it('does not call an all-in with rags because the other one has more chips', () => {
    for (const c of ['unit7', 'ozan', 'marco', 'jake']) for (const big of [2000, 8000, 56_000]) {
      expect(folds(c, ['7s', '2h'], 'shoved on', big), `${c} v ${big}`).toBe(1);
      expect(folds(c, ['As', 'Ah'], 'shoved on', big), `${c} v ${big}`).toBe(0);
    }
  });
  it('never folds a very good hand before anybody has raised', () => {
    for (const c of CHARACTER_IDS) for (const h of [['As', 'Ah'], ['Ks', 'Kd'], ['As', 'Ks'], ['Js', 'Jd']] as [Card, Card][]) expect(folds(c, h, 'unopened', 2000), `${c} ${h}`).toBe(0);
  });

  it('beats somebody who calls everything, and somebody who shoves every hand', () => {
    const rng = seeded(3);
    const station = play([new Brain(styleOf('unit7'), rng), new Brain(styleOf('rafael'), rng), () => ({ action: 'call', amount: 0 })], 700, rng);
    expect(station.net[2]).toBeLessThan(-40);
    const shover = play([new Brain(styleOf('unit7'), rng), new Brain(styleOf('kwame'), rng), () => ({ action: 'allin', amount: 0 })], 700, rng);
    expect(shover.net[2]).toBeLessThan(-40);
  });
});
