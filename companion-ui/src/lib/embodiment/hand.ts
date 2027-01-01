import { Finger, LONG_PRESS_MS, MOVE_GESTURE_PX, type KeepStroke } from './finger.js';

/** Where the finger is that lies on her, for as long as it does. One that turns the view has let go of her. */
export class Hand {
  private finger: Finger | null = null;
  private settling: ReturnType<typeof setTimeout> | undefined;

  /** `settled`: a finger that has lain still on her is hers from now on. */
  constructor(private readonly tell: { readonly settled: () => void; readonly released: () => void }) {}

  get at(): Pick<Finger, 'clientX' | 'clientY'> | null { return this.finger; }

  touch(down: PointerEvent, keep: Exclude<KeepStroke, false>): void {
    this.release();
    let hers = keep === true;
    const release = (): void => { this.release(); };
    const finger = this.finger = new Finger(down, {
      moved: () => { if (!hers && finger.strayed >= MOVE_GESTURE_PX) release(); }, lifted: release, lost: release,
    });
    if (keep === 'once still') {
      this.settling = setTimeout(() => { hers = true; this.tell.settled(); }, LONG_PRESS_MS);
    }
  }

  release(): void {
    if (!this.finger) return;
    clearTimeout(this.settling);
    this.finger.stop();
    this.finger = null;
    this.tell.released();
  }
}
