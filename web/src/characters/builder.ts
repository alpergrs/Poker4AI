import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { Acc, CharDef, HairStyle, Outfit } from './defs';
import { flagMaterial, plaidMaterial } from '../scene/textures';

export const HIP = 0.82;
export const TORSO = 0.5;

export interface Limb { upper: THREE.Group; lower: THREE.Group }
export interface Rig {
  root: THREE.Group;
  body: THREE.Group;
  torso: THREE.Group;
  head: THREE.Group;
  armL: Limb;
  armR: Limb;
  legL?: Limb;
  legR?: Limb;
  tail: THREE.Group[];
  wings: THREE.Group[];
  floating: boolean;
}

// ---------- helpers
const matCache = new Map<string, THREE.MeshStandardMaterial>();
interface MatOpts { rough?: number; metal?: number; emissive?: boolean; opacity?: number; smooth?: boolean }
function mat(color: number, o: MatOpts = {}) {
  const key = [color, o.rough, o.metal, o.emissive, o.opacity, o.smooth].join('|');
  let m = matCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      color,
      roughness: o.rough ?? 0.78,
      metalness: o.metal ?? 0,
      // smooth shading everywhere: the characters read soft, not faceted (o.smooth is kept for callers)
      flatShading: false,
      emissive: o.emissive ? color : 0x000000,
      emissiveIntensity: o.emissive ? 1.2 : 0,
      transparent: o.opacity !== undefined,
      opacity: o.opacity ?? 1,
      depthWrite: o.opacity === undefined || o.opacity > 0.6,
    });
    matCache.set(key, m);
  }
  return m;
}

function add(parent: THREE.Object3D, geo: THREE.BufferGeometry, material: THREE.Material | THREE.Material[], x = 0, y = 0, z = 0): THREE.Mesh {
  const me = new THREE.Mesh(geo, material);
  me.position.set(x, y, z);
  me.castShadow = true;
  me.receiveShadow = true;
  parent.add(me);
  return me;
}

// Shapes get about twice the segments the call asks for, so curves stay round with smooth shading,
// and boxes get rounded edges.
const sphere = (r: number, w = 10, h = 8) => new THREE.SphereGeometry(r, Math.max(18, w * 2), Math.max(12, h * 2));
const cyl = (rt: number, rb: number, h: number, s = 8) => new THREE.CylinderGeometry(rt, rb, h, Math.max(18, s * 2));
const box = (x: number, y: number, z: number) => new RoundedBoxGeometry(x, y, z, 3, Math.min(x, y, z) * 0.22);
const cap = (r: number, theta: number) => new THREE.SphereGeometry(r, 56, 28, 0, Math.PI * 2, 0, theta);

function shade(color: number, f: number) {
  return new THREE.Color(color).multiplyScalar(f).getHex();
}

const DARK = 0x1b1b1f;
const WHITE = 0xf2f2f2;

// ---------- base humanoid
interface BodyOpts {
  skin: THREE.Material;
  top: THREE.Material;
  sleeve?: THREE.Material;
  forearm?: THREE.Material;
  hands?: THREE.Material;
  bottom: THREE.Material;
  shin?: THREE.Material;
  shoes?: THREE.Material;
  torsoTop: number;
  torsoBot: number;
  limbR?: number;
  boxy?: boolean;
  noLegs?: boolean;
  noNeck?: boolean;
}

