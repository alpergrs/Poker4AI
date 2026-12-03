import './style.css';
import { FakeGame } from './mock/fakeGame';
import { TableView } from './scene/tableView';
import { Panel } from './ui/panel';
import { Picker } from './ui/picker';
import { OwnerHud } from './ui/ownerHud';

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
    <a class="brand" href="#table"><span class="suit">♠</span> Poker4AI</a>
    <nav>
      <a href="#table" data-route="table">Table</a>
      <a href="#characters" data-route="characters">Characters</a>
    </nav>
    <div class="me"><span class="mock-badge" title="Fake data driven in the browser. The real server is not connected yet.">MOCK DATA</span><span class="dot on"></span>Alper</div>
  </header>
  <main>
    <section class="view view-table" data-view="table">
      <div class="stage"></div>
      <aside class="panel"></aside>
    </section>
    <section class="view view-characters hidden" data-view="characters"></section>
  </main>`;

const choice = loadChoice();
const game = new FakeGame([
  { botName: 'AlperBot', ownerName: 'Alper', characterId: choice.id, variant: choice.variant, stack: 2000 },
  { botName: 'DeepStack-9', ownerName: 'Mina', characterId: 'unit7', variant: 0, stack: 1460 },
  { botName: 'RiverRat', ownerName: 'Kaan', characterId: 'whiskers', variant: 0, stack: 620 },
  { botName: 'AlperBot-2', ownerName: 'Alper', characterId: 'merlo', variant: 0, stack: 3100 },
  { botName: 'BluffGPT', ownerName: 'Elif', characterId: 'dana', variant: 0, stack: 2000 },
  { botName: 'NashTrap', ownerName: 'Deniz', characterId: 'ember', variant: 0, stack: 880 },
]);

const table = new TableView(app.querySelector<HTMLElement>('.stage')!);
const panel = new Panel(app.querySelector<HTMLElement>('.panel')!, game);
// owner view: Alper is signed in, so his bots' cards are shown big in front of the table
const hud = new OwnerHud(app.querySelector<HTMLElement>('.view-table')!, 'alper');
game.subscribe((e) => {
  table.handle(e);
  panel.handle(e);
  hud.handle(e);
});
const picker = new Picker(app.querySelector<HTMLElement>('.view-characters')!, choice, (id, variant) => {
  try { localStorage.setItem(KEY, JSON.stringify({ id, variant })); } catch { /* storage unavailable: keep the choice for this visit */ }
  game.setCharacter('b0', id, variant);
});

function route() {
  const r = location.hash.replace(/^#\/?/, '') || 'table';
  const name = r === 'characters' ? 'characters' : 'table';
  document.querySelectorAll<HTMLElement>('.view').forEach((v) => v.classList.toggle('hidden', v.dataset.view !== name));
  document.querySelectorAll<HTMLElement>('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === name));
  table.setActive(name === 'table');
  picker.setActive(name === 'characters');
}
window.addEventListener('hashchange', route);
route();
game.start();
