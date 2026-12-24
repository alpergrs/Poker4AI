import './style.css';
import type { DataSource, WatchEvent } from '../../shared/protocol';
import { TableView } from './scene/tableView';
import { Panel } from './ui/panel';
import { Picker } from './ui/picker';
import { OwnerHud } from './ui/ownerHud';
import { AccountView } from './ui/account';
import { LiveSource } from './live/liveSource';
import { api, findServer } from './live/api';
import { mountSoundMenu } from './ui/soundMenu';
import { PlayView } from './ui/play';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const KEY = 'p4ai.myCharacter';
function loadChoice(): { id: string; variant: number } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '');
    if (v && typeof v.id === 'string') return { id: v.id, variant: Number(v.variant) || 0 };
  } catch { /* first visit */ }
  return { id: 'marco', variant: 0 };
}

const app = document.getElementById('app')!;
app.innerHTML = `
  <header class="topbar">
    <a class="brand" href="#table"><span class="suit">♠</span><span class="brand-text"> Poker4AI</span></a>
    <nav>
      <a href="#table" data-route="table">Table</a>
      <a href="#play" data-route="play" class="hidden" title="Play poker yourself, against other people">Play</a>
      <a href="#characters" data-route="characters">Characters</a>
      <a href="#account" data-route="account" class="hidden">My bots</a>
    </nav>
    <div class="me"></div>
    <div class="sound-host"></div>
  </header>
  <main>
    <section class="view view-table" data-view="table">
      <div class="stage"></div>
      <aside class="panel"></aside>
    </section>
    <section class="view view-characters hidden" data-view="characters"></section>
    <section class="view view-account hidden" data-view="account"></section>
  </main>`;

const meEl = app.querySelector<HTMLElement>('.me')!;
mountSoundMenu(app.querySelector<HTMLElement>('.sound-host')!);
const stage = app.querySelector<HTMLElement>('.stage')!;
let table: TableView;
try {
  table = new TableView(stage);
} catch (e) {
  // no WebGL (an old device, or graphics acceleration turned off): everything but the 3D picture
  // still works, so say so and go on with a table that draws nothing
  console.error(e);
  stage.replaceChildren();
  stage.insertAdjacentHTML('beforeend', '<div class="feed-status wide">This browser cannot draw the 3D table. Turn on graphics (hardware) acceleration in its settings, or try another browser.</div>');
  table = new Proxy({}, { get: () => () => undefined }) as unknown as TableView;
}
let route = () => {};
/** live mode: the route changed (switches between bot tables and people tables) */
let onRoute: (name: string) => void = () => {};

async function startMock() {
  const { FakeGame } = await import('./mock/fakeGame');
  meEl.innerHTML = `<span class="mock-badge" title="Fake data driven in the browser. No server is connected.">MOCK DATA</span><span class="dot on"></span>Alper`;
  const choice = loadChoice();
  const game = new FakeGame([
    { botName: 'AlperBot', ownerName: 'Alper', characterId: choice.id, variant: choice.variant, stack: 2000 },
    { botName: 'DeepStack-9', ownerName: 'Mina', characterId: 'unit7', variant: 0, stack: 1460 },
    { botName: 'RiverRat', ownerName: 'Kaan', characterId: 'whiskers', variant: 0, stack: 620 },
    { botName: 'AlperBot-2', ownerName: 'Alper', characterId: 'merlo', variant: 0, stack: 3100 },
    { botName: 'BluffGPT', ownerName: 'Elif', characterId: 'dana', variant: 0, stack: 2000 },
    { botName: 'NashTrap', ownerName: 'Deniz', characterId: 'ember', variant: 0, stack: 880 },
  ]);
  wire(game, 'alper');
  const picker = new Picker(app.querySelector<HTMLElement>('.view-characters')!, choice, async (id, variant) => {
    try { localStorage.setItem(KEY, JSON.stringify({ id, variant })); } catch { /* storage unavailable */ }
    game.setCharacter('b0', id, variant);
    return 'Saved. AlperBot now plays with it: see the Table tab.';
  });
  picker.setBots([{ botId: 'b0', name: 'AlperBot', characterId: choice.id, variant: choice.variant }]);
  setRouter(picker);
  game.start();
}

