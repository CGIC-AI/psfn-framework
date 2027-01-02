import { Matrix4, Quaternion, Vector3, type Object3D } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShape, type VRM, type VRMSpringBoneColliderGroup } from '@pixiv/three-vrm';
import { approach, clamp, smoothstep } from '../ease.js';
import { SIDES } from '../hands.js';
import type { Seat } from '../physics/solver.js';
import type { Room } from './room.js';

/** Cloth runs straight from one line of springs to the next, so those stay further away: from a leg, as a share of its flesh, and from a seat, in metres. */
const THICK = 1.65;
const ABOVE = 0.02;
/** Of two ways out of a seat the one upwards is taken, unless the front is this much nearer. */
const UPWARDS = 0.25;
/** What points down this much, as a share of its length, belongs to a skirt and not to a tail. */
const DOWN = 0.8;
/**
 * How the lines of skirt bones lie: how close they keep from hip to knee and below, as shares of what springs need; how high
 * above a seat on top of that, in metres; how far apart two lines may get, as a share of what they are at rest; how much of the
 * way up to the height between its neighbours a knot goes in each round, so that none hangs down as a corner; how soon the air
 * stops them, once a second; what rubbing on her and the seat takes of each step; how strongly the cloth keeps its shape, and
 * what is left of that on her lap, where its weight bends it over her knees; rounds and small steps for each step; and the seconds
 * that it takes to let go.
 */
const LAY = { thigh: [0.85, 1.2], shin: [1.2, 1.2], seat: 0.012, wide: 1.5, even: 0.02, air: 4, rub: 0.3, flare: 0.08, lap: 0.03, rounds: 6, parts: 2, seconds: 0.09 } as const;
const GRAVITY = 9.81;

/** Between the middles of these bones. */
interface Rod { readonly from: readonly Object3D[]; readonly to: readonly Object3D[]; readonly start: Vector3; readonly end: Vector3; readonly radius: number; readonly snug: readonly [number, number] }
interface Block { readonly place: Vector3; readonly turn: Quaternion; readonly back: Quaternion; readonly half: Vector3 }

/** A bone of a skirt and where it ends: in its own space at rest, in the room now, and there one small step ago. */
interface Link { readonly bone: Object3D; readonly rest: Quaternion; readonly next: Vector3; readonly flare: Vector3; readonly long: number; readonly end: Vector3; readonly before: Vector3 }
/** Two places of the net, and how far apart they may be. */
interface Thread { readonly one: Vector3; readonly other: Vector3; readonly most: number }
/** A place of the net between its neighbours at the same height. */
interface Knot { readonly at: Vector3; readonly left: Vector3; readonly right: Vector3 }

/** Her legs and the seat, as loose cloth feels them. */
class LapShape extends VRMSpringBoneColliderShape {
  get type(): 'lap' { return 'lap'; }
  seat: Block | null = null;
  /** For bones that are laid and not swung, which may lie closer to her, but have cloth hanging between them on a seat. */
  snug = false;

  constructor(readonly legs: readonly Rod[]) { super(); }

  calculateCollision(_place: Matrix4, end: Vector3, radius: number, target: Vector3): number {
    let deep = this.inSeat(end, this.snug ? radius + LAY.seat : radius, target);
    for (const { start, end: tip, radius: wide, snug: [hip, knee] } of this.legs) {
      along.copy(tip).sub(start);
      const share = clamp(way.copy(end).sub(start).dot(along) / along.lengthSq(), 0, 1);
      way.addScaledVector(along, -share);
      // No skirt gets below a leg that rests on a seat.
      if (this.snug) way.y = Math.max(0, way.y);
      const thick = this.snug ? wide * (hip + (knee - hip) * share) : wide;
      const inside = thick + radius - way.length();
      if (inside > deep) { deep = inside; target.copy(way).normalize(); }
    }
    return -deep;
  }

