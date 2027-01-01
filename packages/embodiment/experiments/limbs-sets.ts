import type { RigidBody } from '@dimforge/rapier3d-compat';
import { Vector3 } from 'three';
import { armLinks, Chain, type ChainFailure, type Link } from '../../../companion-ui/src/lib/embodiment/objects/chain.js';
import type { ObjectBody } from '../../../companion-ui/src/lib/embodiment/objects/body.js';
import { compose, newPose, relative, type Pose } from '../../../companion-ui/src/lib/embodiment/objects/pose.js';
import { groups, KIND, ObjectRoom, poseOf, STEP, still } from '../../../companion-ui/src/lib/embodiment/objects/room.js';
import { Segments, type SegmentName } from '../../../companion-ui/src/lib/embodiment/objects/segments.js';
import { JOINTS, type JointName } from '../../../companion-ui/src/lib/embodiment/reach/skeleton.js';
import { STUDIO } from '../../../companion-ui/src/lib/embodiment/world/studio.js';
import { broken, excess, round, spread, Watch, type Gates, type Spread } from './measure.js';

export { JOINTS, STEP };
/** When each part begins, in seconds. Three pushes of a second, and then the forces are switched on and off ten times a second. */
export const PARTS = { start: 0, reach: 1, hold: 2.5, wrist: 4, chest: 7, hips: 10, rest: 13, toggle: 15, settle: 18, end: 20 } as const;
const PUSHED = 1;
/**
 * Decided before the first run. Millimetres, except for the counts, and milliseconds for one step on this machine at full speed.
 * `returns`: what is left two seconds after the last push. `rest`: what moves in one step then. `feet`: how far planted feet
 * slide. `sinks`: how far her hips drop. `jump`: the largest step of a wrist while the forces come and go.
 * `torn`: how far her chest gets away from where her hips hold it. Only this one came after a first run, which had called hips
 * good that left the rest of her behind.
 */
const GATES: Gates = { failures: 0, returns: 10, rest: 0.5, feet: 10, sinks: 50, jump: 20, leftover: 0, costP95: 1, torn: 30 };
/** What a device of a profile takes longer than this machine, and what she may use of each picture for her limbs, in milliseconds. */
const PROFILES = { high: { slower: 1, budget: 1 }, standard: { slower: 4, budget: 2 }, low: { slower: 10, budget: 2 } } as const;

export interface Recorded {
  readonly size: number;
  /** For every step seven numbers for each joint: place and turn. */
  readonly poses: readonly (readonly number[])[];
}

/** What of her forces move. Whatever is not named follows the pose. */
interface Plan {
  readonly links: readonly Link[];
  /** Hips that hang on nothing but her legs. */
  readonly hips?: true;
  /** Feet that only the floor holds. Otherwise they are planted where the pose has them. */
  readonly feet?: 'loose';
  /** Whether these parts weigh anything. The arms that ship do not, because her muscles know their weight. */
  readonly weight: boolean;
}

const TORSO: readonly Link[] = [{ part: 'chest', on: 'hips', torque: 200, inertia: 3 }, { part: 'head', on: 'chest', torque: 40, inertia: 0.1 }];
const ARMS = [...armLinks('left'), ...armLinks('right')];
/** From the hips down. The last one of each is the ankle, whose foot may be planted. */
const LEGS: readonly Link[] = (['left', 'right'] as const).flatMap((side): Link[] => [
  { part: `${side}UpperLeg`, on: 'hips', torque: 200, inertia: 4 },
  { part: `${side}LowerLeg`, on: `${side}UpperLeg`, hinge: true, torque: 200, inertia: 6 },
  { part: `${side}Foot`, on: `${side}LowerLeg`, torque: 120, inertia: 12 },
]);

const PLANS: Readonly<Record<string, Plan>> = {
  'nothing': { links: [], weight: false },
  'one arm': { links: armLinks('left'), weight: false },
  'both arms': { links: ARMS, weight: false },
  'arms and torso': { links: [...TORSO, ...ARMS], weight: false },
  'arms and torso, with weight': { links: [...TORSO, ...ARMS], weight: true },
  'hips on planted legs': { links: LEGS, hips: true, weight: false },
  'hips on planted legs, with weight': { links: LEGS, hips: true, weight: true },
  'both arms, and hips on planted legs': { links: [...LEGS, ...ARMS], hips: true, weight: false },
  'all but planted feet': { links: [...LEGS, ...TORSO, ...ARMS], hips: true, weight: false },
  'all but planted feet, with weight': { links: [...LEGS, ...TORSO, ...ARMS], hips: true, weight: true },
  'all of her on loose feet, with weight': { links: [...LEGS, ...TORSO, ...ARMS], hips: true, feet: 'loose', weight: true },
};

