import {
  AnimationClip, AnimationMixer, Euler, MathUtils, Quaternion, QuaternionKeyframeTrack, Vector3,
  type AnimationAction, type Object3D,
} from 'three';
import { VRMLookAtExpressionApplier, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import type { MotionLayer } from './director.js';
import type { Look } from './gaze.js';

const NECK_SHARE = 0.35;
/** Bones that turn on top of what the motion gave them. */
const TURNED = ['neck', 'head', 'leftEye', 'rightEye'] as const;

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
  private readonly turned = new Map<typeof TURNED[number], Turned>();
  /** A VRM 0 model looks down its negative z axis, which flips every turn except the one around y. */
  private readonly front: 1 | -1;
  private readonly eyesInHead: Vector3;
  private readonly halfEyeGap: number;

  constructor(private readonly vrm: VRM) {
    this.mixer = new AnimationMixer(vrm.scene);
    this.front = vrm.meta.metaVersion === '0' ? -1 : 1;
    for (const name of TURNED) {
      const bone = vrm.humanoid.getNormalizedBoneNode(name);
      if (bone) this.turned.set(name, { bone, base: bone.quaternion.clone() });
    }
    const [left, right] = (['leftEye', 'rightEye'] as const).map(name => this.turned.get(name)?.bone.position);
    this.eyesInHead = left && right ? left.clone().add(right).multiplyScalar(0.5) : new Vector3(0, 0.07, 0.07 * this.front);
    this.halfEyeGap = left && right ? left.distanceTo(right) / 2 : 0;
  }

  addClip(id: string, clip: AnimationClip): void { this.clips.set(id, clip); }

  pose(layers: readonly MotionLayer[]): void {
    // The mixer writes a bone only when its value changes, so last frame's turns have to go first.
    for (const { bone, base } of this.turned.values()) bone.quaternion.copy(base);
    const wanted = new Set<string>();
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
    const local = head.worldToLocal(point.clone()).sub(this.eyesInHead);
    const ahead = local.z * this.front;
    return {
      yaw: MathUtils.radToDeg(Math.atan2(local.x * this.front, ahead)),
      pitch: MathUtils.radToDeg(Math.atan2(-local.y, Math.hypot(local.x, ahead))),
    };
  }

  turnHead({ yaw, pitch }: Look): void {
    this.turn('neck', yaw * NECK_SHARE, pitch * NECK_SHARE);
    this.turn('head', yaw * (1 - NECK_SHARE), pitch * (1 - NECK_SHARE));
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

  private turn(name: typeof TURNED[number], yaw: number, pitch: number): void {
    const turn = new Quaternion().setFromEuler(new Euler(MathUtils.degToRad(pitch) * this.front, MathUtils.degToRad(yaw), 0, 'YXZ'));
    this.turned.get(name)?.bone.quaternion.multiply(turn);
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
export function standingClip({ humanoid, meta }: VRM): AnimationClip {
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
    ...turn('leftUpperArm', breath => [0.08, 0, -1.2 + 0.02 * breath]),
    ...turn('rightUpperArm', breath => [0.08, 0, 1.2 - 0.02 * breath]),
    ...turn('leftLowerArm', () => [0, -0.22, 0]),
    ...turn('rightLowerArm', () => [0, 0.22, 0]),
  ]);
}
