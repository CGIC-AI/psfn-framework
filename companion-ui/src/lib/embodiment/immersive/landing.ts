import { CircleGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, RingGeometry, SphereGeometry, type Vector3 } from 'three';

/** As many as an arc has points at most. */
const BEADS = 48;
const WAY = { free: '#ffffff', blocked: '#ff9a7a' } as const;

/** Where a teleport leads to: an arc of beads, and on the floor a full disc in a ring, or only a thin ring where nobody can stand. */
export class Landing {
  readonly root = new Group();
  private readonly material = new MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false });
  private readonly ring = new Mesh(new RingGeometry(0.2, 0.225, 48).rotateX(-Math.PI / 2), this.material);
  private readonly disc = new Mesh(new CircleGeometry(0.15, 48).rotateX(-Math.PI / 2), this.material);
  private readonly beads = new InstancedMesh(new SphereGeometry(0.008, 8, 6), this.material, BEADS);

  constructor() {
    this.root.visible = false;
    this.ring.add(this.disc);
    this.beads.frustumCulled = false;
    this.root.add(this.ring, this.beads);
    for (const mesh of [this.ring, this.disc]) mesh.renderOrder = 3;
  }

  show(points: readonly Vector3[], lands: Vector3 | null, free: boolean): void {
    this.root.visible = true;
    this.beads.count = Math.min(BEADS, points.length);
    const place = new Matrix4();
    points.slice(0, BEADS).forEach(({ x, y, z }, at) => { this.beads.setMatrixAt(at, place.makeTranslation(x, y, z)); });
    this.beads.instanceMatrix.needsUpdate = true;
    this.ring.visible = lands !== null;
    if (lands) this.ring.position.copy(lands).setY(lands.y + 0.01);
    this.disc.visible = free;
    this.material.color.set(free ? WAY.free : WAY.blocked);
  }

  hide(): void { this.root.visible = false; }

  dispose(): void {
    this.root.removeFromParent();
    this.ring.geometry.dispose();
    this.disc.geometry.dispose();
    this.beads.geometry.dispose();
    this.beads.dispose();
    this.material.dispose();
  }
}