function humanoid(o: BodyOpts): Rig {
  const root = new THREE.Group();
  const body = new THREE.Group();
  body.position.y = HIP;
  root.add(body);
  const torso = new THREE.Group();
  body.add(torso);
  const lr = o.limbR ?? 0.062;

  if (o.boxy) add(torso, box(o.torsoTop * 2, TORSO, o.torsoTop * 1.3), o.top, 0, TORSO / 2, 0);
  else add(torso, cyl(o.torsoTop, o.torsoBot, TORSO, 9), o.top, 0, TORSO / 2, 0).scale.z = 0.66;
  if (!o.noNeck) add(torso, cyl(0.065, 0.075, 0.1, 7), o.skin, 0, TORSO + 0.03, 0);

  const head = new THREE.Group();
  head.position.y = TORSO + 0.06;
  torso.add(head);

  const arm = (side: number): Limb => {
    const upper = new THREE.Group();
    upper.position.set(side * (o.torsoTop + 0.045), TORSO - 0.07, 0);
    torso.add(upper);
    add(upper, sphere(lr + 0.018, 8, 6), o.sleeve ?? o.top);
    add(upper, cyl(lr + 0.01, lr, 0.27, 7), o.sleeve ?? o.top, 0, -0.135, 0);
    const lower = new THREE.Group();
    lower.position.y = -0.27;
    upper.add(lower);
    add(lower, cyl(lr, lr - 0.008, 0.24, 7), o.forearm ?? o.skin, 0, -0.12, 0);
    add(lower, sphere(0.056, 8, 6), o.hands ?? o.skin, 0, -0.27, 0);
    return { upper, lower };
  };
  const armL = arm(1);
  const armR = arm(-1);

  let legL: Limb | undefined;
  let legR: Limb | undefined;
  if (!o.noLegs) {
    add(body, cyl(o.torsoBot, o.torsoBot * 0.92, 0.12, 9), o.bottom, 0, -0.02, 0).scale.z = 0.66;
    const leg = (side: number): Limb => {
      const upper = new THREE.Group();
      upper.position.set(side * 0.1, 0, 0);
      body.add(upper);
      add(upper, cyl(0.085, 0.07, 0.42, 7), o.bottom, 0, -0.21, 0);
      const lower = new THREE.Group();
      lower.position.y = -0.42;
      upper.add(lower);
      add(lower, cyl(0.068, 0.058, 0.36, 7), o.shin ?? o.bottom, 0, -0.18, 0);
      add(lower, box(0.11, 0.07, 0.21), o.shoes ?? mat(DARK), 0, -0.37, 0.045);
      return { upper, lower };
    };
    legL = leg(1);
    legR = leg(-1);
  }
  return { root, body, torso, head, armL, armR, legL, legR, tail: [], wings: [], floating: false };
}

/** z of the torso's front surface at height y (torso-local) */
function frontZ(o: { torsoTop: number; torsoBot: number }, y: number) {
  return (o.torsoBot + (o.torsoTop - o.torsoBot) * (y / TORSO)) * 0.66 + 0.006;
}

// ---------- heads
function humanFace(head: THREE.Group, skin: THREE.Material, brow: THREE.Material, eye = DARK) {
  add(head, sphere(0.2, 14, 12), skin, 0, 0.19, 0).scale.set(1, 1.06, 0.96);
  for (const s of [1, -1]) {
    add(head, sphere(0.026, 8, 6), mat(eye, { rough: 0.3 }), s * 0.072, 0.21, 0.172);
    add(head, sphere(0.009, 6, 4), mat(WHITE, { emissive: true }), s * 0.064, 0.22, 0.194);
    add(head, box(0.065, 0.016, 0.016), brow, s * 0.075, 0.262, 0.176).rotation.z = s * 0.08;
    add(head, sphere(0.042, 6, 5), skin, s * 0.197, 0.19, 0);
  }
  add(head, sphere(0.03, 6, 5), skin, 0, 0.165, 0.192);
  add(head, box(0.07, 0.014, 0.012), mat(0x7a2e2e), 0, 0.112, 0.18);
}

