import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { Character, type Mood } from './character';

/** height a custom model is scaled to (metres), roughly a seated built-in character */
const MODEL_HEIGHT = 1.45;
const MAX_TRIANGLES = 30000;
const loader = new GLTFLoader();
const cache = new Map<string, Promise<THREE.Group | null>>();

function load(url: string): Promise<THREE.Group | null> {
  let p = cache.get(url);
  if (!p) {
    p = loader.loadAsync(url).then(
      (gltf) => {
        let tris = 0;
        gltf.scene.traverse((o) => {
          const g = (o as THREE.Mesh).geometry;
          if (g) tris += (g.index ? g.index.count : g.attributes.position?.count ?? 0) / 3;
        });
        if (tris > MAX_TRIANGLES) return null;
        gltf.scene.userData.clips = gltf.animations;
        return gltf.scene;
      },
      () => null,
    );
    cache.set(url, p);
  }
  return p;
}

const CLIP_NAMES: Record<Mood, string[]> = {
  idle: ['idle'], thinking: ['think', 'thinking', 'idle'], act: ['act', 'bet', 'idle'], fold: ['fold', 'idle'],
  win: ['win', 'celebrate', 'idle'], sleep: ['sleep', 'idle'],
};

/**
 * A bot's uploaded .glb model. Until it has loaded (or if it fails the checks) the bot's built-in
 * character stands in. Animations named idle / think / act / fold / win / sleep are played when
 * present; a model without animations gently bobs instead.
 */
export class ModelCharacter {
  readonly object = new THREE.Group();
  private fallback: Character;
  private model?: THREE.Object3D;
  private mixer?: THREE.AnimationMixer;
  private actions = new Map<string, THREE.AnimationAction>();
  private current?: THREE.AnimationAction;
  private base: Mood = 'idle';
  private temp: Mood | null = null;
  private tempUntil = 0;
  private time = Math.random() * 10;
  private head = new THREE.Object3D();
  private disposed = false;

  constructor(readonly url: string, characterId: string, variant: number) {
    this.fallback = new Character(characterId, variant, true);
    this.object.add(this.fallback.object);
    void load(url).then((src) => {
      if (!src || this.disposed) return;
      const m = src.clone(true);
      const box = new THREE.Box3().setFromObject(m);
      const size = box.getSize(new THREE.Vector3());
      const s = MODEL_HEIGHT / Math.max(size.y, size.x * 0.8, size.z * 0.8, 1e-3);
      m.scale.setScalar(s);
      const c = box.getCenter(new THREE.Vector3());
      m.position.set(-c.x * s, -box.min.y * s, -c.z * s);
      m.traverse((o) => { o.castShadow = true; });
      const holder = new THREE.Group();
      holder.add(m);
      this.head.position.set(0, MODEL_HEIGHT * 0.9, 0);
      holder.add(this.head);
      this.object.remove(this.fallback.object);
      this.object.add(holder);
      this.model = holder;
      const clips = (src.userData.clips ?? []) as THREE.AnimationClip[];
      if (clips.length) {
        this.mixer = new THREE.AnimationMixer(m);
        for (const clip of clips) this.actions.set(clip.name.toLowerCase(), this.mixer.clipAction(clip));
      }
    });
  }

  /** (the model itself stays in the cache, for the next time it is needed) */
  dispose() { this.disposed = true; this.fallback.dispose(); }

  setBase(m: Mood) { this.base = m; this.fallback.setBase(m); }
  react(m: Mood, seconds: number) {
    this.temp = m;
    this.tempUntil = this.time + seconds;
    this.fallback.react(m, seconds);
  }
  get mood(): Mood { return this.temp && this.time < this.tempUntil ? this.temp : this.base; }

  headWorld(target: THREE.Vector3) {
    return this.model ? this.head.getWorldPosition(target) : this.fallback.headWorld(target);
  }

  update(dt: number) {
    this.time += dt;
    if (!this.model) { this.fallback.update(dt); return; }
    const mood = this.mood;
    if (this.mixer) {
      const want = CLIP_NAMES[mood].map((n) => [...this.actions.entries()].find(([k]) => k.startsWith(n))?.[1]).find(Boolean)
        ?? this.actions.values().next().value;
      if (want && want !== this.current) {
        want.reset().fadeIn(0.25).play();
        this.current?.fadeOut(0.25);
        this.current = want;
      }
      this.mixer.update(dt);
      return;
    }
    // no animations: bob, sway when thinking, hop when winning, slump when asleep
    const t = this.time;
    const mo = this.model;
    mo.position.y = mood === 'win' ? Math.abs(Math.sin(t * 7)) * 0.08 : Math.sin(t * 1.6) * 0.01;
    mo.rotation.y = mood === 'thinking' ? Math.sin(t * 1.5) * 0.15 : Math.sin(t * 0.4) * 0.05;
    mo.rotation.x = mood === 'sleep' ? 0.18 : mood === 'fold' ? 0.08 : 0;
  }
}
