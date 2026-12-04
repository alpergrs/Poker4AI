import { sound, VOICE_GROUPS } from '../audio/sound';

/** Speaker button in the top bar, with a menu: sound on/off, effects, volume and each voice group. */
export function mountSoundMenu(host: HTMLElement) {
  host.className = 'sound-menu';
  host.innerHTML = `
    <button class="sound-btn" type="button" aria-haspopup="true" aria-expanded="false"></button>
    <div class="sound-pop hidden" role="menu">
      <label class="sm-row sm-main"><input type="checkbox" data-k="on"> Sound</label>
      <label class="sm-row"><input type="checkbox" data-k="effects"> Table effects (shuffle, knocks, chips)</label>
      <label class="sm-row sm-vol">Volume <input type="range" min="0" max="1" step="0.05" data-k="volume"></label>
      <div class="sm-title">Voices</div>
      ${VOICE_GROUPS.map((g) => `<label class="sm-row"><input type="checkbox" data-g="${g.id}"> ${g.label}</label>`).join('')}
      <div class="sm-hint"></div>
    </div>`;
  const btn = host.querySelector<HTMLButtonElement>('.sound-btn')!;
  const pop = host.querySelector<HTMLElement>('.sound-pop')!;
  const hint = host.querySelector<HTMLElement>('.sm-hint')!;

  const render = () => {
    const s = sound.settings;
    btn.textContent = s.on ? '🔊' : '🔇';
    btn.title = s.on ? (sound.unlocked ? 'Sound on' : 'Sound on: click anywhere to start it') : 'Sound off';
    btn.classList.toggle('off', !s.on);
    host.querySelector<HTMLInputElement>('[data-k=on]')!.checked = s.on;
    host.querySelector<HTMLInputElement>('[data-k=effects]')!.checked = s.effects;
    host.querySelector<HTMLInputElement>('[data-k=volume]')!.value = String(s.volume);
    for (const g of VOICE_GROUPS) host.querySelector<HTMLInputElement>(`[data-g=${g.id}]`)!.checked = s.groups[g.id];
    pop.querySelectorAll<HTMLInputElement>('input:not([data-k=on])').forEach((i) => { i.disabled = !s.on; });
    hint.textContent = 'speechSynthesis' in window ? '' : 'This browser has no speech voices: effects only.';
  };

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = pop.classList.toggle('hidden') === false;
    btn.setAttribute('aria-expanded', String(open));
  });
  pop.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => { pop.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); });
  pop.addEventListener('input', (e) => {
    const i = e.target as HTMLInputElement;
    const s = sound.settings;
    if (i.dataset.k === 'on') s.on = i.checked;
    else if (i.dataset.k === 'effects') s.effects = i.checked;
    else if (i.dataset.k === 'volume') s.volume = Number(i.value);
    else if (i.dataset.g) s.groups[i.dataset.g as keyof typeof s.groups] = i.checked;
    sound.save();
  });
  sound.onChange = render;
  render();
}
