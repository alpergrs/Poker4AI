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

const ON_TABLE = { S: -1.0, A: 0.14, E: -0.85 };
const SEATED: Record<Mood, Pose> = {
  idle: { torsoX: 0.06, headX: 0, headZ: 0, lS: ON_TABLE.S, lA: ON_TABLE.A, lE: ON_TABLE.E, rS: ON_TABLE.S, rA: ON_TABLE.A, rE: ON_TABLE.E },
  thinking: { torsoX: 0.1, headX: 0.08, headZ: 0.14, lS: ON_TABLE.S, lA: ON_TABLE.A, lE: ON_TABLE.E, rS: -1.25, rA: -0.25, rE: -2.25 },
  act: { torsoX: 0.14, headX: 0.12, headZ: 0, lS: ON_TABLE.S, lA: ON_TABLE.A, lE: ON_TABLE.E, rS: -1.45, rA: 0.05, rE: -0.25 },
  fold: { torsoX: -0.12, headX: -0.05, headZ: 0, lS: -0.55, lA: -0.42, lE: -1.55, rS: -0.55, rA: -0.42, rE: -1.55 },
  win: { torsoX: -0.06, headX: -0.25, headZ: 0, lS: -2.9, lA: 0.35, lE: -0.3, rS: -2.9, rA: 0.35, rE: -0.3 },
  sleep: { torsoX: 0.2, headX: 0.55, headZ: 0.1, lS: ON_TABLE.S, lA: ON_TABLE.A, lE: ON_TABLE.E, rS: ON_TABLE.S, rA: ON_TABLE.A, rE: ON_TABLE.E },
};
const STANDING_IDLE: Pose = { torsoX: 0, headX: 0, headZ: 0, lS: 0.05, lA: 0.12, lE: -0.18, rS: 0.05, rA: 0.12, rE: -0.18 };

export const CHAIR_SEAT_Y = 0.5;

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

  constructor(characterId: string, variant: number, readonly seated: boolean) {
    this.def = charById(characterId);
    this.rig = buildRig(this.def, variant);
    this.object.add(this.rig.root);
    if (seated) {
      this.rig.root.position.y = this.rig.floating ? CHAIR_SEAT_Y - HIP + 0.12 : CHAIR_SEAT_Y - HIP;
      for (const leg of [this.rig.legL, this.rig.legR]) {
        if (!leg) continue;
        leg.upper.rotation.x = -Math.PI / 2;
        leg.lower.rotation.x = Math.PI / 2;
      }
      if (this.rig.legL) this.rig.legL.upper.rotation.z = 0.08;
      if (this.rig.legR) this.rig.legR.upper.rotation.z = -0.08;
    }
    this.pose = { ...(seated ? SEATED.idle : STANDING_IDLE) };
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
