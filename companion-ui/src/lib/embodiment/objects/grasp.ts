import { Matrix4, Quaternion, Vector3 } from 'three';
import { clamp } from '../ease.js';
import type { Side } from '../hands.js';
import type { SceneObject, Transform } from '../world/scene.js';
import type { FingerMeasure, HandMeasure } from './body.js';
import { compose, newPose, UP, type Pose } from './pose.js';

/** How far around a round thing the palm is from the side that is nearest to her, in radians. A flat one is taken at its side. */
const AROUND = { cylinder: 1.05, box: Math.PI / 2 } as const;
/** The middle of what she holds lies this far towards her knuckles, as a share of the palm. */
const SEAT = 0.82;
/** Half of the thickness of a palm, a finger and a thumb, in metres for a figure of common size. */
const THICK = { palm: 0.014, finger: 0.0075, thumb: 0.008 } as const;
/** From the middle to the side, in metres. Her fingers do not get around anything wider. */
const WIDEST = 0.055;
/** An open finger bends by this much at every joint, in radians. */
const OPEN = 0.1;
/** How far her thumb points up along the thing it holds, as a share. */
const THUMB_RISES = 0.25;
/** The tip of a thumb presses in by this much, in radians. */
const THUMB_PRESSES = 0.3;
/** How far a joint of a finger bends at most, in radians. */
const BENDS = 1.75;

/** How one hand holds one object. */
export interface Grasp {
  /** The wrist as the object sees it. */
  readonly wrist: Pose;
  /** Where the open hand comes from, as the wrist itself sees it: behind, and a little off the palm. */
  readonly before: Pose;
  /** One turn for every joint of every finger. */
  readonly open: readonly Quaternion[];
  readonly closed: readonly Quaternion[];
}

/**
 * Calibrates a hand to an object that stands upright along the y of its grip: the palm lies at its side, the fingers go
 * around it and the thumb comes from the other side. Null when it is too wide for her.
 */
export function graspOf(side: Side, hand: HandMeasure, size: number, { shape, size: extents }: SceneObject, grip: Transform): Grasp | null {
  const out = side === 'left' ? 1 : -1;
  const frame = newPose(grip);
  // A cylinder is as wide from every side, a box as its grip sees it.
  const across = new Vector3(1, 0, 0).applyQuaternion(frame.turn);
  const reach = shape === 'cylinder' ? extents[0] / 2
    : (Math.abs(across.x) * extents[0] + Math.abs(across.y) * extents[1] + Math.abs(across.z) * extents[2]) / 2;
  if (reach > WIDEST * size) return null;
  // As the grip sees it: her fingers, her thumb, and the back of her hand.
  const ahead = new Vector3(0, 0, 1).applyAxisAngle(UP, out * (AROUND[shape] - Math.PI / 2));
  const along = ahead.clone().multiplyScalar(out);
  const back = UP.clone().cross(along);
  const seat = hand.palm * SEAT;
  const off = reach + THICK.palm * size;
  const middle = new Vector3(0, 0, shape === 'cylinder' ? reach : extents[2] / 2);
  const held: Pose = {
    place: middle.addScaledVector(ahead, -seat).addScaledVector(back, off),
    turn: new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(along, back, UP)),
  };
  const before = newPose();
  before.place.set(-0.07 * out, 0.045, 0).multiplyScalar(size);
  const bend = (angle: number): Quaternion => new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), angle * out);
  return {
    wrist: compose(frame, held, newPose()),
    before,
    open: hand.fingers.flatMap(({ bones }) => bones.map((_, at) => (at === 0 ? new Quaternion() : bend(-OPEN)))),
    closed: hand.fingers.flatMap((finger, at) => (at === 0 ? thumbAround(finger, out, seat, off, reach + THICK.thumb * size)
      : bendsAround(finger, out, seat, off, reach + THICK.finger * size).map(bend))),
  };
}

/** Each part of a finger touches the circle that it goes around. Returns where each part points, as an angle from x to y. */
function around(from: readonly [x: number, y: number], lengths: readonly number[], middle: readonly [x: number, y: number], radius: number, way: 1 | -1): number[] {
  let [x, y] = from;
  return lengths.map((length) => {
    const [toX, toY] = [middle[0] - x, middle[1] - y];
    const angle = Math.atan2(toY, toX) + way * Math.asin(Math.min(1, radius / Math.max(Math.hypot(toX, toY), 1e-6)));
    x += Math.cos(angle) * length;
    y += Math.sin(angle) * length;
    return angle;
  });
}

function bendsAround({ root, bones }: FingerMeasure, out: 1 | -1, seat: number, off: number, radius: number): number[] {
  const angles = around([root.x * out, root.y], bones.map(bone => bone.length()), [seat, -off], radius, 1);
  return angles.map((angle, at) => clamp(wrapped(angle - (angles[at - 1] ?? 0)), -BENDS, 0));
}

function thumbAround({ root, bones }: FingerMeasure, out: 1 | -1, seat: number, off: number, radius: number): Quaternion[] {
  const flat = Math.sqrt(1 - THUMB_RISES ** 2);
  const angles = around([root.x * out, root.y], bones.map(bone => bone.length() * flat), [seat, -off], radius, -1);
  angles[angles.length - 1]! += THUMB_PRESSES;
  let above = new Quaternion();
  return angles.map((angle, at) => {
    const wanted = new Vector3(Math.cos(angle) * flat * out, Math.sin(angle) * flat, THUMB_RISES);
    const turn = new Quaternion().setFromUnitVectors(bones[at]!.clone().normalize(), wanted.normalize());
    const local = above.clone().invert().multiply(turn);
    above = turn;
    return local;
  });
}

const wrapped = (angle: number): number => Math.atan2(Math.sin(angle), Math.cos(angle));