function hair(head: THREE.Group, style: HairStyle, color: number) {
  const h = new THREE.Group();
  h.position.y = 0.19;
  head.add(h);
  const m = mat(color, { rough: style === 'slick' ? 0.25 : 0.85 });
  const top = (r = 0.214, theta = Math.PI * 0.45, tilt = -0.32) => {
    const c = add(h, cap(r, theta), m);
    c.rotation.x = tilt;
    return c;
  };
  switch (style) {
    case 'short': top(); break;
    case 'slick': top(0.212, Math.PI * 0.47, -0.4); break;
    case 'buzz': top(0.205, Math.PI * 0.47, -0.38); break;
    case 'spiky':
      top();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const c = add(h, new THREE.ConeGeometry(0.05, 0.14, 5), m, Math.cos(a) * 0.1, 0.2, Math.sin(a) * 0.1 - 0.02);
        c.rotation.set(Math.sin(a) * 0.6, 0, -Math.cos(a) * 0.6);
      }
      break;
    case 'long':
      top(0.218, Math.PI * 0.5);
      add(h, box(0.38, 0.46, 0.09), m, 0, -0.12, -0.14);
      for (const s of [1, -1]) add(h, box(0.06, 0.34, 0.14), m, s * 0.19, -0.08, -0.03);
      break;
    case 'bob':
      top(0.228, Math.PI * 0.5);
      add(h, box(0.43, 0.24, 0.13), m, 0, -0.05, -0.13);
      for (const s of [1, -1]) add(h, box(0.07, 0.24, 0.22), m, s * 0.2, -0.05, -0.01);
      add(h, box(0.34, 0.06, 0.06), m, 0, 0.14, 0.15).rotation.x = -0.3;
      break;
    case 'afro':
      add(h, sphere(0.275, 12, 10), m, 0, 0.12, -0.1);
      break;
    case 'quiff':
      top();
      add(h, box(0.22, 0.09, 0.17), m, 0, 0.2, 0.08).rotation.x = -0.45;
      break;
    case 'ponytail':
      top(0.216, Math.PI * 0.48);
      add(h, sphere(0.07, 8, 6), m, 0, 0.06, -0.21);
      add(h, new THREE.ConeGeometry(0.065, 0.3, 14), m, 0, -0.12, -0.25).rotation.x = Math.PI + 0.25;
      break;
    case 'undercut':
      top(0.204, Math.PI * 0.46, -0.38);
      add(h, box(0.3, 0.08, 0.32), mat(shade(color, 1.25)), 0.05, 0.2, 0.0).rotation.z = -0.3;
      break;
    case 'bun':
      top();
      add(h, sphere(0.09, 8, 6), m, 0, 0.21, -0.12);
      break;
  }
}

function accessories(rig: Rig, list: Acc[], t: { torsoTop: number; torsoBot: number }, hairColor = 0x2b1b12) {
  const beardMat = mat(hairColor);
  const hc = new THREE.Group(); // head-centre space
  hc.position.y = 0.19;
  rig.head.add(hc);
  const gold = mat(0xd4a52a, { metal: 0.8, rough: 0.3 });
  for (const a of list) {
    const [kind, flag] = a.split(':') as [string, string | undefined];
    switch (kind) {
      case 'glasses':
        for (const s of [1, -1]) add(hc, new THREE.TorusGeometry(0.042, 0.008, 12, 28), mat(0x222222, { rough: 0.3 }), s * 0.072, 0.02, 0.2);
        add(hc, box(0.06, 0.01, 0.01), mat(0x222222), 0, 0.025, 0.205);
        break;
      case 'sunglasses':
        for (const s of [1, -1]) add(hc, box(0.085, 0.05, 0.02), mat(0x0c0c0e, { rough: 0.1, metal: 0.4 }), s * 0.074, 0.02, 0.195);
        add(hc, box(0.19, 0.012, 0.012), mat(0x0c0c0e), 0, 0.04, 0.2);
        break;
      case 'beard': {
        const b = add(hc, new THREE.SphereGeometry(0.188, 24, 16, 0, Math.PI * 2, Math.PI * 0.6, Math.PI * 0.32), beardMat, 0, -0.01, 0.025);
        b.scale.set(1.02, 1.2, 1);
        for (const s of [1, -1]) add(hc, box(0.06, 0.022, 0.03), beardMat, s * 0.032, -0.05, 0.19).rotation.z = s * -0.2;
        break;
      }
      case 'mustache':
        for (const s of [1, -1]) add(hc, box(0.065, 0.022, 0.03), mat(0x111111), s * 0.03, -0.048, 0.19).rotation.z = s * -0.25;
        break;
      case 'earrings':
        for (const s of [1, -1]) add(hc, sphere(0.02, 6, 5), gold, s * 0.2, -0.06, 0.01);
        break;
      case 'cap': {
        add(hc, cap(0.222, Math.PI * 0.46), mat(0x1d3557), 0, 0.005, 0).rotation.x = -0.15;
        add(hc, box(0.22, 0.016, 0.15), mat(0x1d3557), 0, 0.085, 0.2).rotation.x = 0.12;
        break;
      }
      case 'beanie':
        add(hc, cap(0.224, Math.PI * 0.5), mat(0x2e4a3a), 0, 0.02, 0).rotation.x = -0.25;
        add(hc, new THREE.TorusGeometry(0.212, 0.03, 12, 36), mat(0x2e4a3a), 0, 0.06, -0.015).rotation.x = Math.PI / 2 - 0.25;
        break;
      case 'headphones':
        add(hc, new THREE.TorusGeometry(0.225, 0.018, 12, 32, Math.PI), mat(0x222222, { rough: 0.3 }), 0, 0, 0);
        for (const s of [1, -1]) add(hc, cyl(0.06, 0.06, 0.05, 12), mat(0xe85d75, { rough: 0.4 }), s * 0.215, 0, 0).rotation.z = Math.PI / 2;
        break;
      case 'tie':
        add(rig.torso, box(0.055, 0.3, 0.012), mat(0x8a1c1c), 0, TORSO - 0.2, frontZ(t, TORSO - 0.2));
        add(rig.torso, box(0.07, 0.05, 0.02), mat(0x8a1c1c), 0, TORSO - 0.04, frontZ(t, TORSO - 0.04));
        break;
      case 'bowtie':
        for (const s of [1, -1]) add(rig.torso, new THREE.ConeGeometry(0.04, 0.08, 4), mat(0xb3122e), s * 0.04, TORSO - 0.02, frontZ(t, TORSO) + 0.02).rotation.z = s * Math.PI / 2;
        break;
      case 'chain':
        add(rig.torso, new THREE.TorusGeometry(0.12, 0.013, 12, 36), gold, 0, TORSO - 0.06, 0.06).rotation.x = Math.PI / 2 - 0.55;
        break;
      case 'scarf': {
        const fm = flagMaterial(flag!);
        add(rig.torso, new THREE.TorusGeometry(0.12, 0.05, 16, 36), fm, 0, TORSO + 0.005, 0).rotation.x = Math.PI / 2;
        const tail = add(rig.torso, box(0.08, 0.28, 0.025), flagMaterial(flag!, true), 0.07, TORSO - 0.16, frontZ(t, TORSO - 0.16) + 0.01);
        tail.rotation.z = 0.08;
        break;
      }
      case 'pin': {
        const p = add(rig.torso, cyl(0.04, 0.04, 0.012, 16), flagMaterial(flag!, true), -0.1, TORSO - 0.14, frontZ(t, TORSO - 0.14) + 0.004);
        p.rotation.x = Math.PI / 2;
        break;
      }
      case 'bandana':
        add(hc, new THREE.TorusGeometry(0.206, 0.03, 12, 44), flagMaterial(flag!), 0, 0.075, 0).rotation.x = Math.PI / 2 - 0.25;
        break;
    }
  }
}

