import * as THREE from 'three';
import { Character } from '../characters/character';
import { CHARACTERS, charTags, type CharDef } from '../characters/defs';

export interface PickerBot { botId: string; name: string; characterId: string; variant: number; modelUrl?: string | null }

interface View {
  el: HTMLElement;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  character: Character;
  spin: number;
  t: number;
  def: CharDef;
}

function makeScene() {
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xdde6ff, 0x3a2a20, 1.1));
  const key = new THREE.DirectionalLight(0xffeedd, 2.2);
  key.position.set(2, 3, 3);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x88aaff, 1.2);
  rim.position.set(-2, 2, -3);
  scene.add(rim);
  const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.6, 0.05, 40), new THREE.MeshStandardMaterial({ color: 0x1b2230, roughness: 0.6 }));
  disc.position.y = -0.025;
  scene.add(disc);
  return scene;
}

/** Character gallery: one WebGL canvas renders every preview via scissor rects. */
export class Picker {
  /** made when the page is opened for the first time: 20 characters are a lot of work for a phone */
  private renderer?: THREE.WebGLRenderer;
  private views: View[] = [];
  private detail!: View;
  private scroller: HTMLElement;
  private active = false;
  private last = performance.now();
  private selected: { id: string; variant: number };
  private dragging = false;
  private dragX = 0;

  constructor(private root: HTMLElement, initial: { id: string; variant: number }, private onSave: (id: string, variant: number, botId: string) => Promise<string>) {
    this.selected = { ...initial };
    root.innerHTML = `
      <div class="picker">
        <div class="picker-grid-wrap">
          <h2>Choose a character</h2>
          <p class="muted">You and your bots sit at the table as one of these. Pick one and a colour, then save it.</p>
          <div class="picker-grid"></div>
        </div>
        <aside class="picker-detail">
          <div class="pd-view"></div>
          <div class="pd-name"></div>
          <div class="pd-tags"></div>
          <p class="pd-bio"></p>
          <div class="pd-label">Colour</div>
          <div class="pd-swatches"></div>
          <div class="pd-label">For</div>
          <select class="pd-bot" aria-label="Who plays with it"></select>
          <button class="primary pd-save">Use this character</button>
          <div class="pd-toast"></div>
        </aside>
      </div>
      <canvas class="picker-canvas"></canvas>`;
    this.scroller = root.querySelector('.picker-grid-wrap')!;
    const grid = root.querySelector<HTMLElement>('.picker-grid')!;
    for (const def of CHARACTERS) {
      const item = document.createElement('button');
      item.className = 'pick-item';
      item.dataset.id = def.id;
      item.innerHTML = `<div class="pi-view"></div><div class="pi-name">${def.name}</div><div class="pi-tags">${charTags(def).map((t) => `<span class="tag ${t.toLowerCase()}">${t}</span>`).join('')}</div>`;
      item.addEventListener('click', () => this.select(def.id, def.id === this.selected.id ? this.selected.variant : 0));
      grid.appendChild(item);
    }
    const dv = root.querySelector<HTMLElement>('.pd-view')!;
    dv.addEventListener('pointerdown', (e) => { this.dragging = true; this.dragX = e.clientX; dv.setPointerCapture(e.pointerId); });
    dv.addEventListener('pointermove', (e) => {
      if (!this.dragging || !this.renderer) return;
      this.detail.spin += (e.clientX - this.dragX) * 0.012;
      this.dragX = e.clientX;
    });
    dv.addEventListener('pointerup', () => { this.dragging = false; });

    const botSel = root.querySelector<HTMLSelectElement>('.pd-bot')!;
    botSel.addEventListener('change', () => {
      const b = this.bots.find((x) => x.botId === botSel.value);
      if (b) this.select(b.characterId, b.variant);
    });
    root.querySelector('.pd-save')!.addEventListener('click', async () => {
      const t = root.querySelector<HTMLElement>('.pd-toast')!;
      try {
        t.textContent = await this.onSave(this.selected.id, this.selected.variant, botSel.value);
      } catch (e) {
        t.textContent = (e as Error).message;
      }
      t.classList.add('show');
      setTimeout(() => t.classList.remove('show'), 4000);
    });

    this.select(this.selected.id, this.selected.variant);
  }

  private build() {
    const canvas = this.root.querySelector<HTMLCanvasElement>('.picker-canvas')!;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    for (const def of CHARACTERS) this.views.push(this.makeView(this.root.querySelector(`.pick-item[data-id="${def.id}"] .pi-view`)!, def, 0, 4.3));
    this.detail = this.makeView(this.root.querySelector<HTMLElement>('.pd-view')!, CHARACTERS[0], 0, 4.4);
    this.select(this.selected.id, this.selected.variant);
    this.renderer.setAnimationLoop(() => this.frame());
  }

