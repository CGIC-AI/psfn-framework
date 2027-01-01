import { Quaternion, Vector3 } from 'three';
import { clamp } from '../ease.js';
import type { Pose } from './host.js';

/** How near to the hand something on a ray can be pulled, in metres, and how far away it can be pushed, as a multiple of where it was. */
const NEAREST = 0.15;
const FARTHEST = 2.5;

/**
 * Something that is held by a hand or hangs on a ray, as if on a stick: target = handNow * inverse(handStart) * start.
 * So taking it moves nothing, whatever lies between the hand and the thing.
 */
export class Hold {
  /** Where it is now. */
  readonly target: Pose;
  /** The same, seen from the hand. */
  private readonly offset: Pose;
  private readonly far: number;

  constructor(hand: Pose, start: Pose) {
    this.target = { position: start.position.clone(), rotation: start.rotation.clone() };
    this.offset = { position: new Vector3(), rotation: new Quaternion() };
    this.rebase(hand);
    this.far = Math.max(NEAREST, -this.offset.position.z) * FARTHEST;
  }

  /** The hand is suddenly somewhere else because the person was moved. What it holds stays where it is. */
  rebase({ position, rotation }: Pose): void {
    const back = rotation.clone().invert();
    this.offset.position.copy(this.target.position).sub(position).applyQuaternion(back);
    this.offset.rotation.copy(back).multiply(this.target.rotation);
  }

  follow({ position, rotation }: Pose): Pose {
    this.target.position.copy(this.offset.position).applyQuaternion(rotation).add(position);
    this.target.rotation.copy(rotation).multiply(this.offset.rotation);
    return this.target;
  }

  /** Further along the ray, or nearer for less than 0, in metres. A hand points along its own -z. */
  deepen(by: number): void {
    const now = -this.offset.position.z;
    this.offset.position.z = -clamp(now + by, Math.min(now, NEAREST), Math.max(now, this.far));
  }
}
