import { clamp, smoothstep } from '../ease.js';
import { SIDES } from '../hands.js';
import { Footwork, fromHer, toHer, type Sole, type Soles, type Stance } from './footwork.js';
import { Journey } from './journey.js';
import { Floor, gapTo, obstacleOf, obstaclesIn, type Spot } from './navigate.js';
import { headingOf, turnTo, type Standing } from './place.js';
import type { Room, RoomAnchor } from './room.js';
import type { Transform } from './scene.js';

/** What she needs to know about her own legs. Metres. */
export interface Build {
  /** Free space she needs around her, without arms that swing. */
  readonly radius: number;
  readonly height: number;
  /** 1 for a figure of common size. */
  readonly size: number;
  /** Where her feet are at rest, seen from where she stands. */
  readonly stance: Stance;
  /** Heights above the floor while she stands at rest. */
  readonly hips: number;
  readonly ankle: number;
  /** From the joints of her legs up to her hips, and down to what she sits on. */
  readonly above: number;
  readonly under: number;
  readonly thigh: number;
  readonly shin: number;
}

/** A place in the room that she is asked to go to, or to stand up. */
export type Order = { readonly to: 'approach' | 'seat'; readonly target: string } | { readonly to: 'standing' };
/** How the newest order is going. `there` only once she is held up there: by both feet, and on a seat by that too. */
export type Going = 'going' | 'there' | 'blocked' | 'unreachable' | 'missingTarget' | 'none';
/** `changing` is every moment between standing and sitting. */
export type Posture = 'standing' | 'walking' | 'changing' | 'seated';

/** What her motion makes of her lower body before she goes anywhere: her feet, and how high her hips are. Seen from where she stands. */
export interface Source { readonly soles: Soles; readonly hips: number }

/** What her legs have to do in this step, seen from where she stands. */
export interface Carriage {
  readonly soles: Soles;
  /** 0 leaves legs and hips to her motion. */
  readonly weight: number;
  /** 0 while she stands, 1 on a seat. */
  readonly seated: number;
  /** Where her hips are on the seat. Null while there is none. */
  readonly seat: { readonly x: number; readonly y: number; readonly z: number } | null;
  /** How far she bends forward meanwhile, in radians. */
  readonly lean: number;
  /** Metres per second. */
  readonly pace: number;
}

/** Steps in a row in which she has to be held up before she has arrived. */
const SUPPORTED = 6;
/** More room than she needs, in metres: when she looks for a way, and when she asks whether it is still free. */
const SPARE = { search: 0.03, check: 0.015 } as const;
/** Seconds from standing to sitting, and how long it takes to turn back. */
const SIT = { seconds: 1.25, turn: 0.12 } as const;
const LEAN = 0.5;
/** Seconds in which her legs go back to her motion, and how close both have to be for that, in metres. */
const FADE = 0.3;
const SAME = 0.008;
/** Feet may stand so far from where they do at rest, in metres and radians. */
const ODD = { far: 0.15, turn: 0.5 } as const;
/** While she walks, her feet come closer together. */
const NARROW = 0.75;
/** From an ankle back to the heel and a little further, and how much of its length a leg keeps to bend. */
const HEEL = 0.09;
const STRAIGHT = 0.985;
/** An anchor of a seat she sits on may move so far before she gets up. */
const SHIFTED = 0.01;

type Phase = 'still' | 'walk' | 'back' | 'lower' | 'seated' | 'rise' | 'forward';
interface Seat { readonly id: string; readonly object: string; readonly at: Standing; readonly height: number; readonly feet: Standing; readonly front: Standing }

const standingAt = ({ p, q }: Transform): Standing => ({ x: p[0], z: p[2], yaw: headingOf(q) });
const spot = ({ x, z }: Standing): Spot => [x, z];

/**
 * Walking, sitting down and standing up in a room. It knows where she stands and where her feet are, and nothing about her
 * bones. An order can be given or taken back at any time; she then goes on to the closer end where she is held up.
 */
export class Travel {
  private here: Standing;
  private phase: Phase = 'still';
  private journey: Journey;
  private feet: Footwork | null = null;
  private order: Order | null = null;
  private waiting: Order | null = null;
  private outcome: Going = 'none';
  /** What she will have to say once she has come to a stop. */
  private verdict: Going | null = null;
  private seat: Seat | null = null;
  /** 0 standing in front of the seat, 1 sitting; how fast that changes, in shares per second. */
  private down = 0;
  private falling = 0;
  private weight = 0;
  private supported = 0;
  /** Whether both feet stood where they belong after the last step. */
  private held = true;
  private replanned = false;
  private seen = 0;
  /** What `stuck` has found out, for this state of the room and this place. */
  private known = { revision: -1, x: 0, z: 0, stuck: false };

