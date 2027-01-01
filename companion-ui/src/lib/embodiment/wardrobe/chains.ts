import { PropertyBinding, type Object3D } from 'three';
import type { VRM, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import { AvatarModelError } from '../model-file.js';
import type { ChainSettings, SpringTuning } from '../sidecars/formats.js';

const KEYS = ['stiffness', 'drag', 'gravity'] as const;
interface Tuned { readonly joint: VRMSpringBoneJoint; readonly stiffness: number; readonly drag: number; readonly gravity: number }

/** How hair and hanging clothes swing, as far as their author lets a person change it. */
export class Chains {
  private readonly joints: ReadonlyMap<string, readonly Tuned[]>;
  private tuned: Readonly<Record<string, SpringTuning>> = {};

  /** Before the simulation takes any spring away: it gives them back as they are then. */
  constructor(vrm: VRM, private readonly chains: readonly ChainSettings[]) {
    const springs = new Map<Object3D, VRMSpringBoneJoint>([...vrm.springBoneManager?.joints ?? []].map(joint => [joint.bone, joint]));
    this.joints = new Map(chains.map(({ id, roots }) => {
      const found: Tuned[] = [];
      for (const root of roots) {
        vrm.scene.getObjectByName(PropertyBinding.sanitizeNodeName(root))?.traverse((bone) => {
          const joint = springs.get(bone);
          if (joint) found.push({ joint, stiffness: joint.settings.stiffness, drag: joint.settings.dragForce, gravity: joint.settings.gravityPower });
        });
      }
      return [id, found];
    }));
  }

  get tuning(): Readonly<Record<string, SpringTuning>> { return this.tuned; }

  /** Throws, and changes nothing, when a factor is outside of what its author allows. */
  check(tuning: Readonly<Record<string, SpringTuning>>): void {
    for (const [id, factors] of Object.entries(tuning)) {
      const chain = this.chains.find(one => one.id === id);
      if (!chain) throw new AvatarModelError(`There is no chain "${id}".`);
      for (const key of KEYS) {
        const value = factors[key] ?? 1;
        if (!(value >= chain[key].min && value <= chain[key].max)) throw new AvatarModelError(`The ${key} of "${id}" goes from ${chain[key].min} to ${chain[key].max} times what it was.`);
      }
    }
  }

  /** Factors on what the file says. What is not named goes back to that. */
  tune(tuning: Readonly<Record<string, SpringTuning>>): void {
    this.check(tuning);
    this.tuned = tuning;
    for (const [id, joints] of this.joints) {
      const { stiffness = 1, drag = 1, gravity = 1 } = tuning[id] ?? {};
      for (const { joint: { settings }, ...rest } of joints) {
        settings.stiffness = rest.stiffness * stiffness;
        settings.dragForce = Math.min(1, rest.drag * drag);
        settings.gravityPower = rest.gravity * gravity;
      }
    }
  }
}
