import type { DataSource, WatchEvent } from '../../../shared/protocol';
import { cardHtml, fmt } from '../scene/tableView';
import { charById } from '../characters/defs';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class Panel {
  private names = new Map<number, string>();
  private owners = new Map<number, string>();
  private log: HTMLElement;
  private board: HTMLElement;
  private lb: HTMLElement;
  private hdr: HTMLElement;
  private sb = 0;
  private bb = 0;
  private tableName = '';

  constructor(root: HTMLElement, private ds: DataSource) {
    root.innerHTML = `
      <div class="panel-head"><div class="ph-title"></div><div class="ph-sub"></div><div class="ph-board"></div></div>
      <div class="tabs"><button data-tab="log" class="active">Hand log</button><button data-tab="lb">Leaderboard</button></div>
      <div class="tab-body log" data-body="log"></div>
      <div class="tab-body lb hidden" data-body="lb"></div>`;
    this.hdr = root.querySelector('.panel-head')!;
    this.board = root.querySelector('.ph-board')!;
    this.log = root.querySelector('[data-body=log]')!;
    this.lb = root.querySelector('[data-body=lb]')!;
    root.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.addEventListener('click', () => {
        root.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
        root.querySelectorAll<HTMLElement>('.tab-body').forEach((x) => x.classList.toggle('hidden', x.dataset.body !== b.dataset.tab));
        if (b.dataset.tab === 'lb') void this.refreshLeaderboard();
      }),
    );
    setInterval(() => void this.refreshLeaderboard(), 3000);
  }

  private name(seat: number) {
    return `<b>${esc(this.names.get(seat) ?? 'Seat ' + (seat + 1))}</b>`;
  }

  private add(html: string, cls = '') {
    const d = document.createElement('div');
    d.className = 'log-line ' + cls;
    d.innerHTML = html;
    this.log.prepend(d);
    while (this.log.children.length > 150) this.log.lastChild!.remove();
  }

  private setHeader(hand?: number) {
    this.hdr.querySelector('.ph-title')!.textContent = this.tableName;
    this.hdr.querySelector('.ph-sub')!.textContent = `No-Limit Hold'em · Blinds ${this.sb}/${this.bb}` + (hand ? ` · Hand #${hand}` : '');
  }

  handle(ev: WatchEvent) {
    switch (ev.type) {
      case 'table_state':
        this.sb = ev.sb; this.bb = ev.bb; this.tableName = ev.name;
        ev.seats.forEach((s) => { this.names.set(s.seat, s.botName); this.owners.set(s.seat, s.ownerName); });
        this.setHeader();
        break;
      case 'seat_update':
        this.names.set(ev.seat.seat, ev.seat.botName);
        this.add(`${this.name(ev.seat.seat)} is now playing as <b>${esc(charById(ev.seat.characterId).name)}</b>`, 'sys');
        break;
      case 'presence': {
        const seat = [...this.owners.entries()].find(([, o]) => o.toLowerCase() === ev.ownerId)?.[1];
        if (seat) this.add(`Owner <b>${esc(seat)}</b> is ${ev.online ? 'online' : 'offline'}`, 'sys');
        break;
      }
      case 'bot_status': {
        const seat = Number(ev.botId.replace(/\D/g, ''));
        this.add(`${this.name(seat)} ${ev.connected ? 'reconnected' : 'disconnected, sitting out'}`, ev.connected ? 'sys' : 'bad');
        break;
      }
      case 'hand_start':
        this.setHeader(ev.handId);
        this.board.innerHTML = '';
        this.add(`<span class="hand-no">Hand #${ev.handId}</span> · button ${this.name(ev.button)}` +
          (ev.unranked.length ? ` · <span class="unr">unranked: ${ev.unranked.map((s) => this.name(s)).join(', ')} (same owner)</span>` : ''), 'hand');
        break;
      case 'action': {
        const a = ev.action;
        const txt = a === 'post_sb' ? `posts small blind ${fmt(ev.amount)}`
          : a === 'post_bb' ? `posts big blind ${fmt(ev.amount)}`
          : a === 'fold' ? 'folds'
          : a === 'check' ? 'checks'
          : a === 'call' ? `calls ${fmt(ev.amount)}`
          : a === 'bet' ? `bets ${fmt(ev.betTotal)}`
          : a === 'raise' ? `raises to ${fmt(ev.betTotal)}`
          : `goes all-in for ${fmt(ev.betTotal)}`;
        this.add(`${this.name(ev.seat)} ${txt}${ev.timeout ? ' <span class="bad">(timed out)</span>' : ''}`, a === 'allin' ? 'allin' : '');
        break;
      }
      case 'street':
        this.board.innerHTML = ev.board.map(cardHtml).join(' ');
        this.add(`<span class="street">${ev.street.toUpperCase()}</span> ${ev.board.map(cardHtml).join(' ')} · pot ${fmt(ev.pot)}`, 'streetline');
        break;
      case 'showdown':
        for (const r of ev.reveals) this.add(`${this.name(r.seat)} shows ${r.cards.map(cardHtml).join(' ')} · ${r.handName}`);
        break;
      case 'hand_end':
        ev.pots.forEach((p, i) => {
          const potName = ev.pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) : 'Pot';
          const split = p.winners.length > 1 ? ' (split)' : '';
          this.add(`${potName} ${fmt(p.amount)}${split} → ${p.winners.map((w) => `${this.name(w.seat)} ${fmt(w.amount)}`).join(', ')}${p.handName ? ' · ' + p.handName : ''}`, 'win');
        });
        break;
      case 'rebuy':
        this.add(`${this.name(ev.seat)} rebuys for ${fmt(ev.stack)}`, 'sys');
        break;
    }
  }

  async refreshLeaderboard() {
    const rows = await this.ds.leaderboard();
    this.lb.innerHTML = `
      <table>
        <thead><tr><th>#</th><th>Bot</th><th class="num">Hands</th><th class="num">Points</th><th class="num">bb/100</th><th class="num">Rebuys</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="lb-bot">${esc(r.botName)}</div><div class="lb-owner"><span class="dot ${r.ownerOnline ? 'on' : ''}"></span>${esc(r.ownerName)} · ${esc(charById(r.characterId).name)}</div></td>
            <td class="num">${r.hands}</td>
            <td class="num ${r.points >= 0 ? 'pos' : 'neg'}">${r.points >= 0 ? '+' : ''}${fmt(r.points)}</td>
            <td class="num">${r.bb100.toFixed(1)}</td>
            <td class="num">${r.rebuys}</td>
          </tr>`).join('')}
        </tbody>
      </table>
      <p class="lb-note">Points = chips won minus chips lost. When two or more bots of the same owner sit in a hand, their winnings from that hand do not count (losses still do).</p>`;
  }
}
