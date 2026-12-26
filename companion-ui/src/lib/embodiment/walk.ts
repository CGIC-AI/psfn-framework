import { Quaternion, Vector3, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { clamp, smoothstep } from './ease.js';

/** Distance through a step, in strides of one foot. */
export interface Stride {
  readonly steps: number;
  readonly length: number;
  readonly weight: number;
}

const axis = new Vector3(1, 0, 0);

/** Place the supporting foot under the travelling body and swing the other one through.
 * Bend the knee to keep the sole level. The conversational motion still owns the upper body. */
export class Walk {
  private readonly legs: { thigh: Object3D; shin: Object3D; ankle: Object3D; side: number }[] = [];
  private readonly hips: Object3D | null;
  private readonly rest = new Vector3();
  private readonly base = new Map<Object3D, Quaternion>();
  private readonly position = new Vector3();
  private readonly front: number;

  constructor({ humanoid, meta }: VRM) {
    this.front = meta.metaVersion === '0' ? -1 : 1;
    this.hips = humanoid.getNormalizedBoneNode('hips');
    if (this.hips) this.rest.copy(this.hips.position);
    for (const side of ['left', 'right'] as const) {
      const thigh = humanoid.getNormalizedBoneNode(`${side}UpperLeg`);
      const shin = humanoid.getNormalizedBoneNode(`${side}LowerLeg`);
      const ankle = humanoid.getNormalizedBoneNode(`${side}Foot`);
      if (thigh && shin && ankle && shin.position.length() && ankle.position.length()) {
        this.legs.push({ thigh, shin, ankle, side: side === 'left' ? 0 : 1 });
      }
    }
  }

  /** Restore before the mixer runs. It writes only tracks that changed. */
  restore(): void {
    if (!this.base.size) return;
    this.hips?.position.copy(this.position);
    for (const [bone, rotation] of this.base) bone.quaternion.copy(rotation);
    this.base.clear();
  }

  pose({ steps, length, weight }: Stride): void {
    if (!this.hips || this.legs.length !== 2 || !weight) return;
    const { hips, front } = this;
    this.position.copy(hips.position);
    const turn = (bone: Object3D, rotation: Quaternion): void => {
      this.base.set(bone, bone.quaternion.clone());
      bone.quaternion.slerp(rotation, weight);
    };
    const cycle = Math.PI * steps;
    const halfStep = length / 2;
    const reach = Math.min(...this.legs.map(({ shin, ankle }) => shin.position.length() + ankle.position.length()));
    const drop = reach - Math.sqrt(Math.max(0, reach ** 2 - halfStep ** 2));
    const dip = drop * Math.cos(cycle) ** 2 + reach * 0.012;
    const sway = front * Math.sin(cycle) * length * 0.06;
    hips.position.lerp(this.rest.clone().add(new Vector3(sway, -dip, 0)), weight);
    turn(hips, new Quaternion());
    for (const { thigh, shin, ankle, side } of this.legs) {
      const phase = (steps + side) % 2;
      const swing = phase > 1;
      const z = length * (swing ? smoothstep(phase - 1) - 0.5 : 0.5 - phase);
      const lift = swing ? length * 0.16 * Math.sin(phase * Math.PI) ** 2 : 0;
      const a = shin.position.length(), b = ankle.position.length();
      const down = a + b - dip - lift;
      const bend = Math.acos(clamp((down * down + z * z - a * a - b * b) / (2 * a * b), -1, 1));
      const pitch = -Math.atan2(z, down) - Math.atan2(b * Math.sin(bend), a + b * Math.cos(bend));
      turn(thigh, new Quaternion().setFromAxisAngle(axis, front * pitch));
      turn(shin, new Quaternion().setFromAxisAngle(axis, front * bend));
      turn(ankle, new Quaternion().setFromAxisAngle(axis, -front * (pitch + bend)));
    }
  }
}
