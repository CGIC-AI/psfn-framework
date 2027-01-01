import { Quaternion, Vector3, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { SIDES } from './hands.js';

interface Leg { readonly thigh: Object3D; readonly shin: Object3D; readonly foot: Object3D; readonly length: number }
/** One leg as she stands, in the space that she stands in. */
interface Bent { readonly leg: Leg; readonly upper: Quaternion; readonly lower: Quaternion; readonly knee: Vector3; readonly ankle: Vector3; readonly top: Vector3 }

/** Moves and turns her hips over her feet, which stay exactly where they are. */
export class Hips {
  private readonly legs: readonly Leg[];
  private readonly hips: Object3D | null;
  private readonly kept = new Map<Object3D, Quaternion>();
  private readonly place = new Vector3();

  constructor({ humanoid }: VRM) {
    this.hips = humanoid.getNormalizedBoneNode('hips');
    this.legs = SIDES.flatMap((side) => {
      const [thigh, shin, foot] = (['UpperLeg', 'LowerLeg', 'Foot'] as const).map(part => humanoid.getNormalizedBoneNode(`${side}${part}`));
      if (!thigh || !shin || !foot || thigh.parent !== this.hips || shin.parent !== thigh || foot.parent !== shin) return [];
      return [{ thigh, shin, foot, length: shin.position.length() + foot.position.length() }];
    });
  }

  /** Before the motion moves her: gives back every bone. The mixer writes only what has changed since its last time. */
  restore(): void {
    if (this.kept.size === 0) return;
    this.hips!.position.copy(this.place);
    for (const [bone, turn] of this.kept) bone.quaternion.copy(turn);
    this.kept.clear();
  }

  /** How much shorter than straight her straighter leg is, as a share of its length; null without two legs. */
  get bent(): number | null {
    return this.legs.length < 2 ? null : Math.min(...this.read().map(({ leg, top, ankle }) => 1 - top.distanceTo(ankle) / leg.length));
  }

  /** Turns her hips, moves them along the ground, and brings them to where her straighter leg is this much shorter than straight. */
  put(bent: number, turn: Readonly<Quaternion> = new Quaternion(), shift: Readonly<Vector3> = new Vector3()): void {
    const { hips } = this;
    if (!hips || this.legs.length < 2) return;
    const before = this.read();
    if (this.kept.size === 0) this.place.copy(hips.position);
    for (const bone of [hips, ...this.legs.flatMap(({ thigh, shin, foot }) => [thigh, shin, foot])]) if (!this.kept.has(bone)) this.kept.set(bone, bone.quaternion.clone());
    hips.quaternion.premultiply(turn);
    hips.position.add(shift);
    const tops = this.legs.map(({ thigh }) => thigh.position.clone().applyQuaternion(hips.quaternion).add(hips.position));
    const rise = Math.min(...before.map(({ leg, ankle }, at) => {
      const top = tops[at]!;
      return Math.sqrt(Math.max(0, ((1 - bent) * leg.length) ** 2 - (top.x - ankle.x) ** 2 - (top.z - ankle.z) ** 2)) + ankle.y - top.y;
    }));
    hips.position.y += rise;
    before.forEach((leg, at) => { this.fold(leg, tops[at]!.setY(tops[at]!.y + rise)); });
  }

  /** Bends one leg between its new hip joint and the foot. */
  private fold({ leg: { thigh, shin, foot }, upper, lower, knee, ankle, top }: Bent, from: Vector3): void {
    const sole = lower.clone().multiply(foot.quaternion);
    const [was, goal] = [ankle.clone().sub(top), ankle.clone().sub(from)];
    const [above, below] = [knee.clone().sub(top), ankle.clone().sub(knee)];
    const [long, short, far] = [above.length(), below.length(), goal.length()];
    // The knee stays on the side where the motion has it.
    const out = above.clone().addScaledVector(was, -above.dot(was) / was.lengthSq());
    out.addScaledVector(goal, -out.dot(goal) / goal.lengthSq()).normalize();
    const along = (long ** 2 - short ** 2 + far ** 2) / (2 * far);
    const bend = goal.clone().multiplyScalar(along / far).addScaledVector(out, Math.sqrt(Math.max(0, long ** 2 - along ** 2)));
    upper.premultiply(between(above, bend));
    lower.premultiply(between(below, goal.sub(bend)));
    thigh.quaternion.copy(this.hips!.quaternion).invert().multiply(upper);
    shin.quaternion.copy(upper).invert().multiply(lower);
    foot.quaternion.copy(lower).invert().multiply(sole);
  }

  private read(): Bent[] {
    const { position, quaternion } = this.hips!;
    return this.legs.map((leg) => {
      const upper = quaternion.clone().multiply(leg.thigh.quaternion);
      const lower = upper.clone().multiply(leg.shin.quaternion);
      const top = leg.thigh.position.clone().applyQuaternion(quaternion).add(position);
      const knee = leg.shin.position.clone().applyQuaternion(upper).add(top);
      return { leg, upper, lower, top, knee, ankle: leg.foot.position.clone().applyQuaternion(lower).add(knee) };
    });
  }
}

const between = (from: Vector3, to: Vector3): Quaternion => new Quaternion().setFromUnitVectors(from.clone().normalize(), to.clone().normalize());
