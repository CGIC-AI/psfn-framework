import { clamp } from '../ease.js';
import type { Spot } from './navigate.js';
import { turnTo, type Standing } from './place.js';

/** The fastest she walks and turns, and how soon she gets there. In metres and radians, per second and second squared. */
const WALK = { speed: 1, gain: 1.8, brake: 1.4, halt: 3 } as const;
const TURN = { speed: 2 * Math.PI / 3, gain: 9 } as const;
/** A short way that she takes without turning into it. */
const SHUFFLE = 0.45;
/** Up to the first angle she walks on while she turns, from the second on she waits. */
const ALIGNED = { from: 0.15, to: 0.8 } as const;
/** From this angle on a corner brings her to a stop. */
const SHARP = 1.1;

/**
 * How her body moves along a way: it picks up speed, slows down for a corner and turns no faster than she can. It stays
 * exactly on the way. A copy of it says where she will be in a moment.
 */
export class Journey {
  private speed = 0;
  private spin = 0;
  private next = 1;
  private halting = false;

  /** `facing` is how she looks at the end, and with `sidelong` all the time. `size` is 1 for a figure of common size. */
  constructor(private here: Standing, private readonly way: readonly Spot[], private readonly facing: number, private readonly sidelong = false, private readonly size = 1) {}

  get at(): Standing { return this.here; }
  /** Metres per second. */
  get pace(): number { return this.speed; }

  get over(): boolean {
    return this.speed === 0 && this.spin === 0 && (this.halting || (this.next >= this.way.length && Math.abs(turnTo(this.here.yaw, this.facing)) < 1e-9));
  }
  /** What is left of the way, beginning where she is. */
  get left(): readonly Spot[] { return [[this.here.x, this.here.z], ...this.way.slice(this.next)]; }

  /** Stops her as soon as she can, wherever that is. */
  halt(): void { this.halting = true; }

  /** Takes over the pace of the way before. */
  carryOn({ speed, spin }: Journey): void { this.speed = speed; this.spin = spin; }

  copy(): Journey { return Object.assign(new Journey(this.here, this.way, this.facing, this.sidelong, this.size), { speed: this.speed, spin: this.spin, next: this.next, halting: this.halting }); }

  step(dt: number): void {
    const { way, sidelong, halting } = this;
    let { x, z } = this.here;
    while (this.next < way.length && Math.hypot(way[this.next]![0] - x, way[this.next]![1] - z) < 1e-6) this.next += 1;
    const goal = way[this.next];
    const turn = turnTo(this.here.yaw, goal && !sidelong ? Math.atan2(goal[0] - x, goal[1] - z) : this.facing);
    const yaw = this.turn(halting ? 0 : turn, dt);

    const wanted = goal && !halting ? this.allowed([x, z], Math.abs(turn)) : 0;
    const slower = halting ? WALK.halt : WALK.brake * 2;
    this.speed = wanted > this.speed ? Math.min(wanted, this.speed + WALK.gain * dt) : Math.max(wanted, this.speed - slower * dt);
    for (let go = this.speed * dt; go > 0 && this.next < way.length;) {
      const [a, b] = way[this.next]!;
      const far = Math.hypot(a - x, b - z);
      if (go < far) { x += (a - x) * go / far; z += (b - z) * go / far; break; }
      [x, z] = [a, b];
      go -= far;
      this.next += 1;
    }
    if (this.next >= way.length) this.speed = 0;
    this.here = { x, z, yaw };
  }

  /** How fast she may be here so that she can still stop at the end and take every corner. */
  private allowed(from: Spot, off: number): number {
    const { way, sidelong, size } = this;
    let most = sidelong ? SHUFFLE * size : WALK.speed * size * clamp((ALIGNED.to - off) / (ALIGNED.to - ALIGNED.from), 0, 1);
    let far = 0;
    for (let at = this.next; at < way.length; at += 1) {
      const [a, b] = at === this.next ? [from, way[at]!] : [way[at - 1]!, way[at]!];
      far += Math.hypot(b[0] - a[0], b[1] - a[1]);
      const after = way[at + 1];
      const bend = after ? Math.abs(turnTo(Math.atan2(b[0] - a[0], b[1] - a[1]), Math.atan2(after[0] - b[0], after[1] - b[1]))) : Math.PI;
      const through = sidelong && after ? most : WALK.speed * size * clamp(1 - bend / SHARP, 0, 1);
      // Never quite zero before she is there.
      most = Math.min(most, Math.max(0.03 * size, Math.sqrt(through ** 2 + 2 * WALK.brake * far)));
    }
    return most;
  }

  private turn(off: number, dt: number): number {
    const far = Math.abs(off);
    const wanted = Math.min(TURN.speed, Math.sqrt(2 * TURN.gain * 0.7 * far)) * Math.sign(off);
    this.spin += clamp(wanted - this.spin, -TURN.gain * dt, TURN.gain * dt);
    if (far <= Math.max(Math.abs(this.spin) * dt, 1e-9) && Math.abs(this.spin) < 0.6) { this.spin = 0; return this.here.yaw + off; }
    return this.here.yaw + this.spin * dt;
  }
}
