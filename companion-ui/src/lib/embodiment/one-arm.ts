import { Quaternion, QuaternionLinearInterpolant, type AnimationClip, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { GestureState, MotionInfo } from './director.js';
import { clamp, smoothstep } from './ease.js';
import { SIDES, type Side } from './hands.js';
import type { EmbodimentGesture } from './protocol.js';

/** Gestures of one arm alone, over whatever the rest of her does. */
export interface OneArmGestures {
  /** With which hand alone she can make it. */
  readonly hands: (gesture: EmbodimentGesture) => readonly Side[];
  /** Makes it once. False when she cannot. */
  readonly play: (gesture: EmbodimentGesture, side: Side) => boolean;
  /** How the newest one of this arm is going, as `gesture` of the stage tells it of her whole body. */
  readonly state: (side: Side) => GestureState;
  /** Breaks it off; the arm comes back from wherever it is. */
  readonly drop: (side: Side) => void;
}

const FINGERS = [...['Metacarpal', 'Proximal', 'Distal'].map(joint => `Thumb${joint}`),
  ...['Index', 'Middle', 'Ring', 'Little'].flatMap(finger => ['Proximal', 'Intermediate', 'Distal'].map(joint => finger + joint))];
const armOf = (side: Side): VRMHumanBoneName[] => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', ...FINGERS].map(part => `${side}${part}` as VRMHumanBoneName);
const TRUNK = ['spine', 'chest', 'upperChest'] as const satisfies readonly VRMHumanBoneName[];
/** How much of what the motion does with her trunk goes along with one arm. */
const TRUNK_SHARE = 0.3;
/** An arm takes part in a motion when its upper or its lower half turns this far, in radians. */
const MOVES = 0.5;
/** Before and after this turn the arm only hangs there, and where it hangs she may sit or carry something. */
const LEAVES = 0.14;
/** Seconds of the way into a gesture, out of it, and back from one that is broken off. */
const FADES = { into: 0.35, out: 0.5, cut: 0.35 } as const;
/** How finely a motion is looked through, in seconds. */
const LOOK = 0.05;

type Curve = (time: number, into: Quaternion) => Quaternion;
interface Motion {
  readonly gesture: EmbodimentGesture;
  /** Only bones that the motion turns. */
  readonly curves: ReadonlyMap<VRMHumanBoneName, Curve>;
  /** When each arm that takes part is under way, in seconds. */
  readonly when: Readonly<Partial<Record<Side, readonly [from: number, to: number]>>>;
}
interface Run { readonly motion: Motion; /** The arm of the motion that is used. */ readonly source: Side; time: number; /** Seconds since it was broken off. */ cut: number | null }

const opposite = (side: Side): Side => (side === 'left' ? 'right' : 'left');
/** As a mirror between her left and her right shows a turn. Normalized bones are not turned at rest, so this is all there is to it. */
const mirrored = (turn: Quaternion): Quaternion => turn.set(turn.x, -turn.y, -turn.z, turn.w);

/**
 * Takes one arm out of a motion of the whole body, from the shoulder to the fingers and with a little of the trunk, and
 * lays it over her pose. An arm that the motion does not use gets the other one's part in a mirror.
 */
export class OneArm implements OneArmGestures {
  private readonly motions: Motion[] = [];
  /** The newest last. Those before it are on their way out. */
  private readonly runs: Record<Side, Run[]> = { left: [], right: [] };
  private readonly ended: Record<Side, 'over' | 'none'> = { left: 'none', right: 'none' };
  private readonly kept = new Map<Object3D, Quaternion>();
  private turns = 0;

  constructor(private readonly humanoid: VRM['humanoid']) {}

  /** True while an arm makes a gesture or comes back from one. */
  get active(): boolean { return SIDES.some(side => this.runs[side].length > 0); }

  add({ kind, loop, gesture }: Pick<MotionInfo, 'kind' | 'loop' | 'gesture'>, { tracks, duration }: AnimationClip): void {
    if (kind !== 'gesture' || loop || !gesture) return;
    const curves = new Map<VRMHumanBoneName, Curve>();
    for (const name of [...TRUNK, ...SIDES.flatMap(armOf)]) {
      const track = tracks.find(one => one.name === `${this.humanoid.getNormalizedBoneNode(name)?.name}.quaternion`);
      if (!track) continue;
      const between = new QuaternionLinearInterpolant(track.times, track.values, 4, new Float32Array(4));
      curves.set(name, (time, into) => into.fromArray(between.evaluate(time) as Float32Array));
    }
    const when = Object.fromEntries(SIDES.flatMap((side) => { const used = usedIn(curves, side, duration); return used ? [[side, used]] : []; }));
    if (Object.keys(when).length > 0) this.motions.push({ gesture, curves, when });
  }

  hands(gesture: EmbodimentGesture): readonly Side[] { return this.motions.some(motion => motion.gesture === gesture) ? SIDES : []; }

  play(gesture: EmbodimentGesture, side: Side): boolean {
    const choices = this.motions.filter(motion => motion.gesture === gesture);
    const motion = choices[this.turns % Math.max(1, choices.length)];
    if (!motion) return false;
    this.turns += 1;
    this.drop(side);
    const source = motion.when[side] ? side : opposite(side);
    this.runs[side].push({ motion, source, time: motion.when[source]![0], cut: null });
    this.ended[side] = 'over';
    return true;
  }

  state(side: Side): GestureState { return this.runs[side].length > 0 ? 'playing' : this.ended[side]; }

  drop(side: Side): void {
    for (const run of this.runs[side]) {
      if (run.cut !== null) continue;
      run.cut = 0;
      this.ended[side] = 'none';
    }
  }

  /** Ends everything at once, for somebody who keeps still. */
  rest(): void { for (const side of SIDES) { this.drop(side); this.runs[side] = []; } }

  /** As if no arm had made one yet. */
  reset(): void {
    this.rest();
    this.turns = 0;
    for (const side of SIDES) this.ended[side] = 'none';
  }

  /** Time passes without a picture. */
  skip(seconds: number): void { for (const side of SIDES) this.pass(side, seconds); }

  /** Before the motion moves her: gives back every bone. The mixer writes only what has changed since its last time. */
  restore(): void {
    for (const [bone, turn] of this.kept) bone.quaternion.copy(turn);
    this.kept.clear();
  }

  /** After everything else has moved her arms, and before somebody leads them. */
  pose(dt: number): void {
    for (const side of SIDES) {
      this.pass(side, dt);
      for (const run of this.runs[side]) this.lay(side, run);
    }
  }

  private pass(side: Side, seconds: number): void {
    if (this.runs[side].length === 0) return;
    this.runs[side] = this.runs[side].filter((run) => {
      run.time += seconds;
      if (run.cut !== null) run.cut += seconds;
      return run.time < run.motion.when[run.source]![1] && (run.cut ?? 0) < FADES.cut;
    });
  }

  private lay(side: Side, { motion: { curves, when }, source, time, cut }: Run): void {
    const [from, to] = when[source]!;
    const third = (to - from) / 3;
    const weight = smoothstep((time - from) / Math.min(FADES.into, third)) * smoothstep((to - time) / Math.min(FADES.out, third)) * (1 - smoothstep((cut ?? 0) / FADES.cut));
    const mirror = source !== side;
    const theirs = armOf(source);
    armOf(side).forEach((name, at) => {
      const turn = curves.get(theirs[at]!)?.(time, wanted);
      const bone = turn && this.keep(name);
      if (bone) bone.quaternion.slerp(mirror ? mirrored(turn) : turn, weight);
    });
    for (const name of TRUNK) {
      const turn = curves.get(name)?.(time, wanted);
      const bone = turn && this.keep(name);
      if (!bone) continue;
      // Only what the motion changes: how she holds herself is not its business here.
      turn.premultiply(curves.get(name)!(0, first).invert());
      bone.quaternion.multiply(share.identity().slerp(mirror ? mirrored(turn) : turn, weight * TRUNK_SHARE));
    }
  }

  private keep(name: VRMHumanBoneName): Object3D | null {
    const bone = this.humanoid.getNormalizedBoneNode(name);
    if (bone && !this.kept.has(bone)) this.kept.set(bone, bone.quaternion.clone());
    return bone;
  }
}

/** From when to when an arm is somewhere else than at the beginning; null when it never goes far. */
function usedIn(curves: Motion['curves'], side: Side, duration: number): readonly [number, number] | null {
  let [from, to, most] = [duration, 0, 0];
  for (let time = 0; time <= duration; time += LOOK) {
    for (const part of ['UpperArm', 'LowerArm'] as const) {
      const curve = curves.get(`${side}${part}`);
      const far = curve ? curve(0, first).angleTo(curve(time, wanted)) : 0;
      most = Math.max(most, far);
      if (far < LEAVES) continue;
      from = Math.min(from, time);
      to = Math.max(to, time);
    }
  }
  return most >= MOVES ? [clamp(from - LOOK, 0, duration), clamp(to + LOOK, 0, duration)] : null;
}

const [wanted, first, share] = [new Quaternion(), new Quaternion(), new Quaternion()];
