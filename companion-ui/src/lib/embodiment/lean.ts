import type { Vector3Like } from 'three';
import { approach, clamp } from './ease.js';
import type { Look } from './gaze.js';

/** Degrees she gives way at most, towards a hand at the side of her head and under one on top of it. */
const MOST = { tilt: 10, yaw: 5, pitch: 6 } as const;
/** She comes into a hand sooner than she leaves it. */
const COME_SECONDS = 0.13;
const LEAVE_SECONDS = 0.32;

/** Her head in a hand: it leans in, goes along with every stroke and lets go softly. */
export class Lean implements Look {
  yaw = 0;
  pitch = 0;
  /** Towards her left shoulder. */
  tilt = 0;
  /** 0 to 1: how much of her head's own small movements the hand has taken over. */
  share = 0;
  // Two steps behind each other, so that her head neither starts nor stops with a jerk.
  private readonly wish = { yaw: 0, pitch: 0, tilt: 0, share: 0 };

  /** `spot` is where the hand lies, in head radii from the middle of her head: x to her left, y up. Null for no hand. */
  advance(dt: number, spot: Vector3Like | null): void {
    const side = clamp(spot?.x ?? 0, -1, 1);
    const goal = { yaw: side * MOST.yaw, pitch: clamp(spot?.y ?? 0, -1, 1) * MOST.pitch, tilt: side * MOST.tilt, share: spot ? 1 : 0 };
    const seconds = spot ? COME_SECONDS : LEAVE_SECONDS;
    for (const part of ['yaw', 'pitch', 'tilt', 'share'] as const) {
      this.wish[part] = approach(this.wish[part], goal[part], dt, seconds);
      this[part] = approach(this[part], this.wish[part], dt, seconds);
    }
  }

  /** A still picture and a photo pose keep her head where it is. */
  rest(): void {
    for (const part of ['yaw', 'pitch', 'tilt', 'share'] as const) this[part] = this.wish[part] = 0;
  }
}