  /** How deep a point is in the seat, and the way out. */
  private inSeat(end: Vector3, radius: number, target: Vector3): number {
    const { seat } = this;
    if (!seat) return 0;
    way.copy(end).sub(seat.place).applyQuaternion(seat.back);
    const up = seat.half.y + radius - way.y;
    const [x, z] = [seat.half.x + radius - Math.abs(way.x), seat.half.z + radius - Math.abs(way.z)];
    if (up <= 0 || x <= 0 || z <= 0 || way.y < -seat.half.y) return 0;
    const side = Math.min(x, z);
    if (up * UPWARDS <= side) { target.set(0, 1, 0); return up; }
    if (x < z) target.set(Math.sign(way.x), 0, 0); else target.set(0, 0, Math.sign(way.z));
    target.applyQuaternion(seat.turn);
    return side;
  }
}
const [way, along] = [new Vector3(), new Vector3()];

/**
 * Keeps a skirt on her lap and on the seat. The balls that a file has on its legs are made for standing, and no file knows
 * of furniture.
 */
export class Lap {
  /** For every joint that swings, while she sits down, sits or gets up. */
  readonly group: VRMSpringBoneColliderGroup;
  private readonly shape: LapShape;
  /** The lines of bones that her skirt hangs on, from the waist down. */
  private readonly lines: readonly (readonly Link[])[];
  private readonly threads: readonly Thread[];
  private readonly knots: readonly Knot[];
  private readonly hips: Object3D;
  /** Which way her hips look at rest. */
  private readonly faces: number;
  /** 1 while it lies on her lap, 0 when it hangs as it likes. */
  private laid = 0;
  /** She has been put somewhere since the last step. */
  private landed = false;

  /** She has to stand at rest. `flesh` is how thick her thighs are, from the bone to the back. */
  constructor(vrm: VRM, flesh: number) {
    const { humanoid } = vrm;
    const bone = (name: Parameters<typeof humanoid.getRawBoneNode>[0]): Object3D => humanoid.getRawBoneNode(name)!;
    const rod = (from: readonly Object3D[], to: readonly Object3D[], radius: number, snug: Rod['snug']): Rod => ({ from, to, start: new Vector3(), end: new Vector3(), radius, snug });
    const [hips, knees, ankles] = (['UpperLeg', 'LowerLeg', 'Foot'] as const).map(part => SIDES.map(side => bone(`${side}${part}`))) as [Object3D[], Object3D[], Object3D[]];
    this.shape = new LapShape([
      ...SIDES.flatMap((_, at) => [rod([hips[at]!], [knees[at]!], flesh * THICK, LAY.thigh), rod([knees[at]!], [ankles[at]!], flesh * THICK * 0.9, LAY.shin)]),
      // Cloth is stretched from one thigh to the other; a single line of springs would drop in between.
      rod(hips, knees, flesh * THICK, LAY.thigh),
    ]);
    this.group = { name: 'her lap', colliders: [new VRMSpringBoneCollider(this.shape)] };
    this.lines = linesOf(bone('hips'), hips, new Set(Object.values(humanoid.humanBones).map(({ node }) => node)));
    this.threads = threadsOf(this.lines);
    this.knots = knotsOf(this.lines);
    this.hips = bone('hips');
    way.set(0, 0, 1).transformDirection(this.hips.matrixWorld);
    this.faces = Math.atan2(way.x, way.z);
  }

  /**
   * Lets her skirt fall over her legs and onto the seat: its bones as a net of a few knots that knows neither folds nor itself. Springs
   * alone would hold each line out by itself, and far out to the sides. Call it after `follow`, or with `sits` false to let go of it.
   * Bones whose springs the simulation has `replaced` go back to where they rest.
   */
  lay(dt: number, sits: boolean, replaced: boolean): void {
    if (sits && this.laid === 0) this.take();
    this.landed = false;
    if (!sits && this.laid === 0) return;
    this.laid = sits ? 1 : this.laid < 0.01 ? 0 : approach(this.laid, 0, dt, LAY.seconds);
    this.feel();
    this.shape.snug = true;
    for (let part = 0; part < LAY.parts; part += 1) this.fall(dt / LAY.parts);
    this.shape.snug = false;
    for (const line of this.lines) {
      const place = line[0]!.bone.getWorldPosition(new Vector3());
      for (const { bone, rest, next, end } of line) {
        to.copy(end).sub(place).normalize().applyQuaternion(bone.parent!.getWorldQuaternion(hung).invert());
        turn.setFromUnitVectors(spot.copy(next).applyQuaternion(rest).normalize(), to).multiply(rest);
        if (replaced) bone.quaternion.copy(rest);
        bone.quaternion.slerp(turn, this.laid);
        bone.updateMatrix();
        bone.updateWorldMatrix(false, true);
        bone.children[0]!.getWorldPosition(place);
      }
    }
  }

