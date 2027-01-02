import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { clamp, smoothstep } from '../ease.js';
import type { Figure } from '../framing.js';
import { isSameRig, JOINTS, rigOf, skeletonOf, Stance, type JointName, type Skeleton, type Turns } from './skeleton.js';
import { POSE_SCHEMA, POSED, parsePose, type SavedPin, type SavedPose } from './saved-pose.js';
import { EFFECTORS, type Effector } from './effectors.js';
import { Soles } from './soles.js';
import { Solver, type Target, type Targets } from './solver.js';
import type { Transform } from '../world/scene.js';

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
/** A place that somebody names in numbers is taken only when she gets this close to it: the same share, and in radians. */
const EXACT = { place: 0.02, turn: 0.1 } as const;
/** The sides of a bone may differ by this share. */
const EVEN = 0.01;
const FEET = ['leftFoot', 'rightFoot'] as const;

export interface ReachOptions {
  /** Who holds her there. Somebody else cannot move or let go of the same part meanwhile. */
  readonly owner?: string;
  /** How the part is turned in the room, where no turn is how it is when she looks along +z with her arms spread. Without it a hand goes along with its arm. */
  readonly rotation?: readonly [x: number, y: number, z: number, w: number];
  /** How much of the way from her motion to the target she goes, 0 to 1. */
  readonly weight?: number;
  /** The same for `rotation`, as a share of that. */
  readonly turnWeight?: number;
  /** She lets go by herself after so many seconds. Every call counts anew. */
  readonly seconds?: number;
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
  /** Where it got instead, in the room, turned as in `ReachOptions`. */
  readonly actual: Transform;
}

/** A part of her as an editor shows it. Places and turns are meant in the room, and turns as in `ReachOptions`. */
export interface PartOfHer {
  readonly pin: { readonly frame: PinFrame; readonly turned: boolean } | null;
  readonly target: Transform | null;
  readonly actual: Transform;
  /** How far apart the two are, in metres. */
  readonly missing: number;
}

/** What a saved pose is to her: made for a figure like her, one that she can hold as well, or none that she takes, and why. */
export type PoseFit = { readonly fit: 'same' | 'fits' } | { readonly fit: 'refused'; readonly reason: 'broken' | 'outOfReach' };

/** The person watching comes before every program. */
export const PERSON = 'person';
/** What leads a hand that carries something. It lets go only when it has put the thing down. */
export const CARRYING = 'objects';
const PROGRAM = 'program';

interface Goal {
  readonly place: Vector3;
  turn: Quaternion | null;
  weight: number;
  turnWeight: number;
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
  /** Seconds until whoever leads it lets go by itself; null for never. */
  left: number | null;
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
interface Pinned { readonly effector: Effector; readonly place: Vector3; /** So far it was in the ground, in metres. */ readonly sunk: number; readonly turn: Quaternion | null; readonly world: boolean }
/** A pose on all bones at once. */
interface Shape { readonly hips: Vector3; readonly turns: Map<VRMHumanBoneName, Quaternion> }
/** A saved pose at her own size. */
interface Fitted { readonly to: Shape; readonly pins: readonly Pinned[] }
/** The pose that she holds instead of her motion, and what she comes from; null is the motion itself. */
interface Hold { readonly from: Shape | null; readonly to: Shape | null; /** How long the way from one to the other takes, in seconds, and how much of it is over. */ readonly seconds: number; time: number }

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
  /** Called before each of her steps, with its seconds, while something else than her motion tells her how to stand. */
  score: ((dt: number) => void) | null = null;
  /** What `commit` has made last, as long as she holds it. */
  private made: SavedPose | null = null;
  /** Her hair has to start from rest in the pose of this step. */
  private fresh = false;
  private readonly solver: Solver;
  private readonly soles: Soles;
  /** The motion with its breath and gaze, and what came of it. */
  private readonly source: Turns;
  private readonly result: Turns;
  private readonly nodes: readonly Object3D[];
  private readonly bones: readonly (readonly [VRMHumanBoneName, Object3D])[];
  private readonly hips: Object3D;
  private readonly root: Object3D;
  private readonly skin: VRM['humanoid'];
  private readonly vrm: VRM;
  /** What the motion gave her before anybody else touched it, and where the held pose put her before she breathed. */
  private readonly motion: Shape;
  private readonly posed: Shape;
  private touched = false;
  private readonly rest: Vector3;
  private readonly height: number;
  private readonly ground: number;