/** Her pose of one step, as far as the parts of her read it. What only hands that carry something need is left out. */
class Body implements Pick<ObjectBody, 'size' | 'hands' | 'read'> {
  readonly hands = { left: { fingers: [], palm: 0.08 }, right: { fingers: [], palm: 0.08 } };
  readonly size: number;
  now = 0;
  constructor(private readonly recorded: Recorded) { this.size = recorded.size; }
  readonly read = (joint: JointName, into: Pose): boolean => {
    const at = JOINTS.indexOf(joint) * 7;
    const pose = this.recorded.poses[this.now]!;
    if (!Number.isFinite(pose[at])) return false;
    into.place.set(pose[at]!, pose[at + 1]!, pose[at + 2]!);
    into.turn.set(pose[at + 3]!, pose[at + 4]!, pose[at + 5]!, pose[at + 6]!);
    return true;
  };
}

/** Her parts in an empty room, some of them moved by forces, and a ball that pushes. */
class Trial {
  readonly failures: { readonly at: number; readonly why: ChainFailure }[] = [];
  readonly segments: Segments;
  private readonly chain: Chain;
  private readonly ball: RigidBody;
  private constructor(private readonly room: ObjectRoom, private readonly body: Body, private readonly plan: Plan) {
    this.segments = new Segments(room, body as unknown as ObjectBody);
    this.chain = new Chain(room, this.segments, plan.links, body.size ** 5);
    const { world, rapier: { RigidBodyDesc, ColliderDesc } } = room;
    this.ball = world.createRigidBody(RigidBodyDesc.kinematicPositionBased().setTranslation(0, -5, 0));
    world.createCollider(ColliderDesc.ball(0.06).setCollisionGroups(groups('proxy')), this.ball);
    if (plan.feet === 'loose') {
      // The engine keeps the floor from her, because her pose does. Here only the floor can hold her.
      for (const name of ['leftFoot', 'rightFoot'] as const) this.part(name).collider.setCollisionGroups((KIND.body << 16) | KIND.fixed | KIND.proxy);
      world.forEachCollider((collider) => { if (collider.collisionGroups() === groups('fixed')) collider.setCollisionGroups((KIND.fixed << 16) | KIND.prop | KIND.body); });
    }
  }

  static async open(recorded: Recorded, plan: Plan): Promise<Trial> {
    return new Trial(await ObjectRoom.open({ ...STUDIO, objects: [] }), new Body(recorded), plan);
  }

  part(name: SegmentName): NonNullable<ReturnType<Segments['parts']['get']>> { return this.segments.parts.get(name)!; }
  get active(): boolean { return this.chain.active; }

  yields(on: boolean): void {
    const { chain, plan, room: { rapier: { RigidBodyType } } } = this;
    if (on === chain.active || plan.links.length === 0) return;
    if (!on) { this.stop(); return; }
    chain.start();
    if (plan.hips) { this.part('hips').body.setBodyType(RigidBodyType.Dynamic, true); this.part('hips').body.setGravityScale(0, true); }
    if (plan.hips && !plan.feet) for (const name of ['leftFoot', 'rightFoot'] as const) this.part(name).body.setBodyType(RigidBodyType.KinematicPositionBased, true);
    if (plan.weight) for (const { body } of this.segments.parts.values()) body.setGravityScale(1, true);
  }
  private stop(): void {
    this.chain.stop();
    const { body } = this.part('hips');
    if (body.isKinematic()) return;
    still(body, poseOf(body, newPose()));
    body.setBodyType(this.room.rapier.RigidBodyType.KinematicPositionBased, true);
  }

  /** One step as the engine does it. Returns false once the simulation has lost her. */
  step(at: number): void {
    const { body, segments, room, chain } = this;
    body.now = at;
    segments.read();
    if (chain.active) chain.aim();
    segments.lead();
    room.step();
    const why = chain.active ? chain.check() : null;
    if (!why) return;
    this.failures.push({ at: round(at * STEP), why });
    this.stop();
  }

  push(place: Vector3 | null): void { this.ball.setNextKinematicTranslation(place ?? { x: 0, y: -5, z: 0 }); if (!place) this.ball.setTranslation({ x: 0, y: -5, z: 0 }, true); }
  get joints(): number { return this.room.world.impulseJoints.len(); }
  dispose(): void { this.stop(); this.room.dispose(); }
}

