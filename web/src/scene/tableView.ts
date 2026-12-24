import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { SeatInfo, WatchEvent, ActionKind, HandSnapshot, RailPerson } from '../../../shared/protocol';
import { Character, CHAIR_SEAT_Y } from '../characters/character';
import { ModelCharacter } from '../characters/modelCharacter';
import { Tweens, easeInOutCubic } from '../util/tween';
import { cardBackMaterial, cardEdgeMaterial, cardFaceMaterial, dealerButtonMaterials, feltTexture, isRed, rankLabel, suitGlyph } from './textures';
import { makeChipPile } from './chips';
import { sound, type Call } from '../audio/sound';

const RX = 2.4;
const RZ = 1.35;
const TABLE_Y = 0.78;
/** how long the last showdown stays up at most (it goes sooner when you make your next move) */
const SHOWDOWN_MS = 25_000;
/** a turn's countdown shows only in its last half minute (somebody alone with the bots has far longer) */
const RUSH_MS = 30_000;
const CARD_Y = TABLE_Y + 0.004;
const SEAT_ANGLES = [120, 180, 240, 300, 0, 60].map((d) => (d * Math.PI) / 180);
/** the rail: where people who watch a people table stand, at the back of the room (centre first) */
const RAIL_SPOTS = [270, 254, 286, 238, 302, 222, 318, 206, 334, 262, 278, 246].map((d, i) => {
  const a = (d * Math.PI) / 180;
  const k = i < 9 ? 1 : 1.15;
  return { angle: a, pos: new THREE.Vector3(Math.cos(a) * 6.8 * k, 0, Math.sin(a) * 5.6 * k) };
});
/** people walk around the table on this ellipse, outside the chairs */
const WALK_RX = RX + 1.25;
const WALK_RZ = RZ + 1.25;
const WALK_SPEED = 1.3;

interface RailFigure {
  person: RailPerson;
  character: Character;
  label: HTMLDivElement;
  spot: number;
  path: THREE.Vector3[];
  /** called when the walk ends (sitting down: the figure goes, the seated character shows) */
  arrive?: () => void;
}
const CENTER = new THREE.Vector3(0, TABLE_Y, 0.1);
const POT_POS = new THREE.Vector3(0, TABLE_Y, 0.42);
const DEALER_POS = new THREE.Vector3(0, TABLE_Y + 0.5, -0.6);
const CARD_W = 0.3;
const CARD_D = 0.42;
const cardGeo = new THREE.BoxGeometry(CARD_W, 0.005, CARD_D);

const ACTION_TEXT: Record<ActionKind, string> = {
  post_sb: 'SMALL BLIND', post_bb: 'BIG BLIND', fold: 'FOLD', check: 'CHECK', call: 'CALL', bet: 'BET', raise: 'RAISE', allin: 'ALL-IN',
};

export const fmt = (n: number) => n.toLocaleString('en-US');
export function cardHtml(c: string) {
  return `<span class="card-txt ${isRed(c[1]) ? 'red' : ''}">${rankLabel(c[0])}${suitGlyph(c[1])}</span>`;
}

interface SeatView {
  seat: number;
  angle: number;
  charPos: THREE.Vector3;
  cardPos: THREE.Vector3;
  betPos: THREE.Vector3;
  btnPos: THREE.Vector3;
  chair: THREE.Group;
  info?: SeatInfo;
  character?: Character | ModelCharacter;
  label: HTMLDivElement;
  /** seats nearest the camera show their plate below the character so it does not cover the felt */
  el: { bot: HTMLElement; botDot: HTMLElement; owner: HTMLElement; ownerDot: HTMLElement; stack: HTMLElement; badges: HTMLElement; action: HTMLElement; timer: HTMLElement; cards: HTMLElement };
  betLabel: HTMLDivElement;
  cards: THREE.Mesh[];
  betPile?: THREE.Group;
  bet: number;
  inHand: boolean;
  folded: boolean;
  /** the cards were turned up already (all-in before the river) */
  revealed: boolean;
  turnStart: number;
  turnDeadline: number;
  actionUntil: number;
  /** height of the plate in px, full and compact, measured from time to time */
  plateH: number;
  compactH: number;
  hideableH: number;
  halfW: number;
  /** how far the plate is moved aside right now, so it does not lie under the Play card (px) */
  dx: number;
  dy: number;
}

function ellipsePoint(angle: number, rx: number, rz: number, y: number) {
  return new THREE.Vector3(Math.cos(angle) * rx, y, Math.sin(angle) * rz);
}

