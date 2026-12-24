import * as THREE from 'three';
import { buildRig, HIP, type Rig } from './builder';
import { charById, type CharDef } from './defs';

export type Mood = 'idle' | 'thinking' | 'act' | 'fold' | 'win' | 'sleep';

interface Pose {
  torsoX: number;
  headX: number;
  headZ: number;
  // left arm: shoulder pitch, abduction, elbow; right arm the same
  lS: number; lA: number; lE: number;
  rS: number; rA: number; rE: number;
}

// Hands rest on the rail of the table (top at y 0.88, 0.28 to 0.66 in front of the hip).
// The angles were solved for CHAIR_SEAT_Y below and an upright torso (0.06); change them together.
const ON_TABLE = { S: -0.82, A: 0.14, E: -1.1 };
/** shoulder pitch that keeps a resting hand on the rail when the torso leans by torsoX */
const rest = (torsoX: number) => ON_TABLE.S - (torsoX - 0.06);
const both = (torsoX: number) => ({ lS: rest(torsoX), lA: ON_TABLE.A, lE: ON_TABLE.E, rS: rest(torsoX), rA: ON_TABLE.A, rE: ON_TABLE.E });
const SEATED: Record<Mood, Pose> = {
  idle: { torsoX: 0.06, headX: 0, headZ: 0, ...both(0.06) },
  thinking: { torsoX: 0.1, headX: 0.08, headZ: 0.14, ...both(0.1), rS: -1.25, rA: -0.25, rE: -2.25 },
  // lean in and reach to the inner edge of the rail, above it rather than through it
  act: { torsoX: 0.2, headX: 0.12, headZ: 0, ...both(0.2), rS: -1.43, rA: 0.05, rE: -0.29 },
  fold: { torsoX: -0.12, headX: -0.05, headZ: 0, lS: -0.55, lA: -0.42, lE: -1.55, rS: -0.55, rA: -0.42, rE: -1.55 },
  win: { torsoX: -0.06, headX: -0.25, headZ: 0, lS: -2.9, lA: 0.35, lE: -0.3, rS: -2.9, rA: 0.35, rE: -0.3 },
  sleep: { torsoX: 0.2, headX: 0.55, headZ: 0.1, ...both(0.2) },
};
const STANDING_IDLE: Pose = { torsoX: 0, headX: 0, headZ: 0, lS: 0.05, lA: 0.12, lE: -0.18, rS: 0.05, rA: 0.12, rE: -0.18 };

/** seat height: high enough that the shoulders are well above the table (top of the rail 0.88) */
export const CHAIR_SEAT_Y = 0.62;
/** thighs slope down a little, so the knees stay under the table edge at this seat height */
const THIGH_DROP = 0.3;

export class Character {
  readonly object = new THREE.Group();
  readonly def: CharDef;
  readonly rig: Rig;
  private base: Mood = 'idle';
  private temp: Mood | null = null;
  private tempUntil = 0;
  private pose: Pose;
  private phase = Math.random() * 10;
  private time = 0;
  /** standing characters only: legs and arms swing */
  walking = false;
  private stride = 0;

  constructor(characterId: string, variant: number, readonly seated: boolean) {
    this.def = charById(characterId);
    this.rig = buildRig(this.def, variant);
    this.object.add(this.rig.root);
    if (seated) {
      this.rig.root.position.y = this.rig.floating ? CHAIR_SEAT_Y - HIP + 0.12 : CHAIR_SEAT_Y - HIP;
      for (const leg of [this.rig.legL, this.rig.legR]) {
        if (!leg) continue;
        leg.upper.rotation.x = -Math.PI / 2 + THIGH_DROP;
        leg.lower.rotation.x = Math.PI / 2 - THIGH_DROP;
      }
      if (this.rig.legL) this.rig.legL.upper.rotation.z = 0.08;
      if (this.rig.legR) this.rig.legR.upper.rotation.z = -0.08;
    }
    this.pose = { ...(seated ? SEATED.idle : STANDING_IDLE) };
  }

