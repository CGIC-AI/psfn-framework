import { CapsuleGeometry, CylinderGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, SphereGeometry } from 'three';
import type { Pose } from './host.js';

/** Half the width of a ray, and how long one is that meets nothing, in metres. */
const THIN = 0.0016;
const SHORT = 1.2;
/** Half the width of the dot where it ends, a metre away. */
const DOT = 0.007;
/** Over the panel, so that it shows what a press would hit. */
const ORDER = 1200;

/** What a controller looks like: a plain grip where the hand is, and a ray to what it points at. */
export class Beam {
  readonly root = new Group();
  private readonly light = new MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.55, depthWrite: false, toneMapped: false });
  private readonly shell = new MeshStandardMaterial({ color: '#8d86ad', roughness: 0.55 });
  private readonly line = new Mesh(new CylinderGeometry(THIN * 0.5, THIN, 1, 8, 1, true).translate(0, 0.5, 0).rotateX(-Math.PI / 2), this.light);
  private readonly dot = new Mesh(new SphereGeometry(DOT, 16, 12), this.light);
  private readonly body = new Mesh(new CapsuleGeometry(0.017, 0.085, 4, 12).rotateX(Math.PI / 2), this.shell);

  constructor() {
    this.line.renderOrder = this.dot.renderOrder = ORDER;
    this.root.add(this.line, this.dot, this.body);
  }

  /** All in the room. `length` is null where the ray meets nothing, and the ray is hidden while the hand itself holds something. */
  show(aim: Pose, grip: Pose | null, { length, busy, ray }: { readonly length: number | null; readonly busy: boolean; readonly ray: boolean }): void {
    this.root.visible = true;
    this.line.visible = ray;
    this.line.position.copy(aim.position);
    this.line.quaternion.copy(aim.rotation);
    this.line.scale.set(busy ? 1.5 : 1, busy ? 1.5 : 1, length ?? SHORT);
    this.light.opacity = busy ? 0.95 : 0.55;
    this.dot.visible = ray && length !== null;
    this.dot.position.set(0, 0, -(length ?? 0)).applyQuaternion(aim.rotation).add(aim.position);
    this.dot.scale.setScalar(Math.max(0.3, length ?? 0));
    const held = grip ?? aim;
    this.body.position.copy(held.position);
    this.body.quaternion.copy(held.rotation);
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const { geometry } of [this.line, this.dot, this.body]) geometry.dispose();
    this.light.dispose();
    this.shell.dispose();
  }
}
