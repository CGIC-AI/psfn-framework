import { Quaternion, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { Side } from '../hands.js';
import { CARRYING as OWNER, type Posing } from '../reach/posing.js';
import type { JointName } from '../reach/skeleton.js';
import type { FingerMeasure, HandMeasure, ObjectBody } from './body.js';
import type { Pose } from './pose.js';

const FINGERS = [
  ['ThumbMetacarpal', 'ThumbProximal', 'ThumbDistal'],
  ...(['Index', 'Middle', 'Ring', 'Little'] as const).map(finger => [`${finger}Proximal`, `${finger}Intermediate`, `${finger}Distal`] as const),
] as const;
/** The last bone of a finger as a share of the one before it. */
const TIP = 0.85;
/** From the wrist to the knuckles of a hand without fingers, in metres for a figure of common size. */
const PALM = 0.085;
/** A hand holds something this far from its shoulder at most, as a share of the arm. Less than she bends or stretches for. */
const EASY = 0.87;
const HALF_TURN = new Quaternion(0, 1, 0, 0);

/** A bone of her own skeleton, and how it is turned at rest against one that is not turned. */
interface OwnBone { readonly node: Object3D; readonly rest: Quaternion }

/**
 * A VRM figure whose wrists are led through `Posing`. It reads and turns her own bones and not the normalized ones, so
 * that what stands in the room has the last word, also after `contact/`. She has to be at rest when this is made.
 */
export class FigureBody implements ObjectBody {
  readonly hands: Readonly<Record<Side, HandMeasure>>;
  private readonly bones = new Map<VRMHumanBoneName, OwnBone>();
  private readonly fingerNames: Readonly<Record<Side, readonly (readonly VRMHumanBoneName[])[]>>;
  private readonly led: Record<Side, boolean> = { left: false, right: false };
  /** Where her wrists shall be in the room; null for a hand that nothing leads here. */
  readonly goals: Record<Side, Vector3 | null> = { left: null, right: null };

  /** From her hips to her shoulders at rest, as the space she stands in sees it, and how long her arms are. */
  private readonly arms: Readonly<Record<Side, { readonly shoulder: Vector3; readonly length: number }>>;

  constructor(private readonly vrm: VRM, private readonly posing: Posing, readonly size: number) {
    // Models of VRM 0 look along -z.
    const back = vrm.meta.metaVersion === '0';
    vrm.scene.updateMatrixWorld(true);
    for (const name of Object.keys(vrm.humanoid.humanBones) as VRMHumanBoneName[]) {
      const [node, plain] = [vrm.humanoid.getRawBoneNode(name), vrm.humanoid.getNormalizedBoneNode(name)];
      if (!node || !plain) continue;
      const unturned = plain.getWorldQuaternion(new Quaternion());
      if (back) unturned.multiply(HALF_TURN);
      this.bones.set(name, { node, rest: unturned.invert().multiply(node.getWorldQuaternion(new Quaternion())) });
    }
    const at = (name: VRMHumanBoneName): Vector3 => vrm.humanoid.getNormalizedBoneNode(name)?.getWorldPosition(new Vector3()) ?? new Vector3();
    const turned = vrm.humanoid.normalizedHumanBonesRoot.getWorldQuaternion(new Quaternion()).invert();
    const arm = (side: Side): { shoulder: Vector3; length: number } => {
      const [shoulder, elbow, wrist] = [at(`${side}UpperArm`), at(`${side}LowerArm`), at(`${side}Hand`)];
      return { shoulder: shoulder.clone().sub(at('hips')).applyQuaternion(turned), length: shoulder.distanceTo(elbow) + elbow.distanceTo(wrist) };
    };
    this.arms = { left: arm('left'), right: arm('right') };
    const measure = (side: Side): HandMeasure => {
      const fingers = this.fingerNames[side].map((names): FingerMeasure => {
        const [root, ...bones] = names.map((name) => {
          const { x, y, z } = vrm.humanoid.getNormalizedBoneNode(name)!.position;
          return back ? new Vector3(-x, y, -z) : new Vector3(x, y, z);
        });
        return { root: root!, bones: [...bones, bones.at(-1)!.clone().multiplyScalar(TIP)] };
      });
      return fingers.length > 0 ? { fingers, palm: fingers[2]!.root.length() } : { fingers, palm: PALM * size };
    };
    // A grasp counts on all five, so a hand that lacks one has none.
    const named = (side: Side): VRMHumanBoneName[][] => {
      const all = FINGERS.map(names => names.map(name => `${side}${name}` as const));
      return all.flat().every(name => this.bones.has(name)) ? all : [];
    };
    this.fingerNames = { left: named('left'), right: named('right') };
    this.hands = { left: measure('left'), right: measure('right') };
  }

  read(joint: JointName, { place, turn }: Pose): boolean {
    const bone = this.bones.get(joint);
    if (!bone) return false;
    bone.node.getWorldPosition(place);
    this.turnOf(bone, turn);
    return true;
  }

  turn(joint: JointName, turn: Quaternion): void {
    const bone = this.bones.get(joint);
    if (bone) this.point(bone, turn);
  }

  free(side: Side): boolean { return this.posing.held.every(({ effector, owner, pinned }) => effector !== `${side}Hand` || (owner === OWNER && !pinned)); }

  ease(side: Side, place: Readonly<Vector3>): Vector3 {
    const { humanoid } = this.vrm;
    const { shoulder, length } = this.arms[side];
    const hips = humanoid.getNormalizedBoneNode('hips')!.getWorldPosition(new Vector3());
    const from = shoulder.clone().applyQuaternion(humanoid.normalizedHumanBonesRoot.getWorldQuaternion(spare)).add(hips);
    return place.clone().sub(from).clampLength(0, length * EASY).add(from);
  }

  lead(side: Side, goal: Pose | null): boolean {
    const { posing, led } = this;
    const hand = `${side}Hand` as const;
    // Whoever pins a hand that is led here wants it to stay where it is.
    if (goal && posing.pinned(hand)) {
      posing.reach(hand, null, { owner: OWNER });
      this.goals[side] = null;
      return led[side] = false;
    }
    const mine = led[side] && posing.held.some(({ effector, owner }) => effector === hand && owner === OWNER);
    this.goals[side] = null;
    if (!goal) {
      led[side] = false;
      return !mine || posing.reach(hand, null, { owner: OWNER });
    }
    if (led[side] && !mine) return led[side] = false;
    const { x, y, z, w } = goal.turn;
    led[side] = posing.reach(hand, goal.place, { owner: OWNER, rotation: [x, y, z, w] });
    if (led[side]) this.goals[side] = goal.place.clone();
    return led[side];
  }

  fingers(side: Side, turns: readonly Quaternion[], weight: number): void {
    let at = 0;
    for (const names of this.fingerNames[side]) {
      const above = this.turnOf(this.bones.get(`${side}Hand`)!, new Quaternion());
      for (const name of names) {
        const bone = this.bones.get(name)!;
        // As its parent sees it, between what it does by itself and what is asked.
        const own = above.clone().invert().multiply(this.turnOf(bone, new Quaternion())).slerp(turns[at]!, weight);
        this.point(bone, above.multiply(own));
        at += 1;
      }
    }
  }

  private turnOf({ node, rest }: OwnBone, into: Quaternion): Quaternion {
    return node.getWorldQuaternion(into).multiply(spare.copy(rest).invert());
  }
  private point({ node, rest }: OwnBone, turn: Quaternion): void {
    node.parent!.getWorldQuaternion(node.quaternion).invert().multiply(turn).multiply(rest).normalize();
  }
}
const spare = new Quaternion();