function outfitMaterials(outfit: Outfit, v: number, skin: THREE.Material) {
  const top = outfit === 'flannel' ? plaidMaterial(v) : mat(v);
  switch (outfit) {
    case 'tee': return { top, sleeve: top, forearm: skin };
    case 'dress': return { top, sleeve: skin, forearm: skin };
    default: return { top, sleeve: top, forearm: top };
  }
}

// ---------- kinds
function buildHuman(d: CharDef, v: number): Rig {
  const skin = mat(d.skin);
  const sizes = { slim: [0.2, 0.17], regular: [0.225, 0.19], broad: [0.265, 0.215] }[d.build ?? 'regular'];
  const t = { torsoTop: sizes[0], torsoBot: d.gender === 'female' ? sizes[1] * 0.92 : sizes[1] };
  const om = outfitMaterials(d.outfit, v, skin);
  const dress = d.outfit === 'dress';
  const rig = humanoid({ ...t, skin, ...om, bottom: dress ? skin : mat(d.bottom), shoes: mat(dress ? 0x18191c : 0x2a2a2e) });
  if (dress) add(rig.body, cyl(t.torsoBot * 1.02, 0.31, 0.44, 10), om.top, 0, -0.2, 0).scale.z = 0.8;

  if (d.outfit === 'suit') {
    add(rig.torso, box(0.12, 0.34, 0.012), mat(WHITE), 0, TORSO - 0.17, frontZ(t, TORSO - 0.17) - 0.002);
    for (const s of [1, -1]) add(rig.torso, box(0.06, 0.26, 0.016), mat(shade(v, 0.75)), s * 0.07, TORSO - 0.15, frontZ(t, TORSO - 0.15) + 0.004).rotation.z = s * 0.25;
  } else if (d.outfit === 'jacket') {
    add(rig.torso, box(0.1, 0.42, 0.012), mat(v === 0xf5f5f5 ? 0x2b2b2b : 0xeeeeee), 0, TORSO / 2, frontZ(t, TORSO / 2));
  } else if (d.outfit === 'hoodie') {
    add(rig.torso, new THREE.TorusGeometry(0.13, 0.05, 12, 28), om.top, 0, TORSO - 0.01, -0.04).rotation.x = Math.PI / 2 + 0.4;
    add(rig.torso, box(0.24, 0.1, 0.02), mat(shade(v, 0.8)), 0, 0.13, frontZ(t, 0.13));
  }

  const brow = mat(d.hair?.color ?? DARK);
  humanFace(rig.head, skin, brow);
  if (d.hair) hair(rig.head, d.hair.style, d.hair.color);
  accessories(rig, d.acc, t, d.hair?.color);
  return rig;
}

