import { Quaternion, Vector3, type Ray } from 'three';
import type { Room } from '../world/room.js';
import type { Transform } from '../world/scene.js';
import type { ObjectBody } from './body.js';
import { POINTER } from '../touch.js';
import { RoomObjects } from './index.js';
import type { Pose } from './pose.js';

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

  private constructor(private readonly room: Room, readonly hands: RoomObjects) { this.heed(); }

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
    const prop = this.hands.room.props.get(id);
    return prop && !this.hands.room.rests(prop) ? transformOf(prop.home) : this.room.place(id);
  }

  /** What is in a hand or falls is back where it last stood. */
  dispose(): void {
    for (const id of this.known.keys()) {
      const rest = this.rest(id)!;
      if (rest !== this.room.place(id)) this.room.move(id, rest);
    }
    this.hands.dispose();
  }

  private heed(): void {
    for (const { id } of this.room.objects) {
      const place = this.room.place(id)!;
      const last = this.known.get(id);
      if (place === last) continue;
      this.known.set(id, place);
      if (last) this.hands.put(id, place);
    }
  }
}

const transformOf = ({ place, turn }: Pose): Transform => ({ p: place.toArray(), q: turn.toArray() });
const moved = ({ place, turn }: Pose, { p, q }: Transform): boolean =>
  Math.hypot(place.x - p[0], place.y - p[1], place.z - p[2]) > MOVED.way || turn.angleTo(spare.set(...q)) > MOVED.turn;
const spare = new Quaternion();