  /** Null for a figure that lacks a limb, or whose bones are mirrored or stretched, since no turn of a bone means the same there. It has to be at rest. */
  static of(vrm: VRM, figure: Figure): Posing | null {
    const places: Partial<Record<JointName, Vector3>> = {};
    for (const name of JOINTS) {
      const bone = vrm.humanoid.getNormalizedBoneNode(name);
      if (bone && !isEven(vrm.humanoid.getRawBoneNode(name)!)) return null;
      if (bone) places[name] = placeIn(bone, vrm.humanoid.normalizedHumanBonesRoot);
    }
    const skeleton = skeletonOf(vrm.meta.metaVersion === '0' ? -1 : 1, places);
    return skeleton && new Posing(vrm, skeleton, figure);
  }

  private constructor(vrm: VRM, private readonly skeleton: Skeleton, figure: Figure) {
    const { humanoid } = vrm;
    this.vrm = vrm;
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
    this.ground = this.rest.y - this.height;
    const toes = (side: 'left' | 'right'): Vector3 | undefined => {
      const bone = humanoid.getNormalizedBoneNode(`${side}Toes`);
      return bone ? placeIn(bone, this.root) : undefined;
    };
    this.soles = new Soles(skeleton, this.ground, this.height, { leftFoot: toes('left'), rightFoot: toes('right') });
  }

  /** True while anything but her motion moves her. */
  get active(): boolean { return this.goals.size > 0 || this.stands !== null || this.hold !== null; }

  get held(): readonly Held[] {
    return [...this.goals].filter(([, { released }]) => released === null)
      .map(([effector, { owner, pin, wanted, fixed }]) => {
        // Measured on her own bones, where her body may have kept a hand out of itself.
        const now = this.skin.getRawBoneNode(effector)!.getWorldPosition(new Vector3());
        const turn = this.nodes[this.solver.jointOf(effector)]!.getWorldQuaternion(new Quaternion());
        if (this.skeleton.front < 0) turn.multiply(HALF_TURN);
        return {
          effector, owner, pinned: pin, frame: pin ? fixed ? 'world' : 'root' : null,
          missing: now.distanceTo(this.root.localToWorld(wanted.clone())), actual: { p: now.toArray(), q: turn.toArray() },
        };
      });
  }

  /** All of her parts as they are now. */
  get parts(): ReadonlyMap<Effector, PartOfHer> {
    const { turns } = this.now();
    return new Map(EFFECTORS.map((effector) => {
      const goal = this.goals.get(effector);
      const { owner = null, pin = false, fixed = null, kept = null } = goal ?? {};
      const at = this.skin.getRawBoneNode(effector)!.getWorldPosition(new Vector3());
      const actual: Transform = { p: at.toArray(), q: this.inRoom(turns[this.solver.jointOf(effector)]!).toArray() };
      const wanted = goal && (owner !== null || pin) ? this.root.localToWorld(goal.wanted.clone()) : null;
      return [effector, {
        pin: pin ? { frame: fixed ? 'world' : 'root', turned: (kept ?? goal!).turn !== null } : null,
        target: wanted && { p: wanted.toArray(), q: goal!.turn ? this.inRoom(goal!.turn).toArray() : actual.q },
        actual, missing: wanted?.distanceTo(at) ?? 0,
      }];
    }));
  }

