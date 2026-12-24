import type { Card, WatchEvent } from '../../../shared/protocol';
import { describeHand } from '../../../shared/evaluator';
import { isRed, rankLabel, suitGlyph } from '../scene/textures';
import { fmt } from '../scene/tableView';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface Mine {
  seat: number;
  botName: string;
  cards?: [Card, Card];
  startStack: number;
  /** chips in front of the bot right now */
  stack: number;
  folded: boolean;
  status: string;
  statusCls: string;
  deadline: number;
  turnStart: number;
  unranked: boolean;
  el?: HTMLElement;
}

function bigCard(c: Card, i: number) {
  const r = rankLabel(c[0]);
  const s = suitGlyph(c[1]);
  return `<div class="bigcard ${isRed(c[1]) ? 'red' : ''}" style="animation-delay:${0.15 + i * 0.12}s">
    <span class="bc-corner">${r}<br>${s}</span><span class="bc-suit">${s}</span><span class="bc-corner bc-flip">${r}<br>${s}</span></div>`;
}

/** Owner view: the signed-in owner's own bots' hole cards, big, in front of the table. */
export class OwnerHud {
  readonly root = document.createElement('div');
  private names = new Map<number, { name: string; ownerId: string; human?: boolean }>();
  private mine = new Map<number, Mine>();
  private board: Card[] = [];
  private boardEl = document.createElement('div');
  private shownBoard = 0;
  private streetPot = 0;
  private bets = new Map<number, number>();

  constructor(container: HTMLElement, public ownerId: string) {
    this.root.className = 'owner-hud';
    this.boardEl.className = 'board-strip';
    this.root.appendChild(this.boardEl);
    container.appendChild(this.root);
    this.renderBoard();
    const tick = () => {
      const now = Date.now();
      for (const m of this.mine.values()) {
        const bar = m.el?.querySelector<HTMLElement>('.oh-timer > div');
        if (!bar || !m.deadline) continue;
        const left = Math.max(0, m.deadline - now);
        // only the last half minute is counted down (alone with the bots you have far longer)
        const total = Math.min(30_000, m.deadline - m.turnStart);
        bar.style.width = `${Math.min(1, left / total) * 100}%`;
        bar.parentElement!.classList.toggle('idle', left > total + 500);
        const secs = m.el!.querySelector('.oh-secs');
        if (secs) secs.textContent = left > total + 500 ? '' : ` · ${Math.ceil(left / 1000)}s`;
      }
      requestAnimationFrame(tick);
    };
    tick();
  }

  handle(ev: WatchEvent) {
    switch (ev.type) {
      case 'table_state': {
        this.names.clear();
        ev.seats.forEach((s) => this.names.set(s.seat, { name: s.botName, ownerId: s.ownerId, human: s.human }));
        this.mine.clear();
        this.bets.clear();
        const h = ev.hand;
        this.board = h ? [...h.board] : [];
        this.shownBoard = 0;
        if (h) {
          for (const p of h.players) {
            this.bets.set(p.seat, p.bet);
            const n = this.names.get(p.seat);
            if (n?.ownerId !== this.ownerId) continue;
            const turn = h.turn?.seat === p.seat;
            this.mine.set(p.seat, {
              seat: p.seat, botName: n.name, startStack: p.startStack, stack: p.stack, folded: p.folded,
              status: p.folded ? 'Folded' : turn ? (n.human ? 'Your move' : 'Thinking') : p.allIn ? 'All-in' : 'Waiting',
              statusCls: turn ? 'turn' : '', deadline: h.turn?.seat === p.seat ? h.turn.deadline : 0, turnStart: Date.now(), unranked: h.unranked.includes(p.seat),
            });
          }
          this.streetPot = h.pot - h.players.reduce((a, p) => a + p.bet, 0);
        } else this.streetPot = 0;
        this.render(true);
        break;
      }
      case 'seat_update':
        this.names.set(ev.seat.seat, { name: ev.seat.botName, ownerId: ev.seat.ownerId, human: ev.seat.human });
        break;
      case 'seat_leave':
        this.names.delete(ev.seat);
        if (this.mine.delete(ev.seat)) this.render(true);
        // the last one stood up: the board goes with them
        if (!this.names.size) { this.board = []; this.streetPot = 0; this.bets.clear(); this.render(false); }
        break;
      case 'reveal':
        if (ev.back) {
          this.bets.set(ev.back.seat, ev.back.betTotal);
          const m = this.mine.get(ev.back.seat);
          if (m) m.stack = ev.back.stack;
        }
        this.render(false);
        break;
      case 'hand_start':
        this.mine.clear();
        this.board = [];
        this.streetPot = 0;
        this.bets.clear();
        for (const p of ev.players) {
          const n = this.names.get(p.seat);
          if (n?.ownerId !== this.ownerId) continue;
          this.mine.set(p.seat, { seat: p.seat, botName: n.name, startStack: p.stack, stack: p.stack, folded: false, status: 'Waiting for cards', statusCls: '', deadline: 0, turnStart: 0, unranked: ev.unranked.includes(p.seat) });
        }
        this.render(true);
        break;
      case 'my_cards': {
        const m = this.mine.get(ev.seat);
        if (!m) return;
        m.cards = ev.cards;
        if (m.status === 'Waiting for cards') m.status = 'Waiting';
        this.render(true);
        break;
      }
      case 'turn':
        for (const m of this.mine.values()) m.deadline = 0;
        if (this.mine.has(ev.seat)) {
          const m = this.mine.get(ev.seat)!;
          m.deadline = ev.deadline;
          m.turnStart = Date.now();
          const who = this.names.get(ev.seat)?.human ? 'Your move' : 'Thinking';
          m.status = ev.toCall > 0 ? `${who} · ${fmt(ev.toCall)} to call` : `${who} · can check`;
          m.statusCls = 'turn';
        }
        this.render(false);
        break;
      case 'action': {
        this.bets.set(ev.seat, ev.betTotal);
        this.renderBoard();
        const m = this.mine.get(ev.seat);
        if (!m) return;
        m.deadline = 0;
        m.stack = ev.stack;
        const verb: Record<string, string> = {
          post_sb: `Posted small blind ${fmt(ev.amount)}`, post_bb: `Posted big blind ${fmt(ev.amount)}`, fold: 'Folded', check: 'Checked',
          call: `Called ${fmt(ev.amount)}`, bet: `Bet ${fmt(ev.betTotal)}`, raise: `Raised to ${fmt(ev.betTotal)}`, allin: `All-in for ${fmt(ev.betTotal)}`,
        };
        m.status = (ev.timeout ? 'Timed out · ' : '') + verb[ev.action];
        m.statusCls = ev.timeout ? 'bad' : ev.action === 'allin' ? 'allin' : '';
        if (ev.action === 'fold') m.folded = true;
        this.render(false);
        break;
      }
      case 'rebuy': {
        const m = this.mine.get(ev.seat);
        if (m) { m.stack = ev.stack; this.render(false); }
        break;
      }
      case 'street':
        this.board = ev.board;
        this.streetPot = ev.pot;
        this.bets.clear();
        this.render(false);
        break;
      case 'hand_end':
        this.streetPot = ev.pots.reduce((a, p) => a + p.amount, 0);
        this.bets.clear();
        for (const s of ev.stacks) {
          const m = this.mine.get(s.seat);
          if (!m) continue;
          m.deadline = 0;
          m.stack = s.stack;
          const d = s.stack - m.startStack;
          m.status = d > 0 ? `Won ${fmt(d)}` : d < 0 ? `Lost ${fmt(-d)}` : 'Broke even';
          m.statusCls = d > 0 ? 'win' : d < 0 ? 'bad' : '';
          if (d > 0 && m.unranked) m.status += ' · not counted (unranked)';
        }
        this.render(false);
        break;
    }
  }