function buildRobot(v: number): Rig {
  const paint = mat(v, { rough: 0.35, metal: 0.55 });
  const dark = mat(0x2a2f36, { rough: 0.45, metal: 0.5 });
  const glow = mat(0x40e0ff, { emissive: true });
  const t = { torsoTop: 0.23, torsoBot: 0.23 };
  const rig = humanoid({ ...t, skin: dark, top: paint, sleeve: dark, forearm: paint, hands: dark, bottom: dark, shin: paint, shoes: paint, boxy: true });
  add(rig.head, box(0.36, 0.3, 0.3), paint, 0, 0.18, 0);
  add(rig.head, box(0.29, 0.1, 0.02), dark, 0, 0.2, 0.152);
  for (const s of [1, -1]) {
    add(rig.head, box(0.07, 0.035, 0.02), glow, s * 0.07, 0.2, 0.163);
    add(rig.head, cyl(0.05, 0.05, 0.04, 10), dark, s * 0.19, 0.18, 0).rotation.z = Math.PI / 2;
  }
  add(rig.head, box(0.14, 0.02, 0.02), dark, 0, 0.09, 0.152);
  add(rig.head, cyl(0.012, 0.012, 0.14, 6), dark, 0, 0.4, 0);
  add(rig.head, sphere(0.032, 8, 6), mat(0xff4d4d, { emissive: true }), 0, 0.48, 0);
  add(rig.torso, box(0.2, 0.12, 0.02), dark, 0, 0.32, 0.155);
  for (let i = 0; i < 3; i++) add(rig.torso, box(0.03, 0.03, 0.01), mat([0x40e0ff, 0x7dff6b, 0xffd23f][i], { emissive: true }), -0.06 + i * 0.06, 0.32, 0.168);
  return rig;
}

function buildAlien(v: number): Rig {
  const skin = mat(v);
  const suit = mat(0xb8c2cc, { rough: 0.35, metal: 0.4 });
  const t = { torsoTop: 0.19, torsoBot: 0.16 };
  const rig = humanoid({ ...t, skin, top: suit, sleeve: suit, forearm: skin, bottom: suit, shoes: mat(0x5c6670), limbR: 0.05 });
  add(rig.head, sphere(0.2, 14, 12), skin, 0, 0.22, 0).scale.set(1.08, 1.25, 1);
  for (const s of [1, -1]) {
    const e = add(rig.head, sphere(0.065, 10, 8), mat(0x050505, { rough: 0.1, smooth: true }), s * 0.085, 0.24, 0.155);
    e.scale.set(1, 0.6, 0.45);
    e.rotation.z = s * 0.45;
    add(rig.head, cyl(0.008, 0.008, 0.16, 5), skin, s * 0.07, 0.5, -0.02).rotation.z = s * -0.35;
    add(rig.head, sphere(0.03, 8, 6), mat(0xfff36b, { emissive: true }), s * 0.1, 0.58, -0.02);
  }
  add(rig.head, box(0.05, 0.01, 0.01), mat(0x1d3a12), 0, 0.12, 0.18);
  add(rig.torso, box(0.12, 0.06, 0.012), mat(v, { emissive: true }), 0, 0.33, frontZ(t, 0.33));
  return rig;
}

