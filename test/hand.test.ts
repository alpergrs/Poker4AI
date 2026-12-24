import { describe, expect, it } from 'vitest';
import { Hand, type ActKind } from '../src/engine/hand';
import { best7, describeHand } from '../shared/evaluator';

/** deck builder: cards are popped from the end, so list them in deal order and reverse */
function rig(holes: string[][], board: string[], players: number): string[] {
  // deal order: two rounds over players (starting left of button), then burn+3, burn+1, burn+1
  const order: string[] = [];
  for (let r = 0; r < 2; r++) for (let i = 0; i < players; i++) order.push(holes[i][r]);
  order.push('2c', board[0], board[1], board[2], '2d', board[3], '2h', board[4]);
  const used = new Set(order);
  const rest: string[] = [];
  for (const r of '23456789TJQKA') for (const s of 'shdc') if (!used.has(r + s)) rest.push(r + s);
  return [...rest, ...order.reverse()];
}

const P = (stacks: number[]) => stacks.map((stack, seat) => ({ seat, botId: 'b' + seat, stack }));

function play(h: Hand, script: [number, ActKind, number?][]) {
  for (const [seat, kind, amt] of script) {
    while (h.state === 'between') h.advance();
    const r = h.act(seat, kind, amt ?? 0);
    if (!r.ok) throw new Error(`seat ${seat} ${kind} ${amt}: ${r.code} ${r.message}`);
  }
  while (h.state === 'between') h.advance();
}

describe('evaluator', () => {
  it('ranks hands', () => {
    expect(best7(['As', 'Ks', 'Qs', 'Js', 'Ts', '2c', '3d']).name).toBe('Royal Flush');
    expect(best7(['5s', '4d', '3c', '2h', 'Ah', 'Kc', 'Kd']).name).toBe('Straight');
    expect(best7(['5s', '4d', '3c', '2h', 'Ah', '6c', 'Kd']).score).toBeGreaterThan(best7(['5s', '4d', '3c', '2h', 'Ah', 'Qc', 'Kd']).score);
    expect(best7(['9s', '9d', '9c', '4s', '4h', 'Kc', 'Kd']).name).toBe('Full House');
    expect(best7(['Ah', 'Kd', 'Ac', '7s', '9h', 'Kc']).name).toBe('Two Pair');
    expect(describeHand(['9s', '9d'], ['9c', '4s', '4h', 'Kc', 'Kd'])).toBe('Nines full of Kings');
  });
  it('kickers decide', () => {
    const a = best7(['Ah', 'Kd', 'Ac', '7s', '9h', '2c', '3d']).score;
    const b = best7(['Ah', 'Qd', 'Ac', '7s', '9h', '2c', '3d']).score;
    expect(a).toBeGreaterThan(b);
  });
});

