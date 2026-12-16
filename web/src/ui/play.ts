// The people tables, for a signed-in person: their chips and ELO, sit down / stand up / refill,
// and the action bar when it is their move. The table itself is the same 3D view as for bots.
import type { Card, WatchEvent } from '../../../shared/protocol';
import { describeHand } from '../../../shared/evaluator';
import { api, ApiError } from '../live/api';
import { isRed, rankLabel, suitGlyph } from '../scene/textures';
import { fmt } from '../scene/tableView';

type MyTurn = Extract<WatchEvent, { type: 'my_turn' }>;
export interface PlayState {
  player: { botId: string; name: string; characterId: string; variant: number; chips: number; elo: number; nextMilestone: number; refills: number; hands: number };
  seat: { tableId: string; tableName: string; seat: number; leaving: boolean } | null;
  waitingFor: string | null;
  canRefill: boolean;
  refillInMs: number;
  /** while seated: how long until house bots sit down at your table, or null when it is not waiting */
  houseInMs?: number | null;
  turn: MyTurn | null;
  /** you are the only person at your table and the next hand waits for you */
  next?: boolean;
  /** you were the first person at your table: you choose its bots */
  host?: boolean;
  /** superfast on or off; null when you are not alone at your table */
  fast?: boolean | null;
  history: { at: number; delta: number; kind: string; handId: number | null; detail: string }[];
  rules: { buyIn: number; turnMs: number; refillCooldownMs: number; dailyPairCap: number; k: number; startElo: number; sitOutAfter: number };
}

/** positions on the raise slider */
const STEPS = 1000;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const mmss = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const STATUS: Record<string, string> = {
  busted: 'You ran out of chips. Refill when the timer ends.',
  'sat out': 'You missed two turns in a row, so you were stood up. Sit down again when you are ready.',
  disconnected: 'You were away too long, so you were stood up.',
  moving: 'Tables are being merged: you move to another table after this hand.',
  left: 'You stood up. Your chips are kept for next time.',
  leaving: 'You stand up when this hand is over.',
};

export class PlayView {
  private card = document.createElement('div');
  private bar = document.createElement('div');
  state?: PlayState;
  signedIn = false;
  private active = false;
  private turn?: MyTurn;
  /** table the page is showing */
  private watching = '';
  private busy = false;
  private note = '';
  private noteCls = '';
  private refillAt = 0;
  private poll?: ReturnType<typeof setInterval>;
  private raiseTo = 0;
  /** your hole cards and the board, shown in the action bar on phones (where it covers the hole cards) */
  private mine?: { handId: number; seat: number; cards: Card[] };
  private board: Card[] = [];
  /** the next hand waits for you (you are the only person at the table) */
  private next = false;
  /** the card folded to one line (the default on phones, where it would cover the far seats) */
  private mini = (() => {
    const saved = localStorage.getItem('p4ai.playCardMini');
    return saved ? saved === '1' : matchMedia('(max-width: 700px)').matches;
  })();

  constructor(stage: HTMLElement, private hooks: { watch(tableId: string): void; pickCharacter(botId: string): void; changed(): void }) {
    this.card.className = 'play-card hidden';
    this.bar.className = 'act-bar hidden';
    stage.append(this.card, this.bar);
    const tick = () => {
      if (this.active) {
        const bar = this.bar.querySelector<HTMLElement>('.ab-timer > div');
        if (bar && this.turn) {
          const total = this.state?.rules.turnMs ?? 30000;
          const left = Math.max(0, this.turn.deadline - Date.now());
          bar.style.width = `${Math.min(100, (left / total) * 100)}%`;
          const secs = this.bar.querySelector('.ab-secs');
          if (secs) secs.textContent = `${Math.ceil(left / 1000)}s`;
        }
        const rf = this.card.querySelector<HTMLButtonElement>('.pc-refill');
        if (rf && this.refillAt) {
          const left = this.refillAt - Date.now();
          if (left <= 0) { this.refillAt = 0; void this.refresh(); } else rf.textContent = `Refill in ${mmss(left)}`;
        }
      }
      requestAnimationFrame(tick);
    };
    tick();
    window.addEventListener('resize', () => this.layoutMarks());
    window.addEventListener('keydown', (e) => {
      if (!this.active || this.busy || (e.target as HTMLElement)?.closest('input, textarea, select')) return;
      const k = e.key.toLowerCase();
      if (!this.turn) {
        if (k === 'n' && this.next && !this.bar.classList.contains('hidden')) void this.nextHand();
        return;
      }
      if (k === 'f') this.act('fold');
      else if (k === 'c' || k === 'k') this.act(this.turn.canCheck ? 'check' : 'call');
      else if (k === 'r' && this.turn.canRaise) this.act('raise', this.raiseTo);
    });
  }

