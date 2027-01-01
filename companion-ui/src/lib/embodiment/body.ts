import {
  AnimationClip, AnimationMixer, Euler, MathUtils, Quaternion, QuaternionKeyframeTrack, Sphere, Vector3,
  type AnimationAction, type Object3D, type Ray,
} from 'three';
import { VRMLookAtExpressionApplier, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import type { MotionLayer } from './director.js';
import { smoothstep } from './ease.js';
import type { Figure } from './framing.js';
import type { Look } from './gaze.js';
import { SIDES, type Hands, type Side } from './hands.js';
import { HEAD_RADIUS } from './touch.js';

const NECK_SHARE = 0.35;
/** The joints of each finger from the thumb to the little one, and how much of its bend each of them takes. */
const JOINTS = [
  [['ThumbMetacarpal', 0.35], ['ThumbProximal', 0.7], ['ThumbDistal', 1]],
  ...(['Index', 'Middle', 'Ring', 'Little'] as const).map(finger =>
    [[`${finger}Proximal`, 0.8], [`${finger}Intermediate`, 1], [`${finger}Distal`, 0.6]] as const),
] as const;
/**
 * Degrees a resting thumb turns across the palm and down towards it, joint by joint. The motions tilt the left and the
 * right one in opposite ways and keep them straight, so a hand that is free gets this instead.
 */
const THUMB_RESTS = [[14, 6], [14, 6], [20, 4]] as const;
/** How far each of them goes to the side of the thumb when they spread. */
const SPREADS = [0.8, 1, 0.25, -0.5, -1.25] as const;
const ofHand = (side: Side): VRMHumanBoneName[] => JOINTS.flatMap(joints => joints.map(([joint]): VRMHumanBoneName => `${side}${joint}`));
/** Bones that turn on top of what the motion gave them. */
const TURNED: readonly VRMHumanBoneName[] = [
  'chest', 'upperChest', 'leftShoulder', 'rightShoulder', 'neck', 'head', 'leftEye', 'rightEye', 'leftHand', 'rightHand', ...SIDES.flatMap(ofHand),
];
/** A motion that bends a finger by so many degrees only opens and closes the hand; with so many more it has formed it on purpose. */
const SHAPED = { from: 10, over: 40 } as const;
/** So many degrees a finger is bent in a hand that only hangs there. One held further than that was formed as well. */
const RELAXED = 35;
/** Degrees between empty and full lungs: the chest rises, the shoulders go along, and the head stays level. */
const BREATH = { chest: -1.1, shoulders: 1.5, neck: 0.9 } as const;
const STANDS_ON = ['leftFoot', 'leftToes', 'rightFoot', 'rightToes'] as const;
/** How far other legs and shoes can carry her from the ground, as a share of the height of her hips. */
const OTHER_LEGS = 0.15;

interface Turned {
  readonly bone: Object3D;
  /** The rotation the motion alone asks for. */
  readonly base: Quaternion;
}

/** The skeleton: blends the motions the director chose, then turns head and eyes over them. */
export class Body {
  private readonly mixer: AnimationMixer;
  private readonly clips = new Map<string, AnimationClip>();
  private readonly playing = new Map<string, AnimationAction>();
  /** How much of its own life each hand keeps during a motion, 0 to 1, and during this frame's mixture of them. */
  private readonly freedom = new Map<string, Readonly<Record<Side, number>>>();
  private readonly free: Record<Side, number> = { left: 1, right: 1 };
  private readonly turned = new Map<VRMHumanBoneName, Turned>();
  /** A VRM 0 model looks down its negative z axis, which flips every turn except the one around y. */
  private readonly front: 1 | -1;
  private readonly eyesInHead: Vector3;
  /** Where she looks from, seen from her head bone, if not from between her eye bones. */
  private readonly sight: Vector3;
  private readonly halfEyeGap: number;
  private readonly headRadius: number;
  /** The same skeleton once more, unseen, to try a motion on. */
  private readonly double: Object3D;
  /** What touches the ground when she stands, as points below the bones of her double. */
  private readonly soles: readonly { readonly bone: Object3D; readonly point: Vector3 }[];

  constructor(private readonly vrm: VRM, private readonly figure: Figure, sight: Vector3 | null = null) {
    this.mixer = new AnimationMixer(vrm.scene);
    this.front = vrm.meta.metaVersion === '0' ? -1 : 1;
    for (const name of TURNED) {
      const bone = vrm.humanoid.getNormalizedBoneNode(name);
      if (bone) this.turned.set(name, { bone, base: bone.quaternion.clone() });
    }
    const [left, right] = (['leftEye', 'rightEye'] as const).map(name => this.turned.get(name)?.bone.position);
    this.eyesInHead = left && right ? left.clone().add(right).multiplyScalar(0.5) : new Vector3(0, 0.07, 0.07 * this.front);
    this.sight = sight ? new Vector3(sight.x * this.front, sight.y, sight.z * this.front) : this.eyesInHead;
    this.halfEyeGap = left && right ? left.distanceTo(right) / 2 : 0;
    // As large as the volume that feels a touch, which follows the figure too.
    this.headRadius = HEAD_RADIUS * (figure.eyes - figure.hips) / 0.56;
    this.double = vrm.humanoid.normalizedHumanBonesRoot.clone();
    this.soles = STANDS_ON.flatMap((name) => {
      const bone = this.double.getObjectByName(vrm.humanoid.getNormalizedBoneNode(name)?.name ?? '');
      return bone ? [{ bone, point: new Vector3(0, figure.floor - bone.getWorldPosition(new Vector3()).y, 0) }] : [];
    });
  }

  addClip(id: string, clip: AnimationClip): void {
    this.bringToGround(clip);
    this.clips.set(id, clip);
    this.freedom.set(id, { left: this.freedomIn(clip, 'left'), right: this.freedomIn(clip, 'right') });
  }

  private freedomIn({ tracks }: AnimationClip, side: Side): number {
    const fingers = new Set(ofHand(side).map(name => `${this.vrm.humanoid.getNormalizedBoneNode(name)?.name}.quaternion`));
    let most = 0;
    for (const { name, values } of tracks) {
      if (!fingers.has(name)) continue;
      const first = new Quaternion().fromArray(values);
      for (let at = 0; at < values.length; at += 4) {
        const turn = new Quaternion().fromArray(values, at);
        most = Math.max(most, first.angleTo(turn), turn.angleTo(new Quaternion()) - MathUtils.degToRad(RELAXED));
      }
    }
    return 1 - smoothstep((MathUtils.radToDeg(most) - SHAPED.from) / SHAPED.over);
  }

  /** Motions are made on other legs, on which she would hover or sink. Her own soles reach the ground once in each. */
  private bringToGround({ tracks, duration }: AnimationClip): void {
    const hips = this.vrm.humanoid.getNormalizedBoneNode('hips');
    const height = tracks.find(({ name }) => name === `${hips?.name}.position`);
    if (!height) return;
    const mixer = new AnimationMixer(this.double);
    mixer.clipAction(new AnimationClip('', duration, tracks)).play();
    let lowest = Infinity;
    for (let step = 0; step < 12; step += 1) {
      mixer.setTime(duration * step / 12);
      for (const { bone, point } of this.soles) lowest = Math.min(lowest, bone.localToWorld(point.clone()).y);
    }
    mixer.stopAllAction();
    const gap = lowest - this.figure.floor;
    // Further away she does not stand but sit, lie or fly.
    if (Math.abs(gap) > (this.figure.hips - this.figure.floor) * OTHER_LEGS) return;
    for (let at = 1; at < height.values.length; at += 3) height.values[at]! -= gap;
  }

  pose(layers: readonly MotionLayer[]): void {
    // The mixer writes a bone only when its value changes, so last frame's turns have to go first.
    for (const { bone, base } of this.turned.values()) bone.quaternion.copy(base);
    const wanted = new Set<string>();
    for (const side of SIDES) this.free[side] = layers.reduce((sum, { motion, weight }) => sum + weight * (this.freedom.get(motion.id)?.[side] ?? 1), 0);
    for (const { motion, slot, time, weight } of layers) {
      const key = `${motion.id} ${slot}`;
      const action = this.playing.get(key) ?? this.start(key, motion.id, slot);
      if (!action) continue;
      wanted.add(key);
      action.time = time;
      action.setEffectiveWeight(weight);
    }
    for (const [key, action] of this.playing) {
      if (!wanted.has(key)) { action.stop(); this.playing.delete(key); }
    }
    this.mixer.update(0);
    for (const { bone, base } of this.turned.values()) base.copy(bone.quaternion);
  }

  /** Direction from her face, as the motion holds it, to a point in the world. */
  lookTo(point: Vector3): Look {
    const head = this.turned.get('head')?.bone;
    if (!head) return { yaw: 0, pitch: 0 };
    const local = head.worldToLocal(point.clone()).sub(this.sight);
    const ahead = local.z * this.front;
    return {
      yaw: MathUtils.radToDeg(Math.atan2(local.x * this.front, ahead)),
      pitch: MathUtils.radToDeg(Math.atan2(-local.y, Math.hypot(local.x, ahead))),
    };
  }

  /**
   * Where a hand meets her head, as the motion holds it: x to her left, y up and z to the front, in head radii from
   * the middle. Measured before the head turns, so that leaning into the hand does not move the spot.
   */
  handOnHead(ray: Ray): Vector3 | null {
    const head = this.turned.get('head')?.bone;
    if (!head) return null;
    head.updateWorldMatrix(true, false);
    const local = ray.clone().applyMatrix4(head.matrixWorld.clone().invert());
    const middle = new Vector3(0, this.eyesInHead.y, 0);
    const spot = local.intersectSphere(new Sphere(middle, this.headRadius), new Vector3()) ?? local.closestPointToPoint(middle, new Vector3());
    return spot.sub(middle).divideScalar(this.headRadius).multiply(new Vector3(this.front, 1, this.front));
  }

  /** `tilt` tips her head towards her left shoulder, in degrees. */
  turnHead({ yaw, pitch }: Look, tilt = 0): void {
    this.turn('neck', yaw * NECK_SHARE, pitch * NECK_SHARE, tilt * NECK_SHARE);
    this.turn('head', yaw * (1 - NECK_SHARE), pitch * (1 - NECK_SHARE), tilt * (1 - NECK_SHARE));
  }

  /** Lungs from empty to full, 0 to 1. */
  breathe(fill: number): void {
    // Around the middle of a breath the motion keeps its own pose.
    const share = fill - 0.5;
    this.turn(this.turned.has('upperChest') ? 'upperChest' : 'chest', 0, BREATH.chest * share);
    this.turn('leftShoulder', 0, 0, -BREATH.shoulders * share);
    this.turn('rightShoulder', 0, 0, BREATH.shoulders * share);
    this.turn('neck', 0, BREATH.neck * share);
  }

  /** Lets her hands live, as far as the motions leave them free. */
  moveHands(hands: Hands): void {
    for (const side of SIDES) {
      const free = this.free[side];
      if (free < 0.01) continue;
      // The palm looks down and the fingers point away from her when she stands with her arms spread.
      const out = side === 'left' ? 1 : -1;
      const { fingers, wrist } = hands.pose(side);
      this.turn(`${side}Hand`, wrist.turn * free, 0, wrist.bend * free * out);
      JOINTS.forEach((joints, at) => {
        const { curl, spread } = fingers[at]!;
        joints.forEach(([joint, share], depth) => {
          const aside = depth === 0 ? -out * spread * SPREADS[at]! * free : 0;
          const bend = curl * share * free * out;
          // A thumb bends across the palm, the others towards it.
          if (at === 0) {
            const [across, down] = THUMB_RESTS[depth]!;
            this.turned.get(`${side}${joint}`)?.bone.quaternion.slerp(new Quaternion(), free);
            this.turn(`${side}${joint}`, across * out * free + bend + aside, (down + curl * share * 0.3) * free);
          } else this.turn(`${side}${joint}`, aside, 0, bend);
        });
      });
    }
  }

  /** The hand that a ray passes more closely. */
  handNear(ray: Ray): Side {
    const [left, right] = SIDES.map((side) => {
      const place = this.vrm.humanoid.getRawBoneNode(`${side}Hand`)?.getWorldPosition(new Vector3());
      return place ? ray.distanceSqToPoint(place) : Infinity;
    });
    return left! <= right! ? 'left' : 'right';
  }

  /** `distance` is how far away the thing is that she looks at: near things bring the eyes together. */
  turnEyes({ yaw, pitch }: Look, distance: number): void {
    const { lookAt } = this.vrm;
    if (lookAt?.applier instanceof VRMLookAtExpressionApplier) {
      lookAt.yaw = yaw;
      lookAt.pitch = pitch;
      return;
    }
    const inward = MathUtils.radToDeg(Math.atan2(this.halfEyeGap, Math.max(distance, 0.3)));
    this.turn('leftEye', yaw - inward, pitch);
    this.turn('rightEye', yaw + inward, pitch);
  }

  private turn(name: VRMHumanBoneName, yaw: number, pitch: number, roll = 0): void {
    const [x, y, z] = [pitch * this.front, yaw, -roll * this.front].map(MathUtils.degToRad) as [number, number, number];
    this.turned.get(name)?.bone.quaternion.multiply(new Quaternion().setFromEuler(new Euler(x, y, z, 'YXZ')));
  }

  private start(key: string, id: string, slot: number): AnimationAction | null {
    const clip = this.clips.get(id);
    if (!clip) return null;
    // One clip has one action; a second run that overlaps the first needs a clip object of its own.
    const own = slot === 0 ? clip : new AnimationClip(key, clip.duration, clip.tracks);
    const action = this.mixer.clipAction(own).reset().play();
    this.playing.set(key, action);
    return action;
  }

  dispose(): void {
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.vrm.scene);
  }
}