  /** free the shapes on the graphics card (the materials are shared by all characters) */
  dispose() {
    this.object.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
  }

  /** persistent mood (idle / thinking / fold / sleep) */
  setBase(m: Mood) { this.base = m; }
  /** short reaction (act / win) that falls back to the base mood */
  react(m: Mood, seconds: number) {
    this.temp = m;
    this.tempUntil = this.time + seconds;
  }

  get mood(): Mood {
    return this.temp && this.time < this.tempUntil ? this.temp : this.base;
  }

  headWorld(target: THREE.Vector3) {
    return this.rig.head.getWorldPosition(target);
  }

  update(dt: number) {
    this.time += dt;
    const t = this.time + this.phase;
    const mood = this.mood;
    const goal = this.seated ? SEATED[mood] : STANDING_IDLE;
    const k = 1 - Math.exp(-dt * 7);
    const p = this.pose;
    for (const key of Object.keys(goal) as (keyof Pose)[]) p[key] += (goal[key] - p[key]) * k;

    const r = this.rig;
    let lA = p.lA;
    let rA = p.rA;
    let lE = p.lE;
    let rE = p.rE;
    let bodyY = 0;
    let headY = Math.sin(t * 0.45) * 0.18;
    let headX = p.headX;
    if (mood === 'win') {
      lA += Math.sin(t * 9) * 0.25;
      rA += Math.sin(t * 9 + 1) * 0.25;
      lE += Math.sin(t * 9) * 0.3;
      rE += Math.sin(t * 9 + 1) * 0.3;
      bodyY = Math.abs(Math.sin(t * 7)) * 0.05;
      headY *= 0.3;
    } else if (mood === 'thinking') {
      headX += Math.sin(t * 2.2) * 0.04;
      headY = Math.sin(t * 0.9) * 0.25;
    } else if (mood === 'sleep') {
      headY = 0.15;
      headX += Math.sin(t * 1.2) * 0.04;
    }
    // walking: blend the swing in and out so starting and stopping do not snap
    this.stride += ((this.walking && !this.seated ? 1 : 0) - this.stride) * Math.min(1, dt * 8);
    if (this.stride > 0.001) {
      const w = Math.sin(t * 7.5) * 0.55 * this.stride;
      if (r.legL) { r.legL.upper.rotation.x = w; r.legL.lower.rotation.x = Math.max(0, -w) * 0.9; }
      if (r.legR) { r.legR.upper.rotation.x = -w; r.legR.lower.rotation.x = Math.max(0, w) * 0.9; }
      p.lS = STANDING_IDLE.lS - w * 0.8;
      p.rS = STANDING_IDLE.rS + w * 0.8;
      bodyY += Math.abs(Math.sin(t * 7.5)) * 0.03 * this.stride;
      headY *= 1 - this.stride;
    }
    r.torso.rotation.x = p.torsoX;
    r.torso.scale.y = 1 + Math.sin(t * 1.6) * 0.012;
    r.head.rotation.set(headX, headY, p.headZ);
    r.armL.upper.rotation.set(p.lS, 0, lA);
    r.armR.upper.rotation.set(p.rS, 0, -rA);
    r.armL.lower.rotation.x = lE;
    r.armR.lower.rotation.x = rE;
    r.body.position.y = HIP + bodyY + (r.floating ? Math.sin(t * 1.4) * 0.05 + 0.05 : 0);
    r.tail.forEach((seg, i) => {
      seg.rotation.z = Math.sin(t * 2 - i * 0.6) * (mood === 'win' ? 0.35 : 0.15);
    });
    const flap = mood === 'win' ? 0.6 : 0.15;
    const fs = mood === 'win' ? 10 : 1.5;
    r.wings.forEach((w, i) => {
      const s = i === 0 ? 1 : -1;
      w.rotation.y = s * (0.7 + Math.sin(t * fs) * flap);
    });
  }
}
