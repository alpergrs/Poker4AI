// The people tables, for a signed-in person: their chips and ELO, sit down / stand up / refill,
// and the action bar when it is their move. The table itself is the same 3D view as for bots.
import type { Card, WatchEvent } from '../../../shared/protocol';
import { describeHand } from '../../../shared/evaluator';
import { api, ApiError } from '../live/api';
import { isRed, rankLabel, suitGlyph } from '../scene/textures';
import { fmt } from '../scene/tableView';
import { localDeadlines } from '../live/liveSource';
import { sound } from '../audio/sound';

type MyTurn = Extract<WatchEvent, { type: 'my_turn' }>;
export interface PlayState {
  player: { botId: string; name: string; characterId: string; variant: number; chips: number; elo: number; nextMilestone: number; refills: number; hands: number };
  seat: { tableId: string; tableName: string; seat: number; leaving: boolean; moving?: boolean } | null;
  waitingFor: string | null;
  /** the server was restarted: your seat comes back as soon as this page is connected again */
  returning?: boolean;
  canRefill: boolean;
  refillInMs: number;
  /** while seated: how long until house bots sit down at your table, or null when it is not waiting */
  houseInMs?: number | null;
  turn: MyTurn | null;
  /** you are the only person at your table and the next hand waits for you */
  next?: boolean;
  /** how many others at your table can play the next hand */
  opponents?: number;
  /** you were the first person at your table: you choose its bots */
  host?: boolean;
  /** superfast on or off; null when you are not alone at your table */
  fast?: boolean | null;
  history: { at: number; delta: number; kind: string; handId: number | null; detail: string }[];
  rules: { buyIn: number; turnMs: number; aloneTurnMs?: number; refillCooldownMs: number; dailyPairCap: number; k: number; startElo: number; sitOutAfter: number };
}