  get botId() { return this.state?.player.botId; }
  /** the people table this person sits at or waits for */
  get tableId() { return this.state?.seat?.tableId ?? this.state?.waitingFor ?? undefined; }

  setActive(on: boolean) {
    this.active = on;
    this.card.classList.toggle('hidden', !on);
    clearInterval(this.poll);
    if (on) {
      void this.refresh();
      this.poll = setInterval(() => void this.refresh(), 5000);
    }
    this.renderBar();
  }

  setSignedIn(on: boolean) {
    this.signedIn = on;
    if (!on) { this.state = undefined; this.turn = undefined; }
    void this.refresh();
  }

  async refresh() {
    if (!this.signedIn) { this.render(); return; }
    try {
      this.state = await api<PlayState>('api/play');
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) this.signedIn = false;
      this.render();
      return;
    }
    const s = this.state;
    this.refillAt = s.refillInMs > 0 ? Date.now() + s.refillInMs : 0;
    if (s.turn && (!this.turn || this.turn.handId !== s.turn.handId || this.turn.deadline !== s.turn.deadline)) this.setTurn(s.turn);
    if (!s.turn && this.turn && !s.seat) this.setTurn(undefined);
    if (!!s.next !== this.next) { this.next = !!s.next; this.renderBar(); }
    // follow the person to their table (they sat down, or the tables were merged)
    if (this.active && s.seat && s.seat.tableId !== this.watching) this.hooks.watch(s.seat.tableId);
    this.render();
    this.hooks.changed();
  }

  handle(ev: WatchEvent) {
    switch (ev.type) {
      case 'table_state':
        this.watching = ev.tableId;
        this.board = ev.hand ? [...ev.hand.board] : [];
        if (this.turn && ev.hand?.turn?.seat !== this.turn.seat) this.setTurn(undefined);
        break;
      case 'my_turn':
        this.setTurn(ev);
        break;
      case 'my_cards':
        this.mine = { handId: ev.handId, seat: ev.seat, cards: ev.cards };
        if (this.turn) this.renderBar();
        break;
      case 'hand_start':
        this.board = [];
        if (this.next) { this.next = false; this.renderBar(); }
        break;
      case 'my_next':
        this.next = true;
        this.renderBar();
        break;
      case 'street':
        this.board = ev.board;
        break;
      case 'action':
        if (this.turn && ev.handId === this.turn.handId && ev.seat === this.turn.seat) this.setTurn(undefined);
        break;
      case 'hand_end':
        if (this.turn) this.setTurn(undefined);
        break;
      case 'my_status':
        if (STATUS[ev.reason]) this.say(STATUS[ev.reason], ['left', 'leaving', 'moving'].includes(ev.reason) ? '' : 'bad');
        void this.refresh();
        break;
    }
  }

  private say(text: string, cls = '') {
    this.note = text;
    this.noteCls = cls;
    this.render();
  }

  private setTurn(t: MyTurn | undefined) {
    this.turn = t;
    if (t) this.raiseTo = t.minRaiseTo;
    this.renderBar();
  }

  private async post(path: string, body: unknown = {}) {
    this.busy = true;
    // clear the old note first: the server's status message for this click may arrive before its answer
    this.note = '';
    this.render();
    try {
      this.state = await api<PlayState>(path, { body });
    } catch (e) {
      this.say((e as Error).message, 'bad');
    } finally {
      this.busy = false;
    }
    await this.refresh();
  }

  // ------------------------------------------------------------------ the card
  private html = '';
  private render() {
    const c = this.card;
    // the card is drawn again only when something on it changed (keeps the rules open, buttons clickable)
    const draw = (html: string) => {
      if (html === this.html) return false;
      const open = c.querySelector('details')?.open;
      this.html = html;
      c.innerHTML = html;
      const d = c.querySelector('details');
      if (d && open) d.open = true;
      return true;
    };
    c.classList.toggle('mini', this.mini);
    const toggle = `<button class="pc-toggle" title="${this.mini ? 'Show more' : 'Fold this card to one line'}" aria-label="${this.mini ? 'Show more' : 'Show less'}">${this.mini ? '▾' : '▴'}</button>`;
    const bindToggle = () => c.querySelector('.pc-toggle')?.addEventListener('click', () => {
      this.mini = !this.mini;
      localStorage.setItem('p4ai.playCardMini', this.mini ? '1' : '0');
      this.render();
    });
    if (!this.signedIn) {
      if (draw(this.mini
        ? `<div class="pc-mini"><span class="pc-mini-t">Play yourself</span><a class="pc-btn primary-sm" href="#account">Sign in</a>${toggle}</div>`
        : `
        <div class="pc-head"><div class="pc-title">Play yourself</div>${toggle}</div>
        <p class="pc-text">Sit at a table with other people. Everyone starts with <b>2,000 chips</b> and a rating of <b>1000 ELO</b>.</p>
        <a class="pc-btn primary-sm" href="#account">Sign in to play</a>`)) bindToggle();
      return;
    }
    const s = this.state;
    if (!s) { draw(`<div class="pc-title">Loading…</div>`); return; }
    const p = s.player;
    let action = '';
    let where = '';
    if (s.seat?.leaving) {
      where = `At <b>${esc(s.seat.tableName)}</b>: standing up after this hand`;
      action = `<button class="pc-btn pc-sit" title="Keep your seat">Stay</button>`;
    } else if (s.seat) {
      where = `At <b>${esc(s.seat.tableName)}</b>, seat ${s.seat.seat + 1}`;
      action = `<button class="pc-btn pc-leave" title="You stand up when this hand is over; your chips are kept">Stand up</button>`;
      // alone at the table: the house bots can answer at once
      if (s.fast != null) action += `<button class="pc-btn pc-fast${s.fast ? ' on' : ''}" title="${s.fast ? 'Superfast is on: the bots play at once. Tap to turn it off' : 'The bots play at once instead of thinking a second or two'}">Superfast${s.fast ? ' on' : ''}</button>`;
      // waiting for house bots to fill the table: start without waiting
      if (s.houseInMs != null) {
        where += ` · house bots sit down in ${Math.ceil(s.houseInMs / 1000)}s`;
        action = `<button class="pc-btn primary-sm pc-start" title="House bots sit down now and the game starts">Start now</button>` + action;
      }
    } else if (s.waitingFor) {
      where = `Waiting for a seat: a house bot stands up after this hand`;
      action = `<button class="pc-btn pc-leave">Cancel</button>`;
    } else if (p.chips > 0) {
      where = 'Not at a table';
      action = `<button class="pc-btn primary-sm pc-sit">Sit down</button>`;
    } else {
      where = 'Out of chips';
      action = s.canRefill
        ? `<button class="pc-btn primary-sm pc-refill-now">Refill ${fmt(s.rules.buyIn)}</button>`
        : `<button class="pc-btn pc-refill" disabled>Refill in ${mmss(Math.max(0, this.refillAt - Date.now()))}</button>`;
    }
    const hist = s.history.slice(0, 4).map((h) => `
      <li><span class="${h.delta >= 0 ? 'pos' : 'neg'}">${h.delta >= 0 ? '+' : ''}${h.delta}</span> ${esc(h.kind === 'double' ? 'doubled' : h.kind === 'bust' ? 'busted' : 'share')} · ${esc(h.detail)}</li>`).join('');
    const note = this.note ? `<div class="pc-note ${this.noteCls}">${esc(this.note)}</div>` : '';
    const changed = draw(this.mini ? `
      <div class="pc-mini">
        <span class="oh-stack">${fmt(p.chips)}</span>
        <span class="pc-mini-elo" title="Your ELO rating">${p.elo} <small>ELO</small></span>
        ${s.seat?.leaving ? '<span class="pc-mini-t">leaving</span>' : s.waitingFor ? '<span class="pc-mini-t">waiting</span>' : ''}
        ${action}${toggle}
      </div>${note}` + (this.busy ? '<!--busy-->' : '') : `
      <div class="pc-head">
        <div><div class="pc-name">${esc(p.name)}</div><div class="pc-where">${where}</div></div>
        <div class="pc-elo" title="Your ELO rating"><span>${p.elo}</span><small>ELO</small></div>
        ${toggle}
      </div>
      <div class="pc-chips"><span class="oh-stack">${fmt(p.chips)}</span><span class="pc-next">next doubling at ${fmt(p.nextMilestone)}</span></div>
      <div class="pc-actions">${action}<button class="link pc-char">Change character</button></div>
      ${note}
      ${hist ? `<ul class="pc-hist">${hist}</ul>` : ''}
      <details class="pc-rules"><summary>How chips and ELO work</summary>
        <p>Chips are play money with no cash value. They stay yours between visits. When they run out you can refill ${fmt(s.rules.buyIn)} after ${Math.round(s.rules.refillCooldownMs / 60000)} minutes.</p>
        <p>Your rating moves only when other people sit at your table. House bots never count.</p>
        <p><b>Bust:</b> you lose up to ${s.rules.k} points (more if you were the favourite), shared evenly by the other people; leftover points go to whoever took your chips.</p>
        <p><b>Doubling:</b> each time your stack passes 4,000, 8,000, 16,000… you gain up to ${s.rules.k / 2} points; nobody loses. Each step pays once per buy-in.</p>
        <p>One person can pass another at most ${s.rules.dailyPairCap} points a day. You get ${Math.round(s.rules.turnMs / 1000)} seconds a move; miss ${s.rules.sitOutAfter} in a row and you are stood up.</p>
      </details>` + (this.busy ? '<!--busy-->' : ''));
    if (!changed) return;
    c.querySelectorAll<HTMLButtonElement>('button:not(.pc-toggle)').forEach((b) => { if (this.busy) b.disabled = true; });
    bindToggle();
    c.querySelector('.pc-sit')?.addEventListener('click', () => void this.post('api/play/sit'));
    c.querySelector('.pc-leave')?.addEventListener('click', () => void this.post('api/play/leave'));
    c.querySelector('.pc-refill-now')?.addEventListener('click', () => void this.post('api/play/refill'));
    c.querySelector('.pc-start')?.addEventListener('click', () => void this.post('api/play/start'));
    c.querySelector('.pc-fast')?.addEventListener('click', () => void this.post('api/play/fast', { on: !s.fast }));
    c.querySelector('.pc-char')?.addEventListener('click', () => this.hooks.pickCharacter(p.botId));
  }

  // ------------------------------------------------------------------ the action bar
  private renderBar() {
    const t = this.turn;
    const here = this.active && (!this.watching || this.watching === this.tableId);
    // between hands, when you are the only person here: one button starts the next hand
    if (here && !t && this.next) {
      this.bar.classList.remove('hidden');
      this.bar.innerHTML = `<div class="ab-row"><button class="ab-btn ab-raise ab-next" title="N">Next hand</button></div><div class="ab-err"></div>`;
      this.bar.querySelector('.ab-next')!.addEventListener('click', () => void this.nextHand());
      return;
    }
    const show = here && !!t;
    this.bar.classList.toggle('hidden', !show);
    if (!show || !t) return;
    const callAll = t.toCall >= t.stack;
    const pot = (frac: number) => {
      const to = t.bet + t.toCall + Math.round((t.pot + t.toCall) * frac);
      return Math.max(t.minRaiseTo, Math.min(t.maxRaiseTo, to));
    };
    const verb = t.toCall === 0 ? 'Bet' : 'Raise to';
    const m = this.mine && this.mine.handId === t.handId && this.mine.seat === t.seat ? this.mine.cards : undefined;
    const card = (c: Card) => `<span class="midcard ${isRed(c[1]) ? 'red' : ''}"><span class="mc-rank">${rankLabel(c[0])}</span><span class="mc-suit">${suitGlyph(c[1])}</span></span>`;
    // phones: the bar covers the board, so the board gets its own row above your cards
    const boardRow = `<div class="ab-mine ab-board">${[0, 1, 2, 3, 4].map((i) => (this.board[i] ? card(this.board[i]!) : '<span class="midcard empty"></span>')).join('')}<span class="ab-blabel">Board</span></div>`;
    const mineRow = m ? `${boardRow}<div class="ab-mine">${m.map(card).join('')}<span class="ab-handname">${describeHand(m, this.board)}</span></div>` : '';
    // the slider: straight from the minimum to all-in, or, with more than 4 pots behind you,
    // its first half up to 2 pots and its second half the rest of your chips
    const lo = t.minRaiseTo, hi = t.maxRaiseTo;
    const mid = t.stack > 4 * t.pot ? Math.max(lo, Math.min(hi, pot(2))) : -1;
    const toAmount = (pos: number) => {
      const f = pos / STEPS;
      if (mid < 0) return lo + (hi - lo) * f;
      return f <= 0.5 ? lo + (mid - lo) * f * 2 : mid + (hi - mid) * (f - 0.5) * 2;
    };
    const toPos = (v: number) => {
      if (mid < 0) return hi > lo ? ((v - lo) / (hi - lo)) * STEPS : 0;
      return v <= mid ? (mid > lo ? ((v - lo) / (mid - lo)) * STEPS / 2 : 0) : STEPS / 2 + (hi > mid ? ((v - mid) / (hi - mid)) * STEPS / 2 : 0);
    };
    // the sizes as buttons under the slider, each under a tick at its point on the line; a size
    // that comes to the same amount as another is left out (see layoutMarks for the placing)
    const marks: { label: string; to: number; f: number }[] = [];
    for (const [label, to] of [['Min', lo], ['All-in', hi], ['½ pot', pot(0.5)], ['¾ pot', pot(0.75)], ['Pot', pot(1)], ['2× pot', pot(2)]] as const) {
      if (marks.some((k) => k.to === to)) continue;
      marks.push({ label, to, f: toPos(to) / STEPS });
    }
    marks.sort((a, b) => a.to - b.to);
    const at = (f: number) => `calc(9px + (100% - 18px) * ${f.toFixed(4)})`;
    const tickHtml = marks.map((k) => `<i style="left:${at(k.f)}"></i>`).join('');
    const markHtml = marks.map((k) => `<button class="ab-mark" data-to="${k.to}" data-f="${k.f.toFixed(4)}">${k.label}</button>`).join('');
    this.bar.innerHTML = `
      ${mineRow}
      <div class="ab-top"><span class="ab-title">Your move</span><span class="ab-info">pot ${fmt(t.pot)}${t.toCall ? ` · ${fmt(t.toCall)} to call` : ''}</span><span class="ab-secs"></span></div>
      <div class="ab-timer"><div></div></div>
      <div class="ab-row">
        <button class="ab-btn ab-fold" data-a="fold" title="F">Fold</button>
        ${t.canCheck
          ? `<button class="ab-btn ab-call" data-a="check" title="C">Check</button>`
          : `<button class="ab-btn ab-call" data-a="call" title="C">${callAll ? 'All-in' : 'Call'} ${fmt(Math.min(t.toCall, t.stack))}</button>`}
        ${t.canRaise ? `<button class="ab-btn ab-raise" data-a="raise" title="R">${verb} <b class="ab-amt">${fmt(this.raiseTo)}</b></button>` : ''}
      </div>
      ${t.canRaise ? `
      <div class="ab-slider">
        <input type="range" min="0" max="${STEPS}" step="1" value="0">
        <div class="ab-ticks">${tickHtml}</div>
        <div class="ab-marks">${markHtml}</div>
      </div>` : ''}
      <div class="ab-err"></div>`;
    this.layoutMarks();
    const amt = this.bar.querySelector<HTMLElement>('.ab-amt');
    const range = this.bar.querySelector<HTMLInputElement>('input[type=range]');
    const setTo = (v: number, fromSlider = false) => {
      this.raiseTo = Math.max(lo, Math.min(hi, Math.round(v)));
      if (amt) amt.textContent = this.raiseTo === hi ? `${fmt(this.raiseTo)} (all-in)` : fmt(this.raiseTo);
      if (range && !fromSlider) range.value = String(Math.round(toPos(this.raiseTo)));
    };
    setTo(this.raiseTo);
    range?.addEventListener('input', () => setTo(toAmount(Number(range.value)), true));
    this.bar.querySelectorAll<HTMLButtonElement>('[data-to]').forEach((b) => b.addEventListener('click', () => setTo(Number(b.dataset.to))));
    this.bar.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((b) =>
      b.addEventListener('click', () => this.act(b.dataset.a!, b.dataset.a === 'raise' ? this.raiseTo : 0)));
  }

  /**
   * Each size button goes under its tick; buttons that would overlap are pushed apart (the tick
   * still shows the exact point). When they do not fit even so, they get smaller.
   */
  private layoutMarks(tight = false): void {
    const box = this.bar.querySelector<HTMLElement>('.ab-marks');
    if (!box) return;
    box.classList.toggle('tight', tight);
    const btns = [...box.querySelectorAll<HTMLElement>('.ab-mark')];
    const W = box.clientWidth, gap = 4;
    const w = btns.map((b) => b.offsetWidth);
    const x = btns.map((b, i) => Math.max(0, Math.min(W - w[i]!, 9 + (W - 18) * Number(b.dataset.f) - w[i]! / 2)));
    for (let i = 1; i < x.length; i++) x[i] = Math.max(x[i]!, x[i - 1]! + w[i - 1]! + gap);
    for (let i = x.length - 1; i >= 0; i--) x[i] = Math.min(x[i]!, i === x.length - 1 ? W - w[i]! : x[i + 1]! - gap - w[i]!);
    if (x[0]! < 0 && !tight) return this.layoutMarks(true);
    btns.forEach((b, i) => (b.style.left = `${Math.max(0, x[i]!)}px`));
  }

  /** the host removes a house bot (after this hand) or seats one in an empty chair */
  async hostAct(kind: 'add' | 'remove', seat: number) {
    if (this.busy) return;
    await this.post(kind === 'add' ? 'api/play/bot-add' : 'api/play/bot-remove', { seat });
  }

  private async nextHand() {
    if (this.busy) return;
    this.busy = true;
    this.bar.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.disabled = true));
    try {
      await api('api/play/next', { body: {} });
      this.next = false;
      this.renderBar();
    } catch (e) {
      const err = this.bar.querySelector('.ab-err');
      if (err) err.textContent = (e as Error).message;
      this.bar.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.disabled = false));
    } finally {
      this.busy = false;
    }
  }

  private async act(action: string, amount = 0) {
    const t = this.turn;
    if (!t || this.busy) return;
    if (action === 'raise' && amount >= t.maxRaiseTo) action = 'allin';
    this.busy = true;
    this.bar.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.disabled = true));
    try {
      await api('api/play/move', { body: { action, amount } });
      if (this.turn === t) this.setTurn(undefined);
    } catch (e) {
      const err = this.bar.querySelector('.ab-err');
      if (err) err.textContent = (e as Error).message;
      this.bar.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.disabled = false));
      if (e instanceof ApiError && e.code === 'not_your_turn') this.setTurn(undefined);
    } finally {
      this.busy = false;
    }
  }
}