function buildSkeleton(d: CharDef, v: number): Rig {
  const bone = mat(0xeeeadc, { rough: 0.6 });
  const t = { torsoTop: 0.2, torsoBot: 0.16 };
  const rig = humanoid({ ...t, skin: bone, top: mat(v), sleeve: bone, forearm: bone, hands: bone, bottom: mat(0x1a1a1a), shin: bone, shoes: mat(0x111111), limbR: 0.038 });
  add(rig.head, sphere(0.19, 12, 10), bone, 0, 0.22, 0).scale.set(1, 1.05, 1);
  add(rig.head, box(0.2, 0.08, 0.15), bone, 0, 0.07, 0.04);
  const black = mat(0x0a0a0a);
  for (const s of [1, -1]) add(rig.head, sphere(0.048, 8, 6), black, s * 0.07, 0.22, 0.15);
  add(rig.head, new THREE.ConeGeometry(0.02, 0.04, 3), black, 0, 0.16, 0.18).rotation.x = Math.PI;
  for (let i = -2; i <= 2; i++) add(rig.head, box(0.018, 0.03, 0.01), black, i * 0.032, 0.08, 0.116);
  add(rig.torso, box(0.08, TORSO - 0.08, 0.015), mat(0xeeeadc), 0, TORSO / 2, frontZ(t, TORSO / 2));
  for (let i = 0; i < 3; i++) add(rig.torso, box(0.25 - i * 0.03, 0.02, 0.02), bone, 0, 0.36 - i * 0.07, frontZ(t, 0.36 - i * 0.07));
  accessories(rig, d.acc, t);
  return rig;
}

function chainTail(parent: THREE.Object3D, m: THREE.Material, n: number, r0: number, len: number, start: THREE.Vector3): THREE.Group[] {
  const segs: THREE.Group[] = [];
  let p: THREE.Object3D = parent;
  for (let i = 0; i < n; i++) {
    const g = new THREE.Group();
    if (i === 0) g.position.copy(start);
    else g.position.y = len;
    g.rotation.x = i === 0 ? -2.2 : 0.22;
    p.add(g);
    const r = r0 * (1 - i / (n + 1));
    add(g, cyl(r * 0.85, r, len, 7), m, 0, len / 2, 0);
    segs.push(g);
    p = g;
  }
  return segs;
}

function buildCat(v: number): Rig {
  const fur = mat(v);
  const light = mat(0xf6efe2);
  const t = { torsoTop: 0.2, torsoBot: 0.18 };
  const hoodie = mat(0x3a6ea5);
  const rig = humanoid({ ...t, skin: fur, top: hoodie, sleeve: hoodie, forearm: fur, bottom: mat(0x2b3a55), shoes: fur });
  add(rig.head, sphere(0.2, 14, 12), fur, 0, 0.19, 0).scale.set(1.08, 0.98, 0.96);
  add(rig.head, sphere(0.085, 10, 8), light, 0, 0.13, 0.15).scale.set(1.25, 0.8, 0.8);
  add(rig.head, sphere(0.022, 6, 5), mat(0xe98aa4), 0, 0.16, 0.218);
  for (const s of [1, -1]) {
    const ear = add(rig.head, new THREE.ConeGeometry(0.075, 0.14, 4), fur, s * 0.12, 0.37, -0.01);
    ear.rotation.z = s * -0.35;
    const inner = add(rig.head, new THREE.ConeGeometry(0.04, 0.08, 4), mat(0xe98aa4), s * 0.115, 0.36, 0.02);
    inner.rotation.z = s * -0.35;
    const eye = add(rig.head, sphere(0.034, 8, 6), mat(0x7bd84a, { rough: 0.2 }), s * 0.075, 0.22, 0.165);
    eye.scale.set(1, 1.2, 0.6);
    add(rig.head, box(0.008, 0.045, 0.01), mat(0x050505), s * 0.075, 0.22, 0.186);
    for (let k = -1; k <= 1; k++) add(rig.head, box(0.13, 0.004, 0.004), mat(0xffffff), s * 0.16, 0.14 + k * 0.022, 0.15).rotation.z = s * k * 0.15;
  }
  add(rig.torso, new THREE.TorusGeometry(0.13, 0.05, 12, 28), hoodie, 0, TORSO - 0.01, -0.04).rotation.x = Math.PI / 2 + 0.4;
  rig.tail = chainTail(rig.body, fur, 6, 0.04, 0.12, new THREE.Vector3(0, 0.02, -0.14));
  return rig;
}