export class TableView {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private tweens = new Tweens();
  private seats: SeatView[] = [];
  private labels: HTMLDivElement;
  private potLabel: HTMLDivElement;
  private readonly tmpPot = new THREE.Vector3();
  /** the last move at the table, big on the right: "BluffGPT / RAISE 120" */
  private lastAction: HTMLDivElement;
  /** everybody's shown cards from the last showdown, under the last move; kept until your next move or SHOWDOWN_MS */
  private showdown: HTMLDivElement;
  private showdownHand = 0;
  private showdownAt = 0;
  private board: THREE.Mesh[] = [];
  /** the board's cards as text, for the showdown panel */
  private boardCards: string[] = [];
  private potPile?: THREE.Group;
  /** chips in the pile in the middle */
  private potAmount = 0;
  /** all chips in this hand, the bets in front of the players too: what the Play screen calls the pot */
  private potTotal = 0;
  /** counts the times the table was cleared: an animation that waited longer than that must not go on */
  private epoch = 0;
  private button: THREE.Mesh;
  private loose: THREE.Object3D[] = [];
  private active = true;
  private last = performance.now();
  private tmp = new THREE.Vector3();
  private frameNo = 0;
  private rail = new Map<string, RailFigure>();
  /** people who just stood up: where their chair was, so they walk from it */
  private leftChair = new Map<string, { seat: number; at: number }>();
  /** seated characters kept hidden while the same person walks over from the rail to sit down */
  private walkingIn = new WeakSet<THREE.Object3D>();
  handId = 0;
  /** sharpness of the picture; lowered step by step on a device that cannot keep up (see watchSpeed) */
  private pixelRatio = Math.min(window.devicePixelRatio || 1, 2);

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.labels = document.createElement('div');
    this.labels.className = 'labels';
    container.appendChild(this.labels);
    this.potLabel = document.createElement('div');
    this.potLabel.className = 'pot-label hidden';
    this.labels.appendChild(this.potLabel);
    const side = document.createElement('div');
    side.className = 'side-info';
    container.appendChild(side);
    this.lastAction = document.createElement('div');
    this.lastAction.className = 'last-action hidden';
    this.lastAction.innerHTML = '<div class="la-bot"></div><div class="la-text"></div>';
    side.appendChild(this.lastAction);
    this.showdown = document.createElement('div');
    this.showdown.className = 'showdown hidden';
    this.showdown.title = 'Tap to close';
    side.appendChild(this.showdown);
    // it can cover much of a phone's view while it waits for your next move: a tap closes it
    this.showdown.addEventListener('click', () => this.hideShowdown());

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
    this.camera.position.set(0, 4.9, 6.6);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.copy(this.home);
    this.controls.enableDamping = true;
    // the middle (or right) button and two fingers move the picture, by at most a quarter of the
    // view (see clampPan); a double-click puts it back in the middle
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    this.controls.screenSpacePanning = true;
    this.renderer.domElement.addEventListener('dblclick', () => { if (this.povActive()) this.resetHead(); else this.panHome = true; });
    this.povPointer(this.renderer.domElement);
    // read-only, for tuning the camera from the browser console: where it is and what it looks at
    (window as unknown as { p4aiCamera: () => unknown }).p4aiCamera = () => {
      const r = (v: THREE.Vector3) => [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)];
      const me = this.mySeat();
      return { pos: r(this.camera.position), target: r(this.controls.target), fov: this.camera.fov, seat: me?.seat, seatPos: me && r(me.charPos), pov: this.povMix };
    };
    // the camera carries your own cards in the view from your seat, so it is part of the scene
    this.scene.add(this.camera);
    this.controls.addEventListener('start', () => { this.panHome = false; this.glide = undefined; });
    this.controls.minDistance = 3;
    this.controls.maxDistance = 13;
    this.controls.minPolarAngle = 0.2;
    this.controls.maxPolarAngle = 1.32;

    this.buildRoom();
    this.buildTable();
    this.button = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.085, 0.025, 28), dealerButtonMaterials());
    this.button.castShadow = true;
    this.button.position.set(0, TABLE_Y + 0.0125, -0.5);
    this.button.visible = false;
    this.scene.add(this.button);

    SEAT_ANGLES.forEach((angle, seat) => this.seats.push(this.makeSeat(seat, angle)));

    // the POV button: shown only while the viewer has a seat at this table
    const povBar = document.createElement('div');
    povBar.className = 'pov-bar hidden';
    container.appendChild(povBar);
    const pov = document.createElement('button');
    pov.className = 'pov-btn';
    povBar.appendChild(pov);
    pov.addEventListener('click', () => this.togglePov());
    // in the view from your seat: follow the action, only when asked (or stop following)
    this.followBtn.className = 'follow-btn hidden';
    this.followBtn.innerHTML = '<span class="pov-ico">⟳</span> Follow';
    this.followBtn.title = 'Turn to whoever is to act (any drag stops it)';
    povBar.appendChild(this.followBtn);
    this.followBtn.addEventListener('click', () => {
      this.headHome = false;
      this.following = !this.following;
    });
    this.onPovChange = (available, on) => {
      povBar.classList.toggle('hidden', !available);
      this.followBtn.classList.toggle('hidden', !on);
      pov.classList.toggle('on', on);
      pov.innerHTML = on ? '<span class="pov-ico">◎</span> Table view' : '<span class="pov-ico">◉</span> My view';
      pov.title = on ? 'Back to the view from above (V)' : 'See the table from your seat, wide angle (V)';
    };
    window.addEventListener('keydown', (e) => {
      if (!this.active || e.key.toLowerCase() !== 'v' || e.ctrlKey || e.metaKey || e.altKey) return;
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (this.mySeat()) this.togglePov();
    });

    const hidden = () => this.tweens.setInstant(document.hidden);
    document.addEventListener('visibilitychange', hidden);
    hidden();

    new ResizeObserver(() => { this.resize(); this.measureObstacles(); }).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  setActive(a: boolean) {
    this.active = a;
    if (a) this.resize();
  }

  // ------------------------------------------------------------ scene setup
  private buildRoom() {
    const s = this.scene;
    s.background = new THREE.Color(0x0b0d12);
    s.fog = new THREE.Fog(0x0b0d12, 10, 24);
    // a soft room light from every side, so shapes read rounded rather than lit by hard spots only
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    s.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    s.environmentIntensity = 0.4;
    pmrem.dispose();
    s.add(new THREE.HemisphereLight(0xc8d8ff, 0x3a2a1a, 0.85));
    const fill = new THREE.DirectionalLight(0xb0c0ff, 0.9);
    fill.position.set(-4, 5, 6);
    s.add(fill);
    // (phones and tablets: half the detail in the shadows, which nobody sees at that size)
    const small = matchMedia('(pointer: coarse)').matches;
    // two softer lamps instead of one hot spot, so the middle of the felt is not washed out
    for (const x of [-1.25, 1.25]) {
      const spot = new THREE.SpotLight(0xffe2b0, 24, 12, 0.85, 1, 1.6);
      spot.position.set(x, 3.9, 0.15);
      spot.target.position.set(x * 0.7, 0, 0.1);
      spot.castShadow = true;
      spot.shadow.mapSize.setScalar(small ? 1024 : 2048);
      spot.shadow.bias = -0.0004;
      spot.shadow.normalBias = 0.02;
      s.add(spot, spot.target);
    }
    const floor = new THREE.Mesh(new THREE.CircleGeometry(16, 64), new THREE.MeshStandardMaterial({ color: 0x241811, roughness: 0.9 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    s.add(floor);
    const rug = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshStandardMaterial({ color: 0x2a0d13, roughness: 1 }));
    rug.rotation.x = -Math.PI / 2;
    rug.scale.set(RX + 1.9, RZ + 1.9, 1);
    rug.position.y = 0.003;
    rug.receiveShadow = true;
    s.add(rug);

    // two pendant lamps
    const shadeMat = new THREE.MeshStandardMaterial({ color: 0x1d4733, roughness: 0.5, metalness: 0.3, side: THREE.DoubleSide });
    const bulbMat = new THREE.MeshStandardMaterial({ color: 0xfff1d0, emissive: 0xffe2b0, emissiveIntensity: 2.2 });
    const cordMat = new THREE.MeshStandardMaterial({ color: 0x111111 });
    for (const x of [-1.25, 1.25]) {
      const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.55, 0.28, 32, 1, true), shadeMat);
      shade.position.set(x, 4.0, 0.15);
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.08, 16, 12), bulbMat);
      bulb.position.set(x, 3.9, 0.15);
      const cord = new THREE.Mesh(new THREE.CylinderGeometry(0.01, 0.01, 3, 6), cordMat);
      cord.position.set(x, 5.6, 0.15);
      s.add(shade, bulb, cord);
    }
  }

  private buildTable() {
    const s = this.scene;
    const ellipse = (rx: number, rz: number) => {
      const sh = new THREE.Shape();
      sh.absellipse(0, 0, rx, rz, 0, Math.PI * 2, false, 0);
      return sh;
    };
    const feltGeo = new THREE.ShapeGeometry(ellipse(RX, RZ), 96);
    const uv = feltGeo.attributes.uv;
    const pos = feltGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, (pos.getX(i) / RX + 1) / 2, (pos.getY(i) / RZ + 1) / 2);
    const felt = new THREE.Mesh(feltGeo, new THREE.MeshStandardMaterial({ map: feltTexture(), roughness: 0.95 }));
    felt.rotation.x = -Math.PI / 2;
    felt.position.y = TABLE_Y;
    felt.receiveShadow = true;
    s.add(felt);

    const railShape = ellipse(RX + 0.3, RZ + 0.3);
    railShape.holes.push(ellipse(RX, RZ) as unknown as THREE.Path);
    const rail = new THREE.Mesh(
      new THREE.ExtrudeGeometry(railShape, { depth: 0.08, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 4, curveSegments: 96 }),
      new THREE.MeshStandardMaterial({ color: 0x1c1310, roughness: 0.55 }),
    );
    rail.rotation.x = -Math.PI / 2;
    rail.position.y = TABLE_Y - 0.02;
    rail.castShadow = true;
    rail.receiveShadow = true;
    s.add(rail);

    const wood = new THREE.MeshStandardMaterial({ color: 0x4a2a17, roughness: 0.6 });
    const apron = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.96, 0.14, 96, 1, true), wood);
    apron.scale.set(RX + 0.3, 1, RZ + 0.3);
    apron.position.y = TABLE_Y - 0.08;
    s.add(apron);
    const under = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.02, 64), wood);
    under.scale.set(RX + 0.25, 1, RZ + 0.25);
    under.position.y = TABLE_Y - 0.15;
    s.add(under);
    const ped = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.45, TABLE_Y - 0.2, 24), wood);
    ped.position.y = (TABLE_Y - 0.2) / 2 + 0.05;
    ped.castShadow = true;
    s.add(ped);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.06, 48), wood);
    base.scale.set(1.3, 1, 0.8);
    base.position.y = 0.03;
    s.add(base);
  }

  private makeChair(): THREE.Group {
    const g = new THREE.Group();
    const leather = new THREE.MeshStandardMaterial({ color: 0x5a1a22, roughness: 0.6 });
    const metal = new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.4, metalness: 0.7 });
    const seat = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.24, 0.08, 20), leather);
    seat.position.y = CHAIR_SEAT_Y - 0.04;
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.55, 0.08), leather);
    back.position.set(0, CHAIR_SEAT_Y + 0.32, -0.27);
    back.rotation.x = -0.12;
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, CHAIR_SEAT_Y - 0.08, 8), metal);
    post.position.y = (CHAIR_SEAT_Y - 0.08) / 2 + 0.04;
    const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.03, 16), metal);
    foot.position.y = 0.02;
    for (const m of [seat, back, post, foot]) { m.castShadow = true; m.receiveShadow = true; g.add(m); }
    return g;
  }

  private makeSeat(seat: number, angle: number): SeatView {
    const charPos = ellipsePoint(angle, RX + 0.62, RZ + 0.62, 0);
    const cardPos = ellipsePoint(angle, RX - 0.58, RZ - 0.4, CARD_Y);
    const betPos = cardPos.clone().lerp(CENTER, 0.4);
    betPos.y = TABLE_Y;
    const btnPos = cardPos.clone().lerp(CENTER, 0.18).add(new THREE.Vector3(cardPos.x > 0.1 ? -0.36 : 0.36, 0, 0));
    btnPos.y = TABLE_Y + 0.0125;
    const chair = this.makeChair();
    chair.position.copy(charPos);
    chair.rotation.y = Math.atan2(-charPos.x, -charPos.z);
    this.scene.add(chair);

    const label = document.createElement('div');
    label.className = 'seat-label empty';
    label.innerHTML = `
      <div class="sl-action"></div>
      <div class="sl-bot"><span class="dot bot-dot"></span><span class="sl-botname">Empty seat</span></div>
      <div class="sl-owner"><span class="dot owner-dot"></span><span class="sl-ownername"></span></div>
      <div class="sl-stack"></div>
      <div class="sl-cards"></div>
      <div class="sl-badges"></div>
      <div class="sl-timer"><div></div></div>
      <div class="sl-pill"><span class="sl-pname">Empty seat</span><span class="sl-pstack"></span><span class="sl-pact"></span><button class="sl-kick" title="Send this bot away after this hand" aria-label="Remove this bot">✕</button><button class="sl-add" title="Seat a house bot here">+ Bot</button></div>`;
    // the Play screen shows the one-line pill instead of the three-line plate (see style.css)
    label.prepend(label.querySelector('.sl-pill')!);
    // the host of a people table removes and adds house bots here (see setHost)
    label.querySelector('.sl-kick')!.addEventListener('click', () => this.hostAct?.('remove', seat));
    label.querySelector('.sl-add')!.addEventListener('click', () => this.hostAct?.('add', seat));
    this.labels.appendChild(label);
    const q = (c: string) => label.querySelector(c) as HTMLElement;
    const betLabel = document.createElement('div');
    betLabel.className = 'bet-label hidden';
    this.labels.appendChild(betLabel);
    return {
      seat, angle, charPos, cardPos, betPos, btnPos, chair, label, betLabel,
      el: { bot: q('.sl-botname'), botDot: q('.bot-dot'), owner: q('.sl-ownername'), ownerDot: q('.owner-dot'), stack: q('.sl-stack'), badges: q('.sl-badges'), action: q('.sl-action'), timer: q('.sl-timer > div'), cards: q('.sl-cards') },
      cards: [], bet: 0, inHand: false, folded: false, revealed: false, turnStart: 0, turnDeadline: 0, actionUntil: 0, plateH: 93, compactH: 54, hideableH: 39, halfW: 60, dx: 0, dy: 0,
    };
  }

  // ------------------------------------------------------------ seats
  private setSeat(info: SeatInfo) {
    const sv = this.seats[info.seat];
    if (!sv) return;
    const prev = sv.info;
    sv.info = { ...info };
    if (!sv.character || prev?.characterId !== info.characterId || prev?.variant !== info.variant || prev?.modelUrl !== info.modelUrl) {
      this.removeCharacter(sv);
      const c = info.modelUrl ? new ModelCharacter(info.modelUrl, info.characterId, info.variant) : new Character(info.characterId, info.variant, true);
      c.object.position.copy(sv.charPos);
      c.object.rotation.y = Math.atan2(-sv.charPos.x, -sv.charPos.z);
      c.object.traverse((o) => { o.castShadow = true; });
      this.scene.add(c.object);
      sv.character = c;
      if (prev) c.react('win', 1.2);
    }
    sv.label.classList.remove('empty');
    this.refreshSeat(sv);
  }

  private removeCharacter(sv: SeatView) {
    if (!sv.character) return;
    this.scene.remove(sv.character.object);
    sv.character.dispose();
    sv.character = undefined;
  }

  // ------------------------------------------------------------ the rail
  private setRail(people: RailPerson[]) {
    const now = new Map(people.map((p) => [p.userId, p]));
    for (const [id, f] of this.rail) {
      if (now.has(id)) {
        const p = now.get(id)!;
        // a new look, or stood up again while walking over to sit down: drawn again below
        if (p.characterId !== f.person.characterId || p.variant !== f.person.variant || f.arrive) this.removeRail(id);
        continue;
      }
      // already on the way to a chair (a later rail update): keep walking
      if (f.arrive) continue;
      // sat down at this table: walk to the chair, then the seated character takes over
      const sv = this.seats.find((s) => s.info?.human && s.info.ownerId === id);
      if (sv?.character) {
        const seated = sv.character;
        // the seated one stays hidden until the walker gets there (see updatePov, which sets visibility)
        this.walkingIn.add(seated.object);
        seated.object.visible = false;
        // from where it is now (it may still be on its way out to the rail), not from its rail spot
        const at = f.character.object.position;
        f.path = this.walkPath(at, Math.atan2(at.z / WALK_RZ, at.x / WALK_RX), sv.charPos, sv.angle);
        f.arrive = () => { this.walkingIn.delete(seated.object); seated.object.visible = true; this.removeRail(id); };
        f.spot = -1;
      } else this.removeRail(id);
    }
    for (const p of people) {
      if (this.rail.has(p.userId)) continue;
      const used = new Set([...this.rail.values()].map((f) => f.spot));
      const spot = RAIL_SPOTS.findIndex((_, i) => !used.has(i));
      if (spot < 0) continue;
      const c = new Character(p.characterId, p.variant, false);
      c.object.traverse((o) => { o.castShadow = true; });
      const label = document.createElement('div');
      label.className = 'rail-label';
      label.textContent = p.name;
      this.labels.appendChild(label);
      const f: RailFigure = { person: p, character: c, label, spot, path: [] };
      const left = this.leftChair.get(p.userId);
      this.leftChair.delete(p.userId);
      const dest = RAIL_SPOTS[spot];
      if (left && performance.now() - left.at < 6000) {
        // just stood up: get out of the chair and walk to the back of the room
        const sv = this.seats[left.seat];
        c.object.position.copy(sv.charPos);
        f.path = this.walkPath(sv.charPos, sv.angle, dest.pos, dest.angle);
      } else {
        c.object.position.copy(dest.pos);
      }
      c.object.rotation.y = Math.atan2(-c.object.position.x, -c.object.position.z);
      this.scene.add(c.object);
      this.rail.set(p.userId, f);
    }
  }

  private removeRail(id: string) {
    const f = this.rail.get(id);
    if (!f) return;
    // walking to a chair and taken away before getting there: show the seated one at once
    if (f.arrive) { const a = f.arrive; f.arrive = undefined; a(); return; }
    this.scene.remove(f.character.object);
    f.character.dispose();
    f.label.remove();
    this.rail.delete(id);
  }

  /** from a chair (or rail spot) out to the walking ellipse, around it, and in to the target */
  private walkPath(from: THREE.Vector3, fromAngle: number, to: THREE.Vector3, toAngle: number) {
    let d = toAngle - fromAngle;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    const pts = [from.clone()];
    const n = Math.max(1, Math.ceil(Math.abs(d) / 0.2));
    for (let i = 0; i <= n; i++) pts.push(ellipsePoint(fromAngle + (d * i) / n, WALK_RX, WALK_RZ, 0));
    pts.push(to.clone());
    return pts;
  }

  private walkRail(dt: number) {
    for (const f of [...this.rail.values()]) {
      const o = f.character.object;
      f.character.walking = f.path.length > 0;
      let step = WALK_SPEED * dt;
      while (f.path.length && step > 0) {
        const target = f.path[0];
        const dx = target.x - o.position.x;
        const dz = target.z - o.position.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= step) {
          o.position.set(target.x, 0, target.z);
          f.path.shift();
          step -= dist;
          continue;
        }
        o.position.x += (dx / dist) * step;
        o.position.z += (dz / dist) * step;
        // turn smoothly toward where it walks
        const want = Math.atan2(dx, dz);
        let turn = want - o.rotation.y;
        while (turn > Math.PI) turn -= Math.PI * 2;
        while (turn < -Math.PI) turn += Math.PI * 2;
        o.rotation.y += turn * Math.min(1, dt * 10);
        step = 0;
      }
      if (!f.path.length) {
        if (f.arrive) { const a = f.arrive; f.arrive = undefined; a(); continue; }
        // stand facing the table
        const want = Math.atan2(-o.position.x, -o.position.z);
        let turn = want - o.rotation.y;
        while (turn > Math.PI) turn -= Math.PI * 2;
        while (turn < -Math.PI) turn += Math.PI * 2;
        o.rotation.y += turn * Math.min(1, dt * 4);
      }
      f.character.update(dt);
    }
  }

  private clearSeat(seat: number) {
    const sv = this.seats[seat];
    this.removeCharacter(sv);
    sv.info = undefined;
    // nothing of the last hand stays in front of an empty chair
    for (const c of sv.cards) this.scene.remove(c);
    sv.cards = [];
    this.setBetPile(sv, 0);
    sv.inHand = false;
    sv.turnDeadline = 0;
    sv.actionUntil = 0;
    sv.el.cards.innerHTML = '';
    sv.el.badges.innerHTML = '';
    sv.el.action.classList.remove('show');
    sv.label.classList.remove('folded', 'winner', 'turn', 'unranked', 'out', 'rush', 'acting', 'disconnected', 'human', 'leaving');
    sv.label.classList.add('empty');
    sv.el.bot.textContent = 'Empty seat';
    sv.el.owner.textContent = '';
    sv.label.classList.remove('mine');
    sv.label.querySelector('.sl-pname')!.textContent = 'Empty seat';
    sv.label.querySelector('.sl-pstack')!.textContent = '';
  }

  private refreshSeat(sv: SeatView) {
    const i = sv.info;
    if (!i) return;
    sv.el.bot.textContent = i.botName;
    sv.el.owner.textContent = i.human ? (i.botConnected ? 'playing in person' : 'away') : i.ownerName + (i.ownerOnline ? '' : ' · offline');
    sv.label.classList.toggle('human', !!i.human);
    sv.el.botDot.classList.toggle('on', i.botConnected);
    sv.el.ownerDot.classList.toggle('on', i.ownerOnline);
    sv.el.botDot.title = i.botConnected ? 'Bot connected' : 'Bot disconnected';
    sv.el.ownerDot.title = i.ownerOnline ? 'Owner online' : 'Owner offline';
    sv.el.stack.textContent = fmt(i.stack);
    const pill = sv.label.querySelector('.sl-pill')!;
    pill.querySelector('.sl-pname')!.textContent = i.botName.replace(/^House /, '');
    pill.querySelector('.sl-pstack')!.textContent = fmt(i.stack);
    // your own plate: your chips are on the Play card already
    sv.label.classList.toggle('mine', !!i.human && sv === this.mySeat());
    sv.label.classList.toggle('disconnected', !i.botConnected);
    sv.label.classList.toggle('leaving', !!i.leaving);
    if (sv.character) {
      sv.character.setBase(!i.botConnected ? 'sleep' : sv.folded ? 'fold' : sv.turnDeadline > Date.now() ? 'thinking' : 'idle');
    }
  }

  private flash(sv: SeatView, text: string, cls: string, seconds = 1.8) {
    sv.el.action.textContent = text;
    sv.el.action.className = 'sl-action show ' + cls;
    const act = sv.label.querySelector('.sl-pact')!;
    act.textContent = text;
    act.className = 'sl-pact ' + cls;
    sv.label.classList.add('acting');
    sv.actionUntil = performance.now() + seconds * 1000;
  }

  private showLast(sv: SeatView, text: string, cls: string, who?: string) {
    const el = this.lastAction;
    (el.firstElementChild as HTMLElement).textContent = who ?? sv.info?.botName ?? `Seat ${sv.seat + 1}`;
    const t = el.lastElementChild as HTMLElement;
    t.textContent = text;
    t.className = 'la-text ' + cls;
    el.classList.remove('hidden', 'pop');
    void el.offsetWidth; // restart the pop animation
    el.classList.add('pop');
  }

  private showShowdown(ev: Extract<WatchEvent, { type: 'showdown' }>) {
    this.showdownHand = ev.handId;
    this.showdownAt = performance.now();
    const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    this.showdown.innerHTML = `<div class="sd-title">Showdown · hand #${ev.handId}</div>`
      + (this.boardCards.length ? `<div class="sd-board">${this.boardCards.map(cardHtml).join('')}</div>` : '') + ev.reveals.map((r) => {
      const name = this.seats[r.seat]?.info?.botName ?? `Seat ${r.seat + 1}`;
      return `<div class="sd-row" data-seat="${r.seat}">
        <div class="sd-top"><span class="sd-name">${esc(name)}</span><span class="sd-cards">${r.cards.map(cardHtml).join('')}</span></div>
        <div class="sd-hand">${esc(r.handName)}<span class="sd-won"></span></div></div>`;
    }).join('');
    this.showdown.classList.remove('hidden', 'pop');
    this.measureObstacles();
    void this.showdown.offsetWidth;
    this.showdown.classList.add('pop');
  }

  /** winners of the showdown get marked once the pots are paid */
  private markShowdownWinners(ev: Extract<WatchEvent, { type: 'hand_end' }>) {
    if (ev.handId !== this.showdownHand) return;
    const won = new Map<number, number>();
    for (const p of ev.pots) for (const w of p.winners) won.set(w.seat, (won.get(w.seat) ?? 0) + w.amount);
    for (const [seat, amount] of won) {
      const row = this.showdown.querySelector<HTMLElement>(`.sd-row[data-seat="${seat}"]`);
      if (!row) continue;
      row.classList.add('won');
      row.querySelector('.sd-won')!.textContent = ` +${fmt(amount)}`;
    }
  }

  private actionSound(sv: SeatView, ev: Extract<WatchEvent, { type: 'action' }>) {
    if (ev.timeout) sound.fx('timeout');
    // a check is a knock or a word, depending on the character
    if (ev.action === 'check') {
      if (sv.info) sound.check(sv.info.characterId);
      else sound.fx('check');
      return;
    }
    const fx = { post_sb: 'chips', post_bb: 'chips', call: 'chips', bet: 'chips', raise: 'chips', allin: 'allin', fold: 'fold' } as const;
    sound.fx(fx[ev.action], ev.timeout ? 0.35 : 0);
    // blinds are posted without a word; everything else is said out loud
    if (!ev.action.startsWith('post') && sv.info) sound.say(sv.info.characterId, ev.action as Call);
  }

  private hideShowdown() {
    this.showdown.classList.add('hidden');
    this.showdownHand = 0;
  }

  // ------------------------------------------------------------ chips & cards
  private setBetPile(sv: SeatView, amount: number, from?: THREE.Vector3) {
    if (sv.betPile) this.scene.remove(sv.betPile);
    sv.betPile = undefined;
    sv.bet = amount;
    if (amount <= 0) return;
    const pile = makeChipPile(amount);
    pile.position.copy(from ?? sv.betPos);
    this.scene.add(pile);
    sv.betPile = pile;
    if (from) {
      const start = from.clone();
      void this.tweens.add(0.45, (k) => {
        pile.position.lerpVectors(start, sv.betPos, k);
        pile.position.y += Math.sin(k * Math.PI) * 0.25;
      });
    }
  }

  private setPot(amount: number) {
    if (this.potPile) this.scene.remove(this.potPile);
    this.potPile = undefined;
    this.potAmount = amount;
    if (amount > 0) {
      this.potPile = makeChipPile(amount);
      this.potPile.position.copy(POT_POS);
      this.scene.add(this.potPile);
    }
  }

  private async sweepBets() {
    const moving = this.seats.filter((s) => s.betPile);
    if (!moving.length) return;
    await Promise.all(moving.map((sv) => {
      const pile = sv.betPile!;
      const from = pile.position.clone();
      sv.betPile = undefined;
      sv.bet = 0;
      return this.tweens.add(0.45, (k) => pile.position.lerpVectors(from, POT_POS, k), { ease: easeInOutCubic }).then(() => this.scene.remove(pile));
    }));
  }

  private makeCard(card?: string): THREE.Mesh {
    const face = card ? cardFaceMaterial(card) : cardBackMaterial();
    const m = new THREE.Mesh(cardGeo, [cardEdgeMaterial, cardEdgeMaterial, face, cardBackMaterial(), cardEdgeMaterial, cardEdgeMaterial]);
    m.castShadow = true;
    m.receiveShadow = true;
    m.rotation.order = 'YXZ';
    return m;
  }

  private dealTo(mesh: THREE.Mesh, to: THREE.Vector3, yaw: number, faceUp: boolean, delay: number) {
    mesh.position.copy(DEALER_POS);
    mesh.rotation.set(Math.PI, yaw + 1.5, 0);
    mesh.visible = false;
    this.scene.add(mesh);
    return this.tweens.add(0.42, (k) => {
      mesh.visible = true;
      mesh.position.lerpVectors(DEALER_POS, to, k);
      mesh.position.y += Math.sin(k * Math.PI) * 0.15;
      mesh.rotation.y = yaw + 1.5 * (1 - k);
      mesh.rotation.x = faceUp ? Math.PI * (1 - k) : Math.PI;
    }, { delay });
  }

  private flip(mesh: THREE.Mesh, card: string, delay = 0) {
    (mesh.material as THREE.Material[])[2] = cardFaceMaterial(card);
    const y0 = mesh.position.y;
    return this.tweens.add(0.5, (k) => {
      mesh.rotation.x = Math.PI * (1 - k);
      mesh.position.y = y0 + Math.sin(k * Math.PI) * 0.12;
    }, { delay, ease: easeInOutCubic });
  }

  private clearTable() {
    this.epoch++;
    this.potTotal = 0;
    for (const sv of this.seats) {
      sv.revealed = false;
      for (const c of sv.cards) this.scene.remove(c);
      sv.cards = [];
      if (sv.betPile) this.scene.remove(sv.betPile);
      sv.betPile = undefined;
      sv.bet = 0;
      sv.inHand = false;
      sv.folded = false;
      sv.turnDeadline = 0;
      sv.el.cards.innerHTML = '';
      sv.label.classList.remove('folded', 'winner', 'turn', 'unranked', 'out', 'rush');
      sv.el.badges.innerHTML = '';
    }
    for (const c of this.board) this.scene.remove(c);
    this.board = [];
    this.boardCards = [];
    for (const o of this.loose) this.scene.remove(o);
    this.loose = [];
    this.setPot(0);
  }

  // ------------------------------------------------------------ events
  handle(ev: WatchEvent) {
    switch (ev.type) {
      case 'my_cards':
        this.myCards.set(ev.seat, { handId: ev.handId, cards: ev.cards });
        break;
      case 'table_state': {
        // a fresh picture of the table (first connect, reconnect, or switching tables)
        // your own cards come right after this, in a my_cards event
        this.tweens.finish();
        this.myCards.clear();
        this.myFolded = new Set(ev.hand?.players.filter((p) => p.folded).map((p) => p.seat) ?? []);
        const present = new Set(ev.seats.map((s) => s.seat));
        for (const sv of this.seats) if (sv.info && !present.has(sv.seat)) this.clearSeat(sv.seat);
        for (const id of [...this.rail.keys()]) this.removeRail(id);
        this.leftChair.clear();
        ev.seats.forEach((s) => this.setSeat(s));
        this.clearTable();
        this.handId = 0;
        this.nextSeat = null;
        this.lastAction.classList.add('hidden');
        this.hideShowdown();
        if (ev.hand) this.applySnapshot(ev.hand);
        break;
      }
      case 'seat_update':
        this.setSeat(ev.seat);
        break;
      case 'seat_leave': {
        const info = this.seats[ev.seat]?.info;
        if (info?.human) this.leftChair.set(info.ownerId, { seat: ev.seat, at: performance.now() });
        this.clearSeat(ev.seat);
        // everybody has gone home: an empty table, not the end of the last hand
        if (!this.seats.some((s) => s.info)) {
          this.clearTable();
          this.button.visible = false;
          this.lastAction.classList.add('hidden');
          this.hideShowdown();
        }
        break;
      }
      case 'rail':
        this.setRail(ev.people);
        break;
      case 'presence':
        for (const sv of this.seats) if (sv.info?.ownerId === ev.ownerId) { sv.info.ownerOnline = ev.online; this.refreshSeat(sv); }
        break;
      case 'bot_status':
        for (const sv of this.seats) if (sv.info?.botId === ev.botId) {
          sv.info.botConnected = ev.connected;
          this.refreshSeat(sv);
          this.flash(sv, ev.connected ? 'RECONNECTED' : 'DISCONNECTED', ev.connected ? 'ok' : 'bad', 2.5);
        }
        break;
      case 'hand_start': this.onHandStart(ev); break;
      case 'turn': {
        for (const sv of this.seats) { sv.turnDeadline = 0; sv.label.classList.remove('turn'); this.refreshSeat(sv); }
        const sv = this.seats[ev.seat];
        this.nextSeat = sv;
        sv.turnStart = Date.now();
        sv.turnDeadline = ev.deadline;
        sv.label.classList.add('turn');
        this.refreshSeat(sv);
        break;
      }
      case 'action': this.onAction(ev); break;
      case 'street': void this.onStreet(ev); break;
      case 'reveal':
        // all-in with cards to come: the hands go face up now, their names come with the showdown;
        // chips that nobody could call go back to their owner
        if (ev.back) {
          const sv = this.seats[ev.back.seat];
          if (sv.info) sv.info.stack = ev.back.stack;
          this.setBetPile(sv, ev.back.betTotal);
          this.refreshSeat(sv);
        }
        this.potTotal = ev.pot;
        ev.reveals.forEach((r, i) => {
          const sv = this.seats[r.seat];
          sv.revealed = true;
          sv.cards.forEach((m, j) => void this.flip(m, r.cards[j], i * 0.18 + j * 0.08));
          sv.el.cards.innerHTML = r.cards.map(cardHtml).join(' ');
        });
        if (this.active) sound.fx('reveal');
        break;
      case 'showdown':
        ev.reveals.forEach((r, i) => {
          const sv = this.seats[r.seat];
          if (!sv.revealed) sv.cards.forEach((m, j) => void this.flip(m, r.cards[j], i * 0.25 + j * 0.08));
          sv.el.cards.innerHTML = r.cards.map(cardHtml).join(' ') + `<div class="sl-hand">${r.handName}</div>`;
        });
        this.showShowdown(ev);
        break;
      case 'hand_end':
        if (this.active) {
          sound.fx('win', 0.5);
          // a showdown winner cheers; a pot won without a showdown is just raked in
          const w = ev.handId === this.showdownHand ? ev.pots[0]?.winners[0] : undefined;
          const ch = w !== undefined ? this.seats[w.seat]?.info?.characterId : undefined;
          const epoch = this.epoch;
          if (ch) setTimeout(() => { if (epoch === this.epoch) sound.say(ch, 'win'); }, 900);
        }
        this.markShowdownWinners(ev);
        void this.onHandEnd(ev);
        break;
      case 'rebuy': {
        const sv = this.seats[ev.seat];
        if (sv.info) { sv.info.stack = ev.stack; this.refreshSeat(sv); }
        this.flash(sv, 'REBUY', 'info', 2.2);
        break;
      }
    }
  }

  private onHandStart(ev: Extract<WatchEvent, { type: 'hand_start' }>) {
    this.clearTable();
    this.handId = ev.handId;
    // (your cards for this hand may have come just before it)
    for (const [seat, c] of this.myCards) if (c.handId !== ev.handId) this.myCards.delete(seat);
    this.myFolded.clear();
    this.nextSeat = null;
    this.buttonSeat = ev.button;
    const btn = this.seats[ev.button];
    this.button.visible = true;
    const from = this.button.position.clone();
    void this.tweens.add(0.6, (k) => {
      this.button.position.lerpVectors(from, btn.btnPos, k);
      this.button.position.y = TABLE_Y + 0.0125 + Math.sin(k * Math.PI) * 0.1;
    });
    this.startStacks = new Map(ev.players.map((p) => [p.seat, p.stack]));
    for (const p of ev.players) {
      const sv = this.seats[p.seat];
      sv.inHand = true;
      if (sv.info) sv.info.stack = p.stack;
      if (ev.unranked.includes(p.seat)) {
        sv.label.classList.add('unranked');
        sv.el.badges.innerHTML = '<span class="badge unranked" title="Two or more bots of the same owner are in this hand: winnings do not count on the leaderboard">UNRANKED</span>';
      }
      this.refreshSeat(sv);
    }
    for (const sv of this.seats) if (!sv.inHand && sv.info) sv.label.classList.add('out');
    if (this.active) sound.fx('shuffle');
    // deal two rounds, starting left of the button
    const order = ev.players.map((p) => p.seat).sort((a, b) => ((a - ev.button + 5) % 6) - ((b - ev.button + 5) % 6));
    let d = 0.5;
    for (let r = 0; r < 2; r++) {
      for (const s of order) {
        const sv = this.seats[s];
        const m = this.makeCard();
        const to = sv.cardPos.clone().add(new THREE.Vector3(r === 0 ? -0.16 : 0.16, r * 0.006, 0));
        sv.cards.push(m);
        void this.dealTo(m, to, Math.PI + (r === 0 ? 0.07 : -0.07), false, d);
        if (this.active) sound.fx('deal', d + 0.6);
        d += 0.09;
      }
    }
  }

  /** joined mid-hand: lay out cards, bets and pot without animation */
  private applySnapshot(h: HandSnapshot) {
    this.handId = h.handId;
    this.buttonSeat = h.button;
    this.startStacks = new Map(h.players.map((p) => [p.seat, p.startStack]));
    const btn = this.seats[h.button];
    this.button.visible = true;
    this.button.position.copy(btn.btnPos);
    let bets = 0;
    for (const p of h.players) {
      const sv = this.seats[p.seat];
      sv.inHand = true;
      if (sv.info) sv.info.stack = p.stack;
      if (h.unranked.includes(p.seat)) {
        sv.label.classList.add('unranked');
        sv.el.badges.innerHTML = '<span class="badge unranked" title="Two or more bots of the same owner are in this hand: winnings do not count on the leaderboard">UNRANKED</span>';
      }
      if (p.folded) {
        sv.folded = true;
        sv.label.classList.add('folded');
      } else {
        for (let r = 0; r < 2; r++) {
          const m = this.makeCard();
          m.position.copy(sv.cardPos).add(new THREE.Vector3(r === 0 ? -0.16 : 0.16, r * 0.006, 0));
          m.rotation.set(Math.PI, Math.PI + (r === 0 ? 0.07 : -0.07), 0);
          this.scene.add(m);
          sv.cards.push(m);
        }
      }
      bets += p.bet;
      this.setBetPile(sv, p.bet);
      this.refreshSeat(sv);
    }
    for (const sv of this.seats) if (!sv.inHand && sv.info) sv.label.classList.add('out');
    this.boardCards = [...h.board];
    h.board.forEach((c, idx) => {
      const m = this.makeCard(c);
      m.position.set(-0.72 + idx * 0.36, CARD_Y, -0.12);
      m.rotation.set(0, Math.PI, 0);
      this.scene.add(m);
      this.board.push(m);
    });
    this.setPot(h.pot - bets);
    this.potTotal = h.pot;
    if (h.turn) {
      const sv = this.seats[h.turn.seat];
      sv.turnStart = Date.now();
      sv.turnDeadline = h.turn.deadline;
      sv.label.classList.add('turn');
      this.refreshSeat(sv);
      this.nextSeat = sv;
    }
  }

  private onAction(ev: Extract<WatchEvent, { type: 'action' }>) {
    // the last showdown stays up until your own first real move in a later hand (blinds do not
    // count), or SHOWDOWN_MS; see frame()
    if (this.showdownHand && ev.handId !== this.showdownHand && !ev.action.startsWith('post') && ev.seat === this.mySeat()?.seat) this.hideShowdown();
    const sv = this.seats[ev.seat];
    if (ev.action === 'fold') this.myFolded.add(ev.seat);
    this.potTotal += Math.max(0, ev.amount);
    sv.turnDeadline = 0;
    sv.label.classList.remove('turn');
    if (sv.info) sv.info.stack = ev.stack;
    let text = ACTION_TEXT[ev.action];
    if (ev.action === 'call' || ev.action === 'bet' || ev.action === 'raise' || ev.action === 'allin') text += ' ' + fmt(ev.action === 'raise' || ev.action === 'bet' ? ev.betTotal : ev.amount);
    let cls = ev.action === 'fold' ? 'fold' : ev.action === 'allin' ? 'allin' : ev.action === 'raise' || ev.action === 'bet' ? 'raise' : 'neutral';
    if (ev.timeout) { text = 'TIMEOUT · ' + text; cls = 'bad'; }
    this.flash(sv, text, cls, ev.action.startsWith('post') ? 1.2 : 2);
    if (this.active) this.actionSound(sv, ev);
    this.showLast(sv, ev.action.startsWith('post') && !ev.timeout ? `${text} ${fmt(ev.amount)}` : text, cls);

    if (ev.action === 'fold') {
      sv.folded = true;
      sv.label.classList.add('folded');
      sv.cards.forEach((m, i) => {
        const from = m.position.clone();
        const to = new THREE.Vector3((Math.random() - 0.5) * 0.12, CARD_Y + 0.006 * (this.loose.length + i), -0.86 + (Math.random() - 0.5) * 0.06);
        const yaw0 = m.rotation.y;
        const yaw1 = Math.PI + 0.9 + (Math.random() - 0.5) * 1.2;
        void this.tweens.add(0.5, (k) => {
          m.position.lerpVectors(from, to, k);
          m.position.y += Math.sin(k * Math.PI) * 0.12;
          m.rotation.y = yaw0 + (yaw1 - yaw0) * k;
        }, { delay: i * 0.05 });
      });
      this.loose.push(...sv.cards);
      sv.cards = [];
    } else if (ev.amount > 0 && sv.character) {
      sv.character.react('act', 0.9);
      const from = sv.character.headWorld(this.tmp).clone();
      from.y = TABLE_Y + 0.05;
      from.lerp(sv.betPos, 0.25);
      this.setBetPile(sv, ev.betTotal, from);
    } else if (sv.character) {
      sv.character.react('act', 0.5);
    }
    this.refreshSeat(sv);
    // blinds are followed by the first real turn straight away; after a move, look ahead
    if (!ev.action.startsWith('post')) this.nextSeat = this.actsAfter(ev.seat);
  }

  private async onStreet(ev: Extract<WatchEvent, { type: 'street' }>) {
    // after the flop, turn and river the first to act sits left of the button
    if (this.buttonSeat >= 0) this.nextSeat = this.actsAfter(this.buttonSeat);
    this.boardCards = [...ev.board];
    this.potTotal = ev.pot;
    const epoch = this.epoch;
    await this.sweepBets();
    if (epoch !== this.epoch || ev.board.length < this.boardCards.length) return;
    this.setPot(ev.pot);
    const newCards = ev.board.slice(this.board.length);
    const start = this.board.length;
    newCards.forEach((c, i) => {
      const idx = start + i;
      const m = this.makeCard(c);
      this.board.push(m);
      const to = new THREE.Vector3(-0.72 + idx * 0.36, CARD_Y, -0.12);
      void this.dealTo(m, to, Math.PI, true, i * 0.15);
      if (this.active) sound.fx('deal', i * 0.15);
    });
  }

  private async onHandEnd(ev: Extract<WatchEvent, { type: 'hand_end' }>) {
    this.nextSeat = null;
    for (const sv of this.seats) { sv.turnDeadline = 0; sv.label.classList.remove('turn'); }
    const epoch = this.epoch;
    const total = ev.pots.reduce((a, p) => a + p.amount, 0);
    this.potTotal = total; // (an uncalled bet went back)
    await this.sweepBets();
    if (epoch !== this.epoch) return;
    this.setPot(total);
    if (!document.hidden) await new Promise((r) => setTimeout(r, 400));
    if (epoch !== this.epoch) return; // the next hand began already
    this.setPot(0);
    this.potTotal = 0;
    const moves: Promise<void>[] = [];
    // what each winner takes from all the pots together
    const won = new Map<number, number>();
    for (const pot of ev.pots) {
      for (const w of pot.winners) {
        won.set(w.seat, (won.get(w.seat) ?? 0) + w.amount);
        const sv = this.seats[w.seat];
        const pile = makeChipPile(w.amount);
        pile.position.copy(POT_POS);
        this.scene.add(pile);
        this.loose.push(pile);
        const target = sv.betPos.clone();
        moves.push(this.tweens.add(0.8, (k) => {
          pile.position.lerpVectors(POT_POS, target, k);
          pile.position.y += Math.sin(k * Math.PI) * 0.3;
        }, { ease: easeInOutCubic }));
      }
    }
    for (const [seat, amount] of won) {
      const sv = this.seats[seat];
      sv.label.classList.add('winner');
      sv.character?.react('win', 2.8);
      this.flash(sv, `WINS ${fmt(amount)}`, 'win', 3);
    }
    // the big text: whoever took the most
    const top = [...won].sort((a, b) => b[1] - a[1])[0];
    if (top) this.showLast(this.seats[top[0]], `WINS ${fmt(top[1])}`, 'win');
    // you lost chips in this hand: the big text is about you, not about whoever won
    const me = this.mySeat();
    const start = me?.info?.human ? this.startStacks.get(me.seat) : undefined;
    const end = me && ev.stacks.find((s) => s.seat === me.seat)?.stack;
    if (me && start !== undefined && end !== undefined && end < start) this.showLast(me, `LOST ${fmt(start - end)}`, 'bad', 'You');
    await Promise.all(moves);
    if (epoch !== this.epoch) return;
    for (const s of ev.stacks) {
      const sv = this.seats[s.seat];
      if (sv.info) { sv.info.stack = s.stack; this.refreshSeat(sv); }
    }
  }

  // ------------------------------------------------------------ loop
  private resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    // pull back on narrow screens so the whole table fits
    this.orbitFov = w / h < 1 ? 60 : w / h < 1.4 ? 46 : 40;
    // POV: about 100 degrees across, whatever the shape of the screen
    this.povFov = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(50)) / (w / h))), 58, 100);
    this.camera.fov = THREE.MathUtils.lerp(this.orbitFov, this.povFov, easeInOutCubic(this.povMix));
    this.heldX = -1;
    this.liftTo = this.liftGoal();
    this.liftNow = this.liftTo;
    this.applyLift();
  }

  // ------------------------------------------------------------ POV: the view from your own seat
  private orbitFov = 40;
  private povFov = 75;
  /** 0 = the usual view from above, 1 = from your seat; slides between the two */
  private povMix = 0;
  /** the viewer wants the view from their seat (whenever they have one at this table) */
  private povWanted = localStorage.getItem('p4ai.pov') === '1';
  private viewerId = '';
  private povSeat?: SeatView;
  private ownCardsHidden?: SeatView;
  private readonly orbitPos = new THREE.Vector3();
  private readonly orbitTarget = new THREE.Vector3();
  private readonly povEye = new THREE.Vector3();
  private readonly povLook = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  /** called when the POV button should appear or change: (has a seat here, showing POV) */
  onPovChange?: (available: boolean, on: boolean) => void;
  private povShown = '';

  /** the host of a people table: a ✕ on each bot's plate and + Bot on each empty seat */
  private hostAct?: (kind: 'add' | 'remove', seat: number) => void;
  setHost(act: ((kind: 'add' | 'remove', seat: number) => void) | undefined) {
    this.hostAct = act;
    this.labels.classList.toggle('hosting', !!act);
  }

  /** the signed-in person, so the view knows which seat is theirs */
  setViewer(userId: string) { this.viewerId = userId; }

  togglePov() {
    this.povWanted = !this.povWanted;
    localStorage.setItem('p4ai.pov', this.povWanted ? '1' : '0');
    // out of your seat: the table view looks over your shoulder
    if (!this.povWanted && this.povSeat && this.povMix > 0) this.shoulderView(this.povSeat, this.orbitPos, this.orbitTarget);
    this.updatePov(0);
  }

  /**
   * The table view of somebody who sits at it: over their shoulder, they a little right of the
   * middle (the angle Alper set by hand, turned round to whichever seat is theirs).
   */
  private shoulderView(sv: SeatView, pos: THREE.Vector3, target: THREE.Vector3) {
    const p = sv.charPos;
    const az = Math.atan2(p.x, p.z);
    const c = Math.cos(az), s = Math.sin(az);
    const turn = (out: THREE.Vector3, x: number, y: number, z: number) => out.set(x * c + z * s, y, -x * s + z * c);
    turn(target, 0.632, 0.667, 1.283);
    turn(pos, -4.187, 3.035, 6.07);
  }

  /** the seat the table view is turned to: yours on the Play screen (computers), else -1 for the front */
  private viewSeat = -1;
  private glide?: { t: number; fromPos: THREE.Vector3; fromTarget: THREE.Vector3; toPos: THREE.Vector3; toTarget: THREE.Vector3 };
  /** sit down and the table view goes behind your shoulder; stand up and it goes back to the front */
  private followSeat() {
    const me = !this.isPhone() && this.isPlaying() ? this.mySeat() : undefined;
    const seat = me?.info?.human ? me.seat : -1;
    if (seat === this.viewSeat) return;
    this.viewSeat = seat;
    const toPos = new THREE.Vector3(0, 4.9, 6.6), toTarget = this.home.clone();
    if (me && seat >= 0) this.shoulderView(me, toPos, toTarget);
    if (this.povMix > 0 || (this.povWanted && seat >= 0)) {
      // looking out of the seat: this is where the table view will be when they come back to it
      this.orbitPos.copy(toPos);
      this.orbitTarget.copy(toTarget);
      if (this.povMix > 0) return;
    }
    this.panHome = false;
    this.glide = { t: 0, fromPos: this.camera.position.clone(), fromTarget: this.controls.target.clone(), toPos, toTarget };
  }
  private runGlide(dt: number) {
    const g = this.glide;
    if (!g) return;
    g.t = Math.min(1, g.t + dt / 1.2);
    const k = easeInOutCubic(g.t);
    this.controls.target.lerpVectors(g.fromTarget, g.toTarget, k);
    this.camera.position.lerpVectors(g.fromPos, g.toPos, k);
    if (g.t >= 1) this.glide = undefined;
  }

  /** the page is laid out for a phone (the same width as in style.css; the 3D view alone may be narrow on a computer too) */
  private isPhone() { return window.innerWidth <= 700 && window.innerHeight > 500; }
  /** the Play tab shows this table (not the Table tab) */
  private isPlaying() { return !!this.container.closest('.view-table')?.classList.contains('playing'); }

  /** the viewer's seat: the person themself, else one of their bots */
  private mySeat() {
    if (!this.viewerId) return undefined;
    const mine = this.seats.filter((s) => s.info?.ownerId === this.viewerId);
    return mine.find((s) => s.info?.human) ?? mine[0];
  }

  /** runs every frame: moves the camera between the usual view and the seat; true while it is in charge */
  private updatePov(dt: number) {
    const seat = this.mySeat();
    const on = this.povWanted && !!seat;
    const shown = `${!!seat}/${on}`;
    if (shown !== this.povShown) { this.povShown = shown; this.onPovChange?.(!!seat, on); }
    if (on) this.povSeat = seat;
    if (on && this.povMix === 0) {
      // leaving the usual view: remember it, to come back to it
      this.orbitPos.copy(this.camera.position);
      this.orbitTarget.copy(this.controls.target);
      this.controls.enabled = false;
      this.resetHead(true);
    }
    const goal = on ? 1 : 0;
    if (this.povMix !== goal) {
      const step = dt * 1.4;
      this.povMix = Math.abs(goal - this.povMix) <= step ? goal : this.povMix + Math.sign(goal - this.povMix) * step;
    }
    // hide your own character while looking out of its eyes
    for (const sv of this.seats) if (sv.character) sv.character.object.visible = !(this.povMix > 0.35 && sv === this.povSeat) && !this.walkingIn.has(sv.character.object);
    // and your cards on the felt: you hold them up instead (see updateHeld)
    const hideOwn = this.povMix > 0.35 ? this.povSeat : undefined;
    if (hideOwn) for (const m of hideOwn.cards) m.visible = false;
    if (this.ownCardsHidden && this.ownCardsHidden !== hideOwn) for (const m of this.ownCardsHidden.cards) m.visible = true;
    this.ownCardsHidden = hideOwn;
    if (this.povMix === 0) {
      if (!this.controls.enabled) {
        this.camera.position.copy(this.orbitPos);
        this.controls.target.copy(this.orbitTarget);
        this.camera.fov = this.orbitFov;
        this.camera.updateProjectionMatrix();
        this.controls.enabled = true;
      }
      return false;
    }
    const sv = this.povSeat!;
    this.steerHead(dt);
    // eyes a little in front of the chair's back, looking just past the middle of the table;
    // then turned, moved and zoomed by the viewer (see povPointer)
    this.povEye.copy(sv.charPos).multiplyScalar(0.9).setY(1.5);
    this.povLook.copy(sv.charPos).multiplyScalar(-0.15).setY(TABLE_Y);
    const d0 = this.look.subVectors(this.povLook, this.povEye).normalize();
    const az = Math.atan2(d0.x, d0.z) + this.head.yaw;
    const el = THREE.MathUtils.clamp(Math.asin(d0.y) + this.head.pitch, -1.3, 0.9);
    const dir = this.headDir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    // leaning: along the view's own right and up
    const right = this.headRight.set(Math.cos(az), 0, -Math.sin(az));
    const up = this.headUp.crossVectors(right, dir).normalize();
    this.povEye.addScaledVector(right, this.head.panX).addScaledVector(up, this.head.panY);
    this.povLook.copy(this.povEye).addScaledVector(dir, 3);
    const e = easeInOutCubic(this.povMix);
    this.camera.position.lerpVectors(this.orbitPos, this.povEye, e);
    this.look.lerpVectors(this.orbitTarget, this.povLook, e);
    this.camera.lookAt(this.look);
    this.camera.fov = THREE.MathUtils.lerp(this.orbitFov, THREE.MathUtils.clamp(this.povFov * this.head.zoom, 22, 105), e);
    this.camera.updateProjectionMatrix();
    return true;
  }

  // ------------------------------------------------------------ your own cards, held in the view from your seat
  /** hole cards the viewer may see, by seat (their own seats only) */
  private myCards = new Map<number, { handId: number; cards: string[] }>();
  private myFolded = new Set<number>();
  private held: THREE.Mesh[] = [];
  private heldKey = '';
  /** where the held cards go across the view, in px: left of the board box when it sits over the view */
  private heldX = -1;
  private heldAt = 0;
  /** hides the viewer's hole-card box under the table while the real cards are held */
  private heldStyle = document.createElement('style');
  private heldStyleSeat = -2;

  private updateHeld() {
    const sv = this.povSeat;
    const mine = sv && this.povMix > 0.6 && this.povWanted ? this.myCards.get(sv.seat) : undefined;
    const show = !!mine && !this.myFolded.has(sv!.seat);
    const hideBox = this.povMix > 0.5 && this.povWanted && sv ? sv.seat : -1;
    if (hideBox !== this.heldStyleSeat) {
      this.heldStyleSeat = hideBox;
      this.heldStyle.textContent = hideBox >= 0 ? `.owner-hud .oh-bot[data-seat="${hideBox}"] { display: none; }` : '';
      if (!this.heldStyle.isConnected) document.head.appendChild(this.heldStyle);
    }
    const key = show ? mine!.cards.join(',') : '';
    if (key !== this.heldKey) {
      this.heldKey = key;
      for (const m of this.held) {
        this.camera.remove(m);
        for (const mat of m.material as THREE.Material[]) mat.dispose();
      }
      this.held = [];
      if (show) {
        this.held = mine!.cards.map((card) => {
          // own copies of the materials, drawn over everything: the cards are in your hands, not in the table
          const mats = [cardEdgeMaterial, cardEdgeMaterial, cardFaceMaterial(card), cardBackMaterial(), cardEdgeMaterial, cardEdgeMaterial].map((mat) => {
            const c = mat.clone();
            c.depthTest = false;
            c.depthWrite = false;
            return c;
          });
          const m = new THREE.Mesh(cardGeo, mats);
          m.renderOrder = 999;
          m.rotation.order = 'ZXY';
          this.camera.add(m);
          return m;
        });
      }
    }
    if (!this.held.length) return;
    const w = this.container.clientWidth;
    const d = 0.6;
    const visH = 2 * d * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const visW = visH * this.camera.aspect;
    const narrow = this.isPhone();
    const cardH = visH * (narrow ? 0.27 : 0.3);
    const scale = cardH / CARD_D;
    const cardW = CARD_W * scale;
    const pxW = (cardW / visW) * w;
    // where they go depends on the boxes of the page: looked up now and then, and after a resize
    const look = this.heldX < 0 || performance.now() - this.heldAt > 250;
    if (look) this.heldAt = performance.now();
    if (narrow) {
      // phones: off to the right and lower, so the middle of the table stays clear
      // (set before x is worked out: setting it after made the cards jump for one frame in every 15)
      this.heldX = w - pxW * 0.95;
    } else if (look) {
      // computers: left of the board box when it sits over the 3D view, else in the middle
      const board = this.container.closest('.view-table')?.querySelector<HTMLElement>('.owner-hud .board-strip');
      const cr = this.container.getBoundingClientRect();
      const br = board?.getBoundingClientRect();
      // (a phone turned sideways has the board at the bottom left: there they go to its right)
      this.heldX = !br || !br.width || br.top >= cr.bottom - 10 || br.bottom <= cr.top ? w / 2
        : br.left - cr.left < 60 ? br.right - cr.left + pxW * 0.95
        : Math.max(pxW * 0.9, br.left - cr.left - pxW * 0.85);
    }
    // the action bar goes left of the cards, or above them where there is no room (see style.css)
    if (look) {
      const left = Math.round(this.heldX - pxW * 0.92);
      this.container.style.setProperty('--held-left', `${left}px`);
      this.container.style.setProperty('--held-top', `${Math.round((cardH / visH) * this.container.clientHeight)}px`);
      this.container.classList.toggle('held-tight', left < 384);
    }
    const x = (this.heldX / w * 2 - 1) * (visW / 2);
    const y = -visH / 2 + cardH * (narrow ? 0.34 : 0.42);
    const rise = Math.min(1, (this.povMix - 0.6) / 0.4);
    this.held.forEach((m, i) => {
      const side = i === 0 ? -1 : 1;
      m.scale.setScalar(scale);
      m.position.set(x + side * cardW * 0.32, y - (1 - rise) * cardH, -d + i * 0.002);
      // face to the eye, tipped back a little, fanned out
      m.rotation.set(Math.PI / 2 - 0.12, 0, Math.PI - side * 0.13);
    });
  }

  // the viewer's own turning, leaning and zooming while looking from their seat
  private readonly head = { yaw: 0, pitch: 0, panX: 0, panY: 0, zoom: 1 };
  private readonly headDir = new THREE.Vector3();
  private readonly headRight = new THREE.Vector3();
  private readonly headUp = new THREE.Vector3();
  private headHome = false;
  /** Follow is on: the view turns to whoever is to act; the Follow button turns it on, a drag off */
  private following = false;
  private followBtn = document.createElement('button');
  private followShown = false;
  private pointers = new Map<number, { x: number; y: number; button: number }>();
  private pinchDist = 0;

  private povActive() { return this.povWanted && this.povMix > 0.5 && !!this.povSeat && this.povSeat === this.mySeat(); }

  private resetHead(now = false) {
    if (now) Object.assign(this.head, { yaw: 0, pitch: 0, panX: 0, panY: 0, zoom: 1 });
    else this.headHome = true;
  }

  /** with Follow on, look at whoever is to act (or the middle when it is you) */
  private steerHead(dt: number) {
    const h = this.head;
    const k = Math.min(1, dt * (this.headHome ? 5 : 1.3));
    const ease = (v: number, to: number) => v + (to - v) * k;
    if (this.headHome) {
      this.headVel.yaw = 0; this.headVel.pitch = 0;
      h.yaw = ease(h.yaw, 0); h.pitch = ease(h.pitch, 0); h.panX = ease(h.panX, 0); h.panY = ease(h.panY, 0); h.zoom = ease(h.zoom, 1);
      if (Math.abs(h.yaw) + Math.abs(h.pitch) + Math.abs(h.panX) + Math.abs(h.panY) + Math.abs(h.zoom - 1) < 0.003) { this.resetHead(true); this.headHome = false; }
      return;
    }
    const following = this.following;
    if (following !== this.followShown) { this.followShown = following; this.followBtn.classList.toggle('on', following); }
    if (!following) { this.headVel.yaw = 0; this.headVel.pitch = 0; return; }
    const wall = Date.now();
    // whoever is to act; between moves, whoever acts next (see onAction), so the view does not
    // swing back to the middle and out again after every move
    const turn = this.seats.find((s) => s.turnDeadline > wall) ?? this.nextSeat ?? undefined;
    let yaw = 0, pitch = 0;
    if (turn && turn !== this.povSeat && this.povSeat) {
      const sv = this.povSeat;
      const eye = this.tmp.copy(sv.charPos).multiplyScalar(0.9).setY(1.5);
      const d0 = this.headDir.copy(sv.charPos).multiplyScalar(-0.15).setY(TABLE_Y).sub(eye).normalize();
      const target = new THREE.Vector3();
      if (turn.character) turn.character.headWorld(target); else target.copy(turn.charPos).setY(1.3);
      target.y -= 0.15; // a little under the head, so the plate above it shows too
      const d = target.sub(eye).normalize();
      yaw = Math.atan2(d.x, d.z) - Math.atan2(d0.x, d0.z);
      yaw = Math.atan2(Math.sin(yaw), Math.cos(yaw));
      pitch = Math.asin(d.y) - Math.asin(d0.y);
    }
    // a soft spring: starts and stops gently, about two seconds from one player to the next
    const v = this.headVel;
    const w = 2.2;
    const n = Math.ceil(Math.min(dt, 0.5) / 0.02);
    const s = Math.min(dt, 0.5) / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      const dy = Math.atan2(Math.sin(yaw - h.yaw), Math.cos(yaw - h.yaw));
      v.yaw += (w * w * dy - 2 * w * v.yaw) * s;
      v.pitch += (w * w * (pitch - h.pitch) - 2 * w * v.pitch) * s;
      h.yaw += v.yaw * s;
      h.pitch += v.pitch * s;
    }
    h.panX = ease(h.panX, 0);
    h.panY = ease(h.panY, 0);
  }

  private headVel = { yaw: 0, pitch: 0 };
  /** chips each player had when the hand began, for your own result at its end */
  private startStacks = new Map<number, number>();
  /** who acts next once the current move is made: the turn holder until they act, then a guess */
  private nextSeat: SeatView | null = null;
  private buttonSeat = -1;

  /** the next player round the table after `seat` who can still act */
  private actsAfter(seat: number): SeatView | null {
    for (let i = 1; i < this.seats.length; i++) {
      const sv = this.seats[(seat + i) % this.seats.length];
      if (sv.inHand && !sv.folded && (sv.info?.stack ?? 0) > 0) return sv;
    }
    return null;
  }

  /** turning (left button, one finger), leaning (middle/right button, two fingers) and zoom (wheel, pinch) */
  private povPointer(canvas: HTMLCanvasElement) {
    const touched = () => { this.following = false; this.headHome = false; };
    const lean = (dx: number, dy: number) => {
      // a quarter of the view, measured at the middle of the table
      const visH = 2 * 3 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
      const visW = visH * this.camera.aspect;
      const perPx = visH / Math.max(1, canvas.clientHeight);
      this.head.panX = THREE.MathUtils.clamp(this.head.panX - dx * perPx, -visW * 0.25, visW * 0.25);
      this.head.panY = THREE.MathUtils.clamp(this.head.panY + dy * perPx, -visH * 0.25, visH * 0.25);
    };
    const turn = (dx: number, dy: number) => {
      const perPx = THREE.MathUtils.degToRad(this.camera.fov) / Math.max(1, canvas.clientHeight);
      this.head.yaw = THREE.MathUtils.clamp(this.head.yaw + dx * perPx, -2.0, 2.0);
      this.head.pitch = THREE.MathUtils.clamp(this.head.pitch + dy * perPx, -0.7, 0.8);
    };
    const zoom = (f: number) => { this.head.zoom = THREE.MathUtils.clamp(this.head.zoom * f, 0.35, 1.15); };
    canvas.addEventListener('pointerdown', (e) => {
      if (!this.povActive()) return;
      try { canvas.setPointerCapture(e.pointerId); } catch { /* not a live pointer */ }
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button });
      this.pinchDist = 0;
      touched();
    });
    canvas.addEventListener('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p || !this.povActive()) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      touched();
      if (this.pointers.size >= 2) {
        const [a, b] = [...this.pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.pinchDist) zoom(this.pinchDist / Math.max(1, dist));
        this.pinchDist = dist;
        lean(dx / 2, dy / 2);
      } else if (p.button === 1 || p.button === 2) lean(dx, dy);
      else turn(dx, dy);
    });
    const up = (e: PointerEvent) => { this.pointers.delete(e.pointerId); this.pinchDist = 0; };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    canvas.addEventListener('wheel', (e) => {
      if (!this.povActive()) return;
      e.preventDefault();
      zoom(Math.exp(e.deltaY * 0.0012));
      touched();
    }, { passive: false });
    canvas.addEventListener('contextmenu', (e) => { if (this.povActive()) e.preventDefault(); });
  }

  /** the point the camera turns around when the picture is not moved */
  private readonly home = new THREE.Vector3(0, 0.45, 0.55);
  /** after a double-click: slide the picture back to the middle */
  private panHome = false;
  private readonly panAxes = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  private readonly panOff = new THREE.Vector3();
  /** keep a moved picture within a quarter of the view's width and height of the middle */
  private clampPan(dt: number) {
    const target = this.controls.target;
    const off = this.panOff.subVectors(target, this.home);
    if (off.lengthSq() < 1e-8) { if (this.panHome) { this.panHome = false; } return; }
    const [right, up, fwd] = this.panAxes;
    this.camera.updateMatrixWorld();
    right.setFromMatrixColumn(this.camera.matrixWorld, 0);
    up.setFromMatrixColumn(this.camera.matrixWorld, 1);
    fwd.setFromMatrixColumn(this.camera.matrixWorld, 2);
    const visH = 2 * this.camera.position.distanceTo(target) * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const visW = visH * this.camera.aspect;
    const lim = (v: number, max: number) => Math.min(max, Math.max(-max, v));
    let x = lim(off.dot(right), visW * 0.25);
    let y = lim(off.dot(up), visH * 0.25);
    let z = lim(off.dot(fwd), visH * 0.25);
    if (this.panHome) {
      const k = Math.max(0, 1 - dt * 6);
      x *= k; y *= k; z *= k;
      if (Math.hypot(x, y, z) < 0.005) { x = y = z = 0; this.panHome = false; }
    }
    const want = right.multiplyScalar(x).add(up.multiplyScalar(y)).add(fwd.multiplyScalar(z));
    const delta = want.sub(off);
    if (delta.lengthSq() < 1e-10) return;
    // move the camera along with the target, so the angle of view does not change
    target.add(delta);
    this.camera.position.add(delta);
  }

  /** vertical shift of the picture, as a share of its height (positive moves it up) */
  private liftNow = 0;
  private liftTo = 0;
  private liftGoal() {
    // phones: down, so the far seats clear the Play card (the hole cards sit below the 3D view there)
    // not from your own seat: there the table is already in the middle of the picture
    if (this.povWanted && this.mySeat()) return 0;
    if (this.isPhone()) return -0.1;
    // up while the viewer's own hole cards are shown over the bottom of the view, so they do not
    // cover the near seats; otherwise down, so the empty floor in front of the table goes away
    return this.container.closest('.view-table')?.querySelector('.owner-hud .oh-bot') ? 0.08 : -0.06;
  }
  private applyLift() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    this.camera.setViewOffset(w, h, 0, Math.round(h * this.liftNow), w, h);
    this.camera.updateProjectionMatrix();
  }

  private project(v: THREE.Vector3, el: HTMLElement, w: number, h: number, clampHalf = 0) {
    this.tmp.copy(v).project(this.camera);
    const hidden = this.tmp.z > 1;
    let x = ((this.tmp.x + 1) / 2) * w;
    // keep name plates fully on screen on narrow viewports
    let y = ((1 - this.tmp.y) / 2) * h;
    if (clampHalf) x = Math.min(Math.max(x, clampHalf + 4), w - clampHalf - 4);
    el.style.transform = `translate(${x}px, ${y}px)`;
    el.style.visibility = hidden ? 'hidden' : '';
  }

  private toScreen(v: THREE.Vector3, w: number, h: number) {
    this.tmp.copy(v).project(this.camera);
    return { x: ((this.tmp.x + 1) / 2) * w, y: ((1 - this.tmp.y) / 2) * h, hidden: this.tmp.z > 1 };
  }

  /**
   * A plate above a seat: its bottom edge sits just above the head, whatever its height (badges and
   * shown cards make it taller), so it never covers the face. With no room above (a head near the top
   * of the screen), the plate goes compact: bot name and stack only.
   */
  private placeAbove(sv: SeatView, w: number, h: number, half: number, aside: number) {
    const base = new THREE.Vector3();
    if (sv.character) sv.character.headWorld(base);
    else base.copy(sv.charPos).setY(1.25);
    const top = this.toScreen(base.setY(base.y + 0.45), w, h);
    const fits = (H: number) => top.y - H - 4 >= 4;
    const compact = !fits(sv.plateH) && sv.plateH > sv.compactH;
    sv.label.classList.toggle('compact', compact);
    let x = Math.min(Math.max(top.x, half + 4), w - half - 4);
    let y = Math.max(4, top.y - (compact ? sv.compactH : sv.plateH) - 4);
    const [dx, dy] = this.clearOf(x - sv.halfW, y, x + sv.halfW, y + (compact ? sv.compactH : sv.plateH));
    sv.dx += (dx - sv.dx) * aside;
    sv.dy += (dy - sv.dy) * aside;
    x += sv.dx;
    y += sv.dy;
    sv.label.style.transform = `translate(${x}px, ${y}px)`;
    sv.label.style.visibility = top.hidden ? 'hidden' : '';
  }

  /** the Play card, the last move and the action bar, in px of the view: plates keep clear of them */
  private obstacles: { l: number; t: number; r: number; b: number }[] = [];
  private measuredAt = 0;
  private measureObstacles() {
    this.measuredAt = performance.now();
    const c = this.container.getBoundingClientRect();
    this.obstacles = [];
    // the last move and the showdown go between the Play card and the action bar, whatever their size
    const card = this.container.querySelector('.play-card')?.getBoundingClientRect();
    const bar = this.container.querySelector('.act-bar')?.getBoundingClientRect();
    const hud = this.container.closest('.view-table')?.querySelector('.owner-hud')?.getBoundingClientRect();
    // (a phone turned sideways has your cards at the bottom left, out of the way)
    const low = window.innerHeight <= 500;
    const floor = [bar, low ? undefined : hud].filter((r) => r && r.height && r.right > c.right - 320 && r.top < c.bottom).map((r) => r!.top - c.top);
    // (the Next hand button is about to appear above your cards)
    if (!low && !bar?.height && hud?.height && !this.povWanted) floor.push(hud.top - c.top - 80);
    this.container.style.setProperty('--info-top', `${Math.round(card?.height ? card.bottom - c.top : 0)}px`);
    // a showdown that does not fit there goes to the empty floor at the bottom left
    if (!this.showdown.classList.contains('hidden')) {
      const room = Math.min(c.height, ...floor) - (card?.height ? card.bottom - c.top : 0) - this.lastAction.offsetHeight - (low ? 14 : 36);
      const tooLong = !this.isPhone() && this.isPlaying() && this.showdown.scrollHeight > room;
      // (from your own seat the action bar is at the bottom left)
      this.container.classList.toggle('sd-left', tooLong && !low && !this.povWanted);
      this.container.classList.toggle('sd-none', tooLong && low);
    }
    if (!this.isPlaying()) return; // the Table tab has nothing over the table to keep clear of
    for (const el of this.container.querySelectorAll<HTMLElement>('.play-card, .last-action, .showdown, .act-bar, .pov-bar')) {
      if (getComputedStyle(el).visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width && r.height) this.obstacles.push({ l: r.left - c.left - 6, t: r.top - c.top - 6, r: r.right - c.left + 6, b: r.bottom - c.top + 6 });
    }
  }
  /** the shortest way for a plate out from under them: how far right and down */
  private clearOf(l: number, t: number, r: number, b: number): [number, number] {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    let dx = 0, dy = 0;
    for (let round = 0; round < 3; round++) {
      const o = this.obstacles.find((q) => l + dx < q.r && r + dx > q.l && t + dy < q.b && b + dy > q.t);
      if (!o) return [dx, dy];
      const ways: [number, number][] = [[o.l - (r + dx), 0], [o.r - (l + dx), 0], [0, o.t - (b + dy)], [0, o.b - (t + dy)]];
      const ok = ways.filter(([x, y]) => l + dx + x >= 0 && r + dx + x <= w && t + dy + y >= 0 && b + dy + y <= h);
      const best = ok.sort((p, q) => Math.abs(p[0]) + Math.abs(p[1]) - Math.abs(q[0]) - Math.abs(q[1]))[0];
      if (!best) return [dx, dy];
      dx += best[0];
      dy += best[1];
    }
    return [dx, dy];
  }

  /**
   * A slow graphics card: fewer pixels rather than a stuttering table. Many devices stop at 30 frames
   * a second to save power, whatever is drawn, so only clearly less counts as slow; and when fewer
   * pixels do not help, drawing was not the reason: the sharp picture comes back for good.
   */
  private slowSince = 0;
  private frames = 0;
  private framesFrom = 0;
  private speedTrial?: { fps: number; ratio: number };
  private speedDone = false;
  private watchSpeed(now: number) {
    if (this.speedDone) return;
    this.frames++;
    if (now - this.framesFrom < 2000) return;
    const fps = (this.frames * 1000) / (now - this.framesFrom);
    const gap = now - this.framesFrom > 4000; // the page was hidden or busy: says nothing
    this.frames = 0;
    this.framesFrom = now;
    if (gap) return;
    const use = (ratio: number) => { this.pixelRatio = ratio; this.renderer.setPixelRatio(ratio); this.resize(); };
    if (this.speedTrial) {
      const { fps: before, ratio } = this.speedTrial;
      this.speedTrial = undefined;
      if (fps < before * 1.12) { this.speedDone = true; use(ratio); return; }
    }
    if (fps >= 23) { this.slowSince = 0; return; }
    // slow for four seconds running
    if (++this.slowSince < 2 || this.pixelRatio <= 0.75) return;
    this.slowSince = 0;
    this.speedTrial = { fps, ratio: this.pixelRatio };
    use(Math.max(0.75, this.pixelRatio * 0.75));
  }

  /** full and compact plate heights; the parts a compact plate hides are measured while shown */
  private measurePlate(sv: SeatView) {
    const compact = sv.label.classList.contains('compact');
    const owner = sv.el.owner.parentElement!;
    if (!compact) {
      sv.hideableH = owner.offsetHeight + sv.el.badges.offsetHeight;
    }
    const last = sv.el.timer.parentElement!;
    const bottom = last.offsetTop + last.offsetHeight;
    // half the width of what is drawn: the one-line pill on the Play screen, else the plate
    const pill = sv.label.querySelector<HTMLElement>('.sl-pill');
    sv.halfW = (pill?.offsetWidth || sv.el.bot.parentElement!.offsetWidth || 120) / 2;
    sv.plateH = compact ? bottom + sv.hideableH : bottom;
    sv.compactH = compact ? bottom : bottom - sv.hideableH;
  }

  private frame() {
    const now = performance.now();
    this.frameNo++;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.tweens.tick(now / 1000);
    for (const sv of this.seats) sv.character?.update(dt);
    this.walkRail(dt);
    if (this.showdownHand && now - this.showdownAt > SHOWDOWN_MS) this.hideShowdown();
    if (!this.active) return;
    this.watchSpeed(now);
    if (this.frameNo % 10 === 0) this.followSeat();
    if (!this.updatePov(dt)) {
      this.runGlide(dt);
      this.controls.update();
      this.clampPan(dt);
    } else this.glide = undefined;
    this.updateHeld();
    if (this.frameNo % 10 === 0) this.liftTo = this.liftGoal();
    if (this.liftNow !== this.liftTo) {
      const d = this.liftTo - this.liftNow;
      this.liftNow = Math.abs(d) < 0.002 ? this.liftTo : this.liftNow + d * Math.min(1, dt * 3);
      this.applyLift();
    }

    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const wall = Date.now();
    const head = new THREE.Vector3();
    const narrow = this.isPhone();
    // which way the camera looks from, across the floor: seats on that side are the near ones
    const camX = this.camera.position.x - this.controls.target.x, camZ = this.camera.position.z - this.controls.target.z;
    const camLen = Math.hypot(camX, camZ) || 1;
    // the Play screen on a computer: every plate above its head (Alper's choice)
    const playing = !narrow && this.isPlaying();
    if (now - this.measuredAt > 200) this.measureObstacles();
    const aside = Math.min(1, dt * 9);
    for (const sv of this.seats) {
      // the nearest seats' plates go below them, as their heads cover the table; on phones the side
      // seats too, otherwise their plates collide with the far seats. Turning the view changes
      // which seats those are. From your own seat every plate goes above its head.
      const near = (Math.cos(sv.angle) * camX + Math.sin(sv.angle) * camZ) / camLen;
      const below = this.povMix < 0.5 && !playing && (near > 0.8 || ((narrow || w < 700) && Math.abs(near) < 0.5));
      sv.label.classList.toggle('below', below);
      if (below) {
        head.copy(sv.charPos).multiplyScalar(1.08).setY(0.02);
        this.project(head, sv.label, w, h, w < 900 ? 54 : 78);
      } else {
        // the plate's height changes only with its content: measure it now and then
        if (this.frameNo % 15 === sv.seat) this.measurePlate(sv);
        this.placeAbove(sv, w, h, w < 900 ? 54 : 78, aside);
      }
      if (below) sv.dx = sv.dy = 0;
      // your own plate would sit on your nose
      if (this.povMix > 0.35 && sv === this.povSeat) sv.label.style.visibility = 'hidden';
      if (sv.turnDeadline > wall) {
        // somebody alone with the bots has minutes: only the last half minute is counted down
        const total = Math.min(RUSH_MS, sv.turnDeadline - sv.turnStart);
        const frac = (sv.turnDeadline - wall) / total;
        sv.label.classList.toggle('rush', frac <= 1);
        sv.el.timer.style.width = `${Math.min(1, frac) * 100}%`;
        sv.el.timer.parentElement!.classList.toggle('low', frac < 0.3);
      }
      if (sv.actionUntil && now > sv.actionUntil) {
        sv.el.action.classList.remove('show');
        sv.label.classList.remove('acting');
        sv.actionUntil = 0;
      }
      if (sv.bet > 0) {
        sv.betLabel.textContent = fmt(sv.bet);
        sv.betLabel.classList.remove('hidden');
        this.project(this.tmp.copy(sv.betPos).setY(TABLE_Y), sv.betLabel, w, h);
      } else sv.betLabel.classList.add('hidden');
    }
    for (const f of this.rail.values()) {
      f.character.headWorld(head);
      head.y += 0.3;
      const p = this.toScreen(head, w, h);
      f.label.style.transform = `translate(calc(${p.x}px - 50%), calc(${p.y}px - 100%))`;
      f.label.style.visibility = p.hidden ? 'hidden' : '';
    }
    // (from your own seat it would lie over your cards, and on a phone turned sideways under the
    // action bar: there the board box says it)
    const pot = playing && (this.povMix > 0.5 || window.innerHeight <= 500) ? 0 : this.isPlaying() ? this.potTotal : this.potAmount;
    if (pot > 0) {
      this.potLabel.textContent = 'Pot ' + fmt(pot);
      this.potLabel.classList.remove('hidden');
      // the Play screen on a computer: on the felt between the board and the camera, not above
      // the chips, where it covers the board
      this.potLabel.classList.toggle('front', playing);
      this.project(playing ? this.tmpPot.set((camX / camLen) * 1.25, TABLE_Y, (camZ / camLen) * 1.25) : POT_POS.clone().setY(TABLE_Y), this.potLabel, w, h);
    } else this.potLabel.classList.add('hidden');

    this.renderer.render(this.scene, this.camera);
  }
}
