import { Vector3 } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { clamp } from '../ease.js';
import { SIDES, type Hands, type Side } from '../hands.js';
import { Arm, type Piece } from './arm.js';
import { swinging } from './figure.js';
import { softenFlesh } from './flesh.js';
import { Shell } from './shell.js';
import { layStrands } from './strands.js';

/** Rounds in which arms, body and the other hand agree. */
const ROUNDS = 4;
/** Two hands that touch sink this far into each other, as flesh does, in metres. */
const CLASP = 0.004;
/** From the hips to the eyes of a figure of common size, in metres. */
export const COMMON = 0.56;

/**
 * Keeps her from passing through herself. The motions were made for other bodies; here arms, hands and fingers are
 * moved out of whatever they would sink into, on the bones and before the picture is drawn, so it works in every quality.
 */
export class Contact {
  private constructor(private readonly vrm: VRM, private readonly shell: Shell, private readonly arms: Readonly<Record<Side, Arm | null>>, private readonly size: number) {}

  /** How deep an arm may press the softest parts of her, in metres for a figure of common size: as far as they give way. */
  set softness(metres: number) { for (const side of SIDES) { const arm = this.arms[side]; if (arm) arm.softness = metres * this.size; } }

  /** She has to stand at rest, with every matrix up to date. `size` is 1 for a figure of common size. */
  static async of(vrm: VRM, roles: Readonly<Record<string, string>>, size: number): Promise<Contact> {
    const springs = swinging(vrm, roles);
    const shell = await Shell.of(vrm, roles, springs, size);
    layStrands(vrm, shell, springs, size);
    const arms = { left: Arm.of(vrm, 'left', shell, size), right: Arm.of(vrm, 'right', shell, size) };
    softenFlesh(vrm, shell, springs, [arms.left, arms.right].flatMap(arm => (arm ? [arm.pieces] : [])), size);
    return new Contact(vrm, shell, arms, size);
  }

  /** Hands that take, carry or put down something. One that does not gets out of the way of one that does. */
  readonly working: Record<Side, boolean> = { left: false, right: false };

  /** An arm that met something stays on that side of it. This lets her begin without it. */
  reset(): void { for (const side of SIDES) this.arms[side]?.reset(); }

  /** After the motion has moved her bones, and before hair and cloth follow them. `hands` know which fingers tap, and hear which ones lie on something. */
  advance(dt: number, hands: Hands | null): void {
    this.vrm.scene.updateMatrixWorld();
    this.shell.pose();
    const { left, right } = this.arms;
    const arms = [left, right].filter(arm => arm !== null);
    for (const arm of arms) arm.begin(dt);
    for (let round = 0; round < ROUNDS; round += 1) {
      if (left && right && left.wrist.distanceTo(right.wrist) < (left.hand + right.hand) * 2.4) for (let turn = 0; turn < 3 && part(left, right, this.working); turn += 1);
      for (const arm of arms) arm.avoidBody();
    }
    for (const arm of arms) arm.finish();
    const lifts = (side: Side): readonly number[] => hands?.pose(side).fingers.map(({ lift }) => lift) ?? [];
    left?.restFingers(right?.pieces ?? [], lifts('left'));
    left?.takeFingers();
    right?.restFingers(left?.pieces ?? [], lifts('right'));
    right?.takeFingers();
    for (const side of SIDES) hands?.rest(side, this.arms[side]?.resting ?? []);
  }
}

/** Moves two hands apart where they are deepest in each other, each by half unless one of them has something to do or lies on her. False when they are free. */
function part(left: Arm, right: Arm, working: Readonly<Record<Side, boolean>>): boolean {
  left.takeFingers();
  right.takeFingers();
  let deepest = CLASP;
  let [alongLeft, alongRight] = [0, 0];
  left.pieces.forEach((one, first) => {
    right.pieces.forEach((other, second) => {
      const apart = betweenRods(one, other);
      const deep = one.radius + other.radius - apart.far;
      if (deep <= deepest) return;
      deepest = deep;
      out.copy(apart.out);
      alongLeft = first === 0 ? apart.one : 2;
      alongRight = second === 0 ? apart.other : 2;
    });
  });
  if (deepest <= CLASP) return false;
  const share = working.left !== working.right ? Number(working.right) : left.blocked === right.blocked ? 0.5 : left.blocked ? 0.1 : 0.9;
  left.push(alongLeft, out, (deepest - CLASP) * share);
  right.push(alongRight, out.negate(), (deepest - CLASP) * (1 - share));
  return true;
}

/** The shortest way from one rod to another, and where on both of them it is. */
function betweenRods(one: Piece, other: Piece): typeof shortest {
  const [u, v, w] = [first.copy(one.to).sub(one.from), second.copy(other.to).sub(other.from), third.copy(one.from).sub(other.from)];
  const a = u.lengthSq() || 1e-9, b = u.dot(v), c = v.lengthSq() || 1e-9, d = u.dot(w), e = v.dot(w);
  const whole = a * c - b * b;
  let s = whole > 1e-9 ? clamp((b * e - c * d) / whole, 0, 1) : 0.5;
  const t = clamp((b * s + e) / c, 0, 1);
  s = clamp((b * t - d) / a, 0, 1);
  shortest.one = s;
  shortest.other = t;
  shortest.out.copy(w).addScaledVector(u, s).addScaledVector(v, -t);
  shortest.far = shortest.out.length();
  if (shortest.far > 1e-5) shortest.out.divideScalar(shortest.far); else shortest.out.copy(u).cross(v).normalize();
  return shortest;
}
const shortest = { far: 0, one: 0, other: 0, out: new Vector3() };
const [first, second, third, out] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
