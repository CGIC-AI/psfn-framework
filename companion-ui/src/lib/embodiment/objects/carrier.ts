import { Vector3 } from 'three';
import { clamp, smoothstep } from '../ease.js';
import type { Side } from '../hands.js';
import type { SceneAnchor, SceneObject } from '../world/scene.js';
import type { ObjectBody } from './body.js';
import { graspOf, type Grasp } from './grasp.js';
import type { ArmGuard } from './guard.js';
import { compose, copyPose, level, newPose, relative, UP, type Pose } from './pose.js';
import { STEP, upOf, type ObjectRoom, type Prop } from './room.js';
import type { Segment } from './segments.js';

/** Why she does not even begin. */
export type CarryRefusal = 'busy' | 'missingTarget' | 'unsupported' | 'blocked';
export type CarryState = 'idle' | 'running' | 'succeeded' | 'unreachable' | 'blocked' | 'interrupted';
type Ending = Exclude<CarryState, 'idle' | 'running'>;
/** Goes on for one step each time it is asked, and cleans up however it ends. */
type Task = Generator<undefined, Ending>;

/** The heaviest thing that one hand lifts, in kilograms. */
const HEAVIEST = 1;
/** How fast her wrist travels at most and turns, in metres and radians per second. */
const PACE = { way: 0.9, turn: 3.2 } as const;
/** The wrist is there within this many metres and radians; further away it counts as there only if it gets no nearer. */
const THERE = { way: 0.005, turn: 0.06 } as const;
const NEARLY = { way: 0.02, turn: 0.25 } as const;
/** A wrist that came no nearer by this much, in metres, for so many steps will not get there. */
const NEARER = 0.001;
const STALLED = 30;
/** How high she lifts something off the ground it stood on, and from how high she puts it down, in metres. */
const LIFT = 0.1;
/** How fast she brings what she has lifted to herself, in metres per second. */
const HOME = 0.25;
/** From here it is let go, in metres above the surface. */
const LOWERED = 0.0015;
/** Steps in which the fingers close and open. */
const CLOSES = 14;
/** The thing stands where it shall within this many metres. */
const PLACED = 0.03;
/** Steps after which a thing that was put down has to stand still. */
const SETTLES = 90;

/** One hand that takes things and puts them down. Everything is checked before anything changes its owner. */
export class Carrier {
  state: CarryState = 'idle';
  private task: Task | null = null;
  /** What it holds, how the wrist is seen from there, and where that is led while nothing else happens. */
  private held: { readonly prop: Prop; readonly grasp: Grasp; readonly seen: Pose; readonly wrist: Pose } | null = null;
  /** Where that wrist is on its way to; null once it is there. */
  private near: Vector3 | null = null;
  private grasp: Grasp | null = null;
  /** How much of her fingers belongs to the grasp, whether it is going there, and how far they are closed. */
  private share = 0;
  private takes = false;
  private closed = 0;
  /** Where her wrist really is. */
  private readonly wrist = newPose();

  constructor(private readonly side: Side, private readonly room: ObjectRoom, private readonly body: ObjectBody, private readonly guard: ArmGuard, private readonly hand: Segment) {}

  /** The id of what this hand holds. */
  get holds(): string | null { return this.held?.prop.object.id ?? null; }

  /** `grip` is the id of an anchor of that kind. Null when she has begun. */
  pickUp(grip: string): CarryRefusal | null {
    const found = this.anchor(grip, 'grip');
    if (!found) return 'missingTarget';
    const { object, anchor } = found;
    const prop = this.room.props.get(object.id);
    const grasp = prop && object.mass <= HEAVIEST ? graspOf(this.side, this.body.hands[this.side], this.body.size, object, anchor.local) : null;
    if (!prop || !grasp) return 'unsupported';
    if (this.task || this.held || !this.room.rests(prop) || !this.body.free(this.side)) return 'busy';
    if (!this.fits(compose(prop.pose, grasp.wrist, newPose()))) return 'blocked';
    this.begin(this.picking(prop, grasp));
    return null;
  }

  /** `surface` is the id of an anchor of that kind. Null when she has begun. */
  place(surface: string): CarryRefusal | null {
    const found = this.anchor(surface, 'surface');
    if (!found) return 'missingTarget';
    if (!this.held || this.task || !this.body.free(this.side)) return 'busy';
    const spot = compose(this.room.poses.get(found.object.id)!, newPose(found.anchor.local), newPose()).place;
    if (!this.open(spot)) return 'blocked';
    this.begin(this.placing(spot));
    return null;
  }

