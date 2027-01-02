import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Quaternion, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

/** Every scenario in numbers is shown at each of these, in pictures a second. */
export const RATES = [30, 60, 72, 90] as const;
/** So long one of the pictures takes, in seconds. */
export const STALL = 0.25;
/** The chance in every run. The figure of `Workshop` takes the same. */
export const SEED = 7;

/** A number that must not become larger than `most`, looked at after each of her steps and in each picture, which lies between two of them. */
export interface Limit { readonly most: number; readonly of: (drawn: boolean) => number }
type Limits = Readonly<Record<string, Limit>>;
interface Companionable { stepped: (() => void) | null; readonly steps: number; readonly dropped: number }

const LIMBS = [
  ['leftUpperArm', 'leftLowerArm', 'leftHand'], ['rightUpperArm', 'rightLowerArm', 'rightHand'],
  ['leftUpperLeg', 'leftLowerLeg', 'leftFoot'], ['rightUpperLeg', 'rightLowerLeg', 'rightFoot'],
] as const satisfies readonly (readonly VRMHumanBoneName[])[];
const TORSO = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head'] as const satisfies readonly VRMHumanBoneName[];
/** Below this bend, in radians, a limb is straight, and which way it is bent means nothing. */
const STRAIGHT = 0.06;

/** What is true of her in any scenario: every number is one, no bone grows, and no elbow or knee bends the other way. */
export function soundness(vrm: VRM): Limits {
  const node = (name: VRMHumanBoneName) => vrm.humanoid.getRawBoneNode(name)!;
  const at = (name: VRMHumanBoneName): Vector3 => node(name).getWorldPosition(new Vector3());
  const pairs = [...LIMBS.flatMap(([a, b, c]) => [[a, b], [b, c]] as const), ...TORSO.slice(1).map((name, before) => [TORSO[before]!, name] as const)];
  const lengths = (): number[] => pairs.map(([from, to]) => at(from).distanceTo(at(to)));
  vrm.scene.updateMatrixWorld();
  const rest = lengths();
  /** Which way a limb was bent last, seen from its upper half. */
  const bends = new Map<string, Vector3>();
  const flips = (): number => LIMBS.reduce((count, [upper, middle, end]) => {
    const [a, b, c] = [at(upper), at(middle), at(end)];
    const [one, two] = [b.clone().sub(a).normalize(), c.sub(b).normalize()];
    if (one.angleTo(two) < STRAIGHT) return count;
    const way = one.cross(two).normalize().applyQuaternion(node(upper).getWorldQuaternion(new Quaternion()).invert());
    const before = bends.get(upper);
    bends.set(upper, way);
    return before && before.dot(way) < 0 ? count + 1 : count;
  }, 0);
  return {
    'numbers that are none': { most: 0, of: () => [...LIMBS.flat(), ...TORSO].filter(name => !node(name).matrixWorld.elements.every(Number.isFinite)).length },
    'longest stretch of a bone, %': { most: 0.1, of: () => Math.max(...lengths().map((length, which) => Math.abs(length / rest[which]! - 1) * 100)) },
    'limbs that flipped': { most: 0, of: flips },
  };
}

/**
 * Plays one scenario at one rate and keeps the worst of every number. Where a number is too large it keeps everything up to
 * that step, and nothing after it: what was asked for, when each picture came, and the numbers of each step. With `PROOF_OUT`
 * both are written into that folder.
 */
export class Trace {
  private readonly pictures: number[] = [];
  private readonly inputs: { readonly picture: number; readonly input: unknown }[] = [];
  private readonly rows: { readonly step: number; readonly picture: number; readonly values: readonly number[] }[] = [];
  private readonly worst = new Map<string, { value: number; readonly most: number }>();
  private readonly found = new Map<string, number>();
  private limits: Limits = {};
  private columns: readonly string[] = [];
  private broken: { readonly what: string; readonly value: number; readonly most: number; readonly step: number; readonly picture: number } | null = null;
  private longest = 0;

  constructor(
    private readonly scenario: string, private readonly name: string, readonly rate: number,
    private readonly vrm: VRM, private readonly she: Companionable, private readonly draw: (seconds: number) => void,
  ) {}

