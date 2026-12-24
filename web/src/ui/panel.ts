import type { DataSource, SeatInfo, TableSummary, WatchEvent } from '../../../shared/protocol';
import { cardHtml, fmt } from '../scene/tableView';
import { charById } from '../characters/defs';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const look = (s: SeatInfo) => `${s.characterId}|${s.variant}|${s.modelUrl ?? ''}`;

export class Panel {
  private names = new Map<number, string>();
  /** what each seat looks like, to tell a new look from any other change of the seat */
  private looks = new Map<number, string>();
  private owners = new Map<number, { id: string; name: string }>();
  private bots = new Map<string, number>();
  private tableId = '';
  private select?: HTMLSelectElement;
  private log: HTMLElement;
  private board: HTMLElement;
  private lb: HTMLElement;
  private hdr: HTMLElement;
  private sb = 0;
  private bb = 0;
  private tableName = '';
  /** which leaderboard to show: bots (points) or people (ELO) */
  private mode: 'bots' | 'people' = 'bots';
  private lbTab: HTMLButtonElement;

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
    this.lbTab = root.querySelector('.tabs button[data-tab=lb]')!;
    root.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
      b.addEventListener('click', () => {
        root.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
        root.querySelectorAll<HTMLElement>('.tab-body').forEach((x) => x.classList.toggle('hidden', x.dataset.body !== b.dataset.tab));
        if (b.dataset.tab === 'lb') void this.refreshLeaderboard();
      }),
    );
    // kept fresh only while somebody can see it
    setInterval(() => { if (this.lbShown && !document.hidden) void this.refreshLeaderboard(); }, 5000);
  }

  private get lbShown() { return !this.lb.classList.contains('hidden') && this.lb.offsetParent !== null; }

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

  setMode(mode: 'bots' | 'people') {
    if (this.mode === mode) return;
    this.mode = mode;
    this.lbTab.textContent = mode === 'people' ? 'Ratings' : 'Leaderboard';
    void this.refreshLeaderboard();
  }

  /** live mode: a table picker in the header */
  setTables(tables: TableSummary[], onPick: (tableId: string) => void) {
    if (!this.select) {
      this.select = document.createElement('select');
      this.select.className = 'table-select';
      this.select.addEventListener('change', () => onPick(this.select!.value));
      this.hdr.prepend(this.select);
    }
    this.select.innerHTML = tables.map((t) => `<option value="${esc(t.tableId)}">${esc(t.name)} · ${t.room === 'people' ? `${t.people ?? 0} people · ${t.players}/${t.seats} seats` : `${t.players}/${t.seats} bots`}</option>`).join('');
    this.select.value = this.tableId;
    this.select.classList.toggle('hidden', tables.length < 2);
  }

  private setHeader(hand?: number) {
    this.hdr.querySelector('.ph-title')!.textContent = this.tableName;
    this.hdr.querySelector('.ph-sub')!.textContent = `No-Limit Hold'em · Blinds ${this.sb}/${this.bb}` + (hand ? ` · Hand #${hand}` : '');
  }

  handle(ev: WatchEvent) {
    switch (ev.type) {
      case 'table_state':
        if (this.tableId && this.tableId !== ev.tableId) this.log.innerHTML = '';
        this.tableId = ev.tableId;
        if (this.select) this.select.value = ev.tableId;
        this.sb = ev.sb; this.bb = ev.bb; this.tableName = ev.name;
        this.names.clear(); this.owners.clear(); this.bots.clear(); this.looks.clear();
        ev.seats.forEach((s) => { this.looks.set(s.seat, look(s)); this.names.set(s.seat, s.botName); this.owners.set(s.seat, { id: s.ownerId, name: s.ownerName }); this.bots.set(s.botId, s.seat); });
        this.setHeader(ev.hand?.handId);
        this.board.innerHTML = ev.hand ? ev.hand.board.map(cardHtml).join(' ') : '';
        break;
      case 'seat_leave':
        this.add(`${this.name(ev.seat)} left the table`, 'sys');
        this.names.delete(ev.seat);
        break;
      case 'seat_update': {
        const known = this.names.get(ev.seat.seat) === ev.seat.botName;
        const sameLook = this.looks.get(ev.seat.seat) === look(ev.seat);
        this.looks.set(ev.seat.seat, look(ev.seat));
        this.names.set(ev.seat.seat, ev.seat.botName);
        this.owners.set(ev.seat.seat, { id: ev.seat.ownerId, name: ev.seat.ownerName });
        this.bots.set(ev.seat.botId, ev.seat.seat);
        if (!known) {
          // "House Ozan" says it all; others play as somebody
          if (ev.seat.botName.startsWith('House ') && ev.seat.ownerName.startsWith('Poker4AI')) { this.add(`${this.name(ev.seat.seat)} sits down`, 'sys'); break; }
          this.add(`${this.name(ev.seat.seat)}${ev.seat.human ? '' : ` (${esc(ev.seat.ownerName)})`} sits down as <b>${esc(charById(ev.seat.characterId).name)}</b>`, 'sys');
          break;
        }
        if (sameLook) break;
        this.add(`${this.name(ev.seat.seat)} is now playing as <b>${esc(ev.seat.modelUrl ? 'a custom model' : charById(ev.seat.characterId).name)}</b>`, 'sys');
        break;
      }
      case 'presence': {
        const o = [...this.owners.values()].find((x) => x.id === ev.ownerId);
        if (o) this.add(`Owner <b>${esc(o.name)}</b> is ${ev.online ? 'online' : 'offline'}`, 'sys');
        break;
      }
      case 'bot_status': {
        const seat = this.bots.get(ev.botId);
        if (seat === undefined) break;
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
      case 'reveal':
        this.add(`All-in: ${ev.reveals.map((r) => `${this.name(r.seat)} ${r.cards.map(cardHtml).join(' ')}`).join(' · ')}`, 'allin');
        break;
      case 'showdown':
        for (const r of ev.reveals) this.add(`${this.name(r.seat)} shows ${r.cards.map(cardHtml).join(' ')} · ${r.handName}`);
        break;
      case 'hand_end': {
        // one player took every pot: one line with the total
        const only = ev.pots[0]?.winners.length === 1 ? ev.pots[0].winners[0]!.seat : -1;
        if (ev.pots.length > 1 && only >= 0 && ev.pots.every((p) => p.winners.length === 1 && p.winners[0]!.seat === only)) {
          const total = ev.pots.reduce((a, p) => a + p.amount, 0);
          const handName = ev.pots.find((p) => p.handName)?.handName;
          this.add(`Pot ${fmt(total)} → ${this.name(only)} ${fmt(total)}${handName ? ' · ' + handName : ''}`, 'win');
          break;
        }
        ev.pots.forEach((p, i) => {
          const potName = ev.pots.length > 1 ? (i === 0 ? 'Main pot' : `Side pot ${i}`) : 'Pot';
          const split = p.winners.length > 1 ? ' (split)' : '';
          this.add(`${potName} ${fmt(p.amount)}${split} → ${p.winners.map((w) => `${this.name(w.seat)} ${fmt(w.amount)}`).join(', ')}${p.handName ? ' · ' + p.handName : ''}`, 'win');
        });
        break;
      }
      case 'rebuy':
        this.add(`${this.name(ev.seat)} rebuys for ${fmt(ev.stack)}`, 'sys');
        break;
    }
  }

  async refreshLeaderboard() {
    if (this.mode === 'people') return this.refreshRatings();
    const rows = await this.ds.leaderboard();
    if (this.mode !== 'bots') return;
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

  private async refreshRatings() {
    let rows: { name: string; elo: number; chips: number; hands: number; online: boolean }[] = [];
    try {
      const r = await fetch('api/play/ratings', { credentials: 'same-origin' });
      if (r.ok) rows = (await r.json()).ratings;
    } catch { /* offline or mock */ }
    if (this.mode !== 'people') return;
    this.lb.innerHTML = `
      <table>
        <thead><tr><th>#</th><th>Player</th><th class="num">ELO</th><th class="num">Chips</th><th class="num">Hands</th></tr></thead>
        <tbody>${rows.map((r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><div class="lb-bot"><span class="dot ${r.online ? 'on' : ''}"></span> ${esc(r.name)}</div></td>
            <td class="num"><b>${r.elo}</b></td>
            <td class="num">${fmt(r.chips)}</td>
            <td class="num">${r.hands}</td>
          </tr>`).join('') || '<tr><td colspan="5" class="lb-note">Nobody has played yet.</td></tr>'}
        </tbody>
      </table>
      <p class="lb-note">People only: everyone starts at 1000. A bust passes points to the other people at the table; doubling your stack (4,000, 8,000, 16,000…) earns points without anyone losing. House bots never count.</p>`;
  }
}