async function startLive() {
  const params = new URLSearchParams(location.search);
  const live = new LiveSource(params.get('table') ?? 't1');
  const { hud, panel } = wire(live, '');
  app.querySelector('nav a[data-route=account]')!.classList.remove('hidden');
  app.querySelector('nav a[data-route=play]')!.classList.remove('hidden');

  // bot tables (t1, t2, …) on the Table tab, people tables (p1, p2, …) on the Play tab
  /** the tab before this one */
  let cameFrom = '';
  let tabNow = '';
  const isPeople = (id: string) => /^p\d+$/.test(id);
  let room: 'bots' | 'people' = isPeople(live.tableId) ? 'people' : 'bots';
  let lastBots = isPeople(live.tableId) ? 't1' : live.tableId;
  let lastPeople = isPeople(live.tableId) ? live.tableId : 'p1';
  const refreshTables = async () => {
    try { panel.setTables((await live.tables()).filter((t) => (t.room ?? 'bots') === room), (id) => live.watch(id)); } catch { /* server busy */ }
  };
  const play = new PlayView(stage, {
    watch: (id) => live.watch(id),
    pickCharacter(botId) {
      pickFor = botId;
      picker.setBots(pickerBots(), botId);
      location.hash = 'characters';
    },
    changed() {
      const key = JSON.stringify(play.state?.player && [play.state.player.botId, play.state.player.characterId, play.state.player.variant]);
      if (key !== playerKey) { playerKey = key; picker.setBots(pickerBots(), pickFor); }
      // the first person at a people table chooses its bots, on the seat plates
      const s = play.state;
      table.setHost(s?.host && s.seat && s.seat.tableId === live.tableId ? (kind, seat) => void play.hostAct(kind, seat) : undefined);
    },
  });
  let playerKey = '';
  live.subscribe((e) => play.handle(e));
  /** the person's own seat at the people tables is picked like a bot's character */
  const pickerBots = () => {
    const p = play.state?.player;
    return [...(p ? [{ botId: p.botId, name: `${p.name} (you)`, characterId: p.characterId, variant: p.variant }] : []), ...account.bots];
  };
  onRoute = (name) => {
    if (name !== tabNow) { cameFrom = tabNow; tabNow = name; }
    if (name !== 'table' && name !== 'play') return;
    try { localStorage.setItem(TAB_KEY, name); } catch { /* storage unavailable */ }
    const want = name === 'play' ? 'people' : 'bots';
    panel.setMode(want);
    if (want === room) return;
    if (isPeople(live.tableId)) lastPeople = live.tableId; else lastBots = live.tableId;
    room = want;
    live.watch(want === 'people' ? play.tableId ?? lastPeople : lastBots);
    void refreshTables();
  };
  setInterval(() => { if (!document.hidden) void refreshTables(); }, 10000);
  live.subscribe((e) => { if (e.type === 'table_state') void refreshTables(); });

  let pickFor: string | undefined;
  const account = new AccountView(app.querySelector<HTMLElement>('.view-account')!, {
    onSession(me, bots) {
      meEl.innerHTML = me
        ? `<span class="dot on" title="You are online: your bots show a green owner dot"></span><span class="me-name">${esc(me.name)}</span> <button class="link signout">Sign out</button>`
        : `<a href="#account" class="signin">Sign in</a>`;
      meEl.querySelector('.signout')?.addEventListener('click', () => void account.logout());
      const changed = hud.ownerId !== (me?.userId ?? '');
      hud.ownerId = me?.userId ?? '';
      table.setViewer(me?.userId ?? '');
      play.setSignedIn(!!me);
      void bots;
      picker.setBots(pickerBots(), pickFor);
      if (changed) live.restart(); // the server ties owner cards and presence to the session
    },
    pickCharacter(botId) {
      pickFor = botId;
      picker.setBots(pickerBots(), botId);
      location.hash = 'characters';
    },
    watchTable(tableId) {
      if (room === 'people') lastPeople = isPeople(live.tableId) ? live.tableId : lastPeople;
      room = 'bots';
      lastBots = tableId;
      panel.setMode('bots');
      live.watch(tableId);
      location.hash = 'table';
      void refreshTables();
    },
    // whoever came here from the Play tab wants to play, not to set up bots
    signedInFrom() {
      if (cameFrom === 'play') location.hash = 'play';
    },
    welcome(text) {
      location.hash = 'play';
      play.say(text, 'ok');
    },
  });
  const picker = new Picker(app.querySelector<HTMLElement>('.view-characters')!, loadChoice(), async (id, variant, botId) => {
    if (!account.me) { location.hash = 'account'; throw new Error('Sign in first.'); }
    const r = await api<{ bot: { name: string } }>(`api/bots/${botId}`, { method: 'PATCH', body: { characterId: id, variant } });
    if (botId === play.botId) {
      await play.refresh();
      return 'Saved. This is you now: see the Play tab.';
    }
    await account.load();
    const b = account.bots.find((x) => x.botId === botId);
    return `Saved. ${r.bot.name} now plays with it${b?.modelUrl ? ' (once its custom model is removed)' : ''}.`;
  });
  setRouter(picker, account, play);
  // a hidden tab lets go of the feed after five minutes, unless this person sits at a table
  let away: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener('visibilitychange', () => {
    clearTimeout(away);
    if (!document.hidden) return live.pause(false);
    away = setTimeout(() => { if (!play.state?.seat && !play.state?.waitingFor) live.pause(true); }, 5 * 60_000);
  });
  // say so when the live feed is down, instead of showing a table that looks empty
  const feed = document.createElement('div');
  feed.className = 'feed-status hidden';
  stage.appendChild(feed);
  let feedTimer: ReturnType<typeof setTimeout> | undefined;
  live.onStatus = (ok) => {
    if (ok) {
      clearTimeout(feedTimer);
      feedTimer = undefined;
      feed.classList.add('hidden');
      return;
    }
    // short drops (a server restart) reconnect on their own: only show a lasting one.
    // Every failed retry reports again; keep the first timer running.
    feedTimer ??= setTimeout(() => {
      feed.textContent = 'Connecting to the live table…';
      feed.classList.remove('hidden');
    }, 2500);
  };
  live.start();
  await account.load();
}

