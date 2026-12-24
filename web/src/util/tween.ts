export type Ease = (t: number) => number;
export const linear: Ease = (t) => t;
export const easeOutCubic: Ease = (t) => 1 - Math.pow(1 - t, 3);
export const easeInOutCubic: Ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

interface Tween {
  start: number;
  dur: number;
  ease: Ease;
  update: (k: number) => void;
  resolve: () => void;
  started: boolean;
}

/** Minimal time-based tween runner, ticked from the render loop (seconds). */
export class Tweens {
  private list: Tween[] = [];
  private now = performance.now() / 1000;

  /** the page is hidden: nothing is drawn, so every animation goes straight to its end */
  private instant = false;
  setInstant(on: boolean) {
    this.instant = on;
    if (on) this.finish();
  }

  /** end everything that is moving now */
  finish() {
    const list = this.list;
    this.list = [];
    for (const t of list) { t.update(t.ease(1)); t.resolve(); }
  }

  add(dur: number, update: (k: number) => void, opts: { delay?: number; ease?: Ease } = {}): Promise<void> {
    if (this.instant) { update((opts.ease ?? easeOutCubic)(1)); return Promise.resolve(); }
    return new Promise((resolve) => {
      this.list.push({ start: this.now + (opts.delay ?? 0), dur: Math.max(dur, 0.0001), ease: opts.ease ?? easeOutCubic, update, resolve, started: false });
    });
  }

  tick(nowSec: number) {
    this.now = nowSec;
    const keep: Tween[] = [];
    for (const t of this.list) {
      if (nowSec < t.start) { keep.push(t); continue; }
      const k = Math.min(1, (nowSec - t.start) / t.dur);
      t.update(t.ease(k));
      if (k >= 1) t.resolve();
      else keep.push(t);
    }
    this.list = keep;
  }
}
