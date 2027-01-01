import { Quaternion, Vector3 } from 'three';
import { clamp, smoothstep } from '../ease.js';
import { Limb, type LimbPlan } from './limb.js';
import type { Effector } from './effectors.js';
import { Stance, type JointName, type Skeleton, type Turns } from './skeleton.js';

/** Where a part of her shall be, as the space she stands in sees it. */
export interface Target {
  readonly place: Vector3;
  /** Null leaves the turn of the part to her. */
  readonly turn: Quaternion | null;
  /** 0 to 1: how much of the way from the motion to that place she goes. */
  readonly weight: number;
  /** The same for the turn, as a share of `weight`. Without it all of it. */
  readonly turnWeight?: number;
  /** A pin holds against everything that only pulls. */
  readonly pin: boolean;
}
export type Targets = Readonly<Partial<Record<Effector, Target>>>;

/** While her feet are planted her hips do not turn away from them, however the motion spins. */
export interface Planted { readonly hips: Quaternion; readonly weight: number }

/** Passes in which all goals pull on hips and spine together, at most, and the share of them that belongs to the pins alone. */
const PASSES = 20;
const LAST_WORD = 0.2;
/** What counts as in its place, and what counts as no change from one pass to the next, as shares of the length of a leg. */
const THERE = 1e-4;
const STILL = 1e-5;
/** How much more a pin counts than what only pulls. */
const FIRST = 50;
/** She goes all the way back to an earlier pass that was better by this much, by the same measure. */
const BETTER = 5;
const SIDES = ['left', 'right'] as const;
type Side = typeof SIDES[number];

/** How much of the bend of her back each joint has done, counted from below. */
const TRUNK: readonly (readonly [JointName, number])[] = [['hips', 0.3], ['spine', 0.55], ['chest', 0.8], ['upperChest', 1]];
/** How far she bends forwards and backwards, turns, and leans to a side, in radians. */
const BENDS = { forward: 1.25, back: 0.4, turn: 0.8, side: 0.6 } as const;
/** How far her hips leave their place for a hand or the head: around, down and up, as shares of the length of her legs. */
const SHIFTS = { around: 0.2, down: 0.62, up: 0.12 } as const;
/** An arm stretches so far before her body comes to its help, as a share of its length. */
const COMFORT = 0.93;
/** However far away a goal is, it pulls only as if this much were missing, so that a second one keeps its say. As a share of an arm. */
const STRONGEST = 0.3;
/** How much of what a foot is missing the hips take on. */
const FOLLOWS = 0.1;
/** How much of what is missing the back and the hips take on in every pass. */
const GAINS = { back: 0.6, hips: 0.3, sink: 0.8, head: 0.75 } as const;
/** How much of the way of her chest the hips go in the other direction. */
const BALANCE = 0.55;
/** How much they go back for every metre down. */
const SQUAT = 0.3;
/** How readily she bows to something below her. */
const BOW = 0.5;
/** Hips that are moved aside leave her head this far behind. */
const COUNTER = 0.55;
/** How far the collarbones turn at most, in radians. */
const SHRUG = 0.5;
/** An arm she does not use hangs down while she bends, by this share. */
const HANGS = 0.7;
/** How far hands, feet and the head turn against what carries them, in radians. */
const WRIST = 1.4;
const ANKLE = 1;
const NECK = 1;
/** Her hips turn so far from planted feet before they turn back, in radians. */
const TWIST = 0.5;

const ARM = { cone: 2.15, twist: 1.5, hinge: 2.6 } as const;
const LEG = { cone: 1.62, twist: 0.75, hinge: 2.6 } as const;

interface Arm { readonly limb: Limb; readonly side: Side; readonly shoulder: number; readonly joints: readonly [number, number, number] }
interface Leg { readonly limb: Limb; readonly side: Side; readonly joints: readonly [number, number, number] }