function wire(ds: DataSource & { subscribe(cb: (e: WatchEvent) => void): void }, ownerId: string) {
  const panel = new Panel(app.querySelector<HTMLElement>('.panel')!, ds);
  // owner view: the signed-in owner's bots' cards are shown big in front of the table
  const hud = new OwnerHud(app.querySelector<HTMLElement>('.view-table')!, ownerId);
  ds.subscribe((e) => {
    table.handle(e);
    panel.handle(e);
    hud.handle(e);
  });
  return { hud, panel };
}

const TAB_KEY = 'p4ai.tab';
/** without an address after the #: the table that was open last time */
function lastTab() {
  try { return localStorage.getItem(TAB_KEY) === 'play' ? 'play' : 'table'; } catch { return 'table'; }
}

function setRouter(picker: Picker, account?: AccountView, playView?: PlayView) {
  route = () => {
    const r = location.hash.replace(/^#\/?/, '').split('?')[0] || lastTab();
    const name = r === 'characters' ? 'characters' : r === 'account' && account ? 'account' : r === 'play' && account ? 'play' : 'table';
    const view = name === 'play' ? 'table' : name;
    document.querySelectorAll<HTMLElement>('.view').forEach((v) => v.classList.toggle('hidden', v.dataset.view !== view));
    document.querySelector('.view-table')!.classList.toggle('playing', name === 'play');
    document.querySelectorAll<HTMLElement>('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === name));
    table.setActive(view === 'table');
    onRoute(name);
    playView?.setActive(name === 'play');
    picker.setActive(name === 'characters');
    // (a mailed link opened in a tab that already shows the site)
    if (name === 'account' && /[?&](confirm|reset)=/.test(location.hash)) void account?.load();
    else if (name === 'account') account?.render();
  };
  window.addEventListener('hashchange', () => route());
  route();
}

async function start() {
  const note = document.createElement('div');
  note.className = 'feed-status hidden';
  note.textContent = 'Connecting…';
  stage.appendChild(note);
  const slow = setTimeout(() => note.classList.remove('hidden'), 1500);
  for (let wait = 1000; ; wait = Math.min(8000, wait * 1.6)) {
    const found = await findServer();
    if (found !== 'wait') {
      clearTimeout(slow);
      note.remove();
      return found === 'live' ? startLive() : startMock();
    }
    note.classList.remove('hidden');
    await new Promise((r) => setTimeout(r, wait));
  }
}
void start();