  /**
   * `target` is a place in the room. Null lets go, and a part that was pinned before goes back to its pin. False when
   * somebody else holds that part, and for a program also when it is pinned.
   */
  reach(effector: Effector, target: Vector3 | null, { owner = PROGRAM, rotation, weight = 1, turnWeight = 1, seconds }: ReachOptions = {}): boolean {
    const goal = this.goals.get(effector);
    if (goal && goal.owner !== owner && owner !== PERSON && (goal.owner !== null || goal.pin)) return false;
    if (!target) {
      if (goal?.owner !== owner) return false;
      if (owner === PERSON && !goal.kept) this.letGo(effector, goal); else this.takeBack(effector, owner);
      return true;
    }
    const values = [target.x, target.y, target.z, weight, turnWeight, seconds ?? 0, ...(rotation ?? [])];
    if (!values.every(Number.isFinite) || (rotation && Math.hypot(...rotation) < 1e-3)) return false;
    const taken = this.take(effector);
    this.made = null;
    if (taken.pin && taken.owner === null) taken.kept = { wanted: taken.wanted.clone(), turn: taken.turn?.clone() ?? null, fixed: taken.fixed };
    taken.owner = owner;
    taken.strength = clamp(weight, 0, 1);
    taken.turnWeight = clamp(turnWeight, 0, 1);
    taken.left = seconds ?? null;
    taken.wanted.copy(this.root.worldToLocal(target.clone()));
    taken.wanted.y = Math.max(taken.wanted.y, this.lowest(effector));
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
    // She stops on her way there.
    if (!goal.pin) goal.wanted.copy(goal.place);
    else if (kept) { goal.wanted.copy(kept.wanted); goal.turn = kept.turn; goal.fixed = kept.fixed; }
  }