function buildWizard(d: CharDef, v: number): Rig {
  const skin = mat(d.skin);
  const robe = mat(v);
  const t = { torsoTop: 0.22, torsoBot: 0.22 };
  const rig = humanoid({ ...t, skin, top: robe, sleeve: robe, forearm: robe, bottom: robe, shoes: mat(0x3a2a1a) });
  add(rig.body, cyl(0.22, 0.34, 0.6, 10), robe, 0, -0.28, 0).scale.z = 0.8;
  add(rig.torso, box(0.06, TORSO, 0.012), mat(0xe8c66a, { metal: 0.6, rough: 0.3 }), 0, TORSO / 2, frontZ(t, TORSO / 2));
  humanFace(rig.head, skin, mat(0xeeeeee));
  hair(rig.head, 'long', 0xe8e8e8);
  const white = mat(0xf2f2f2);
  add(rig.head, new THREE.ConeGeometry(0.15, 0.42, 16), white, 0, -0.05, 0.12).rotation.x = Math.PI - 0.25;
  for (const s of [1, -1]) add(rig.head, box(0.08, 0.03, 0.04), white, s * 0.04, 0.13, 0.19).rotation.z = s * -0.3;
  add(rig.head, cyl(0.33, 0.33, 0.02, 16), mat(shade(v, 0.7)), 0, 0.35, 0);
  const hat = add(rig.head, new THREE.ConeGeometry(0.2, 0.5, 20), mat(shade(v, 0.7)), 0, 0.6, -0.04);
  hat.rotation.x = -0.25;
  const star = mat(0xffe066, { emissive: true });
  for (const [x, y, z] of [[0.06, 0.5, 0.12], [-0.07, 0.62, 0.06], [0.03, 0.72, 0.03]]) add(rig.head, new THREE.OctahedronGeometry(0.025), star, x, y, z);
  return rig;
}

function buildGhost(v: number): Rig {
  const sheet = mat(v, { opacity: 0.88, rough: 0.6, smooth: true });
  const t = { torsoTop: 0.25, torsoBot: 0.33 };
  const rig = humanoid({ ...t, skin: sheet, top: sheet, sleeve: sheet, forearm: sheet, hands: sheet, bottom: sheet, noLegs: true, noNeck: true, limbR: 0.05 });
  rig.torso.clear();
  const g = new THREE.CylinderGeometry(0.25, 0.34, 0.85, 32, 2, true);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    if (pos.getY(i) < -0.4) pos.setY(i, pos.getY(i) + 0.05 * Math.sin(6 * Math.atan2(pos.getX(i), pos.getZ(i))));
  }
  g.computeVertexNormals();
  const s = add(rig.torso, g, sheet, 0, 0.13, 0);
  (s.material as THREE.Material).side = THREE.DoubleSide;
  rig.torso.add(rig.head, rig.armL.upper, rig.armR.upper);
  rig.head.position.y = TORSO + 0.03;
  add(rig.head, sphere(0.255, 16, 12), sheet, 0, 0.05, 0);
  const black = mat(0x111111, { smooth: true });
  for (const k of [1, -1]) add(rig.head, sphere(0.04, 10, 8), black, k * 0.08, 0.09, 0.22).scale.set(1, 1.4, 0.5);
  add(rig.head, new THREE.TorusGeometry(0.028, 0.012, 12, 24), black, 0, -0.01, 0.235);
  rig.floating = true;
  return rig;
}

function buildAstronaut(v: number): Rig {
  const suit = mat(0xf0f0f0, { rough: 0.6 });
  const accent = mat(v);
  const t = { torsoTop: 0.24, torsoBot: 0.21 };
  const rig = humanoid({ ...t, skin: suit, top: suit, sleeve: suit, forearm: suit, hands: accent, bottom: suit, shoes: mat(0x8a8f99), limbR: 0.075 });
  humanFace(rig.head, mat(0xd8a07a), mat(0x3a2314));
  hair(rig.head, 'short', 0x3a2314);
  add(rig.head, sphere(0.285, 18, 14), mat(0xcfe8ff, { opacity: 0.22, rough: 0.05, metal: 0.2, smooth: true }), 0, 0.2, 0);
  const visor = add(rig.head, new THREE.SphereGeometry(0.29, 36, 16, Math.PI / 2 - 1.0, 2.0, Math.PI * 0.12, Math.PI * 0.28), mat(0xd4a017, { metal: 0.9, rough: 0.15, smooth: true }), 0, 0.2, 0);
  (visor.material as THREE.Material).side = THREE.DoubleSide;
  add(rig.torso, new THREE.TorusGeometry(0.16, 0.04, 16, 36), accent, 0, TORSO + 0.02, 0).rotation.x = Math.PI / 2;
  add(rig.torso, box(0.18, 0.12, 0.03), accent, 0, 0.3, frontZ(t, 0.3) + 0.01);
  for (let i = 0; i < 3; i++) add(rig.torso, box(0.03, 0.03, 0.01), mat([0x40e0ff, 0x7dff6b, 0xff4d4d][i], { emissive: true }), -0.05 + i * 0.05, 0.3, frontZ(t, 0.3) + 0.027);
  add(rig.torso, box(0.36, 0.42, 0.16), suit, 0, 0.26, -0.2);
  for (const arm of [rig.armL, rig.armR]) add(arm.upper, cyl(0.082, 0.082, 0.04, 8), accent, 0, -0.27, 0);
  return rig;
}