/** positions on the raise slider */
const STEPS = 1000;
/** raises come in tens (the minimum and all-in are exact) */
const tidy = (v: number) => Math.round(v / 10) * 10;
const TITLE = document.title;
/** the countdown turns loud when this much is left */
const HURRY_MS = 8000;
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
  returned: 'The server was restarted. You have your seat back.',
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
  /** the last seconds of this turn were announced already */
  private warned = false;
  /** change the raise by so many chips (the arrow keys) */
  private bump?: (by: number) => void;
  private soon?: ReturnType<typeof setTimeout>;
  private noteTimer?: ReturnType<typeof setTimeout>;
  /** read out by screen readers when it is your move */
  private spoken = document.createElement('div');
  /** your hole cards and the board, shown in the action bar on phones (where it covers the hole cards) */
  private mine?: { handId: number; seat: number; cards: Card[] };
  private board: Card[] = [];
  /** the next hand waits for you (you are the only person at the table) */
  private next = false;
  /** the card folded to one line (the default on phones, where it would cover the far seats) */
  private mini = (() => {
    const saved = localStorage.getItem('p4ai.playCardMini');
    return saved ? saved === '1' : matchMedia('(max-width: 1100px), (max-height: 500px)').matches;
  })();

  constructor(stage: HTMLElement, private hooks: { watch(tableId: string): void; pickCharacter(botId: string): void; changed(): void }) {
    this.card.className = 'play-card hidden';
    this.bar.className = 'act-bar hidden';
    this.bar.setAttribute('role', 'group');
    this.bar.setAttribute('aria-label', 'Your move');
    this.spoken.className = 'sr-only';
    this.spoken.setAttribute('aria-live', 'assertive');
    stage.append(this.card, this.bar, this.spoken);
    // (also while the tab is hidden, where there are no animation frames: that is when it matters)
    setInterval(() => {
      if (!this.turn || this.warned || this.turn.deadline - Date.now() > HURRY_MS) return;
      this.warned = true;
      this.bar.classList.add('hurry');
      if (this.turn.deadline > Date.now()) sound.fx('hurry');
    }, 500);
    const tick = () => {
      if (this.active) {
        const bar = this.bar.querySelector<HTMLElement>('.ab-timer > div');
        if (bar && this.turn) {
          // alone with the bots there is no rush: only the last half minute is counted down
          const total = this.state?.rules.turnMs ?? 30000;
          const left = Math.max(0, this.turn.deadline - Date.now());
          const rush = left <= total + 500;
          bar.parentElement!.classList.toggle('idle', !rush);
          bar.style.width = `${Math.min(100, (left / total) * 100)}%`;
          const secs = this.bar.querySelector('.ab-secs');
          if (secs) secs.textContent = rush ? `${Math.ceil(left / 1000)}s` : '';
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
    new ResizeObserver(() => this.layoutMarks()).observe(this.bar);
    window.addEventListener('keydown', (e) => {
      if (!this.active || this.busy || (e.target as HTMLElement)?.closest('input:not([type=range]), textarea, select')) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat && !e.key.startsWith('Arrow')) return;
      const k = e.key.toLowerCase();
      if (!this.turn) {
        if (k === 'n' && this.next && !this.bar.classList.contains('hidden')) void this.nextHand();
        return;
      }
      if ((k === 'arrowup' || k === 'arrowdown') && this.turn.canRaise) {
        e.preventDefault();
        this.bump?.(k === 'arrowup' ? 20 : -20);
      } else if (k === 'f') this.act('fold');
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
    if (on) void this.refresh();
    // (while you sit at a table also from the other tabs of the site: your turn does not wait)
    this.poll ??= setInterval(() => { if (this.state?.seat || (this.active && !document.hidden)) void this.refresh(); }, 5000);
    this.renderBar();
  }

  setSignedIn(on: boolean) {
    this.signedIn = on;
    if (!on) { this.state = undefined; this.next = this.lonely = false; this.mine = undefined; this.setTurn(undefined); }
    void this.refresh();
  }

  async refresh() {
    if (!this.signedIn) { this.render(); return; }
    const n = ++this.asked;
    const turnNo = this.turnNo;
    const before = this.tableId;
    let s: PlayState;
    try {
      s = await api<PlayState>('api/play');
    } catch (e) {
      if (n !== this.asked) return;
      if (e instanceof ApiError && e.status === 401) this.signedIn = false;
      this.render();
      return;
    }
    if (n !== this.asked || !this.signedIn) return;
    // stood up while this page was not connected (a phone that was locked): nobody could tell it
    if (this.state?.seat && !s.seat && !s.waitingFor && !s.returning && Date.now() - this.toldAt > 6000) this.say(STATUS.disconnected!, 'bad');
    this.state = s;
    this.refillAt = s.refillInMs > 0 ? Date.now() + s.refillInMs : 0;
    // (a turn that began or ended since the question was asked is newer than this answer)
    if (turnNo === this.turnNo) {
      if (s.turn) { localDeadlines(s.turn); this.takeTurn(s.turn); }
      else if (this.turn) this.setTurn(undefined);
    }
    const lonely = !!s.seat && !s.seat.leaving && s.opponents === 0 && s.houseInMs == null;
    if (!!s.next !== this.next || lonely !== this.lonely) { this.next = !!s.next; this.lonely = lonely; this.renderBar(); }
    // the bar shows only at your own table: now it is known which one that is
    else if (this.tableId !== before) this.renderBar();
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
        if (this.turn && ev.tableId === this.tableId && ev.hand?.turn?.seat !== this.turn.seat) this.setTurn(undefined);
        else this.renderBar();
        break;
      case 'seat_update':
      case 'seat_leave':
        // who is here changes what the card offers (Start now, Superfast): ask again, once for a group
        if (this.state?.seat) { clearTimeout(this.soon); this.soon = setTimeout(() => void this.refresh(), 250); }
        break;
      case 'my_turn':
        this.takeTurn(ev);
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
        if (this.turn?.handId === ev.handId) this.setTurn(undefined);
        break;
      case 'my_status':
        this.toldAt = Date.now();
        if (STATUS[ev.reason]) this.say(STATUS[ev.reason], ['left', 'leaving', 'moving', 'returned'].includes(ev.reason) ? '' : 'bad');
        void this.refresh();
        break;
    }
  }

  say(text: string, cls = '') {
    this.note = text;
    this.noteCls = cls;
    this.render();
    // plain news goes away by itself; a problem stays until you do something about it
    clearTimeout(this.noteTimer);
    if (!cls) this.noteTimer = setTimeout(() => { this.note = ''; this.render(); }, 9000);
  }

  /** counts turns that began or ended, so an answer that was asked for before that is not believed */
  private turnNo = 0;
  /** when the server last said what happened to your seat */
  private toldAt = 0;
  /** counts the questions to the server: only the newest answer counts */
  private asked = 0;
  /** nobody to play against: every bot was sent away */
  private lonely = false;

  /** a turn from the feed or the state; the same one again changes nothing but its time */
  private takeTurn(t: MyTurn) {
    const cur = this.turn;
    if (!cur || cur.handId !== t.handId || cur.toCall !== t.toCall || cur.pot !== t.pot || cur.bet !== t.bet) return this.setTurn(t);
    const shorter = cur.deadline - t.deadline > 3000; // somebody sat down: the normal time counts now
    if (shorter || t.deadline - cur.deadline > 3000) cur.deadline = t.deadline;
    if (shorter) sound.fx('turn');
  }

  private setTurn(t: MyTurn | undefined) {
    this.turnNo++;
    this.turn = t;
    this.warned = false;
    this.bar.classList.remove('hurry');
    if (t) {
      this.raiseTo = t.minRaiseTo;
      sound.fx('turn');
      this.spoken.textContent = `Your move. Pot ${fmt(t.pot)}. ${t.toCall ? `${fmt(t.toCall)} to call.` : 'You can check.'}`;
    } else this.spoken.textContent = '';
    // seen from another tab
    document.title = t ? `● Your move · ${TITLE}` : TITLE;
    this.renderBar();
  }

  private async post(path: string, body: unknown = {}) {
    this.busy = true;
    // clear the old note first: the server's status message for this click may arrive before its answer
    this.note = '';
    this.render();
    try {
      const s = await api<PlayState>(path, { body });
      this.asked++; // an older question still on its way would bring back the state before this click
      this.state = s;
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
    if (s.seat?.moving) {
      where = `At <b>${esc(s.seat.tableName)}</b>: you move to another table after this hand`;
      action = `<button class="pc-btn pc-leave" title="You stand up instead; your chips are kept">Stand up</button>`;
    } else if (s.seat?.leaving) {
      where = `At <b>${esc(s.seat.tableName)}</b>: standing up after this hand`;
      action = `<button class="pc-btn pc-sit" title="Keep your seat">Stay</button>`;
    } else if (s.seat) {
      where = `At <b>${esc(s.seat.tableName)}</b>, seat ${s.seat.seat + 1}`;
      action = `<button class="pc-btn pc-leave" title="You stand up when this hand is over; your chips are kept">Stand up</button>`;
      // alone at the table: the house bots can answer at once
      if (s.fast != null) action += `<button class="pc-btn pc-fast${s.fast ? ' on' : ''}" title="${s.fast ? 'Superfast is on: the bots play at once. Tap to turn it off' : 'The bots play at once instead of thinking a second or two'}">Superfast${s.fast ? '<span class="fast-on"> on</span>' : ''}</button>`;
      // waiting for house bots to fill the table: start without waiting
      if (s.houseInMs != null) {
        where += ` · house bots sit down in ${Math.ceil(s.houseInMs / 1000)}s`;
        action = `<button class="pc-btn primary-sm pc-start" title="House bots sit down now and the game starts">Start now</button>` + action;
      }
    } else if (s.waitingFor) {
      where = `Waiting for a seat: a house bot stands up after this hand`;
      action = `<button class="pc-btn pc-leave">Cancel</button>`;
    } else if (s.returning) {
      where = 'The server was restarted: you get your seat back in a moment';
      action = '<span class="pc-mini-t">back in a moment…</span>';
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
      <li><span class="${h.delta >= 0 ? 'pos' : 'neg'}">${h.delta >= 0 ? '+' : '−'}${Math.abs(h.delta)} ELO</span> · ${esc(h.kind === 'bust' ? `you ${h.detail}` : h.detail)}</li>`).join('');
    const note = this.note ? `<div class="pc-note ${this.noteCls}">${esc(this.note)}</div>` : '';
    const changed = draw(this.mini ? `
      <div class="pc-mini">
        <span class="oh-stack">${fmt(p.chips)}</span>
        <span class="pc-mini-elo" title="Your ELO rating">${p.elo} <small>ELO</small></span>
        ${s.seat?.moving ? '<span class="pc-mini-t">moving</span>' : s.seat?.leaving ? '<span class="pc-mini-t">leaving</span>' : s.waitingFor ? '<span class="pc-mini-t">waiting</span>' : ''}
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
        <p>One person can pass another at most ${s.rules.dailyPairCap} points a day. You get ${Math.round(s.rules.turnMs / 1000)} seconds a move; miss ${s.rules.sitOutAfter} in a row and you are stood up. Alone with the bots you can take your time.</p>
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
    if (!t) this.bump = undefined;
    if (here && !t && this.lonely) {
      this.bar.classList.remove('hidden');
      this.bar.innerHTML = `<div class="ab-hint">Nobody to play against. Press <b>+ Bot</b> on an empty chair.</div>`;
      return;
    }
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
      const to = tidy(t.bet + t.toCall + (t.pot + t.toCall) * frac);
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
        <input type="range" aria-label="Raise to" min="0" max="${STEPS}" step="1" value="0">
        <div class="ab-ticks">${tickHtml}</div>
        <div class="ab-marks">${markHtml}</div>
      </div>` : ''}
      <div class="ab-err"></div>`;
    this.layoutMarks();
    const amt = this.bar.querySelector<HTMLElement>('.ab-amt');
    const range = this.bar.querySelector<HTMLInputElement>('input[type=range]');
    const setTo = (v: number, fromSlider = false) => {
      this.raiseTo = v >= hi ? hi : Math.max(lo, Math.min(hi, tidy(v)));
      if (amt) amt.textContent = this.raiseTo === hi ? `${fmt(this.raiseTo)} (all-in)` : fmt(this.raiseTo);
      if (range && !fromSlider) range.value = String(Math.round(toPos(this.raiseTo)));
    };
    setTo(this.raiseTo);
    range?.addEventListener('input', () => setTo(toAmount(Number(range.value)), true));
    this.bump = (by) => setTo(this.raiseTo + by);
    range?.addEventListener('keydown', (e) => {
      const by = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 20 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -20 : 0;
      if (by) { e.preventDefault(); e.stopPropagation(); this.bump?.(by); }
    });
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
      await api('api/play/move', { body: { action, amount, handId: t.handId } });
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