  /**
   * She begins where `start` says, or else where the room lets somebody in, or by sitting down on that seat if it is one
   * for her. Were she on it at once, her skirt would hang as if she stood, and then be caught between her and the seat.
   */
  constructor(private readonly room: Room, private readonly build: Build, start: Standing | null, seat: string | null = null) {
    this.here = start ?? this.freeNear(standingAt(room.scene.spawn));
    const anchor = seat === null ? null : room.anchor(seat);
    const place = anchor?.kind === 'seat' ? this.measure(anchor) : null;
    if (place && typeof place !== 'string') {
      this.seat = place;
      this.here = place.feet;
      this.phase = 'lower';
      this.weight = 1;
      const foot = (side: typeof SIDES[number]): Sole => ({ ...fromHer(place.feet, build.stance[side]), lift: 0, pitch: 0 });
      this.feet = new Footwork({ left: foot('left'), right: foot('right') }, build.size);
    }
    this.journey = new Journey(this.here, [spot(this.here)], this.here.yaw);
  }

  /** This place, or the closest one where nothing stands. */
  private freeNear(place: Standing): Standing {
    const { floor } = this;
    const [x, z] = floor.clear(spot(place)) ? spot(place) : floor.nearest(spot(place)) ?? spot(place);
    return { ...place, x, z };
  }

  private get floor(): Floor {
    const { room, build: { radius, height } } = this;
    return new Floor(room.scene.size, obstaclesIn(room, height), radius);
  }

  /**
   * She is on her feet, something stands where she has to be, and no way leads out of there. No order comes to anything until
   * that is moved, or until somebody puts her `aside`.
   */
  get stuck(): boolean {
    if (this.phase !== 'still') return false;
    const { room: { revision }, here: { x, z }, known } = this;
    if (known.revision !== revision || known.x !== x || known.z !== z) this.known = { revision, x, z, stuck: !this.floor.escapes([x, z]) };
    return this.known.stuck;
  }
  /** The closest place where she has room, for somebody who puts her there. */
  get aside(): Standing { return this.freeNear(this.here); }

  get at(): Standing { return this.here; }
  get going(): Going { return this.outcome; }
  /** True while she is on her way, also back to a safe end after an order was taken back. */
  get moving(): boolean { return this.busy || (this.phase === 'still' && this.weight > 0); }
  /** Nothing that moves her legs can be begun. */
  get busy(): boolean { return this.phase !== 'still' && this.phase !== 'seated'; }
  get posture(): Posture {
    switch (this.phase) {
      case 'still': return 'standing';
      case 'seated': return 'seated';
      case 'walk': return 'walking';
      default: return 'changing';
    }
  }
  /** The anchor of the seat she uses, from the moment she turns her back to it until she has left it. */
  get seatId(): string | null { return this.seat?.id ?? null; }

  /** Takes the place of the order before. One that comes while she is still on her way to a safe end waits for that. */
  go(order: Order): void {
    this.outcome = 'going';
    this.verdict = null;
    this.supported = 0;
    if (this.busy) { this.halt(); this.outcome = 'going'; this.waiting = order; } else this.begin(order);
  }

  /** Takes the order back. She does not stop in the middle: see above. */
  halt(): void {
    this.waiting = null;
    this.order = null;
    this.outcome = 'none';
    this.verdict = null;
    const { phase, seat } = this;
    if (phase === 'walk') this.journey.halt();
    else if (phase === 'back' && seat) this.leave(seat);
    else if (phase === 'lower' && this.down < 0.5) this.phase = 'rise';
    else if (phase === 'rise' && this.down >= 0.5) this.phase = 'lower';
  }

  step(dt: number, source: Source): Carriage {
    this.follow(dt, source);
    this.held = this.feet?.step(dt, this.journey, pace => this.belongs(source, pace)) ?? true;
    this.journey.step(dt);
    this.here = this.journey.at;
    this.supported = (this.phase === 'still' || this.phase === 'seated') && this.held ? this.supported + 1 : 0;
    if (this.phase === 'still') this.fade(dt, source); else this.weight = 1;
    if (this.order && this.supported >= SUPPORTED) { this.outcome = this.verdict ?? 'there'; this.order = null; }
    return this.carriage(source);
  }

