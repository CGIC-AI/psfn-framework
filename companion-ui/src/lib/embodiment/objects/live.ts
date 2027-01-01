import { Quaternion, Vector3, type Ray } from 'three';
import type { Room } from '../world/room.js';
import type { Scene, Transform } from '../world/scene.js';
import type { ObjectBody } from './body.js';
import { POINTER } from '../touch.js';
import { RoomObjects } from './index.js';
import type { Pose } from './pose.js';
import { sameBody } from './room.js';

/** How thick a finger on the screen is among the things, in metres. */
const FINGER = 0.02;
/** Something that moved less than this stays where the room has it, in metres and radians. So nothing is drawn anew for a thing at rest. */
const MOVED = { way: 1e-4, turn: 1e-3 } as const;

/** Keeps the things of a living room and the same things as solid bodies together, whoever moves them. */
export class LiveObjects {
  /** What both know. The room gives a new object for every move, so any other one comes from somebody else. */
  private readonly known = new Map<string, Transform>();
  /** How far away the finger met her. */
  private far: number | null = null;

  private scene: Scene;

  private constructor(private readonly room: Room, /** Her hands among the things. */ readonly hands: RoomObjects) {
    this.scene = room.scene;
    this.heed();
  }

  static async open(room: Room, body: ObjectBody): Promise<LiveObjects> {
    const objects = room.objects.map(object => ({ ...object, world: room.place(object.id)! }));
    return new LiveObjects(room, await RoomObjects.open({ ...room.scene, objects }, body));
  }

  /** Call it before `step`: a finger that goes on along this ray pushes her where it met her. */
  press(ray: Ray | null): void {
    if (!ray && this.far === null) return;
    this.far = ray && (this.far ?? this.hands.room.meets(ray));
    this.hands.operate(ray && this.far !== null ? [{ source: POINTER, place: ray.at(this.far, new Vector3()), radius: FINGER }] : []);
  }

  step(): void {
    this.heed();
    this.hands.step();
  }

  /** As `RoomObjects.show`, and tells the room. */
  show(share: number): void {
    const { room, known } = this;
    this.hands.show(share);
    for (const [id, pose] of this.hands.poses) {
      const last = known.get(id)!;
      if (room.place(id) !== last || !moved(pose, last)) continue;
      room.move(id, transformOf(pose));
      known.set(id, room.place(id)!);
    }
  }

  /** Where something stands by itself, or last stood while it is in a hand or falls. */
  rest(id: string): Transform | null {
    const [prop, now] = [this.hands.room.props.get(id), this.room.place(id)];
    // Somebody may have moved it since her last step.
    return prop && now === this.known.get(id) && !this.hands.room.rests(prop) ? transformOf(prop.home) : now;
  }

  /** Whether the person can take it in their hand. */
  takes(id: string): boolean { return this.hands.room.props.has(id); }
  /** The person takes a thing, also out of her hand. Gives back where it is, or null for what never moves. */
  take(id: string): Transform | null {
    const prop = this.hands.room.props.get(id);
    if (!prop) return null;
    if (prop.owner) this.hands.drop(prop.owner);
    const place = transformOf(prop.pose);
    return this.hands.room.lead(id, place) ? place : null;
  }
  /** Where the hand of the person wants it. False once it is gone, or somebody else has moved it. */
  lead(id: string, to: Transform): boolean { const { room } = this.hands; return Boolean(room.props.get(id)?.led) && room.lead(id, to); }
  /** As `ObjectRoom.leave`. */
  leave(id: string, meant: boolean): void { this.hands.room.leave(id, meant); }

  /** What is in a hand or falls is back where it last stood. */
  dispose(): void {
    for (const id of this.known.keys()) {
      const rest = this.rest(id);
      if (rest && rest !== this.room.place(id)) this.room.move(id, rest);
    }
    this.hands.dispose();
  }

  private heed(): void {
    const { room, known } = this;
    const moved = new Set<string>();
    if (room.scene !== this.scene) this.change(room.scene, moved);
    for (const { id } of room.objects) {
      const place = room.place(id)!;
      const last = known.get(id);
      if (place === last) continue;
      known.set(id, place);
      if (!last) continue;
      this.hands.put(id, place);
      moved.add(id);
    }
    if (moved.size > 0) this.hands.room.settle(moved);
  }

  /** Somebody has edited the room. What is not the same any more she lets go of first. */
  private change(scene: Scene, moved: Set<string>): void {
    const { room, known } = this;
    const { room: solid } = this.hands;
    const before = new Map(this.scene.objects.map(object => [object.id, object]));
    this.scene = scene;
    const changed = scene.objects.filter((object) => { const old = before.get(object.id); return !old || !sameBody(old, object); });
    const gone = [...before.keys()].filter(id => !scene.objects.some(object => object.id === id));
    for (const id of [...changed.map(object => object.id), ...gone]) {
      const owner = solid.props.get(id)?.owner;
      if (owner) this.hands.drop(owner);
      moved.add(id);
    }
    this.hands.change(scene, id => room.place(id)!);
    for (const id of gone) known.delete(id);
  }
}

const transformOf = ({ place, turn }: Pose): Transform => ({ p: place.toArray(), q: turn.toArray() });
const moved = ({ place, turn }: Pose, { p, q }: Transform): boolean =>
  Math.hypot(place.x - p[0], place.y - p[1], place.z - p[2]) > MOVED.way || turn.angleTo(spare.set(...q)) > MOVED.turn;
const spare = new Quaternion();