/** Every set is pushed from four sides, half as far again from two of them. The worst of all counts. */
const SIDES = [{ turned: 0, deeper: 1 }, { turned: Math.PI / 2, deeper: 1.5 }, { turned: Math.PI, deeper: 1 }, { turned: -Math.PI / 2, deeper: 1.5 }] as const;
type PushSide = typeof SIDES[number];
/** Where the ball ends inside of a part that does not give way, and which way it goes there: 15 cm in half a second, and away at once. */
const PUSHES = [
  { from: PARTS.wrist, part: 'leftHand', way: new Vector3(0, -1, 0), deep: 0.1 },
  { from: PARTS.chest, part: 'chest', way: new Vector3(0, 0, -1), deep: 0.1 },
  { from: PARTS.hips, part: 'hips', way: new Vector3(-1, 0, 0), deep: 0.08 },
] as const satisfies readonly { from: number; part: SegmentName; way: Vector3; deep: number }[];
const UPRIGHT = new Vector3(0, 1, 0);
const ACROSS = new Vector3(0, 0, 1);
function ballAt(trial: Trial, time: number, { turned, deeper }: PushSide): Vector3 | null {
  const push = PUSHES.find(({ from }) => time >= from && time < from + PUSHED);
  if (!push) return null;
  const { wanted, rod } = trial.part(push.part);
  const middle = rod.clone().multiplyScalar(0.5).applyQuaternion(wanted.turn).add(wanted.place);
  const share = Math.min(1, (time - push.from) / 0.5);
  const thick = { leftHand: 0.013, chest: 0.1, hips: 0.11 }[push.part];
  // A hand is thin from above and wide from the side, so it is pushed down or up only.
  const way = push.part === 'leftHand' ? push.way.clone().applyAxisAngle(ACROSS, Math.abs(turned) > 2 ? Math.PI : 0) : push.way.clone().applyAxisAngle(UPRIGHT, turned);
  return middle.addScaledVector(way, (push.deep * deeper + 0.15) * share - 0.15 - 0.06 - thick);
}

interface Quality {
  readonly failures: readonly { readonly side?: number; readonly at: number; readonly why: string }[];
  /** The farthest that any part was from its pose during each push, and how many seconds the last 10 mm took after it. Millimetres. */
  readonly gave: Readonly<Record<'wrist' | 'chest' | 'hips', number>>;
  readonly calmAfter: Readonly<Record<'wrist' | 'chest' | 'hips', number | null>>;
  readonly returns: number; readonly rest: number; readonly feet: number; readonly sinks: number; readonly jump: number; readonly torn: number;
  /** Joints that stay in the world after everything was switched off. */
  readonly leftover: number;
}

async function pushed(recorded: Recorded, plan: Plan, side: PushSide): Promise<Quality> {
  const trial = await Trial.open(recorded, plan);
  const place = (name: SegmentName): Vector3 => new Vector3().copy(trial.part(name).body.translation() as Vector3);
  const names = [...trial.segments.parts.keys()];
  const gave = { wrist: 0, chest: 0, hips: 0 };
  const calm: Record<keyof typeof gave, number | null> = { wrist: 0, chest: 0, hips: 0 };
  let [returns, rest, feet, sinks, jump, torn] = [0, 0, 0, 0, 0, 0];
  let before = new Map(names.map(name => [name, place(name)]));
  const steps = recorded.poses.length;
  trial.step(0);
  trial.yields(true);
  for (let step = 1; step < steps; step += 1) {
    const time = step * STEP;
    if (time >= PARTS.toggle && time < PARTS.settle && step % 6 === 0) trial.yields(!trial.active);
    if (step === Math.round(PARTS.settle / STEP)) trial.yields(true);
    trial.push(ballAt(trial, time, side));
    trial.step(step);
    const places = new Map(names.map(name => [name, place(name)]));
    const off = Math.max(...names.map(name => places.get(name)!.distanceTo(trial.part(name).wanted.place))) * 1000;
    const moved = Math.max(...names.map(name => places.get(name)!.distanceTo(before.get(name)!))) * 1000;
    for (const [name, from] of [['wrist', PARTS.wrist], ['chest', PARTS.chest], ['hips', PARTS.hips]] as const) {
      if (time < from || time >= from + 3) continue;
      gave[name] = Math.max(gave[name], Number.isFinite(off) ? off : Infinity);
      if (time > from + PUSHED && !(off <= 10)) calm[name] = round(time - from - PUSHED);
    }
    if (time >= PARTS.toggle - 0.5 && time < PARTS.toggle) { returns = Math.max(returns, off); rest = Math.max(rest, moved); }
    if (time >= PARTS.toggle && time < PARTS.settle) for (const name of ['leftHand', 'rightHand'] as const) jump = Math.max(jump, places.get(name)!.distanceTo(before.get(name)!) * 1000);
    for (const name of ['leftFoot', 'rightFoot'] as const) feet = Math.max(feet, places.get(name)!.distanceTo(trial.part(name).wanted.place) * 1000);
    sinks = Math.max(sinks, (trial.part('hips').wanted.place.y - places.get('hips')!.y) * 1000);
    const [hips, chest] = [trial.part('hips'), trial.part('chest')];
    const held = compose(poseOf(hips.body, newPose()), relative(hips.wanted, chest.wanted, newPose()), newPose());
    torn = Math.max(torn, held.place.distanceTo(places.get('chest')!) * 1000);
    before = places;
  }
  trial.yields(false);
  const leftover = trial.joints;
  trial.dispose();
  for (const name of ['wrist', 'chest', 'hips'] as const) { gave[name] = round(gave[name]); if (calm[name] !== null && calm[name] > 1.95) calm[name] = null; }
  return { failures: trial.failures, gave, calmAfter: calm, returns: round(returns), rest: round(rest), feet: round(feet), sinks: round(sinks), jump: round(jump), torn: round(torn), leftover };
}

