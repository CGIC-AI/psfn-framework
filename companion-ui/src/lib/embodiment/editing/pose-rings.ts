import { Group, Mesh, MeshBasicMaterial, Quaternion, TorusGeometry, Vector3, type PerspectiveCamera } from 'three';

/** How far the rings are from the handle they turn, and how wide they look, in CSS pixels. */
const AWAY = 68;
const WIDE = { line: 3, rim: 6 } as const;
/** So far beside a ring it can still be taken, with the mouse and with a finger, which needs 44 pixels. */
const HIT = { mouse: 10, finger: 23 } as const;
/** Points of a ring that are asked how far they are from a finger. */
const POINTS = 72;
/** Two rings that are almost as close as each other: the one in front is meant. */
const SAME = 4;
/** Over her and below the handles. */
const ORDER = { rim: 996, line: 997 } as const;
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)] as const;
const COLORS = [0xff6b6b, 0x5fd38a, 0x6ba6ff] as const;
const RIM = 0x18142c;
const TAKEN = 0xffffff;
const ROUND = new Vector3(0, 0, 1);

/** Where a ring was taken. */
export interface RingHit { readonly axis: Vector3; readonly point: Vector3; readonly ring: number }

/** Three rings around a part of her, one for each way it can be turned. They turn with it. */
export class Rings {
  readonly group = new Group();
  /** The one that the mouse is over, or that is held. */
  lit: number | null = null;
  private readonly rim = new TorusGeometry(1, WIDE.rim / AWAY / 2, 8, 96);
  private readonly line = new TorusGeometry(1, WIDE.line / AWAY / 2, 8, 96);
  private readonly dark = paint(RIM);
  private readonly lights = COLORS.map(color => paint(color));
  private radius = 0;

  constructor() {
    this.group.visible = false;
    AXES.forEach((axis, at) => {
      const turn = new Quaternion().setFromUnitVectors(ROUND, axis);
      for (const [geometry, material, order] of [[this.rim, this.dark, ORDER.rim], [this.line, this.lights[at]!, ORDER.line]] as const) {
        const mesh = new Mesh(geometry, material);
        mesh.quaternion.copy(turn);
        mesh.renderOrder = order;
        this.group.add(mesh);
      }
    });
  }

  /** `height` is that of the canvas in CSS pixels. They stay as large as they are, however far away she is. */
  update(camera: PerspectiveCamera, height: number, centre: Vector3, turn: Quaternion): void {
    const { group } = this;
    const far = centre.clone().applyMatrix4(camera.matrixWorldInverse).z;
    this.radius = AWAY * 2 * Math.max(1e-3, -far) / (camera.projectionMatrix.elements[5]! * Math.max(1, height));
    group.visible = true;
    group.position.copy(centre);
    group.quaternion.copy(turn);
    group.scale.setScalar(this.radius);
    group.updateMatrixWorld();
    this.lights.forEach((light, at) => { light.color.setHex(this.lit === at ? TAKEN : COLORS[at]!); });
  }

  /** The ring at a point of the canvas, which has its zero in the upper left corner. All in CSS pixels. */
  pick(x: number, y: number, width: number, height: number, camera: PerspectiveCamera, finger: boolean): RingHit | null {
    if (!this.group.visible) return null;
    const reach = finger ? HIT.finger : HIT.mouse;
    let best: { readonly away: number; readonly depth: number; readonly point: Vector3; readonly ring: number } | null = null;
    for (let ring = 0; ring < AXES.length; ring += 1) {
      const [one, other] = [AXES[(ring + 1) % 3]!, AXES[(ring + 2) % 3]!];
      for (let step = 0; step < POINTS; step += 1) {
        const angle = step / POINTS * Math.PI * 2;
        const point = new Vector3().addScaledVector(one, Math.cos(angle)).addScaledVector(other, Math.sin(angle)).applyMatrix4(this.group.matrixWorld);
        const { x: across, y: up, z: depth } = point.clone().project(camera);
        const away = Math.hypot((across + 1) / 2 * width - x, (1 - up) / 2 * height - y);
        if (depth >= 1 || away > reach) continue;
        if (!best || away < best.away - SAME || (away < best.away + SAME && depth < best.depth)) best = { away, depth, point, ring };
      }
    }
    return best && { axis: AXES[best.ring]!.clone().applyQuaternion(this.group.quaternion), point: best.point, ring: best.ring };
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const one of [this.rim, this.line, this.dark, ...this.lights]) one.dispose();
  }
}

const paint = (color: number): MeshBasicMaterial => new MeshBasicMaterial({ color, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