  /** Forgets how it lay, and lets it hang as at rest: she is suddenly somewhere else. */
  reset(): void {
    this.laid = 0;
    this.landed = true;
    for (const line of this.lines) for (const { bone, rest } of line) bone.quaternion.copy(rest);
  }

  /** Begins where the springs have left it. They have not yet followed her to where she just landed. */
  private take(): void {
    if (this.landed) for (const line of this.lines) for (const { bone, rest } of line) { bone.quaternion.copy(rest); bone.updateMatrix(); bone.updateWorldMatrix(false, true); }
    for (const line of this.lines) for (const { bone, end, before } of line) before.copy(bone.children[0]!.getWorldPosition(end));
  }

  /** One small step of the net. */
  private fall(dt: number): void {
    const keep = Math.exp(-LAY.air * dt);
    for (const line of this.lines) for (const { end, before } of line) {
      spot.copy(end);
      end.addScaledVector(before.subVectors(end, before), keep).y -= GRAVITY * dt * dt;
      before.copy(spot);
    }
    this.shapeUp();
    for (let round = 0; round < LAY.rounds; round += 1) {
      this.tie();
      for (const line of this.lines) this.touch(line);
    }
  }

  /** Cloth wants to keep the shape it was sewn in: turned with her hips at the back, and with her thighs in front. */
  private shapeUp(): void {
    way.set(0, 0, 1).transformDirection(this.hips.matrixWorld);
    turn.setFromAxisAngle(out.set(0, 1, 0), Math.atan2(way.x, way.z) - this.faces);
    const lap = this.shape.legs.at(-1)!;
    risen.setFromUnitVectors(out.set(0, -1, 0), way.copy(lap.end).sub(lap.start).normalize()).multiply(turn);
    for (const line of this.lines) {
      out.copy(line.at(-1)!.flare).setY(0).normalize();
      const front = smoothstep(0.5 + (out.x * Math.sin(this.faces) + out.z * Math.cos(this.faces)) * 0.6);
      hung.copy(turn).slerp(risen, front);
      line.forEach(({ bone, flare, end }, at) => {
        const from = line[at - 1]?.end ?? bone.getWorldPosition(spot);
        end.lerp(to.copy(flare).applyQuaternion(hung).add(from), LAY.flare * (1 + (LAY.lap - 1) * front));
      });
    }
  }

  /** None hangs far below its neighbours or gets too far from them, and every bone keeps its length. */
  private tie(): void {
    for (const { at, left, right } of this.knots) at.y += Math.max(0, (left.y + right.y) / 2 - at.y) * LAY.even;
    for (const { one, other, most } of this.threads) {
      const far = way.subVectors(other, one).length();
      if (far <= most) continue;
      way.multiplyScalar((far - most) / far / 2);
      one.add(way);
      other.sub(way);
    }
    for (const line of this.lines) line.forEach(({ bone, long, end }, at) => {
      const above = line[at - 1]?.end;
      way.subVectors(end, above ?? bone.getWorldPosition(spot));
      way.multiplyScalar((long - way.length()) / way.length() / (above ? 2 : 1));
      end.add(way);
      above?.sub(way);
    });
  }

  /** Keeps a line out of her and the seat, along its bones too, and lets it rub on them. */
  private touch(line: readonly Link[]): void {
    line.forEach(({ end, before }, at) => {
      const above = line[at - 1]?.end;
      const between = above ? -this.shape.calculateCollision(nowhere, spot.copy(above).lerp(end, 0.5), 0, out) : 0;
      if (between > 0) { end.addScaledVector(out, between); above!.addScaledVector(out, between); }
      const deep = -this.shape.calculateCollision(nowhere, end, 0, out);
      if (deep <= 0) return;
      end.addScaledVector(out, deep);
      way.subVectors(end, before);
      end.addScaledVector(way.addScaledVector(out, -way.dot(out)), -LAY.rub);
    });
  }