  private makeView(el: HTMLElement, def: CharDef, variant: number, dist: number): View {
    const scene = makeScene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20);
    camera.position.set(0, 1.35, dist);
    camera.lookAt(0, 0.98, 0);
    const character = new Character(def.id, variant, false);
    scene.add(character.object);
    return { el, scene, camera, character, spin: 0, t: Math.random() * 10, def };
  }

  private setViewCharacter(v: View, def: CharDef, variant: number) {
    v.scene.remove(v.character.object);
    v.character.dispose();
    v.character = new Character(def.id, variant, false);
    v.def = def;
    v.scene.add(v.character.object);
  }

  private select(id: string, variant: number) {
    const def = CHARACTERS.find((c) => c.id === id) ?? CHARACTERS[0];
    id = def.id;
    this.selected = { id, variant };
    if (this.renderer) {
      this.setViewCharacter(this.detail, def, variant);
      this.detail.t = 0;
      this.detail.spin = 0;
      this.detail.character.react('win', 1.5);
      const gv = this.views.find((v) => v.def.id === id)!;
      this.setViewCharacter(gv, def, variant);
    }
    this.root.querySelectorAll<HTMLElement>('.pick-item').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
    this.root.querySelector('.pd-name')!.textContent = def.name;
    this.root.querySelector('.pd-tags')!.innerHTML = charTags(def).map((t) => `<span class="tag ${t.toLowerCase()}">${t}</span>`).join('');
    this.root.querySelector('.pd-bio')!.textContent = def.bio;
    const sw = this.root.querySelector<HTMLElement>('.pd-swatches')!;
    sw.innerHTML = '';
    def.variants.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'swatch' + (i === variant ? ' active' : '');
      b.style.background = '#' + c.toString(16).padStart(6, '0');
      b.title = `Colour ${i + 1}`;
      b.addEventListener('click', () => this.select(id, i));
      sw.appendChild(b);
    });
  }

  private bots: PickerBot[] = [];

  /** the signed-in owner's bots; the character is saved to the chosen one */
  setBots(bots: PickerBot[], selected?: string) {
    this.bots = bots;
    const sel = this.root.querySelector<HTMLSelectElement>('.pd-bot')!;
    const save = this.root.querySelector<HTMLButtonElement>('.pd-save')!;
    sel.innerHTML = bots.length
      ? bots.map((b) => `<option value="${b.botId}">${b.name.replace(/[<>&"]/g, '')}${b.modelUrl ? ' (custom model)' : ''}</option>`).join('')
      : '<option value="">Sign in first</option>';
    sel.disabled = !bots.length;
    save.disabled = !bots.length;
    const b = bots.find((x) => x.botId === selected) ?? bots[0];
    if (b) {
      sel.value = b.botId;
      this.select(b.characterId, b.variant);
    }
  }

  setActive(a: boolean) {
    this.active = a;
    if (a && !this.renderer) this.build();
  }

  private frame() {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    if (!this.active || !this.renderer) return;
    const canvas = this.renderer.domElement;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    if (canvas.width !== Math.floor(W * this.renderer.getPixelRatio()) || canvas.height !== Math.floor(H * this.renderer.getPixelRatio())) {
      this.renderer.setSize(W, H, false);
    }
    this.renderer.setScissorTest(false);
    this.renderer.clear();
    this.renderer.setScissorTest(true);
    const clip = this.scroller.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    for (const v of [...this.views, this.detail]) {
      const r = v.el.getBoundingClientRect();
      const isDetail = v === this.detail;
      const top = Math.max(r.top, isDetail ? canvasRect.top : clip.top);
      const bottom = Math.min(r.bottom, isDetail ? canvasRect.bottom : clip.bottom);
      if (bottom <= top || r.right < canvasRect.left || r.left > canvasRect.right) continue;
      // sway around the front view so faces stay visible; drag adds an offset in the detail view
      v.t += dt;
      v.character.object.rotation.y = Math.sin(v.t * 0.7) * 0.75 + v.spin;
      v.character.update(dt);
      const x = r.left - canvasRect.left;
      const y = canvasRect.bottom - r.bottom;
      this.renderer.setViewport(x, y, r.width, r.height);
      this.renderer.setScissor(x, canvasRect.bottom - bottom, r.width, bottom - top);
      v.camera.aspect = r.width / r.height;
      v.camera.updateProjectionMatrix();
      this.renderer.render(v.scene, v.camera);
    }
  }
}