  /** Ends what is under way. A thing that is not yet lifted clear goes back; one that she carries stays in her hand. */
  interrupt(): void {
    this.end('interrupted');
    // A person who led this hand may have let go of it just now. It goes on from there, before her motion takes the arm.
    if (this.held) this.body.lead(this.side, this.held.wrist);
  }

  /** Lets go of everything at once. What she held settles on what is below it, or goes back to where it last stood. */
  drop(): void {
    this.interrupt();
    this.letGo();
  }

  /** After the room took its step. */
  step(): void {
    const { body, side } = this;
    body.read(`${side}Hand`, this.wrist);
    if (this.held && !this.held.prop.tie) {
      // It got caught on something and slipped out of her hand.
      this.end('blocked');
      this.letGo();
    }
    if (this.task) this.advance();
    else if (this.held) this.carry(this.held.wrist);
    this.share = clamp(this.share + (this.takes ? 1 : -1) / CLOSES, 0, 1);
    if (this.share > 0 && this.grasp) {
      const { open, closed } = this.grasp;
      const far = smoothstep(this.closed);
      body.fingers(side, open.map((turn, at) => turn.clone().slerp(closed[at]!, far)), smoothstep(this.share));
    }
  }

  private begin(task: Task): void {
    this.task = task;
    this.near = null;
    this.state = 'running';
    // At once, so that the thing has its owner before anybody else asks for it.
    this.body.read(`${this.side}Hand`, this.wrist);
    this.advance();
  }

  private advance(): void {
    const { done, value } = this.task!.next();
    if (done) { this.task = null; this.state = value; }
  }

  private end(state: Ending): void {
    if (!this.task) return;
    this.task.return(state);
    this.task = null;
    this.state = state;
  }

  /** Keeps what it holds where it is, or brings it to where she stands straight with it. */
  private carry({ place }: Pose): void {
    if (this.near) {
      const way = this.near.clone().sub(place);
      place.addScaledVector(way, Math.min(1, HOME * STEP / Math.max(way.length(), 1e-9)));
      if (place.equals(this.near)) this.near = null;
    }
    if (!this.body.lead(this.side, this.held!.wrist)) this.stay();
  }

  /** Where she wants the wrist once the thing is clear of what it stood on. She stays as she is when something is on the way there. */
  private home({ prop, wrist }: NonNullable<Carrier['held']>): Vector3 | null {
    const near = this.body.ease(this.side, wrist.place);
    return this.room.sweep(prop.collider.shape, prop.pose, near.clone().sub(wrist.place), 0) ? null : near;
  }

  /** From here on the hand stays where it is, with the thing upright. So it goes along with a person who leads the hand. */
  private stay(): void {
    const { prop, seen, wrist } = this.held!;
    compose(this.upright(prop, prop.pose.place, 0), seen, wrist);
    this.near = null;
  }

  private letGo(): void {
    this.near = null;
    if (this.held) this.room.release(this.held.prop);
    this.held = null;
    this.takes = false;
    this.body.lead(this.side, null);
  }

  private *picking(prop: Prop, grasp: Grasp): Task {
    const { room, side, hand } = this;
    room.own(prop, side, hand.collider);
    [this.grasp, this.takes, this.closed] = [grasp, true, 0];
    let clear = false;
    try {
      const at = (): Pose => compose(prop.pose, grasp.wrist, newPose());
      let failed = yield* this.glide(at, () => this.behind(at(), 2));
      if (failed) return failed;
      yield* this.close(1);
      room.tie(prop, hand.body);
      const lifted = compose(this.upright(prop, prop.pose.place, LIFT), relative(prop.pose, this.wrist, newPose()), newPose());
      this.held = { prop, grasp, seen: relative(prop.pose, this.wrist, newPose()), wrist: lifted };
      failed = yield* this.glide(() => lifted);
      if (failed) return failed;
      clear = true;
      this.near = this.home(this.held);
      return 'succeeded';
    } finally {
      if (!clear) {
        room.release(prop);
        this.letGo();
      }
    }
  }

  private *placing(spot: Vector3): Task {
    const { room, held, side } = this;
    const { prop, seen, grasp, wrist } = held!;
    // Known from the start: a goal that followed the thing itself would swing with an arm that yields.
    const over = (raise: number) => {
      const goal = compose(this.standing(spot, raise), seen, newPose());
      return (): Pose => goal;
    };
    const [above, down] = [over(LIFT), over(LOWERED)];
    try {
      let failed = yield* this.glide(above);
      // Somebody may have put something there meanwhile.
      if (!failed && !this.open(spot)) failed = 'blocked';
      failed ??= yield* this.glide(down);
      if (failed) {
        yield* this.glide(() => wrist);
        return failed;
      }
      room.release(prop);
      this.held = null;
      yield* this.close(0);
      const left = copyPose(this.wrist, newPose());
      yield* this.glide(() => compose(left, grasp.before, newPose()));
      this.letGo();
      for (let step = 0; step < SETTLES && !room.rests(prop); step += 1) yield;
      return room.rests(prop) && Math.hypot(prop.pose.place.x - spot.x, prop.pose.place.z - spot.z) < PLACED ? 'succeeded' : 'blocked';
    } finally {
      if (!this.held) this.letGo(); else if (this.body.read(`${side}Hand`, this.wrist)) this.stay();
    }
  }