  /** The seat for cloth that is simulated, when she has `sat` down this far, from 0 to 1. */
  box(sat: number): Seat | null {
    const { seat } = this.shape;
    if (!seat) return null;
    const { place, turn, half } = seat;
    return [place.x, place.y, place.z, turn.x, turn.y, turn.z, turn.w, half.x - ABOVE, half.y - ABOVE, half.z - ABOVE, sat];
  }

  /** Where her legs are now. */
  private feel(): void {
    for (const { from, to, start, end } of this.shape.legs) {
      middle(from, start);
      middle(to, end);
    }
  }

  /** Her legs and the seat as they are now. Every matrix has to be up to date. */
  follow(room: Room, seat: string): void {
    this.feel();
    const object = room.objects.find(({ id }) => id === room.anchor(seat)?.object);
    const world = object && room.place(object.id);
    if (!object || !world) { this.shape.seat = null; return; }
    const turn = new Quaternion(...world.q);
    this.shape.seat = { place: new Vector3(...world.p), turn, back: turn.clone().invert(), half: new Vector3(...object.size).multiplyScalar(0.5).addScalar(ABOVE) };
  }
}

const [to, spot, out, hung, turn, risen, nowhere] = [new Vector3(), new Vector3(), new Vector3(), new Quaternion(), new Quaternion(), new Quaternion(), new Matrix4()];

/** Lines of bones that hang down all around her hips and are no part of her body, in their order around her. */
function linesOf(hips: Object3D, legs: readonly Object3D[], body: ReadonlySet<Object3D>): Link[][] {
  const middle = legs[0]!.getWorldPosition(new Vector3()).lerp(legs[1]!.getWorldPosition(new Vector3()), 0.5);
  const around = new Map<Link[], number>();
  for (const root of hips.children) {
    const line: Link[] = [];
    for (let bone = root; !body.has(root) && bone.children[0]; bone = bone.children[0]) {
      const end = bone.children[0].getWorldPosition(new Vector3());
      const flare = end.clone().sub(bone.getWorldPosition(new Vector3()));
      line.push({ bone, rest: bone.quaternion.clone(), next: bone.children[0].position.clone(), flare, long: flare.length(), end, before: end.clone() });
    }
    const from = root.getWorldPosition(new Vector3());
    const all = line.at(-1)?.end.clone().sub(from);
    from.sub(middle);
    if (all && Math.hypot(from.x, from.z) > 1e-4 && -all.y > all.length() * DOWN) around.set(line, Math.atan2(from.x, from.z));
  }
  return [...around.keys()].sort((one, other) => around.get(one)! - around.get(other)!);
}

/** What holds neighbouring lines together. Two or three lines are ribbons, with no cloth between them. */
function threadsOf(lines: readonly (readonly Link[])[]): Thread[] {
  return lines.length < 4 ? [] : lines.flatMap((line, at) => line.flatMap(({ end }, depth) => {
    const beside = lines[(at + 1) % lines.length]![depth]?.end;
    return beside ? [{ one: end, other: beside, most: beside.distanceTo(end) * LAY.wide }] : [];
  }));
}

function knotsOf(lines: readonly (readonly Link[])[]): Knot[] {
  return lines.length < 4 ? [] : lines.flatMap((line, at) => line.flatMap(({ end }, depth) => {
    const [left, right] = [lines.at(at - 1)![depth]?.end, lines[(at + 1) % lines.length]![depth]?.end];
    return left && right ? [{ at: end, left, right }] : [];
  }));
}

function middle(bones: readonly Object3D[], into: Vector3): void {
  into.set(0, 0, 0);
  for (const { matrixWorld } of bones) into.addScaledVector(way.setFromMatrixPosition(matrixWorld), 1 / bones.length);
}