  /** From now on these numbers count, and no others. */
  watch(limits: Limits): void {
    this.limits = limits;
    this.columns = [...new Set([...this.columns, ...Object.keys(limits)])];
  }

  /** Asks for something, and keeps what it was. */
  ask(input: unknown): void { if (!this.broken) this.inputs.push({ picture: this.pictures.length, input }); }

  /**
   * So many seconds of pictures. With `stall` the one in the middle takes a quarter of a second. `lead` hears before each
   * picture how late it is, as a pointer is read once for each of them, and gives back what it asked for. `each` is called
   * after every one of her steps.
   */
  play(seconds: number, { stall = false, lead, each }: { readonly stall?: boolean; readonly lead?: (time: number) => unknown; readonly each?: () => void } = {}): void {
    let time = 0;
    let waits = stall;
    while (time < seconds - 1e-9) {
      const late = waits && time >= seconds / 2;
      if (late) waits = false;
      const interval = late ? STALL : 1 / this.rate;
      time += interval;
      const asked = lead?.(time);
      if (asked !== undefined) this.ask(asked);
      const before = this.she.steps;
      this.she.stepped = () => { each?.(); this.look(false); };
      if (!this.broken) this.pictures.push(interval);
      this.draw(interval);
      this.she.stepped = null;
      this.longest = Math.max(this.longest, this.she.steps - before);
      this.look(true);
    }
  }

  /** A number that counts once, at the end of something. */
  measure(what: string, value: number, most: number): void {
    this.found.set(what, value);
    this.keep(what, value, most);
  }

  private look(drawn: boolean): void {
    this.vrm.scene.updateMatrixWorld();
    const values = new Map(Object.entries(this.limits).map(([what, { of }]) => [what, of(drawn)]));
    if (!this.broken) this.rows.push({ step: this.she.steps, picture: this.pictures.length, values: this.columns.map(what => values.get(what) ?? NaN) });
    for (const [what, value] of values) this.keep(what, value, this.limits[what]!.most);
  }

  private keep(what: string, value: number, most: number): void {
    const before = this.worst.get(what);
    if (!before || !(value <= before.value)) this.worst.set(what, { value, most });
    // Not a number is never small enough.
    if (!(value <= most) && !this.broken) this.broken = { what, value, most, step: this.she.steps, picture: this.pictures.length };
  }

  /** Says what was wrong first, if anything was. */
  end(): void {
    const { scenario, name, rate, broken } = this;
    this.measure('most steps in one picture', this.longest, 6);
    const metrics = Object.fromEntries([...this.worst].map(([what, { value, most }]) => [what, { worst: Math.round(value * 1e4) / 1e4, most }]));
    const folder = process.env.PROOF_OUT;
    if (folder) {
      mkdirSync(folder, { recursive: true });
      const file = (kind: string): string => join(folder, `${scenario}-${name}-${rate}.${kind}.json`.replaceAll(/[^\w.-]+/gu, '-'));
      writeFileSync(file('metrics'), `${JSON.stringify({ scenario, name, rate, seed: SEED, steps: this.she.steps, leftOut: this.she.dropped, metrics }, null, 1)}\n`);
      if (broken) {
        writeFileSync(file('trace'), `${JSON.stringify({
          scenario, name, rate, seed: SEED, broken, pictures: this.pictures, inputs: this.inputs, columns: this.columns,
          steps: this.rows.map(({ step, picture, values }) => [step, picture, ...values]),
        })}\n`);
      }
    }
    if (broken) throw new Error(`${scenario}, ${name}, ${rate} Hz: ${broken.what} was ${broken.value} and may be ${broken.most}, first in step ${broken.step}, picture ${broken.picture}.`);
  }
}

/** From one place to another as a hand goes there: slow, fast, slow. */
export function towards(from: Vector3, to: Vector3, seconds: number): (time: number) => Vector3 {
  return (time) => {
    const share = Math.min(1, time / seconds);
    return from.clone().lerp(to, share * share * share * (share * (share * 6 - 15) + 10));
  };
}