  /** Brings the wrist to a place that may move. `over` bends the way there: the curve comes in from that side. Null when it is there. */
  private *glide(goal: () => Pose, over?: () => Pose): Generator<undefined, Ending | null> {
    const { body, side, guard, wrist } = this;
    const from = copyPose(wrist, newPose());
    const first = goal();
    const middle = (over ?? goal)().place;
    const way = from.place.distanceTo(middle) + middle.distanceTo(first.place);
    // At its fastest a smooth way takes one and a half times its mean speed.
    const steps = Math.ceil(1.5 * Math.max(way / PACE.way, from.turn.angleTo(first.turn) / PACE.turn) / STEP);
    let [best, since] = [Infinity, 0];
    for (let step = 1; ; step += 1) {
      const to = goal();
      const share = smoothstep(step / steps);
      const now = newPose();
      if (over) curve(from.place, over().place, to.place, share, now.place); else now.place.lerpVectors(from.place, to.place, share);
      now.turn.slerpQuaternions(from.turn, to.turn, smoothstep(share * 1.3));
      if (!body.lead(side, now)) return 'interrupted';
      yield;
      if (step < steps) continue;
      const [far, turned] = [wrist.place.distanceTo(to.place), wrist.turn.angleTo(to.turn)];
      if (far <= THERE.way && turned <= THERE.turn) return null;
      const gap = far + turned * 0.1;
      if (gap < best - NEARER) [best, since] = [gap, 0]; else since += 1;
      if (since >= STALLED) return far <= NEARLY.way && turned <= NEARLY.turn ? null : guard.blocked ? 'blocked' : 'unreachable';
    }
  }

  /** Closes the fingers for 1, or opens them for 0. */
  private *close(to: 0 | 1): Generator<undefined, void> {
    for (let step = 0; step < CLOSES; step += 1) {
      this.closed = clamp(this.closed + (to ? 1 : -1) / CLOSES, 0, 1);
      yield;
    }
  }

  /** Where the open hand comes from, this many times as far away, and from above. */
  private behind(at: Pose, times: number): Pose {
    const { place, turn } = this.grasp!.before;
    const from = compose(at, { place: place.clone().multiplyScalar(times), turn }, newPose());
    from.place.y += LIFT;
    return from;
  }

  private anchor(id: string, kind: SceneAnchor['kind']): { readonly object: SceneObject; readonly anchor: SceneAnchor } | null {
    for (const object of this.room.scene.objects) {
      const anchor = object.anchors.find(one => one.id === id && one.kind === kind);
      if (anchor && this.room.poses.has(object.id)) return { object, anchor };
    }
    return null;
  }

  /** The thing upright with its middle so far above a place. */
  private upright(prop: Prop, place: Vector3, raise: number): Pose {
    const pose = copyPose(prop.pose, newPose());
    level(pose, upOf(prop.home, new Vector3()));
    pose.place.copy(place).addScaledVector(UP, raise);
    return pose;
  }

  /** The thing upright on a spot, or so far above it. */
  private standing(spot: Vector3, raise: number): Pose {
    const { prop } = this.held!;
    return this.upright(prop, spot, raise + this.room.depth(prop, this.upright(prop, spot, 0).turn));
  }

  /** Whether the thing and the hand around it have room there, and something to stand on. */
  private open(spot: Vector3): boolean {
    const { prop, seen } = this.held!;
    const goal = this.standing(spot, LOWERED);
    return this.room.free(prop, goal) && this.room.carried(prop, goal) && this.fits(compose(goal, seen, newPose()));
  }

  private fits({ place, turn }: Pose): boolean {
    const palm = this.hand.rod.clone().multiplyScalar(0.5).applyQuaternion(turn).add(place);
    return this.room.deepest(this.hand.collider.shape, { place: palm, turn }) === null;
  }
}

/** A way that leaves towards a point and arrives from it. */
function curve(from: Vector3, over: Vector3, to: Vector3, share: number, into: Vector3): void {
  const rest = 1 - share;
  into.set(0, 0, 0).addScaledVector(from, rest ** 2).addScaledVector(over, 2 * rest * share).addScaledVector(to, share ** 2);
}
