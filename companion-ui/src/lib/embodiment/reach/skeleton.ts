import { Quaternion, Vector3 } from 'three';

/** The joints that move when she reaches for something, each one after the one it hangs on. */
export const JOINTS = [
  'hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
  'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
] as const;
export type JointName = typeof JOINTS[number];

/** A figure at rest. Each joint says what it hangs on and how far from there it sits, in metres. At rest no joint is turned. */
export interface Skeleton {
  /** 1 when she looks along +z, -1 when along -z, as VRM 0 models do. */
  readonly front: 1 | -1;
  readonly joints: readonly { readonly name: JointName; readonly parent: number; readonly offset: Vector3 }[];
  /** Where a joint is in that list, or -1. */
  readonly index: Readonly<Record<JointName, number>>;
}

/** Every joint a limb needs; without them she cannot be posed. */
const NEEDED: readonly JointName[] = [
  'hips', 'spine', 'head', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
  'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
];

/** `places` are the joints of the resting figure, seen from where it stands. Null when a limb is missing or has no length. */
export function skeletonOf(front: 1 | -1, places: Readonly<Partial<Record<JointName, Vector3>>>): Skeleton | null {
  if (NEEDED.some(name => !places[name])) return null;
  const present = JOINTS.filter(name => places[name]);
  const above = (name: JointName): JointName | null => {
    const side = name.startsWith('left') ? 'left' : name.startsWith('right') ? 'right' : null;
    const way: readonly JointName[] = !side ? JOINTS.slice(0, JOINTS.indexOf(name))
      : name.includes('Leg') || name.includes('Foot') ? ['hips', `${side}UpperLeg`, `${side}LowerLeg`]
        : ['hips', 'spine', 'chest', 'upperChest', `${side}Shoulder`, `${side}UpperArm`, `${side}LowerArm`];
    return way.filter(one => present.includes(one) && JOINTS.indexOf(one) < JOINTS.indexOf(name)).at(-1) ?? null;
  };
  const joints = present.map((name) => {
    const parent = above(name);
    return { name, parent: parent ? present.indexOf(parent) : -1, offset: parent ? places[name]!.clone().sub(places[parent]!) : places[name]!.clone() };
  });
  const limbs = joints.filter(({ name }) => /Lower|Hand|Foot/u.test(name));
  if (limbs.some(({ offset }) => !(offset.length() > 1e-4))) return null;
  return { front, joints, index: Object.fromEntries(JOINTS.map(name => [name, present.indexOf(name)])) as Record<JointName, number> };
}

/** How each joint is turned against the one it hangs on, and where the hips are. */
export interface Turns { readonly hips: Vector3; readonly turns: readonly Quaternion[] }

/** The same figure as others see it: where each joint is, and how it is turned. */
export class Stance {
  readonly places: readonly Vector3[];
  readonly turns: readonly Quaternion[];

  constructor(private readonly skeleton: Skeleton) {
    this.places = skeleton.joints.map(() => new Vector3());
    this.turns = skeleton.joints.map(() => new Quaternion());
  }

  read(from: Turns): this {
    this.skeleton.joints.forEach(({ parent }, at) => {
      if (parent < 0) { this.places[at]!.copy(from.hips); this.turns[at]!.copy(from.turns[at]!); } else {
        this.place(at);
        this.turns[at]!.multiplyQuaternions(this.turns[parent]!, from.turns[at]!);
      }
    });
    return this;
  }

  /** Puts a joint where the one above it now carries it. */
  place(at: number): void {
    const { parent, offset } = this.skeleton.joints[at]!;
    this.places[at]!.copy(offset).applyQuaternion(this.turns[parent]!).add(this.places[parent]!);
  }

  write(into: Turns): void {
    this.skeleton.joints.forEach(({ parent }, at) => {
      if (parent < 0) { into.hips.copy(this.places[at]!); into.turns[at]!.copy(this.turns[at]!); }
      else into.turns[at]!.copy(this.turns[parent]!).invert().multiply(this.turns[at]!).normalize();
    });
  }
}