  /** Keeps a part of her where it is right now, whoever lets go of it. Again with other options it changes only those. */
  pin(effector: Effector, on: boolean, { frame, turned }: PinOptions = {}): void {
    const goal = this.goals.get(effector);
    this.made = null;
    if (on) {
      const { places, turns } = this.now();
      const pinned = this.take(effector);
      const joint = this.solver.jointOf(effector);
      const known = pinned.pin;
      pinned.pin = true;
      pinned.strength = pinned.turnWeight = 1;
      if (pinned.owner === null && !known) { pinned.place.copy(places[joint]!); pinned.wanted.copy(pinned.place); pinned.speed.set(0, 0, 0); }
      if (turned ?? isFoot(effector)) pinned.turn ??= turns[joint]!.clone();
      else if (turned === false) pinned.turn = null;
      pinned.fixed = (frame ?? (pinned.fixed ? 'world' : 'root')) === 'world' ? this.fix(pinned) : null;
      // It is the same pin for whoever has borrowed it, too.
      if (pinned.kept) pinned.kept = { ...pinned.kept, turn: pinned.turn, fixed: pinned.fixed && this.fix({ wanted: pinned.kept.wanted, turn: pinned.turn }) };
      this.settle();
    } else if (goal?.pin) {
      goal.pin = false;
      goal.fixed = goal.kept = null;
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

  /** Lets go of everything at once: nobody leads her, nothing is pinned, and no pose is left over. */
  reset(): void {
    this.restore();
    this.goals.clear();
    this.score = this.made = this.hold = this.stands = null;
  }

  /** Her pose without her breath and her gaze, which come back by themselves, and with everything that is held where it is going. */
  saved(): SavedPose {
    const { skeleton: { front }, height } = this;
    const { stance, shape } = this.calm();
    const bones: Partial<Record<VRMHumanBoneName, readonly [number, number, number, number]>> = {};
    for (const [name, turn] of shape.turns) bones[name] = ahead(spin.copy(turn).normalize(), front);
    const at = ({ x, y, z }: Vector3): readonly [number, number, number] => [x * front, y, z * front];
    const pins = [...this.goals].flatMap(([effector, { pin, wanted, turn: held, fixed, kept }]): SavedPin[] => {
      if (!pin) return [];
      const place = stance.places[this.solver.jointOf(effector)]!;
      // A pin she cannot reach is saved where she holds on instead.
      way.copy(place.distanceTo(wanted) > height * 0.01 ? place : wanted);
      // Whoever turns a part does not lock it.
      const turn = kept && !kept.turn ? null : held;
      if (fixed) {
        const { place: there, turn: turned } = this.fix({ wanted: way, turn });
        return [{ effector, at: there.toArray(), ...(turned && { turn: turned.toArray() }), frame: 'world' }];
      }
      way.y -= this.ground;
      return [{ effector, at: at(way), ...(turn && { turn: ahead(turn, front) }) }];
    });
    return { schema: POSE_SCHEMA, height, rig: rigOf(this.skeleton, height), hips: at(way.copy(shape.hips).sub(this.rest)), bones, pins };
  }

  /** What her body comes to rest in when nobody moves anything any more. It does not breathe, or an arm would keep its answer to this very breath. */
  private calm(more: Targets = {}, where: 'wanted' | 'place' = 'wanted'): { readonly stance: Stance; readonly shape: Shape } {
    const { hold, touched, skeleton, stands } = this;
    const from = hold?.to ?? (touched ? hold ? this.motion : this.posed : null);
    const into = from ? turnsOf(from, skeleton) : this.read({ hips: new Vector3(), turns: this.nodes.map(() => new Quaternion()) });
    if (hold) this.soles.lift(into);
    const targets: Partial<Record<Effector, Target>> = {};
    const standing = stands?.released === null ? stands : null;
    for (const { foot, target } of standing?.feet ?? []) targets[foot] = target;
    for (const [effector, goal] of this.goals) {
      const { turn, strength, turnWeight, released } = goal;
      if (released === null) targets[effector] = { place: goal[where], turn, weight: strength, turnWeight, pin: holds(goal) };
    }
    Object.assign(targets, more);
    if (Object.keys(targets).length > 0) new Solver(skeleton).solve(into, targets, standing, 1, into);
    for (const foot of FEET) if (hold || this.goals.has(foot) || more[foot]) this.soles.flatten(into, foot);
    const turns = new Map(this.bones.map(([name, bone]) => {
      const joint = skeleton.joints.findIndex(one => one.name === name);
      return [name, joint >= 0 ? into.turns[joint]! : isFinger(name) && !hold?.to ? bone.quaternion.clone() : (from?.turns.get(name) ?? bone.quaternion).clone()];
    }));
    return { stance: new Stance(skeleton).read(into), shape: { hips: into.hips, turns } };
  }

  /** Whether a part would get to a place in the room, turned like this unless that is null, while every pin stays where it is. */
  reaches(effector: Effector, p: Transform['p'], q: Transform['q'] | null): boolean {
    const place = this.root.worldToLocal(new Vector3(...p));
    const turn = q && this.inHer(new Quaternion(...q));
    const { stance } = this.calm({ [effector]: { place: place.clone().setY(Math.max(place.y, this.lowest(effector))), turn, weight: 1, pin: this.pinned(effector) } });
    const joint = this.solver.jointOf(effector);
    const near = (at: number, where: Vector3): boolean => stance.places[at]!.distanceTo(where) <= this.height * EXACT.place;
    return near(joint, place) && (!turn || stance.turns[joint]!.angleTo(turn) <= EXACT.turn)
      && [...this.goals].every(([part, { pin, wanted }]) => part === effector || !pin || near(this.solver.jointOf(part), wanted));
  }

  /** Makes what the person holds right now her pose, so that letting go of it changes nothing. */
  commit(): SavedPose {
    const pose = this.saved();
    // From where she is by now, which is a little behind the one who leads her.
    const { shape } = this.calm({}, 'place');
    this.embody(this.sized(pose), shape, RELEASE, ([, { owner }]) => owner === null || owner === PERSON);
    for (const [effector, { released }] of this.goals) if (released !== null) this.goals.delete(effector);
    if (this.stands?.released != null) this.stands = null;
    this.made = pose;
    return pose;
  }

  /**
   * One moment of a motion that somebody else plays, in place of her own. It is there at once, pins and all. After a
   * `jump` her limbs and her hair begin anew; otherwise a pin that is gone lets go of her gently.
   */
  show(pose: SavedPose, jump: boolean): void {
    const { to, pins } = this.sized(pose);
    const { goals } = this;
    this.made = null;
    this.hold = { from: null, to, seconds: SETTLE, time: SETTLE };
    for (const [effector, goal] of goals) {
      if (goal.owner !== null || pins.some(pin => pin.effector === effector)) continue;
      goal.pin = false;
      goal.fixed = null;
      if (jump) goals.delete(effector); else goal.released ??= 0;
    }
    for (const { effector, place: where, turn, world } of pins) {
      const goal = this.take(effector);
      if (goal.owner !== null) continue;
      goal.pin = true;
      goal.strength = goal.turnWeight = 1;
      goal.turn = turn;
      goal.place.copy(goal.wanted.copy(where));
      goal.speed.set(0, 0, 0);
      goal.fixed = world ? this.fix(goal) : null;
    }
    if (![...goals.values()].some(({ owner }) => owner !== null)) this.stands = null;
    if (!jump) return;
    this.solver.rest();
    this.fresh = true;
  }

  /** Holds a saved pose, or goes back to her motion, with `keepsPins` but for what is pinned. False when the pose is broken or does not fit her; then nothing changes. */
  assume(value: unknown, keepsPins = false): boolean {
    if (value !== null && value === this.made) return true;
    if (value === null) {
      this.made = null;
      if (this.hold?.to) this.hold = { from: this.copy(this.posed), to: null, seconds: SETTLE, time: 0 };
      if (!keepsPins) this.unpin();
      return true;
    }
    const wanted = this.measure(value);
    if (!wanted) return false;
    this.embody(wanted, this.hold ? this.copy(this.posed) : null, SETTLE, () => true);
    return true;
  }

  /** Lets go of what is hers to let go of, and holds a pose with its pins instead. */
  private embody({ to, pins }: Fitted, from: Shape | null, seconds: number, free: (goal: readonly [Effector, Goal]) => boolean): void {
    for (const one of [...this.goals].filter(free)) {
      const [effector, goal] = one;
      goal.pin = false;
      goal.fixed = null;
      this.letGo(effector, goal);
    }
    // Her feet stand where the pose has them, so nothing is planted before somebody takes hold of her.
    for (const { effector, place: where, turn, world } of pins) {
      const goal = this.take(effector);
      if (goal.owner !== null) continue;
      goal.pin = true;
      goal.strength = goal.turnWeight = 1;
      goal.turn = turn;
      goal.wanted.copy(where);
      goal.fixed = world ? this.fix(goal) : null;
    }
    this.hold = { from, to, seconds, time: 0 };
    this.made = null;
  }

  /** What `assume` would say to this pose, where she is now, and why. */
  fit(value: unknown): PoseFit {
    const saved = parsePose(value);
    if (!saved) return { fit: 'refused', reason: 'broken' };
    if (!this.fits(this.sized(saved))) return { fit: 'refused', reason: 'outOfReach' };
    return { fit: saved.rig !== undefined && isSameRig(saved.rig, rigOf(this.skeleton, this.height)) ? 'same' : 'fits' };
  }

  /** A saved pose at her own size; null when it is broken or does not fit her. */
  private measure(value: unknown): Fitted | null {
    const saved = parsePose(value);
    const fitted = saved && this.sized(saved);
    return fitted && this.fits(fitted) ? fitted : null;
  }

  private sized(saved: SavedPose): Fitted {
    const { skeleton: { front }, height, rest, ground } = this;
    const scale = height / saved.height;
    const place = ([x, y, z]: readonly [number, number, number]): Vector3 => new Vector3(x * front, y, z * front).multiplyScalar(scale);
    const to: Shape = {
      hips: place(saved.hips).add(rest),
      turns: new Map(this.bones.map(([name]) => [name, own(saved.bones[name] ?? [0, 0, 0, 1], front)])),
    };
    const pins = saved.pins.map(({ effector, at, turn, frame }): Pinned => {
      const where = frame ? this.root.worldToLocal(new Vector3(...at)) : place(at).setY(at[1] * scale + ground);
      const sunk = Math.max(0, this.lowest(effector) - where.y);
      where.y += sunk;
      return { effector, place: where, sunk, turn: turn ? frame ? this.inHer(new Quaternion(...turn)) : own(turn, front) : null, world: frame !== undefined };
    });
    return { to, pins };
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
    this.score?.(dt);
    if (!this.active) return;
    this.touched = true;
    this.keep(this.motion);
    const { hold } = this;
    if (hold) {
      hold.time += dt;
      const share = smoothstep(hold.time / hold.seconds);
      const [from, to] = [hold.from ?? this.motion, hold.to ?? this.motion];
      this.hips.position.lerpVectors(from.hips, to.hips, share);
      for (const [name, bone] of this.bones) bone.quaternion.slerpQuaternions(from.turns.get(name)!, to.turns.get(name)!, share);
      if (share === 1 && !hold.to) this.hold = null;
    }
    this.keep(this.posed);
  }

  /** After everything else has moved her: lets her reach for what is held. `walking` feet belong to the walk. */
  solve(dt: number, walking = false): void {
    if (this.touched) this.bring(dt, walking);
    if (!this.fresh) return;
    this.fresh = false;
    const { scene, springBoneManager } = this.vrm;
    this.skin.update();
    scene.updateMatrixWorld(true);
    springBoneManager?.reset();
  }

  private bring(dt: number, walking: boolean): void {
    // A hand of a held pose keeps its shape.
    if (this.hold) for (const [name, bone] of this.bones) if (isFinger(name)) bone.quaternion.copy(this.posed.turns.get(name)!);
    // On a walk nothing in the room is in its place any more.
    if (walking) { this.stop(); this.stands = null; }
    const { solver, source, result, goals, stands, hold, soles } = this;
    const led = !walking && (goals.size > 0 || stands !== null);
    if (!led) solver.rest();
    if (walking || (!led && !hold)) return;
    this.read(source);
    const own = hold ? this.share(hold) : 1;
    if (hold) soles.lift(source, own > 0 ? soles.depths(turnsOf(this.motion, this.skeleton)).map(deep => deep * own) : undefined);
    if (led) {
      this.advance(dt);
      solver.solve(source, this.targets(), stands, dt, result);
      for (const [effector, goal] of goals) goal.missing = solver.stance.places[solver.jointOf(effector)]!.distanceTo(goal.wanted);
    }
    const pose = led ? result : source;
    for (const foot of FEET) soles.flatten(pose, foot, Math.max(1 - own, goals.get(foot)?.weight ?? 0));
    this.nodes.forEach((node, at) => { node.quaternion.copy(pose.turns[at]!); });
    this.hips.position.copy(pose.hips);
    for (const [effector, { released }] of goals) if (released !== null && released >= RELEASE) goals.delete(effector);
    if (stands?.released != null && stands.released >= RELEASE) this.stands = null;
  }

  /** How much of a held pose is still, or again, her motion. */
  private share({ from, to, seconds, time }: Hold): number {
    const share = smoothstep(time / seconds);
    return from ? to ? 0 : share : to ? 1 - share : 1;
  }

  private targets(): Targets {
    const targets: Partial<Record<Effector, Target>> = {};
    for (const { foot, target } of this.stands?.feet ?? []) targets[foot] = target;
    for (const [effector, goal] of this.goals) {
      const { place, turn, weight, turnWeight } = goal;
      targets[effector] = { place, turn, weight, turnWeight, pin: holds(goal) };
    }
    return targets;
  }

  /** Time for everything that is on its way. */
  private advance(dt: number): void {
    for (const [effector, goal] of this.goals) {
      if (goal.left !== null && goal.owner !== null && (goal.left -= dt) <= 0) this.takeBack(effector, goal.owner);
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
    const goal: Goal = { place, turn: null, weight: 1, turnWeight: 1, pin: false, owner: null, wanted: place.clone(), speed: new Vector3(), strength: 1, fixed: null, kept: null, left: null, released: null, missing: 0 };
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
      goal.strength = goal.turnWeight = 1;
      goal.kept = goal.left = null;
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
  /** And the other way round. */
  private inRoom(turn: Quaternion): Quaternion {
    const there = this.root.getWorldQuaternion(new Quaternion()).multiply(turn).normalize();
    return this.skeleton.front < 0 ? there.multiply(HALF_TURN) : there;
  }
  /** The place in the room of a goal that is given within her. */
  private fix({ wanted, turn }: Pick<Goal, 'wanted' | 'turn'>): Fixed {
    return { place: this.root.localToWorld(wanted.clone()), turn: turn && this.inRoom(turn) };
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
  private fits({ to, pins }: Fitted): boolean {
    if (pins.length === 0) return true;
    const trial = new Solver(this.skeleton);
    const into = turnsOf(to, this.skeleton);
    this.soles.lift(into);
    trial.solve(into, Object.fromEntries(pins.map(({ effector, place, turn }) => [effector, { place, turn, weight: 1, pin: true }])), null, 1, into);
    return pins.every(({ effector, place, sunk }) => trial.stance.places[trial.jointOf(effector)]!.distanceTo(place) + sunk <= this.height * MISFIT);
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
  private lowest(effector: Effector): number {
    if (effector === 'leftFoot' || effector === 'rightFoot') return this.soles.lowest(effector);
    return effector === 'leftHand' || effector === 'rightHand' ? this.ground + this.height * PALM : -Infinity;
  }
}

/** A copy of a pose for the joints that a solver knows. */
const turnsOf = ({ hips, turns }: Shape, { joints }: Skeleton): Turns => ({ hips: hips.clone(), turns: joints.map(({ name }) => turns.get(name)!.clone()) });
/** Whoever leads a pinned part only pulls at it, maybe to where she cannot go. Its pin holds her again when they let go. */
const holds = ({ pin, owner }: Goal): boolean => pin && owner === null;
const isFoot = (effector: Effector): boolean => effector === 'leftFoot' || effector === 'rightFoot';
const isFinger = (name: VRMHumanBoneName): boolean => /Thumb|Index|Middle|Ring|Little/u.test(name);
const fading = (released: number | null): number => (released === null ? 1 : 1 - smoothstep(released / RELEASE));

/** Half a turn around y leads from a figure that looks along -z to one that looks along +z, and back. */
const ahead = ({ x, y, z, w }: Quaternion, front: 1 | -1): readonly [number, number, number, number] => [x * front, y, z * front, w];
const own = ([x, y, z, w]: readonly [number, number, number, number], front: 1 | -1): Quaternion => new Quaternion(x * front, y, z * front, w);

const [sheer, ...sides] = [new Matrix4(), new Vector3(), new Vector3(), new Vector3()];
/** Neither mirrored nor longer in one direction than in another, as others see it. Exporters round a little. */
function isEven(bone: Object3D): boolean {
  bone.updateWorldMatrix(true, false);
  sheer.copy(bone.matrixWorld).extractBasis(sides[0]!, sides[1]!, sides[2]!);
  const [x, y, z] = sides.map(side => side.length()) as [number, number, number];
  const longest = Math.max(x, y, z);
  const slanted = Math.max(...[[0, 1], [1, 2], [2, 0]].map(([one, other]) => Math.abs(sides[one!]!.dot(sides[other!]!)))) / longest ** 2;
  return sheer.determinant() > 0 && Math.min(x, y, z) > longest * (1 - EVEN) && slanted < EVEN;
}

/** Where a resting bone is below its root. */
function placeIn(bone: Object3D, root: Object3D): Vector3 {
  const place = new Vector3();
  for (let at: Object3D | null = bone; at && at !== root; at = at.parent) place.add(at.position);
  return place;
}