/** Standing and breathing with the arms down, for a model that came without motions. */
export function standingClip({ humanoid, meta }: VRM, raised = false): AnimationClip {
  const front = meta.metaVersion === '0' ? -1 : 1;
  const times = [0, 0.7, 1.4, 2.1, 2.8, 3.5, 4.2];
  const turn = (name: VRMHumanBoneName, angles: (breath: number) => readonly [number, number, number]): QuaternionKeyframeTrack[] => {
    const bone = humanoid.getNormalizedBoneNode(name);
    if (!bone) return [];
    const values = times.flatMap((time) => {
      const [x, y, z] = angles(0.5 - 0.5 * Math.cos(2 * Math.PI * time / 4.2));
      return new Quaternion().setFromEuler(new Euler(x * front, y, z * front)).toArray();
    });
    return [new QuaternionKeyframeTrack(`${bone.name}.quaternion`, times, values)];
  };
  return new AnimationClip('standing', 4.2, [
    ...turn('spine', breath => [0.012 * breath, 0, 0]),
    ...turn('chest', breath => [-0.03 * breath, 0, 0]),
    ...turn('neck', breath => [0.016 * breath, 0, 0]),
    ...turn('leftUpperArm', breath => [0.08, 0, raised ? 1.04 : -1.2 + 0.02 * breath]),
    ...turn('rightUpperArm', breath => [0.08, 0, raised ? -1.04 : 1.2 - 0.02 * breath]),
    ...turn('leftLowerArm', () => [0, -0.22, 0]),
    ...turn('rightLowerArm', () => [0, 0.22, 0]),
  ]);
}