describe('hand engine', () => {
  it('posts blinds and starts preflop left of the big blind', () => {
    const h = new Hand(1, P([1000, 1000, 1000, 1000]), 0, 10, 20);
    h.start();
    expect(h.sbPosition).toBe(1);
    expect(h.bbPosition).toBe(2);
    expect(h.toAct).toBe(3);
    expect(h.legal()).toMatchObject({ toCall: 20, canRaise: true, minRaiseTo: 40, maxRaiseTo: 1000 });
  });

  it('heads-up: button posts small blind and acts first preflop, last after', () => {
    const h = new Hand(1, P([1000, 1000]), 1, 10, 20);
    h.start();
    expect(h.sbPosition).toBe(1);
    expect(h.bbPosition).toBe(0);
    expect(h.toAct).toBe(1);
    h.act(1, 'call');
    expect(h.toAct).toBe(0); // big blind option
    h.act(0, 'check');
    h.advance();
    expect(h.toAct).toBe(0); // non-button first after the flop
  });

  it('big blind gets the option and min-raise follows the last raise size', () => {
    const h = new Hand(1, P([1000, 1000, 1000]), 0, 10, 20);
    h.start(); // sb 1, bb 2, first 0
    h.act(0, 'raise', 60); // raise by 40
    expect(h.legal().minRaiseTo).toBe(100);
    expect(h.act(1, 'raise', 90)).toMatchObject({ ok: false, code: 'raise_too_small' });
    h.act(1, 'raise', 150); // raise by 90
    expect(h.legal()).toMatchObject({ seat: 2, minRaiseTo: 240 });
  });

  it('a short all-in does not reopen betting for players who already acted', () => {
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 1000 }, { seat: 1, botId: 'b', stack: 1000 }, { seat: 2, botId: 'c', stack: 130 }], 0, 10, 20);
    h.start(); // sb 1 bb 2(stack 130), first 0
    h.act(0, 'raise', 100); // raise by 80
    h.act(1, 'call');
    h.act(2, 'allin'); // to 130: raise by 30 < 80, not a full raise
    expect(h.toAct).toBe(0);
    expect(h.legal()).toMatchObject({ toCall: 30, canRaise: false });
    expect(h.act(0, 'raise', 300)).toMatchObject({ ok: false, code: 'cannot_raise' });
    h.act(0, 'call');
    expect(h.legal()).toMatchObject({ seat: 1, canRaise: false });
  });

  it('builds side pots and pays the best hand of each', () => {
    // seat0 short with the best hand, seat1 medium second best, seat2 big worst
    const deck = rig([['As', 'Ah'], ['Ks', 'Kh'], ['Qs', 'Qh']], ['2s', '7d', '9c', 'Jh', '3c'], 3);
    // deal order starts left of button 2: seats 0,1,2 -> holes [AA, KK, QQ]
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 100 }, { seat: 1, botId: 'b', stack: 300 }, { seat: 2, botId: 'c', stack: 1000 }], 2, 10, 20, deck);
    h.start();
    expect(h.p(0).hole.sort()).toEqual(['Ah', 'As']);
    play(h, [[2, 'raise', 1000], [0, 'allin'], [1, 'allin']]);
    expect(h.state).toBe('done');
    expect(h.pots.map((p) => p.amount)).toEqual([300, 400]);
    expect(h.pots[0].winners).toEqual([{ seat: 0, amount: 300 }]);
    expect(h.pots[1].winners).toEqual([{ seat: 1, amount: 400 }]);
    expect(h.p(2).stack).toBe(700); // uncalled 700 returned
    expect(h.players.reduce((a, p) => a + p.stack, 0)).toBe(1400);
  });

  it('splits a pot and gives the odd chip left of the button', () => {
    const deck = rig([['2s', '3s'], ['4h', '3h'], ['5d', '4d']], ['Ac', 'Kd', 'Qh', 'Jc', 'Td'], 3);
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 1000 }, { seat: 1, botId: 'b', stack: 1000 }, { seat: 2, botId: 'c', stack: 1000 }], 2, 5, 10, deck);
    h.start(); // sb 0 (5), bb 1 (10), first 2
    play(h, [[2, 'call'], [0, 'fold'], [1, 'check'], [1, 'check'], [2, 'check'], [1, 'check'], [2, 'check'], [1, 'check'], [2, 'check']]);
    // pot 25 split between 1 and 2 (board straight); odd chip to seat 1 (first left of button 2... seat 0 folded)
    expect(h.pots).toHaveLength(1);
    expect(h.pots[0].winners).toEqual([{ seat: 1, amount: 13 }, { seat: 2, amount: 12 }]);
  });

  it('everyone folds to a raise: winner gets the pot, uncalled part returned, no showdown', () => {
    const h = new Hand(1, P([500, 500, 500]), 0, 10, 20);
    h.start();
    const evs: string[] = [];
    h.act(0, 'raise', 100);
    h.act(1, 'fold');
    h.act(2, 'fold');
    for (const e of h.drain()) evs.push(e.type);
    expect(h.state).toBe('done');
    expect(evs).not.toContain('showdown');
    expect(h.p(0).stack).toBe(530);
  });

  it('short all-ins that add up to a full raise open the betting again', () => {
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 1000 }, { seat: 1, botId: 'b', stack: 52 }, { seat: 2, botId: 'c', stack: 1000 }, { seat: 3, botId: 'd', stack: 34 }], 2, 10, 20);
    h.start(); // button 2, sb 3 (34 chips), bb 0, first 1
    h.act(1, 'fold');
    h.act(2, 'call'); // 20
    h.act(3, 'allin'); // to 34: short
    h.act(0, 'call');
    expect(h.legal()).toMatchObject({ seat: 2, toCall: 14, canRaise: false });
    const k = new Hand(3, [{ seat: 0, botId: 'a', stack: 52 }, { seat: 1, botId: 'b', stack: 1000 }, { seat: 2, botId: 'c', stack: 1000 }, { seat: 5, botId: 'd', stack: 34 }], 2, 10, 20);
    k.start(); // button 2, sb 5 (34), bb 0 (52), first 1
    k.act(1, 'call'); // 20
    k.act(2, 'fold');
    k.act(5, 'allin'); // to 34
    k.act(0, 'allin'); // to 52: 32 more than seat 1 has in, a full raise of 20 and more
    expect(k.legal()).toMatchObject({ seat: 1, toCall: 32, canRaise: false }); // nobody left who could answer a raise
    const m = new Hand(4, [{ seat: 0, botId: 'a', stack: 52 }, { seat: 1, botId: 'b', stack: 1000 }, { seat: 2, botId: 'c', stack: 1000 }, { seat: 5, botId: 'd', stack: 34 }], 2, 10, 20);
    m.start();
    m.act(1, 'call');
    m.act(2, 'call');
    m.act(5, 'allin');
    m.act(0, 'allin');
    expect(m.legal()).toMatchObject({ seat: 1, toCall: 32, canRaise: true, minRaiseTo: 72 });
  });

  it('asks nobody to act when nothing is left to decide', () => {
    // the big blind is all-in for less than the small blind already has in
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 1000 }, { seat: 1, botId: 'b', stack: 5 }], 0, 10, 20);
    h.start();
    expect(h.state).toBe('between');
  });

  it('all-in before the river: uncalled chips go back and the hands are shown, then the board comes', () => {
    const h = new Hand(1, [{ seat: 0, botId: 'a', stack: 5000 }, { seat: 1, botId: 'b', stack: 300 }], 0, 10, 20);
    h.start();
    h.act(0, 'allin');
    h.act(1, 'call');
    h.drain();
    expect(h.mustReveal).toBe(true);
    h.reveal();
    expect(h.drain()).toMatchObject([{ type: 'reveal', pot: 600, back: { seat: 0, amount: 4700, betTotal: 300, stack: 4700 }, reveals: [{ seat: 0 }, { seat: 1 }] }]);
    expect(h.mustReveal).toBe(false);
    while ((h.state as string) !== 'done') h.advance();
    expect(h.drain().map((e) => e.type)).toEqual(['street', 'street', 'street', 'showdown', 'hand_end']);
    expect(h.p(0).stack + h.p(1).stack).toBe(5300);
  });

  it('random play conserves chips and always finishes', () => {
    const kinds: ActKind[] = ['fold', 'check', 'call', 'raise', 'allin'];
    for (let n = 0; n < 20000; n++) {
      const count = 2 + (n % 5);
      const stacks = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * 3000));
      const seats = [...Array(6).keys()].sort(() => Math.random() - 0.5).slice(0, count).sort();
      const h = new Hand(n, stacks.map((s, i) => ({ seat: seats[i], botId: 'b' + i, stack: s })), seats[n % count], 10, 20);
      const before = stacks.reduce((a, b) => a + b, 0);
      h.start();
      let guard = 0;
      while (h.state !== 'done') {
        if (++guard > 500) throw new Error('hand stalled');
        if (h.state === 'between') { h.advance(); continue; }
        const L = h.legal();
        const k = kinds[Math.floor(Math.random() * kinds.length)];
        const amt = L.canRaise ? L.minRaiseTo + Math.floor(Math.random() * (L.maxRaiseTo - L.minRaiseTo + 1)) : 0;
        const r = h.act(h.toAct, k, amt);
        if (!r.ok) h.act(h.toAct, L.canCheck ? 'check' : 'fold');
      }
      expect(h.players.reduce((a, p) => a + p.stack, 0)).toBe(before);
      expect(h.players.every((p) => p.stack >= 0)).toBe(true);
    }
  });
});