  private render(redeal: boolean) {
    this.renderBoard();
    const list = [...this.mine.values()];
    const bots = [...this.root.querySelectorAll<HTMLElement>('.oh-bot')];
    if (redeal || bots.length !== list.length) {
      bots.forEach((b) => b.remove());
      list.forEach((m, i) => {
        const d = document.createElement('div');
        d.dataset.seat = String(m.seat);
        d.innerHTML = '<div class="oh-head"></div><div class="oh-cards"></div><div class="oh-hand"></div><div class="oh-status"></div><div class="oh-timer"><div></div></div>';
        // desktop: first bot left of the board, the rest to its right
        d.style.order = i === 0 ? '0' : '2';
        this.root.appendChild(d);
      });
    }
    for (const m of list) {
      const el = this.root.querySelector<HTMLElement>(`[data-seat="${m.seat}"]`)!;
      m.el = el;
      el.className = `oh-bot ${m.statusCls} ${m.folded ? 'folded' : ''} ${m.deadline ? 'on-turn' : ''}`;
      el.querySelector('.oh-head')!.innerHTML = `<span class="oh-you">${this.names.get(m.seat)?.human ? 'YOU' : 'YOUR BOT'}</span> ${esc(m.botName)}<span class="oh-stack" title="Chips in front of this bot">${fmt(m.stack)}</span>${m.unranked ? ' <span class="badge unranked" title="Another of your bots is in this hand, so winnings from it do not count on the leaderboard">UNRANKED</span>' : ''}`;
      const cardsEl = el.querySelector<HTMLElement>('.oh-cards')!;
      const key = m.cards?.join('') ?? '';
      if (cardsEl.dataset.key !== key) {
        cardsEl.dataset.key = key;
        cardsEl.innerHTML = m.cards ? m.cards.map(bigCard).join('') : '<div class="bigcard back"></div><div class="bigcard back"></div>';
      }
      el.querySelector('.oh-hand')!.textContent = m.cards && !m.folded ? describeHand(m.cards, this.board) : '';
      el.querySelector('.oh-status')!.innerHTML = m.deadline ? `${m.status}<span class="oh-secs"></span>` : m.status;
    }
  }

  /** community cards and pot, always visible at a readable size */
  private renderBoard() {
    const pot = this.streetPot + [...this.bets.values()].reduce((a, b) => a + b, 0);
    if (this.board.length < this.shownBoard || !this.boardEl.firstChild) {
      this.boardEl.innerHTML = '<div class="bs-title">Board</div><div class="bs-cards"></div><div class="bs-pot"></div>';
      this.shownBoard = 0;
    }
    const cards = this.boardEl.querySelector<HTMLElement>('.bs-cards')!;
    if (this.shownBoard !== this.board.length || cards.children.length !== 5) {
      cards.innerHTML = [0, 1, 2, 3, 4].map((i) => {
        const c = this.board[i];
        if (!c) return '<div class="midcard empty"></div>';
        const fresh = i >= this.shownBoard;
        return `<div class="midcard ${isRed(c[1]) ? 'red' : ''} ${fresh ? 'fresh' : ''}" style="animation-delay:${fresh ? (i - this.shownBoard) * 0.12 : 0}s"><span class="mc-rank">${rankLabel(c[0])}</span><span class="mc-suit">${suitGlyph(c[1])}</span></div>`;
      }).join('');
      this.shownBoard = this.board.length;
    }
    this.boardEl.querySelector('.bs-pot')!.textContent = pot > 0 ? `Pot ${fmt(pot)}` : '';
  }
}
