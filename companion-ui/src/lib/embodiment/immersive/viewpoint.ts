import { Group, PerspectiveCamera, Quaternion, Vector3 } from 'three';
import type { ImmersiveHost } from './host.js';

/** Where the person stands first: so far in front of her, in metres, and so far to a side of the way she looks, in radians. */
const AWAY = [1.6, 1.25, 2] as const;
const BESIDE = [0, 0.6, -0.6, 1.2, -1.2] as const;
/** Height of the eyes of somebody who sits, where the headset does not know the floor. */
const SEATED = 1.2;
/** What a press on the panel changes of it, and how far it goes. */
const RAISE = 0.05;
const SEAT = { low: 0.7, high: 2 } as const;
const UP = new Vector3(0, 1, 0);

/** Whether somebody can stand there. */
export type Free = (x: number, z: number) => boolean;

/** Outlasts a visit, so that nobody measures their chair twice. */
export class Seat { height = SEATED; }

/**
 * Where the person is in the room. Their head moves only as they move it: all that is ever changed from here is the
 * ground they stand on.
 */
export class Viewpoint {
  /** Everything that goes along with the person: what the headset tracks is meant within it. */
  readonly rig = new Group();
  readonly camera = new PerspectiveCamera(70, 1, 0.05, 40);
  /** In the room. */
  readonly eye = new Vector3();
  /** In the space of the headset. */
  readonly head = new Vector3();
  heading = 0;
  private placed = false;

  /** `seat` only where the headset does not know how far away the floor is. */
  constructor(private readonly seat: Seat | null) { this.rig.add(this.camera); }

  /** The person is put in front of her again with the next picture. */
  recenter(): void { this.placed = false; }

  /** Once for each picture. True when the ground has been moved under the person. */
  follow({ position, orientation }: XRRigidTransform, standing: ReturnType<ImmersiveHost['standing']>, free: Free): boolean {
    this.head.set(position.x, position.y, position.z);
    this.heading = headingOf(new Quaternion(orientation.x, orientation.y, orientation.z, orientation.w));
    const moves = !this.placed;
    if (moves) this.place(standing, free);
    this.look();
    return moves;
  }

  /** Turns the person on the spot, to the left for more than 0. */
  turn(by: number): void {
    const around = this.eye.clone();
    this.rig.position.sub(around).applyAxisAngle(UP, by).add(around);
    this.rig.rotation.y += by;
    this.look();
  }

  goTo(x: number, z: number): void {
    this.rig.position.x += x - this.eye.x;
    this.rig.position.z += z - this.eye.z;
    this.look();
  }

  /** For somebody who sits where the headset does not know the floor. */
  raise(way: 1 | -1): void {
    const { seat } = this;
    if (!seat) return;
    const before = seat.height;
    seat.height = Math.min(SEAT.high, Math.max(SEAT.low, before + way * RAISE));
    this.rig.position.y += seat.height - before;
    this.look();
  }

  private place({ at, yaw }: ReturnType<ImmersiveHost['standing']>, free: Free): void {
    const { rig, head, seat } = this;
    const spot = spotBefore(at, yaw, free);
    rig.rotation.y = Math.atan2(spot.x - at.x, spot.z - at.z) - this.heading;
    // Only the heading counts. Somebody who looks down while they press shall not get a tilted floor.
    rig.position.set(head.x, seat ? head.y - seat.height : 0, head.z).applyAxisAngle(UP, rig.rotation.y).negate().add(spot);
    this.placed = true;
  }

  private look(): void {
    this.rig.updateMatrixWorld(true);
    this.eye.copy(this.head).applyMatrix4(this.rig.matrixWorld);
  }
}

/** The best free spot in front of her, on her floor. */
function spotBefore(at: Vector3, yaw: number, free: Free): Vector3 {
  const spots = BESIDE.flatMap(beside => AWAY.map(away => new Vector3(at.x + Math.sin(yaw + beside) * away, at.y, at.z + Math.cos(yaw + beside) * away)));
  return spots.find(({ x, z }) => free(x, z)) ?? spots[0]!;
}

/** How a head is turned around the vertical: 0 looks along -z, and more than 0 is to the left. */
function headingOf(turn: Quaternion): number {
  const ahead = new Vector3(0, 0, -1).applyQuaternion(turn);
  // Somebody who looks straight down or up has the top of their head where their way leads, or behind them.
  const steep = ahead.y;
  if (Math.abs(steep) > 0.9) ahead.copy(UP).applyQuaternion(turn).multiplyScalar(-Math.sign(steep));
  return Math.atan2(-ahead.x, -ahead.z);
}