  private begin(order: Order): void {
    this.order = order;
    this.replanned = false;
    const fail = (why: Going): void => { this.order = null; this.outcome = why; };
    if (order.to === 'standing') {
      if (this.phase !== 'seated') return;
      const { seat } = this;
      if (!seat || !this.free(seat, seat.feet, seat.front)) fail('blocked'); else this.phase = 'rise';
      return;
    }
    const anchor = this.room.anchor(order.target);
    if (anchor?.kind !== order.to) { fail('missingTarget'); return; }
    if (this.phase === 'seated') { if (order.to !== 'seat' || this.seat?.id !== order.target) fail('blocked'); return; }
    let goal = standingAt(anchor.world);
    if (order.to === 'seat') {
      const seat = this.measure(anchor);
      if (typeof seat === 'string') { fail(seat); return; }
      this.seat = seat;
      goal = { ...seat.front, yaw: seat.at.yaw };
    }
    if (this.walk(goal)) this.phase = 'walk'; else { this.seat = null; fail('blocked'); }
  }

  /** False when there is no way. */
  private walk(goal: Standing): boolean {
    const { room, build: { radius, height, size } } = this;
    this.seen = room.revision;
    const way = new Floor(room.scene.size, obstaclesIn(room, height), radius + SPARE.search).path(spot(this.here), spot(goal));
    if (!way) return false;
    const before = this.journey;
    this.journey = new Journey(this.here, way, goal.yaw, false, Math.min(1, size));
    this.journey.carryOn(before);
    return true;
  }

  /** What is due when one part of the way is done, and what happens when something comes in between. */
  private follow(dt: number, source: Source): void {
    this.feet ??= this.busy ? new Footwork(this.worldly(source.soles), this.build.size) : null;
    const { phase, journey, seat } = this;
    const arrived = journey.over && this.held;
    if (phase === 'walk') {
      if (this.order && !this.verdict && this.obstructed()) this.again();
      if (!arrived) return;
      if (this.order?.to === 'seat' && !this.verdict && seat) this.turnBack(seat);
      else { this.phase = 'still'; this.seat = null; }
    } else if (phase === 'back' && seat) {
      if (arrived) { this.phase = 'lower'; this.falling = 0; }
    } else if (phase === 'lower' || phase === 'rise') {
      this.sink(dt, phase === 'lower' ? 1 : 0);
      if (phase === 'lower' && this.down === 1) this.phase = 'seated';
      if (phase === 'rise' && this.down === 0 && seat) this.leave(seat);
    } else if (phase === 'forward') {
      if (arrived) { this.phase = 'still'; this.seat = null; }
    } else if (phase === 'seated' && this.slipped()) this.phase = 'rise';
    if (!this.busy && this.waiting) {
      const next = this.waiting;
      this.waiting = null;
      this.begin(next);
    }
  }

  private turnBack(seat: Seat): void {
    if (this.free(seat, seat.front, seat.feet, seat.at)) this.shuffle(seat, seat.feet, 'back');
    else { this.verdict = 'blocked'; this.phase = 'still'; this.seat = null; }
  }

  /** From in front of the seat to where she has room, or not at all when something stands there by now. */
  private leave(seat: Seat): void {
    if (this.free(seat, this.here, seat.front)) { this.shuffle(seat, seat.front, 'forward'); return; }
    this.phase = 'still';
    this.seat = null;
    if (this.order) this.verdict = 'blocked';
    if (!this.journey.over) this.journey.halt();
  }

  private shuffle({ at: { yaw } }: Seat, to: Standing, phase: 'back' | 'forward'): void {
    this.phase = phase;
    this.journey = new Journey(this.here, [spot(this.here), spot(to)], yaw, true, Math.min(1, this.build.size));
  }

  private obstructed(): boolean {
    const { room, build: { radius, height }, journey: { left } } = this;
    if (room.revision === this.seen) return false;
    this.seen = room.revision;
    const floor = new Floor(room.scene.size, obstaclesIn(room, height), radius + SPARE.check);
    return left.slice(1).some((next, at) => !floor.clear(left[at]!, next));
  }

  /** Looks for another way once. Without one she stops, and says so when she stands. */
  private again(): void {
    const { order } = this;
    const anchor = order && order.to !== 'standing' ? this.room.anchor(order.target) : null;
    const goal = this.seat ? { ...this.seat.front, yaw: this.seat.at.yaw } : anchor && standingAt(anchor.world);
    if (!this.replanned && goal && this.walk(goal)) this.replanned = true; else this.giveUp();
  }

  private giveUp(): void { this.verdict = 'blocked'; this.journey.halt(); }

  /** Whether nothing but the seat itself is close to these places, one after the other. */
  private free({ object }: Seat, ...way: readonly Standing[]): boolean {
    const { room, build: { radius, height } } = this;
    const floor = new Floor(room.scene.size, obstaclesIn(room, height, object), radius);
    return way.slice(1).every((next, at) => floor.clear(spot(way[at]!), spot(next)));
  }