function buildDragon(v: number): Rig {
  const scale = mat(v);
  const belly = mat(0xf0d38a);
  const horn = mat(0xf4ecd8);
  const t = { torsoTop: 0.23, torsoBot: 0.21 };
  const rig = humanoid({ ...t, skin: scale, top: scale, sleeve: scale, forearm: scale, bottom: scale, shoes: mat(shade(v, 0.6)) });
  add(rig.torso, box(0.22, 0.4, 0.02), belly, 0, 0.23, frontZ(t, 0.23));
  for (let i = 0; i < 4; i++) add(rig.torso, box(0.2, 0.012, 0.012), mat(0xc8a860), 0, 0.08 + i * 0.1, frontZ(t, 0.08 + i * 0.1) + 0.012);
  add(rig.head, sphere(0.19, 12, 10), scale, 0, 0.2, 0);
  const snout = add(rig.head, box(0.2, 0.13, 0.2), scale, 0, 0.14, 0.17);
  snout.rotation.x = 0.1;
  for (const s of [1, -1]) {
    add(rig.head, sphere(0.015, 6, 5), mat(0x111111), s * 0.05, 0.18, 0.27);
    const eye = add(rig.head, sphere(0.035, 8, 6), mat(0xffc400, { emissive: true }), s * 0.09, 0.27, 0.13);
    eye.scale.set(1, 0.8, 0.6);
    add(rig.head, box(0.008, 0.04, 0.01), mat(0x050505), s * 0.09, 0.27, 0.152);
    const h = add(rig.head, new THREE.ConeGeometry(0.035, 0.18, 12), horn, s * 0.1, 0.38, -0.08);
    h.rotation.set(-0.6, 0, s * -0.25);
    // wings
    const w = new THREE.Group();
    w.position.set(s * 0.1, TORSO - 0.08, -0.13);
    rig.torso.add(w);
    const shape = new THREE.Shape();
    shape.moveTo(0, 0);
    shape.lineTo(0.5, 0.28);
    shape.lineTo(0.6, -0.04);
    shape.lineTo(0.42, -0.16);
    shape.lineTo(0.3, -0.06);
    shape.lineTo(0.17, -0.2);
    shape.lineTo(0, -0.08);
    const wingMat = mat(shade(v, 0.65));
    const wm = add(w, new THREE.ShapeGeometry(shape), wingMat);
    (wm.material as THREE.Material).side = THREE.DoubleSide;
    wm.scale.x = s;
    w.rotation.y = s * 0.7;
    rig.wings.push(w);
  }
  add(rig.head, box(0.16, 0.012, 0.01), mat(0x3a0a0a), 0, 0.09, 0.27);
  for (let i = 0; i < 4; i++) add(rig.torso, new THREE.ConeGeometry(0.035, 0.08, 4), horn, 0, 0.1 + i * 0.11, -0.15).rotation.x = -1.2;
  rig.tail = chainTail(rig.body, scale, 7, 0.08, 0.13, new THREE.Vector3(0, 0.03, -0.12));
  add(rig.tail[rig.tail.length - 1], new THREE.ConeGeometry(0.05, 0.1, 4), horn, 0, 0.17, 0);
  return rig;
}

export function buildRig(d: CharDef, variant: number): Rig {
  const v = d.variants[((variant % d.variants.length) + d.variants.length) % d.variants.length];
  switch (d.kind) {
    case 'robot': return buildRobot(v);
    case 'alien': return buildAlien(v);
    case 'skeleton': return buildSkeleton(d, v);
    case 'cat': return buildCat(v);
    case 'wizard': return buildWizard(d, v);
    case 'ghost': return buildGhost(v);
    case 'astronaut': return buildAstronaut(v);
    case 'dragon': return buildDragon(v);
    default: return buildHuman(d, v);
  }
}