/** The worst that any of the four sides did to it. */
async function judge(recorded: Recorded, plan: Plan): Promise<Quality> {
  const all: Quality[] = [];
  for (const side of SIDES) all.push(await pushed(recorded, plan, side));
  const most = (of: (quality: Quality) => number): number => Math.max(...all.map(of));
  const each = <Value>(of: (name: 'wrist' | 'chest' | 'hips') => Value): Record<'wrist' | 'chest' | 'hips', Value> => ({ wrist: of('wrist'), chest: of('chest'), hips: of('hips') });
  return {
    failures: all.flatMap(({ failures }, side) => failures.map(failure => ({ side, ...failure }))),
    gave: each(name => most(({ gave }) => gave[name])), calmAfter: each(name => (all.some(({ calmAfter }) => calmAfter[name] === null) ? null : most(({ calmAfter }) => calmAfter[name]!))),
    returns: most(({ returns }) => returns), rest: most(({ rest }) => rest), feet: most(({ feet }) => feet), sinks: most(({ sinks }) => sinks), jump: most(({ jump }) => jump), torn: most(({ torn }) => torn), leftover: most(({ leftover }) => leftover),
  };
}

export interface Cost { readonly step: Spread; readonly mean: number }
/** The same pushes with nothing but the watch. A set that fails goes on as a pose, so it is started anew every time. */
async function time(recorded: Recorded, plan: Plan): Promise<Cost> {
  const trial = await Trial.open(recorded, plan);
  const watch = new Watch();
  const until = PARTS.toggle / STEP;
  for (const counts of [false, true]) {
    trial.step(0);
    trial.yields(true);
    for (let step = 1; step < until; step += 1) {
      if (!trial.active) trial.yields(true);
      const ball = ballAt(trial, step * STEP, SIDES[0]);
      trial.push(ball);
      if (counts) watch.run(() => { trial.step(step); }); else trial.step(step);
    }
  }
  trial.dispose();
  return { step: spread(watch.times), mean: round(watch.times.reduce((sum, one) => sum + one, 0) / watch.times.length) };
}

/** What a page asks: only how long a step takes on a processor that is as slow as it is right now. */
export async function costs(recorded: Recorded): Promise<Readonly<Record<string, Cost>>> {
  const all: Record<string, Cost> = {};
  for (const [name, plan] of Object.entries(PLANS)) all[name] = await time(recorded, plan);
  return all;
}

export interface Result { readonly gates: Gates; readonly profiles: typeof PROFILES; readonly motion: object; readonly results: readonly object[] }
export async function compare(recorded: Recorded, { quick, only }: { readonly quick: boolean; readonly only?: readonly string[] | undefined }): Promise<Result> {
  const results = [];
  for (const [name, plan] of Object.entries(PLANS)) {
    if (only ? !only.includes(name) : quick && !['nothing', 'both arms'].includes(name)) continue;
    const quality = await judge(recorded, plan);
    const cost = await time(recorded, plan);
    const { returns, rest, feet, sinks, jump, torn, leftover } = quality;
    const numbers = { failures: quality.failures.length, returns, rest, feet, sinks, jump, torn, leftover, costP95: cost.step.p95 };
    results.push({ name, settings: { weight: plan.weight, feet: plan.hips ? plan.feet ?? 'planted' : 'led by the pose' }, points: plan.links.length + (plan.hips ? 1 : 0), quality, cost, misses: broken(GATES, numbers), excess: round(excess(GATES, numbers)) });
  }
  return { gates: GATES, profiles: PROFILES, motion: { seconds: PARTS.end, steps: PARTS.end / STEP, parts: PARTS }, results };
}
