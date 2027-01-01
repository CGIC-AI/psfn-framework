import { Quaternion, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { smoothstep } from '../ease.js';
import type { Figure } from '../framing.js';
import { JOINTS, skeletonOf, Stance, type JointName, type Skeleton, type Turns } from './skeleton.js';
import { POSE_SCHEMA, POSED, parsePose, type SavedPin, type SavedPose } from './saved-pose.js';
import { EFFECTORS, type Effector } from './effectors.js';
import { Solver, type Target, type Targets } from './solver.js';

/** A hand that was let go is back in the motion after so long, in seconds. */
const RELEASE = 0.18;
/** A whole pose takes its time to come and go. */
const SETTLE = 0.45;
/** How far she is behind the one who leads her, in seconds. */
const LAG = 0.06;
/** A wrist stays so far above the ground, as a share of the height of her hips. */
const PALM = 0.03;
/** A pose whose pins she misses by more than this is not hers. As a share of the height of her hips. */
const MISFIT = 0.05;
const FEET = ['leftFoot', 'rightFoot'] as const;

export interface ReachOptions {
  /** Who holds her there. Somebody else cannot move or let go of the same part meanwhile. */
  readonly owner?: string;
  /** How the part is turned in the room, where no turn is how it is when she looks along +z with her arms spread. Without it a hand goes along with its arm. */
  readonly rotation?: readonly [x: number, y: number, z: number, w: number];
  /** How much of the way from her motion to the target she goes, 0 to 1. */
  readonly weight?: number;
}

/** What a pin keeps its place in: the room, or her, so that it goes along when she moves as a whole. */
export type PinFrame = 'world' | 'root';
export interface PinOptions {
  readonly frame?: PinFrame;
  /** Keeps the turn of the part as well. Without a word, feet do and nothing else. */
  readonly turned?: boolean;
}

/** One part of her that somebody holds or that is pinned. */
export interface Held {
  readonly effector: Effector;
  /** Null for a pin that nobody holds right now. */
  readonly owner: string | null;
  readonly pinned: boolean;
  /** Where its pin belongs to; null while there is none. */
  readonly frame: PinFrame | null;
  /** How far the part is from where it shall be, in metres. */
  readonly missing: number;
}

/** The person watching comes before every program. */
export const PERSON = 'person';
/** What leads a hand that carries something. It lets go only when it has put the thing down. */
export const CARRYING = 'objects';
const PROGRAM = 'program';

interface Goal extends Target {
  readonly place: Vector3;
  turn: Quaternion | null;
  weight: number;
  pin: boolean;
  owner: string | null;
  /** Where it was asked to be, and how fast it is on its way there. */
  readonly wanted: Vector3;
  readonly speed: Vector3;
  strength: number;
  /** Where the pin is in the room, if it belongs there. */
  fixed: Fixed | null;
  /** Where it was pinned before somebody took it. */
  kept: { readonly wanted: Vector3; readonly turn: Quaternion | null; readonly fixed: Fixed | null } | null;
  /** Seconds since everybody let go of it; null while it is held. */
  released: number | null;
  /** How far her limbs leave it from there, in metres. */
  missing: number;
}
/** A place in the room, and how a part is turned there, for a figure that looks along +z. */
interface Fixed { readonly place: Vector3; readonly turn: Quaternion | null }
/** Feet that stay where they stood, with the hips that stand on them. */
interface Stand { readonly hips: Quaternion; weight: number; readonly feet: readonly { readonly foot: typeof FEET[number]; readonly target: Target & { weight: number } }[]; released: number | null }
/** Where a saved pose pins a part of her. */
interface Pinned { readonly effector: Effector; readonly place: Vector3; readonly turn: Quaternion | null; readonly world: boolean }
/** A pose on all bones at once. */
interface Shape { readonly hips: Vector3; readonly turns: Map<VRMHumanBoneName, Quaternion> }
/** The pose that she holds instead of her motion, and what she comes from; null is the motion itself. */
interface Hold { readonly from: Shape | null; readonly to: Shape | null; time: number }

const HALF_TURN = new Quaternion(0, 1, 0, 0);
const [way, step] = [new Vector3(), new Vector3()];
const spin = new Quaternion();

/**
 * What others make of her pose: somebody takes her hand, a foot is pinned, a saved pose takes the place of her motion.
 * It works on the normalized bones between her motion and her skeleton, and while nobody asks for anything it touches none.
 */
export class Posing {
  private readonly goals = new Map<Effector, Goal>();
  private stands: Stand | null = null;
  private hold: Hold | null = null;
  private readonly solver: Solver;
  /** The motion with its breath and gaze, and what came of it. */
  private readonly source: Turns;
  private readonly result: Turns;
  private readonly nodes: readonly Object3D[];
  private readonly bones: readonly (readonly [VRMHumanBoneName, Object3D])[];
  private readonly hips: Object3D;
  private readonly root: Object3D;
  private readonly skin: VRM['humanoid'];
  /** What the motion gave her before anybody else touched it, and where the held pose put her before she breathed. */
  private readonly motion: Shape;
  private readonly posed: Shape;
  private touched = false;
  private readonly rest: Vector3;
  private readonly height: number;
  private readonly ankles: number;
  private readonly ground: number;

  /** Null for a figure that lacks a limb. It has to be at rest. */
  static of(vrm: VRM, figure: Figure): Posing | null {
    const places: Partial<Record<JointName, Vector3>> = {};
    for (const name of JOINTS) {
      const bone = vrm.humanoid.getNormalizedBoneNode(name);
      if (bone) places[name] = placeIn(bone, vrm.humanoid.normalizedHumanBonesRoot);
    }
    const skeleton = skeletonOf(vrm.meta.metaVersion === '0' ? -1 : 1, places);
    return skeleton && new Posing(vrm, skeleton, figure);
  }

  private constructor(vrm: VRM, private readonly skeleton: Skeleton, figure: Figure) {
    const { humanoid } = vrm;
    this.skin = humanoid;
    this.root = humanoid.normalizedHumanBonesRoot;
    this.nodes = skeleton.joints.map(({ name }) => humanoid.getNormalizedBoneNode(name)!);
    this.hips = this.nodes[0]!;
    this.bones = POSED.flatMap((name) => { const bone = humanoid.getNormalizedBoneNode(name); return bone ? [[name, bone] as const] : []; });
    this.solver = new Solver(skeleton);
    const turns = (): Turns => ({ hips: new Vector3(), turns: skeleton.joints.map(() => new Quaternion()) });
    [this.source, this.result] = [turns(), turns()];
    const shape = (): Shape => ({ hips: new Vector3(), turns: new Map(this.bones.map(([name]) => [name, new Quaternion()])) });
    [this.motion, this.posed] = [shape(), shape()];
    this.rest = this.hips.position.clone();
    this.height = Math.max(1e-3, figure.hips - figure.floor);
    const stance = new Stance(skeleton).read(this.read(turns()));
    this.ankles = Math.min(...FEET.map(foot => stance.places[this.solver.jointOf(foot)]!.y));
    this.ground = this.rest.y - this.height;
  }

  /** True while anything but her motion moves her. */
  get active(): boolean { return this.goals.size > 0 || this.stands !== null || this.hold !== null; }

  get held(): readonly Held[] {
    return [...this.goals].filter(([, { released }]) => released === null)
      .map(([effector, { owner, pin, wanted, fixed }]) => {
        // Measured on her own bones, where her body may have kept a hand out of itself.
        const now = this.skin.getRawBoneNode(effector)!.getWorldPosition(new Vector3());
        return { effector, owner, pinned: pin, frame: pin ? fixed ? 'world' : 'root' : null, missing: now.distanceTo(this.root.localToWorld(wanted.clone())) };
      });
  }

  /** `target` is a place in the room. Null lets go. False when somebody else holds that part. */
  reach(effector: Effector, target: Vector3 | null, { owner = PROGRAM, rotation, weight = 1 }: ReachOptions = {}): boolean {
    const goal = this.goals.get(effector);
    if (goal?.owner && goal.owner !== owner && owner !== PERSON) return false;
    if (!target) {
      if (goal?.owner !== owner) return false;
      // Only the person moves a pin. A program borrows the part.
      if (owner === PERSON) this.letGo(effector, goal); else this.takeBack(effector, owner);
      return true;
    }
    const values = [target.x, target.y, target.z, weight, ...(rotation ?? [])];
    if (!values.every(Number.isFinite) || (rotation && Math.hypot(...rotation) < 1e-3)) return false;
    const taken = this.take(effector);
    if (taken.pin && taken.owner === null) taken.kept = { wanted: taken.wanted.clone(), turn: taken.turn?.clone() ?? null, fixed: taken.fixed };
    taken.owner = owner;
    taken.strength = Math.min(1, Math.max(0, weight));
    taken.wanted.copy(this.root.worldToLocal(target.clone()));
    this.keepAbove(effector, taken.wanted);
    if (rotation) taken.turn = this.inHer(spin.fromArray(rotation));
    else if (!taken.pin) taken.turn = null;
    this.settle();
    return true;
  }

  /** Lets go of a part as if nobody had taken it: a pin goes back to where it was. */
  takeBack(effector: Effector, owner: string): void {
    const goal = this.goals.get(effector);
    if (!goal || goal.owner !== owner) return;
    const { kept } = goal;
    this.letGo(effector, goal);
    if (kept && goal.pin) { goal.wanted.copy(kept.wanted); goal.turn = kept.turn; goal.fixed = kept.fixed; }
  }

  /** Keeps a part of her where it is right now, whoever lets go of it. Again with other options it changes only those. */
  pin(effector: Effector, on: boolean, { frame, turned }: PinOptions = {}): void {
    const goal = this.goals.get(effector);
    if (on) {
      const { places, turns } = this.now();
      const pinned = this.take(effector);
      const joint = this.solver.jointOf(effector);
      const known = pinned.pin;
      pinned.pin = true;
      pinned.strength = 1;
      if (pinned.owner === null && !known) { pinned.place.copy(places[joint]!); pinned.wanted.copy(pinned.place); pinned.speed.set(0, 0, 0); }
      if (turned ?? isFoot(effector)) pinned.turn ??= turns[joint]!.clone();
      else if (turned === false) pinned.turn = null;
      pinned.fixed = (frame ?? (pinned.fixed ? 'world' : 'root')) === 'world' ? this.fix(pinned) : null;
      // It is the same pin for whoever has borrowed it, too.
      if (pinned.kept) pinned.kept = { ...pinned.kept, turn: pinned.turn, fixed: pinned.fixed && this.fix({ wanted: pinned.kept.wanted, turn: pinned.turn }) };
      this.settle();
    } else if (goal?.pin) {
      goal.pin = false;
      goal.fixed = null;
      if (goal.owner === null) this.letGo(effector, goal); else if (isFoot(effector)) goal.turn = null;
    }
  }

  pinned(effector: Effector): boolean { return this.goals.get(effector)?.pin ?? false; }

  /** Where a part of her is, in the room. */
  place(effector: Effector): Vector3 { return this.root.localToWorld(this.now().places[this.solver.jointOf(effector)]!.clone()); }

  /** Lets go of everything that is held, at once. Pins, a pose and hands that carry something stay. */
  stop(): void {
    for (const [effector, goal] of this.goals) {
      if (goal.owner === CARRYING) continue;
      if (goal.owner !== null) this.takeBack(effector, goal.owner);
      if (!goal.pin) this.goals.delete(effector);
    }
    this.settle();
    if (this.stands?.released != null) this.stands = null;
  }

  /** Her pose without her breath and her gaze, which come back by themselves. */
  saved(): SavedPose {
    const { skeleton: { front }, posed, touched } = this;
    const bones: Partial<Record<VRMHumanBoneName, readonly [number, number, number, number]>> = {};
    // Solved once more for a body that does not breathe, or the arm would keep its answer to this very breath.
    const from: Turns = touched ? { hips: posed.hips, turns: this.nodes.map((_, at) => posed.turns.get(this.skeleton.joints[at]!.name)!) } : this.source;
    const calm = touched ? new Solver(this.skeleton) : null;
    const into: Turns = { hips: new Vector3(), turns: this.nodes.map(() => new Quaternion()) };
    calm?.solve(from, this.targets(), this.stands, 1, into);
    for (const [name, bone] of this.bones) {
      const joint = this.skeleton.joints.findIndex(one => one.name === name);
      const turn = !touched || isFinger(name) ? bone.quaternion : joint >= 0 ? into.turns[joint]! : posed.turns.get(name)!;
      bones[name] = ahead(spin.copy(turn).normalize(), front);
    }
    const hips = touched ? into.hips : this.hips.position;
    const at = ({ x, y, z }: Vector3): readonly [number, number, number] => [x * front, y, z * front];
    const { places } = calm?.stance ?? this.now();
    const pins = [...this.goals].flatMap(([effector, { pin, wanted, turn, fixed, missing }]): SavedPin[] => {
      if (!pin) return [];
      // A pin she cannot reach is saved where she holds on instead.
      way.copy(missing > this.height * 0.01 ? places[this.solver.jointOf(effector)]! : wanted);
      if (fixed) {
        const { place, turn: there } = this.fix({ wanted: way, turn });
        return [{ effector, at: place.toArray(), ...(there && { turn: there.toArray() }), frame: 'world' }];
      }
      way.y -= this.ground;
      return [{ effector, at: at(way), ...(turn && { turn: ahead(turn, front) }) }];
    });
    return { schema: POSE_SCHEMA, height: this.height, hips: at(way.copy(hips).sub(this.rest)), bones, pins };
  }

  /** Holds a saved pose, or goes back to her motion. False when the pose is broken or does not fit her; then nothing changes. */
  assume(value: unknown): boolean {
    if (value === null) {
      if (this.hold?.to) this.hold = { from: this.copy(this.posed), to: null, time: 0 };
      this.unpin();
      return true;
    }
    const wanted = this.measure(value);
    if (!wanted) return false;
    const { to, pins } = wanted;
    const from = this.hold ? this.copy(this.posed) : null;
    for (const [effector, goal] of this.goals) { goal.pin = false; goal.fixed = null; this.letGo(effector, goal); }
    // Her feet stand where the pose has them, so nothing is planted before somebody takes hold of her.
    for (const { effector, place: where, turn, world } of pins) {
      const goal = this.take(effector);
      goal.pin = true;
      goal.strength = 1;
      goal.turn = turn;
      goal.wanted.copy(where);
      goal.fixed = world ? this.fix(goal) : null;
    }
    this.hold = { from, to, time: 0 };
    return true;
  }

  /** A saved pose at her own size; null when it is broken or does not fit her. */
  private measure(value: unknown): { readonly to: Shape; readonly pins: readonly Pinned[] } | null {
    const saved = parsePose(value);
    if (!saved) return null;
    const { skeleton: { front }, height, rest, ground } = this;
    const scale = height / saved.height;
    const place = ([x, y, z]: readonly [number, number, number]): Vector3 => new Vector3(x * front, y, z * front).multiplyScalar(scale);
    const to: Shape = {
      hips: place(saved.hips).add(rest),
      turns: new Map(this.bones.map(([name]) => [name, own(saved.bones[name] ?? [0, 0, 0, 1], front)])),
    };
    const pins = saved.pins.map(({ effector, at, turn, frame }) => {
      if (frame) return { effector, place: this.root.worldToLocal(new Vector3(...at)), turn: turn ? this.inHer(new Quaternion(...turn)) : null, world: true };
      const where = place(at);
      where.y += ground;
      return { effector, place: where, turn: turn ? own(turn, front) : null, world: false };
    });
    return this.fits(to, pins) ? { to, pins } : null;
  }

  /** Whether `assume` would take this pose, where she is now. */
  takes(value: unknown): boolean { return this.measure(value) !== null; }

  /** Before the motion moves her: gives every bone back. The mixer writes only what has changed since its last time. */
  restore(): void {
    if (!this.touched) return;
    this.touched = false;
    this.put(this.motion);
  }

  /** After the motion has moved her, and before she breathes and looks around: puts the held pose in its place. */
  begin(dt: number): void {
    if (!this.active) return;
    this.touched = true;
    this.keep(this.motion);
    const { hold } = this;
    if (hold) {
      hold.time += dt;
      const share = smoothstep(hold.time / SETTLE);
      const [from, to] = [hold.from ?? this.motion, hold.to ?? this.motion];
      this.hips.position.lerpVectors(from.hips, to.hips, share);
      for (const [name, bone] of this.bones) bone.quaternion.slerpQuaternions(from.turns.get(name)!, to.turns.get(name)!, share);
      if (share === 1 && !hold.to) this.hold = null;
    }
    this.keep(this.posed);
  }

  /** After everything else has moved her: lets her reach for what is held. `walking` feet belong to the walk. */
  solve(dt: number, walking = false): void {
    if (!this.touched) return;
    // A hand of a held pose keeps its shape.
    if (this.hold) for (const [name, bone] of this.bones) if (isFinger(name)) bone.quaternion.copy(this.posed.turns.get(name)!);
    // On a walk nothing in the room is in its place any more.
    if (walking) { this.stop(); this.stands = null; }
    if (walking || (this.goals.size === 0 && !this.stands)) { this.solver.rest(); return; }
    this.advance(dt);
    const { solver, source, result, goals, stands } = this;
    this.read(source);
    solver.solve(source, this.targets(), stands, dt, result);
    for (const [effector, goal] of goals) goal.missing = solver.stance.places[solver.jointOf(effector)]!.distanceTo(goal.wanted);
    this.nodes.forEach((node, at) => { node.quaternion.copy(result.turns[at]!); });
    this.hips.position.copy(result.hips);
    for (const [effector, { released }] of goals) if (released !== null && released >= RELEASE) goals.delete(effector);
    if (stands?.released != null && stands.released >= RELEASE) this.stands = null;
  }

  private targets(): Targets {
    const targets: Partial<Record<Effector, Target>> = {};
    for (const { foot, target } of this.stands?.feet ?? []) targets[foot] = target;
    for (const [effector, goal] of this.goals) targets[effector] = goal;
    return targets;
  }

  /** Time for everything that is on its way. */
  private advance(dt: number): void {
    for (const goal of this.goals.values()) {
      const { place, wanted, speed, fixed } = goal;
      // She may have been put somewhere else since.
      if (fixed && goal.owner === null) {
        wanted.copy(this.root.worldToLocal(way.copy(fixed.place)));
        goal.turn = fixed.turn && this.inHer(fixed.turn);
      }
      // Follows without overshooting, and the same at every pace.
      const calm = Math.exp(-dt / LAG);
      way.copy(place).sub(wanted);
      step.copy(speed).addScaledVector(way, 1 / LAG).multiplyScalar(dt);
      speed.addScaledVector(step, -1 / LAG).multiplyScalar(calm);
      place.copy(way.add(step).multiplyScalar(calm)).add(wanted);
      if (goal.released !== null) goal.released += dt;
      goal.weight = goal.strength * fading(goal.released);
    }
    const { stands } = this;
    if (!stands) return;
    if (stands.released !== null) stands.released += dt;
    stands.weight = fading(stands.released);
    for (const { target } of stands.feet) target.weight = stands.weight;
  }

  /** The goal for a part of her, which begins where the part is right now, so that taking hold of her moves nothing. */
  private take(effector: Effector): Goal {
    const known = this.goals.get(effector);
    if (known && known.released === null) return known;
    const { places } = this.now();
    const place = places[this.solver.jointOf(effector)]!.clone();
    const goal: Goal = { place, turn: null, weight: 1, pin: false, owner: null, wanted: place.clone(), speed: new Vector3(), strength: 1, fixed: null, kept: null, released: null, missing: 0 };
    this.goals.set(effector, goal);
    return goal;
  }

  private letGo(effector: Effector, goal: Goal): void {
    goal.owner = null;
    if (goal.pin) {
      // What was out of reach stays so, and the pin holds where she got.
      const { places, turns } = this.now();
      const joint = this.solver.jointOf(effector);
      goal.place.copy(places[joint]!);
      goal.wanted.copy(goal.place);
      goal.speed.set(0, 0, 0);
      goal.strength = 1;
      goal.kept = null;
      if (isFoot(effector)) goal.turn ??= turns[joint]!.clone();
      if (goal.fixed) goal.fixed = this.fix(goal);
    } else goal.released ??= 0;
    this.settle();
  }

  /** How a part is turned within her that is turned like this in the room. */
  private inHer(turn: Quaternion): Quaternion {
    const inside = this.root.getWorldQuaternion(new Quaternion()).invert().multiply(turn).normalize();
    return this.skeleton.front < 0 ? inside.multiply(HALF_TURN) : inside;
  }
  /** The place in the room of a goal that is given within her. */
  private fix({ wanted, turn }: Pick<Goal, 'wanted' | 'turn'>): Fixed {
    const there = turn && this.root.getWorldQuaternion(new Quaternion()).multiply(turn).normalize();
    if (there && this.skeleton.front < 0) there.multiply(HALF_TURN);
    return { place: this.root.localToWorld(wanted.clone()), turn: there };
  }

  private unpin(): void { for (const effector of EFFECTORS) this.pin(effector, false); }

  /** Plants her feet while anything above them is held, or one of them is, and frees them afterwards. */
  private settle(): void {
    const needed = [...this.goals].some(([effector, { released, owner }]) => released === null && (!isFoot(effector) || owner !== null));
    if (needed && this.stands?.released !== null) {
      const { places, turns } = this.now();
      this.stands = {
        hips: turns[0]!.clone(), weight: 1, released: null,
        feet: FEET.map((foot) => {
          const joint = this.solver.jointOf(foot);
          return { foot, target: { place: places[joint]!.clone(), turn: turns[joint]!.clone(), weight: 1, pin: true } };
        }),
      };
    } else if (!needed && this.stands) this.stands.released ??= 0;
  }

  /** Whether she can hold a pose with all of its pins. */
  private fits({ hips, turns }: Shape, pins: readonly Pinned[]): boolean {
    if (pins.length === 0) return true;
    const trial = new Solver(this.skeleton);
    const from: Turns = { hips, turns: this.skeleton.joints.map(({ name }) => turns.get(name)!) };
    const into: Turns = { hips: new Vector3(), turns: from.turns.map(() => new Quaternion()) };
    trial.solve(from, Object.fromEntries(pins.map(({ effector, place, turn }) => [effector, { place, turn, weight: 1, pin: true }])), null, 1, into);
    return pins.every(({ effector, place }) => trial.stance.places[trial.jointOf(effector)]!.distanceTo(place) <= this.height * MISFIT);
  }

  /** Her pose at the end of her last step. */
  private now(): Stance { return new Stance(this.skeleton).read(this.read({ hips: new Vector3(), turns: this.nodes.map(() => new Quaternion()) })); }

  private read(into: Turns): Turns {
    into.hips.copy(this.hips.position);
    this.nodes.forEach((node, at) => { into.turns[at]!.copy(node.quaternion); });
    return into;
  }

  private keep({ hips, turns }: Shape): void {
    hips.copy(this.hips.position);
    for (const [name, bone] of this.bones) turns.get(name)!.copy(bone.quaternion);
  }
  private put({ hips, turns }: Shape): void {
    this.hips.position.copy(hips);
    for (const [name, bone] of this.bones) bone.quaternion.copy(turns.get(name)!);
  }
  private copy({ hips, turns }: Shape): Shape { return { hips: hips.clone(), turns: new Map([...turns].map(([name, turn]) => [name, turn.clone()])) }; }

  /** Nobody can press her hands or feet into the ground. */
  private keepAbove(effector: Effector, place: Vector3): void {
    if (isFoot(effector)) place.y = Math.max(place.y, this.ankles);
    else if (effector !== 'hips' && effector !== 'head') place.y = Math.max(place.y, this.ground + this.height * PALM);
  }
}

const isFoot = (effector: Effector): boolean => effector === 'leftFoot' || effector === 'rightFoot';
const isFinger = (name: VRMHumanBoneName): boolean => /Thumb|Index|Middle|Ring|Little/u.test(name);
const fading = (released: number | null): number => (released === null ? 1 : 1 - smoothstep(released / RELEASE));

/** Half a turn around y leads from a figure that looks along -z to one that looks along +z, and back. */
const ahead = ({ x, y, z, w }: Quaternion, front: 1 | -1): readonly [number, number, number, number] => [x * front, y, z * front, w];
const own = ([x, y, z, w]: readonly [number, number, number, number], front: 1 | -1): Quaternion => new Quaternion(x * front, y, z * front, w);

/** Where a resting bone is below its root. */
function placeIn(bone: Object3D, root: Object3D): Vector3 {
  const place = new Vector3();
  for (let at: Object3D | null = bone; at && at !== root; at = at.parent) place.add(at.position);
  return place;
}