  /** Where she sits, and where her feet stand meanwhile. */
  private measure(anchor: RoomAnchor): Seat | 'unreachable' | 'missingTarget' {
    const { room, build: { stance, ankle, above, under, thigh, shin, size, height } } = this;
    const front = room.anchors.find(({ object, kind }) => object === anchor.object && kind === 'approach');
    if (!front) return 'missingTarget';
    const at = standingAt(anchor.world);
    const top = anchor.world.p[1];
    const joint = top + under;
    const knee = ankle + shin;
    // Her shins upright if that can be, and her heels in front of the seat in any case.
    const comfort = Math.sqrt(Math.max(0, thigh ** 2 - (joint - knee) ** 2));
    const own = obstacleOf(room, room.objects.find(({ id }) => id === anchor.object)!, height);
    let edge = 0;
    const ahead = (far: number): Spot => [at.x + Math.sin(at.yaw) * far, at.z + Math.cos(at.yaw) * far];
    while (own && edge < 1 && gapTo(own, ahead(edge)) === 0) edge += 0.01;
    const far = Math.max(comfort, edge + HEEL * size);
    if (Math.hypot(far, joint - ankle) > (thigh + shin) * STRAIGHT || joint < ankle + shin * 0.5) return 'unreachable';
    const heels = (stance.left.z + stance.right.z) / 2;
    const [x, z] = ahead(far - heels);
    return { id: anchor.id, object: anchor.object, at, height: joint + above, feet: { x, z, yaw: at.yaw }, front: standingAt(front.world) };
  }

  /** The seat has been moved away under her. */
  private slipped(): boolean {
    const { seat, room } = this;
    const now = seat && room.anchor(seat.id);
    return !now || Math.hypot(now.world.p[0] - seat.at.x, now.world.p[2] - seat.at.z) > SHIFTED;
  }

  private sink(dt: number, goal: 0 | 1): void {
    const wanted = (goal ? 1 : -1) / SIT.seconds;
    this.falling += (wanted - this.falling) * (1 - Math.exp(-dt / SIT.turn));
    this.down = clamp(this.down + this.falling * dt, 0, 1);
    if (this.down === goal) this.falling = 0;
  }

  /** Where her feet shall be, seen from where she stands: on a walk close together, and otherwise where her motion has them. */
  private belongs(source: Source, pace: number): Stance {
    const { build: { stance, size } } = this;
    const walks = this.seat && this.phase !== 'walk' ? 1 : clamp(pace / (0.4 * size), 0, 1);
    const place = (side: typeof SIDES[number]): Standing => {
      const [rest, own] = [stance[side], source.soles[side]];
      const far = ODD.far * size;
      const mix = (from: number, to: number): number => from + (to - from) * walks;
      const narrow = this.phase === 'walk' ? NARROW : 1;
      return {
        x: mix(rest.x + clamp(own.x - rest.x, -far, far), rest.x * narrow), z: mix(rest.z + clamp(own.z - rest.z, -far, far), rest.z),
        yaw: mix(rest.yaw + clamp(turnTo(rest.yaw, own.yaw), -ODD.turn, ODD.turn), rest.yaw),
      };
    };
    return { left: place('left'), right: place('right') };
  }

  /** Gives her legs back to her motion, once both agree where her feet are. */
  private fade(dt: number, source: Source): void {
    if (!this.feet) return;
    const now = this.feet.soles;
    const same = SIDES.every((side) => {
      const [own, mine] = [fromHer(this.here, source.soles[side]), now[side]];
      return Math.hypot(own.x - mine.x, own.z - mine.z) < SAME * this.build.size && Math.abs(turnTo(own.yaw, mine.yaw)) < 0.06 && source.soles[side].lift < SAME;
    });
    if (this.held && same) this.weight = Math.max(0, this.weight - dt / FADE);
    if (this.weight === 0) this.feet = null;
  }

  private worldly(soles: Soles): Soles {
    const place = (sole: Sole): Sole => ({ ...sole, ...fromHer(this.here, sole) });
    return { left: place(soles.left), right: place(soles.right) };
  }

  private carriage(source: Source): Carriage {
    const { here, feet, weight, down, seat, journey } = this;
    const local = (sole: Sole): Sole => ({ ...sole, ...toHer(here, sole) });
    const own = seat && toHer(here, seat.at);
    return {
      soles: feet ? { left: local(feet.soles.left), right: local(feet.soles.right) } : source.soles,
      weight, seated: smoothstep(down), seat: own && { x: own.x, y: seat.height, z: own.z },
      lean: LEAN * Math.sin(Math.PI * down) ** 2, pace: journey.pace,
    };
  }
}
