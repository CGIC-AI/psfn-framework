import { clamp, smoothstep } from '../ease.js';
import type { Side } from '../hands.js';
import type { Journey } from './journey.js';
import { turnTo, type Standing } from './place.js';

/** A foot on the floor or above it. `lift` is how high it is raised, and `pitch` how far its toes point down, in radians. */
export interface Sole extends Standing { readonly lift: number; readonly pitch: number }
export type Soles = Readonly<Record<Side, Sole>>;
/** Where her feet belong while she stands at 0, looking along +z. */
export type Stance = Readonly<Record<Side, Standing>>;

/** Seconds a foot is in the air, and both are on the ground between two steps, for a figure of common size. */
const SWING = 0.38;
const REST = 0.06;
/** A foot this far from where it belongs takes a step, in metres: on the way, and once she has arrived. A radian of turn counts as so many metres. */
const AMISS = { going: 0.02, there: 0.007 } as const;
const RADIAN = 0.12;
/** How high a foot goes: always so much, and more for every metre of a step. */
const LIFT = { least: 0.02, metre: 0.09, most: 0.06 } as const;
/** How far the heel rises first and the toes at the end of a long step, in radians. */
const ROLL = { heel: 0.6, toes: 0.28, long: 0.5 } as const;
/** After this share of a step its end is settled; a foot that is already coming down is not pulled elsewhere. */
const SETTLED = 0.6;
/** From the ankle to the ball of the foot, in metres. */
const BALL = 0.1;

interface Foot { now: Sole; /** Seconds into its step, or null on the ground. */ time: number | null; from: Standing; to: Standing; raised: number }

/** From a place seen from where she stands to the room. */
export const fromHer = (at: Standing, { x, z, yaw }: Standing): Standing => {
  const [sin, cos] = [Math.sin(at.yaw), Math.cos(at.yaw)];
  return { x: at.x + x * cos + z * sin, z: at.z - x * sin + z * cos, yaw: at.yaw + yaw };
};
/** And back. */
export const toHer = (at: Standing, { x, z, yaw }: Standing): Standing => {
  const [sin, cos] = [Math.sin(at.yaw), Math.cos(at.yaw)];
  return { x: (x - at.x) * cos - (z - at.z) * sin, z: (x - at.x) * sin + (z - at.z) * cos, yaw: turnTo(at.yaw, yaw) };
};

/**
 * Where her feet go while her body moves. One foot at a time leaves the ground and comes down where it will be needed; the
 * other one stays exactly where it is, whatever her body does above it.
 */
export class Footwork {
  private readonly feet: Record<Side, Foot>;
  private rested = Infinity;
  private last: Side = 'left';
  private readonly swing: number;
  private readonly rest: number;

  /** They start where they are. `size` is 1 for a figure of common size. */
  constructor(now: Soles, private readonly size = 1) {
    const foot = (sole: Sole): Foot => ({ now: sole, time: null, from: sole, to: sole, raised: sole.lift });
    this.feet = { left: foot(now.left), right: foot(now.right) };
    // A pendulum twice as long takes a good third longer.
    this.swing = SWING * Math.sqrt(size);
    this.rest = REST * Math.sqrt(size);
  }

  get soles(): Soles { return { left: this.feet.left.now, right: this.feet.right.now }; }
  get swinging(): Side | null { return this.feet.left.time !== null ? 'left' : this.feet.right.time !== null ? 'right' : null; }

  /** `belongs` is where her feet shall be at that speed, seen from where she stands. True while no foot is where it does not belong. */
  step(dt: number, journey: Journey, belongs: (pace: number) => Stance): boolean {
    const { feet } = this;
    const moving = this.swinging;
    // One that was in the air when all this began comes down where it is.
    for (const side of ['left', 'right'] as const) {
      const foot = feet[side];
      if (side !== moving && (foot.now.lift > 0 || foot.now.pitch !== 0)) foot.now = { ...foot.now, lift: Math.max(0, foot.now.lift - 0.6 * dt), pitch: 0 };
    }
    if (moving) {
      const foot = feet[moving];
      if (foot.time! < this.swing * SETTLED) foot.to = this.goal(moving, this.swing - foot.time!, journey, belongs);
      this.fly(foot, dt);
      return false;
    }
    this.rested += dt;
    const ways = (['left', 'right'] as const).map((side) => {
      const to = this.goal(side, this.swing, journey, belongs);
      const { now } = feet[side];
      return { side, to, far: Math.hypot(to.x - now.x, to.z - now.z) + Math.abs(turnTo(now.yaw, to.yaw)) * RADIAN * this.size };
    });
    // Of two feet that are equally wrong the one goes that went longer ago.
    const [worst] = ways.sort((a, b) => Math.abs(a.far - b.far) < 1e-6 ? (a.side === this.last ? 1 : -1) : b.far - a.far);
    if (worst!.far < AMISS[journey.over ? 'there' : 'going'] * this.size) return true;
    if (this.rested + 1e-9 < this.rest) return false;
    const foot = feet[worst!.side];
    Object.assign(foot, { time: 0, from: foot.now, to: worst!.to, raised: foot.now.lift });
    this.last = worst!.side;
    this.fly(foot, dt);
    return false;
  }

  /** Where a foot that lands in so many seconds has to be: below her in the middle of the time that it will stand there. */
  private goal(side: Side, landing: number, journey: Journey, belongs: (pace: number) => Stance): Standing {
    const ahead = journey.copy();
    const middle = landing + (this.swing + 2 * this.rest) / 2;
    for (let time = 0; time < middle && !ahead.over; time += 1 / 60) ahead.step(1 / 60);
    return fromHer(ahead.at, belongs(ahead.pace)[side]);
  }

  private fly(foot: Foot, dt: number): void {
    const before = smoothstep(foot.time! / this.swing);
    const time = Math.min(this.swing, foot.time! + dt);
    const share = time / this.swing > 1 - 1e-6 ? 1 : time / this.swing;
    const after = smoothstep(share);
    // The goal may still move; whatever is left of the way always fits into what is left of the time.
    const part = share === 1 ? 1 : (after - before) / (1 - before);
    const { now, from, to, raised } = foot;
    const way = Math.hypot(to.x - from.x, to.z - from.z);
    const ahead = ((to.x - from.x) * Math.sin(to.yaw) + (to.z - from.z) * Math.cos(to.yaw)) / this.size;
    const roll = clamp(ahead / ROLL.long, 0, 1);
    const pitch = roll * (ROLL.heel * bump(share / 0.55) - ROLL.toes * bump((share - 0.5) / 0.5));
    const high = Math.min(LIFT.most, LIFT.least + LIFT.metre * way / this.size) * this.size * Math.sin(Math.PI * share) ** 2;
    foot.now = {
      x: now.x + (to.x - now.x) * part, z: now.z + (to.z - now.z) * part, yaw: now.yaw + turnTo(now.yaw, to.yaw) * part,
      // A heel that rises takes the ankle up; the toes stay above the floor.
      lift: share === 1 ? 0 : high + raised * (1 - after) + Math.max(0, Math.sin(pitch)) * BALL * this.size, pitch: share === 1 ? 0 : pitch,
    };
    foot.time = share === 1 ? null : time;
    if (share === 1) this.rested = 0;
  }
}

/** From 0 up to 1 and back. */
const bump = (share: number): number => share <= 0 || share >= 1 ? 0 : Math.sin(Math.PI * share) ** 2;
