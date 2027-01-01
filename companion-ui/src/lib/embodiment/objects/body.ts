import type { Quaternion, Vector3 } from 'three';
import type { Side } from '../hands.js';
import type { JointName } from '../reach/skeleton.js';
import type { Pose } from './pose.js';

/** One finger at rest, as its hand sees it: along x away from a left wrist and against it from a right one, the thumb at +z and the palm at -y. */
export interface FingerMeasure {
  /** Its first joint, seen from the wrist. */
  readonly root: Vector3;
  /** From each joint to the next one, the last one to the tip. */
  readonly bones: readonly Vector3[];
}
/** Thumb first, then from the index finger to the little one. Empty for a hand that has none. */
export interface HandMeasure { readonly fingers: readonly FingerMeasure[]; /** From the wrist to the knuckles, in metres. */ readonly palm: number }

/**
 * The figure as the objects in the room need it. All places and turns are those of the room, and no bone is turned while
 * she stands at rest with her arms spread and looks along +z.
 */
export interface ObjectBody {
  /** 1 for a figure of common size. */
  readonly size: number;
  readonly hands: Readonly<Record<Side, HandMeasure>>;
  /** Where a joint is right now, and how its bone is turned. False when she has none of that name. */
  read: (joint: JointName, into: Pose) => boolean;
  /** Turns a bone for this step; the next one begins with her pose again. What hangs on it goes along. */
  turn: (joint: JointName, turn: Quaternion) => void;
  /** Leads a wrist, or lets go of it for null. False when it is somebody else's, or was taken away since the last call. */
  lead: (side: Side, goal: Pose | null) => boolean;
  /** Whether nobody else has this hand, nor has pinned it. */
  free: (side: Side) => boolean;
  /** The place nearest to this one where this wrist is while she stands straight and holds something. */
  ease: (side: Side, place: Readonly<Vector3>) => Vector3;
  /** Turns the joints of all fingers for this step, in the order of `hands`, by so much of the way from her own motion. */
  fingers: (side: Side, turns: readonly Quaternion[], weight: number) => void;
}