const [gap, lever, push, help, want, tilt, raise] = [new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const [turn, other, rigid] = [new Quaternion(), new Quaternion(), new Quaternion()];
const NONE = new Quaternion();

/**
 * Moves her whole body so that hands, feet, hips and head get where they shall be, as far as she can. It starts from the
 * motion every time and remembers only which way her limbs pointed, so that a goal that fades leads back to the motion.
 */
export class Solver {
  /** The accepted pose, as others see it. */
  readonly stance: Stance;
  private readonly motion: Stance;
  private readonly arms: readonly Arm[];
  private readonly legs: readonly Leg[];
  private readonly trunk: readonly (readonly [at: number, share: number])[];
  private readonly chest: number;
  private readonly head: number;
  private readonly neck: number;
  /** Length of a leg, in metres: the measure for everything that is not an angle. */
  readonly scale: number;
  /** Where each foot goes this time. */
  private readonly soles: Readonly<Record<Side, Vector3>> = { left: new Vector3(), right: new Vector3() };
  /** The bend of her back as a turn around an axis, and the way her hips have gone: what is asked of them, and what they do. */
  private readonly bent = new Vector3();
  private readonly bend = new Vector3();
  private readonly pulled = new Vector3();
  private readonly shift = new Vector3();
  private readonly base = new Quaternion();
  /** The best pass so far, and the one before, to see whether anything still changes. */
  private readonly best = { bend: new Vector3(), shift: new Vector3(), cost: 0 };
  private readonly before = { bend: new Vector3(), shift: new Vector3() };
  private readonly carried = new Quaternion();

  constructor(private readonly skeleton: Skeleton, private readonly passes = PASSES) {
    const { index, joints, front } = skeleton;
    this.stance = new Stance(skeleton);
    this.motion = new Stance(skeleton);
    const length = (name: JointName): number => joints[index[name]]!.offset.length();
    // She looks along z or against it; her left is where her left arm is.
    const as = (side: Side, out: number, up: number, ahead: number): Vector3 => new Vector3(out * (side === 'left' ? front : -front), up, ahead * front).normalize();
    const limb = (side: Side, parts: readonly [JointName, JointName, JointName], [out, up, ahead]: readonly [number, number, number], bend: readonly [number, number, number], range: Pick<LimbPlan, 'cone' | 'twist' | 'hinge'>): Limb => {
      const aim = as(side, out, up, ahead);
      const pole = as(side, ...bend);
      return new Limb({ upper: length(parts[1]), lower: length(parts[2]), aim, bend: pole.addScaledVector(aim, -pole.dot(aim)).normalize(), ...range });
    };
    this.arms = SIDES.map((side) => {
      const parts = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`] as const;
      return { side, limb: limb(side, parts, [0.35, -0.3, 0.9], [0.3, -1, 0], ARM), shoulder: index[`${side}Shoulder`], joints: [index[parts[0]], index[parts[1]], index[parts[2]]] };
    });
    this.legs = SIDES.map((side) => {
      const parts = [`${side}UpperLeg`, `${side}LowerLeg`, `${side}Foot`] as const;
      return { side, limb: limb(side, parts, [0.08, -0.87, 0.48], [0.1, 0.48, 0.87], LEG), joints: [index[parts[0]], index[parts[1]], index[parts[2]]] };
    });
    const present = TRUNK.filter(([name]) => index[name] >= 0);
    this.trunk = present.map(([name, share], at) => [index[name], at === present.length - 1 ? 1 : share]);
    this.chest = this.trunk.at(-1)![0];
    this.head = index.head;
    this.neck = index.neck;
    this.scale = this.legs[0]!.limb.length;
  }

  /** The joint that stands for a part of her. */
  jointOf(effector: Effector): number { return this.skeleton.index[effector]; }

  /** Forgets the last pose, for a start from anywhere. */
  rest(): void { for (const { limb } of [...this.arms, ...this.legs]) limb.rest(); }

  /** `from` is what the motion wants; the solved pose goes to `into`. */
  solve(from: Turns, targets: Targets, planted: Planted | null, dt: number, into: Turns): void {
    const { motion, stance, bent, bend, shift, pulled } = this;
    motion.read(from);
    stance.read(from);
    bent.set(0, 0, 0);
    bend.set(0, 0, 0);
    shift.set(0, 0, 0);
    pulled.set(0, 0, 0);
    this.holdHips(targets.hips, planted);
    for (const { side, joints: [, , ankle] } of this.legs) {
      const target = targets[`${side}Foot`];
      this.soles[side].copy(motion.places[ankle]!);
      if (target) this.soles[side].lerp(target.place, target.weight);
    }
    this.settle(targets);
    for (const arm of this.arms) this.reach(arm, targets[`${arm.side}Hand`], dt);
    for (const leg of this.legs) this.stand(leg, targets[`${leg.side}Foot`], dt);
    stance.write(into);
  }

  /** Finds hips and back from which every goal is as close as it gets: first the pins, then what only pulls. */
  private settle(targets: Targets): void {
    const { best, before, bend, shift, scale } = this;
    best.cost = Infinity;
    for (let pass = 0; pass < this.passes; pass += 1) {
      this.carry(targets);
      const cost = this.cost(targets);
      if (cost <= best.cost) { best.cost = cost; best.bend.copy(bend); best.shift.copy(shift); }
      before.bend.copy(bend);
      before.shift.copy(shift);
      this.pull(targets, pass / this.passes);
      this.keepFeet(targets);
      if (cost < THERE && before.bend.distanceTo(bend) < STILL && before.shift.distanceTo(shift) < STILL * scale) break;
    }
    this.carry(targets);
    // Little by little, or she would jump where two passes are as good as each other.
    const back = smoothstep((this.cost(targets) - best.cost) / BETTER);
    if (back === 0) return;
    bend.lerp(best.bend, back);
    shift.lerp(best.shift, back);
    this.carry(targets);
  }

  /** How far she is from what is asked, as a share of the length of her legs. What the worst pin misses counts so much more that no other goal gets ahead of it. */
  private cost(targets: Targets): number {
    const { motion, stance } = this;
    let [pin, grab] = [0, 0];
    const off = (target: Target, far: number): void => { if (target.pin) pin = Math.max(pin, far); else grab = Math.max(grab, far); };
    for (const { side, limb, joints: [upper, , wrist] } of this.arms) {
      const target = targets[`${side}Hand`];
      if (!target) continue;
      want.copy(motion.places[wrist]!).lerp(target.place, target.weight);
      off(target, limb.off(stance.turns[this.chest]!, stance.places[upper]!, want, motion.places[upper]!.distanceTo(motion.places[wrist]!)));
    }
    for (const { side, limb, joints: [thigh, , ankle] } of this.legs) {
      const target = targets[`${side}Foot`];
      if (target) off(target, limb.off(stance.turns[0]!, stance.places[thigh]!, this.soles[side], motion.places[thigh]!.distanceTo(motion.places[ankle]!)));
    }
    for (const [target, at] of [[targets.head, this.head], [targets.hips, 0]] as const) if (target) off(target, this.missing(motion.places[at]!, target, stance.places[at]!));
    return (pin * FIRST + grab) / this.scale;
  }

  /** Where the hips want to be before anything else pulls, and how they are turned. */
  private holdHips(target: Target | undefined, planted: Planted | null): void {
    const { motion, base } = this;
    base.copy(motion.turns[0]!);
    if (planted) {
      const away = base.angleTo(planted.hips);
      // All the way round it is the other side that is closer, so halfway there is nothing left of the turn.
      const held = away <= TWIST ? away : TWIST * Math.cos((away - TWIST) / (Math.PI - TWIST) * Math.PI / 2);
      if (away > TWIST) base.slerp(turn.copy(planted.hips).slerp(base, held / away), planted.weight);
    }
    if (!target) return;
    if (target.turn) base.slerp(target.turn, turning(target));
    this.shift.copy(target.place).sub(motion.places[0]!).multiplyScalar(target.weight);
  }

  /** Takes spine, head and the roots of her limbs along with the hips. */
  private carry(targets: Targets): void {
    const { motion, stance, bend, trunk, head, neck, chest, base, carried } = this;
    stance.places[0]!.copy(motion.places[0]!).add(this.shift);
    carried.copy(motion.turns[0]!).invert().premultiply(base);
    for (const [at, share] of trunk) {
      if (at > 0) stance.place(at);
      stance.turns[at]!.copy(motion.turns[at]!).premultiply(carried).premultiply(turned(bend, share, turn));
    }
    // She keeps her head as level as her neck allows.
    const level = other.copy(motion.turns[head]!).premultiply(carried);
    if (targets.head?.turn) level.slerp(targets.head.turn, turning(targets.head));
    const above = neck >= 0 ? neck : chest;
    rigid.copy(motion.turns[head]!).premultiply(turn.copy(motion.turns[chest]!).invert().premultiply(stance.turns[chest]!));
    level.multiply(rigid.invert());
    if (level.w < 0) level.set(-level.x, -level.y, -level.z, -level.w);
    limit(level, NECK);
    if (neck >= 0) {
      stance.place(neck);
      stance.turns[neck]!.copy(motion.turns[neck]!).premultiply(turn).premultiply(rigid.identity().slerp(level, 0.5));
    }
    if (above !== head) stance.place(head);
    stance.turns[head]!.copy(motion.turns[head]!).premultiply(turn).premultiply(level);
    for (const arm of this.arms) this.shrug(arm, targets[`${arm.side}Hand`]);
    for (const { joints: [thigh] } of this.legs) stance.place(thigh);
  }

  /** The collarbone follows an arm that goes up or far out. */
  private shrug({ limb, shoulder, joints: [upper, , wrist] }: Arm, target: Target | undefined): void {
    const { motion, stance, chest } = this;
    if (shoulder < 0) { stance.place(upper); return; }
    stance.place(shoulder);
    stance.turns[shoulder]!.copy(motion.turns[shoulder]!).premultiply(turn.copy(motion.turns[chest]!).invert().premultiply(stance.turns[chest]!));
    stance.place(upper);
    if (!target) return;
    const needs = (from: Vector3, to: Vector3, chestTurn: Quaternion): { lift: number; far: number } => {
      const distance = gap.copy(to).sub(from).length();
      const up = gap.dot(raise.set(0, 1, 0).applyQuaternion(chestTurn)) / Math.max(distance, limb.length * 0.2);
      return { lift: clamp(up + 0.25, 0, 1.25), far: smoothstep((distance / limb.length - 0.75) / 0.35) };
    };
    const held = needs(motion.places[upper]!, motion.places[wrist]!, motion.turns[chest]!);
    want.copy(motion.places[wrist]!).lerp(target.place, target.weight);
    const now = needs(stance.places[upper]!, want, stance.turns[chest]!);
    const bone = lever.copy(stance.places[upper]!).sub(stance.places[shoulder]!);
    const size = bone.length();
    if (size < 1e-6) return;
    help.copy(want).sub(stance.places[upper]!).normalize().multiplyScalar(0.3 * size * Math.max(0, now.far - held.far))
      .addScaledVector(raise, 0.45 * size * Math.max(0, now.lift - held.lift));
    tilt.crossVectors(bone, help).divideScalar(size ** 2);
    const angle = tilt.length();
    if (angle < 1e-9) return;
    tilt.multiplyScalar(SHRUG * Math.tanh(angle / SHRUG) / angle);
    stance.turns[shoulder]!.premultiply(turned(tilt, 1, turn));
    stance.place(upper);
  }

  /** Every goal that is still too far away asks back and hips for a little more. */
  private pull(targets: Targets, done: number): void {
    const pinsOnly = done >= 1 - LAST_WORD;
    // First she bows to something low, and what is then still missing makes her crouch.
    const sink = GAINS.sink * (0.2 + done);
    const { motion, stance, pulled, shift, arms, legs, scale } = this;
    const held = targets.hips;
    help.set(0, 0, 0);
    push.set(0, 0, 0);
    let pulls = 0;
    const pivot = stance.places[0]!;
    /** `missing` is in the vector `gap`. */
    const ask = (from: Vector3, { pin }: Target, back: number, hips: number, upright: number): void => {
      const size = Math.max(lever.copy(from).sub(pivot).length(), scale * 0.1);
      help.add(tilt.crossVectors(lever, gap).multiplyScalar(back / size ** 2));
      // What is straight below pulls along her back and bends nothing, so she bows by herself.
      if (gap.y < 0) help.addScaledVector(raise.set(this.skeleton.front, 0, 0).applyQuaternion(this.base), -gap.y * BOW / size);
      const free = held && (held.pin || !pin) ? 1 - held.weight : 1;
      push.x += gap.x * hips * free;
      push.y += gap.y * upright * free;
      push.z += gap.z * hips * free;
      pulls += 1;
    };
    for (const { side, limb, joints: [upper, , wrist] } of arms) {
      const target = targets[`${side}Hand`];
      if (!target || (pinsOnly && !target.pin)) continue;
      const easy = Math.max(limb.length * COMFORT, motion.places[upper]!.distanceTo(motion.places[wrist]!));
      const distance = this.missing(motion.places[wrist]!, target, stance.places[upper]!);
      if (distance <= easy) continue;
      gap.multiplyScalar(Math.min(distance - easy, limb.length * STRONGEST) / distance);
      ask(stance.places[upper]!, target, GAINS.back, GAINS.hips, gap.y < 0 ? sink : GAINS.hips);
    }
    const { head } = targets;
    if (head && !(pinsOnly && !head.pin)) {
      this.missing(motion.places[this.head]!, head, stance.places[this.head]!);
      ask(stance.places[this.head]!, head, GAINS.head, GAINS.hips * 0.5, 0.65);
    } else if (held && !pinsOnly) {
      // Nobody lets the head go along with hips that are moved aside.
      gap.copy(motion.places[this.head]!).addScaledVector(this.shift, 1 - COUNTER);
      gap.y = stance.places[this.head]!.y;
      gap.sub(stance.places[this.head]!).multiplyScalar(0.5);
      ask(stance.places[this.head]!, held, 1, 0, 0);
    }
    for (const { side, limb, joints: [thigh] } of legs) {
      const target = targets[`${side}Foot`];
      if (!target || target.pin || pinsOnly) continue;
      const distance = gap.copy(this.soles[side]).sub(stance.places[thigh]!).length();
      const easy = limb.easy(0);
      if (distance <= easy || held) continue;
      // Her hips give way to a foot, but nobody is pulled to the ground by one.
      push.addScaledVector(gap.setY(0), FOLLOWS * Math.min(distance - easy, limb.length * STRONGEST) / distance);
    }
    if (pulls > 1) { help.divideScalar(pulls); push.divideScalar(pulls); }
    this.bent.add(help);
    this.keepBend();
    pulled.add(push);
    const moved = lever.copy(pulled);
    const around = Math.hypot(moved.x, moved.z);
    if (around > 1e-9) moved.multiplyScalar(soft(around, SHIFTS.around * scale) / around);
    moved.y = soft(pulled.y, scale * (pulled.y < 0 ? SHIFTS.down : SHIFTS.up));
    // Whoever bends or crouches puts the hips back, or falls over.
    gap.copy(stance.places[this.chest]!).sub(pivot).sub(motion.places[this.chest]!).add(motion.places[0]!);
    gap.y = 0;
    gap.multiplyScalar(-BALANCE);
    if (moved.y < 0) gap.add(raise.set(0, 0, this.skeleton.front * moved.y * SQUAT).applyQuaternion(this.base));
    moved.addScaledVector(gap, 1 - (held?.weight ?? 0));
    if (held) shift.copy(held.place).sub(motion.places[0]!).multiplyScalar(held.weight).add(moved); else shift.copy(moved);
  }

  /** Into `gap`: the way from a joint to where its goal is for now. Returns how long it is. */
  private missing(motion: Vector3, { place, weight }: Target, from: Vector3): number {
    return gap.copy(motion).lerp(place, weight).sub(from).length();
  }

  /** No back bends further than a back does. Measured as her hips see it, because she bends forwards and not along x. */
  private keepBend(): void {
    const { bent, bend, base, skeleton: { front } } = this;
    bend.copy(bent).applyQuaternion(turn.copy(base).invert());
    const ahead = bend.x * front;
    const limits = [ahead > 0 ? BENDS.forward : BENDS.back, BENDS.turn, BENDS.side] as const;
    bend.set(soft(bend.x, limits[0]), soft(bend.y, limits[1]), soft(bend.z, limits[2])).applyQuaternion(base);
  }

  /** Her hips never go where a foot, or a hand that is pinned, could not stay in its place. */
  private keepFeet(targets: Targets): void {
    const { motion, stance, legs, arms, shift } = this;
    const origin = stance.places[0]!;
    help.copy(motion.places[0]!).add(shift).sub(origin);
    const keep = (from: Vector3, to: Vector3, longest: number, shortest: number): void => {
      const distance = gap.copy(to).sub(from).sub(help).length();
      const off = distance > longest ? distance - longest : distance < shortest ? distance - shortest : 0;
      if (off !== 0 && distance > 1e-6) help.addScaledVector(gap, off / distance);
    };
    for (let round = 0; round < 3; round += 1) {
      if (!targets.hips?.pin) {
        for (const { side, limb, joints: [upper, , wrist] } of arms) {
          const target = targets[`${side}Hand`];
          if (!target?.pin) continue;
          const held = motion.places[upper]!.distanceTo(motion.places[wrist]!);
          want.copy(motion.places[wrist]!).lerp(target.place, target.weight);
          keep(stance.places[upper]!, want, limb.easy(held), 0);
        }
      }
      for (const { side, limb, joints: [thigh, , ankle] } of legs) {
        const target = targets[`${side}Foot`];
        if (target && !target.pin) continue;
        const held = motion.places[thigh]!.distanceTo(motion.places[ankle]!);
        keep(stance.places[thigh]!, this.soles[side], limb.easy(held), limb.close(held));
      }
    }
    shift.copy(origin).add(help).sub(motion.places[0]!);
  }

  private reach({ limb, joints: [upper, lower, wrist] }: Arm, target: Target | undefined, dt: number): void {
    const { motion, stance, chest } = this;
    if (!target) {
      // An arm nobody holds goes along with her chest and still hangs down.
      const along = rigid.copy(motion.turns[chest]!).invert().premultiply(stance.turns[chest]!);
      turn.setFromUnitVectors(push.set(0, -1, 0).applyQuaternion(along), raise.set(0, -1, 0));
      along.premultiply(other.identity().slerp(turn, HANGS));
      limb.rest();
      stance.turns[upper]!.copy(motion.turns[upper]!).premultiply(along);
      stance.place(lower);
      stance.turns[lower]!.copy(motion.turns[lower]!).premultiply(along);
      stance.place(wrist);
      stance.turns[wrist]!.copy(motion.turns[wrist]!).premultiply(along);
      return;
    }
    want.copy(motion.places[wrist]!).lerp(target.place, target.weight);
    this.extend(limb, chest, [upper, lower, wrist], want, target.weight, dt);
    if (!target.turn) return;
    // Half of a twist comes from the forearm, as its two bones do it.
    const hand = stance.turns[wrist]!;
    const away = other.copy(hand).slerp(target.turn, turning(target)).multiply(turn.copy(hand).invert());
    if (away.w < 0) away.set(-away.x, -away.y, -away.z, -away.w);
    const rod = push.copy(stance.places[wrist]!).sub(stance.places[lower]!).normalize();
    const twist = 2 * Math.atan2(rod.dot(tilt.set(away.x, away.y, away.z)), away.w);
    stance.turns[lower]!.premultiply(turn.setFromAxisAngle(rod, clamp(twist, -WRIST, WRIST) / 2));
    hand.premultiply(turn);
    away.multiply(turn.invert());
    hand.premultiply(limit(away, WRIST));
  }

  private stand({ limb, side, joints }: Leg, target: Target | undefined, dt: number): void {
    const { motion, stance, soles } = this;
    this.extend(limb, 0, joints, soles[side], target?.weight ?? 0, dt);
    const ankle = joints[2];
    const foot = stance.turns[ankle]!;
    // A foot on the ground stays flat on it, one that is lifted goes along with the shin.
    if (!target) other.copy(motion.turns[ankle]!);
    else if (target.turn) other.copy(motion.turns[ankle]!).slerp(target.turn, turning(target));
    else return;
    other.multiply(turn.copy(foot).invert());
    foot.premultiply(limit(other, ANKLE));
  }

  private extend(limb: Limb, root: number, joints: readonly [number, number, number], goal: Vector3, weight: number, dt: number): void {
    const { motion, stance } = this;
    const [upper, lower, end] = joints;
    limb.solve({
      was: motion.turns[root]!, now: stance.turns[root]!, motion: [motion.places[upper]!, motion.places[lower]!, motion.places[end]!],
      root: stance.places[upper]!, goal, weight,
    }, dt);
    stance.turns[upper]!.copy(motion.turns[upper]!).premultiply(limb.upperTurn);
    stance.place(lower);
    stance.turns[lower]!.copy(motion.turns[lower]!).premultiply(limb.lowerTurn);
    stance.place(end);
    stance.turns[end]!.copy(motion.turns[end]!).premultiply(limb.lowerTurn);
  }
}

const turning = ({ weight, turnWeight = 1 }: Target): number => weight * turnWeight;

/** Nears a limit without ever hitting it. */
const soft = (value: number, most: number): number => most * Math.tanh(value / most);

/** A share of a turn that is given as an axis as long as its angle. */
function turned(axis: Vector3, share: number, into: Quaternion): Quaternion {
  const angle = axis.length();
  if (angle < 1e-9) return into.copy(NONE);
  const half = angle * share / 2;
  const scale = Math.sin(half) / angle;
  return into.set(axis.x * scale, axis.y * scale, axis.z * scale, Math.cos(half));
}

/** Cuts a turn down to an angle, in radians. */
function limit(value: Quaternion, most: number): Quaternion {
  const angle = value.angleTo(NONE);
  return angle <= most ? value : value.slerp(NONE, 1 - most / angle);
}
