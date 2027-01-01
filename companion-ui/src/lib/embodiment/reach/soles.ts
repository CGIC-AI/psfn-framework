import { Quaternion, Vector3 } from 'three';
import { Solver, type Target } from './solver.js';
import { Stance, type JointName, type Skeleton, type Turns } from './skeleton.js';

const FEET = ['leftFoot', 'rightFoot'] as const;
export type Foot = typeof FEET[number];
/** From the ankle to the ball of a foot whose toes the file does not know, as a share of the height of her hips. */
const BALL = 0.14;
/** Nobody sees a foot this deep in the ground, as a share of the height of her hips. */
const SEEN = 1e-4;

const [ahead, level] = [new Vector3(), new Vector3()];
const tilt = new Quaternion();

/**
 * Keeps the feet of a posed figure on the ground. A saved pose may lower her hips without saying where her feet go, and
 * halfway between two poses they go where neither of them has them. Her knees give way then. It remembers nothing, so
 * the same pose always gets the same feet.
 */
export class Soles {
  private readonly solver: Solver;
  private readonly stance: Stance;
  /** How high an ankle is above a foot that stands flat, and where the ball is as the ankle sees it. */
  private readonly feet: Readonly<Record<Foot, { readonly high: number; readonly ball: Vector3 }>>;

  /** `toes` are where the toes of the resting figure begin, if she has any. */
  constructor(private readonly skeleton: Skeleton, private readonly ground: number, private readonly height: number, toes: Readonly<Partial<Record<Foot, Vector3>>>) {
    this.solver = new Solver(skeleton);
    this.stance = new Stance(skeleton);
    const rest = new Stance(skeleton).read({ hips: skeleton.joints[0]!.offset, turns: skeleton.joints.map(() => new Quaternion()) });
    const foot = (name: Foot): { high: number; ball: Vector3 } => {
      const ankle = rest.places[skeleton.index[name]]!;
      const high = ankle.y - ground;
      const ball = toes[name]?.clone().sub(ankle) ?? new Vector3(0, 0, BALL * height * skeleton.front);
      return { high, ball: ball.setY(-high) };
    };
    this.feet = { leftFoot: foot('leftFoot'), rightFoot: foot('rightFoot') };
  }

  /** The lowest place of an ankle. */
  lowest(foot: Foot): number { return this.ground + this.feet[foot].high; }

  /** How deep each ankle is below that. */
  depths(turns: Turns): readonly number[] {
    const { places } = this.stance.read(turns);
    return FEET.map(foot => Math.max(0, this.lowest(foot) - places[this.skeleton.index[foot]]!.y));
  }

  /** Bends her legs until no ankle is too low. So deep may each of them stay, because her own motion has it there. */
  lift(turns: Turns, allowed: readonly number[] = [0, 0]): void {
    const { solver, stance, skeleton } = this;
    const deep = this.depths(turns).map((depth, at) => Math.max(0, depth - allowed[at]!));
    if (Math.max(...deep) <= this.height * SEEN) return;
    const targets: Partial<Record<Foot, Target>> = {};
    FEET.forEach((foot, at) => {
      const joint = skeleton.index[foot as JointName];
      const place = stance.places[joint]!.clone();
      place.y += deep[at]!;
      targets[foot] = { place, turn: stance.turns[joint]!.clone(), weight: 1, pin: true };
    });
    solver.rest();
    solver.solve(turns, targets, null, 1, turns);
  }

  /** Turns a foot up so far that its ball does not go through the ground. `share` is how much of that is done. */
  flatten(turns: Turns, foot: Foot, share = 1): void {
    const { places, turns: seen } = this.stance.read(turns);
    const joint = this.skeleton.index[foot];
    ahead.copy(this.feet[foot].ball).applyQuaternion(seen[joint]!);
    const room = Math.max(places[joint]!.y, this.lowest(foot)) - this.ground;
    if (share <= 0 || ahead.y >= -room - this.height * SEEN) return;
    const around = Math.hypot(ahead.x, ahead.z);
    // The ball goes up on its circle around the ankle.
    const wide = Math.sqrt(Math.max(0, ahead.lengthSq() - room ** 2)) / Math.max(around, 1e-6);
    level.set(ahead.x * wide, -room, ahead.z * wide);
    tilt.identity().slerp(new Quaternion().setFromUnitVectors(ahead.normalize(), level.normalize()), share);
    const shin = seen[this.skeleton.joints[joint]!.parent]!;
    turns.turns[joint]!.copy(shin).invert().multiply(tilt).multiply(seen[joint]!).normalize();
  }
}
