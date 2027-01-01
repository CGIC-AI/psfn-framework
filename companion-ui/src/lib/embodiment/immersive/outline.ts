import { BoxGeometry, EdgesGeometry, Group, LineBasicMaterial, LineSegments } from 'three';
import type { RoomThing } from './host.js';

/** Over the room and below the handles and the panel. */
const ORDER = 900;

/** A frame around every thing that a hand points at or holds: a wider one while it is held, so that nobody has to tell colours apart. */
export class Outline {
  readonly root = new Group();
  private readonly shape = new EdgesGeometry(new BoxGeometry(1, 1, 1));
  private readonly light = new LineBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, toneMapped: false });

  show(things: readonly (RoomThing & { readonly held: boolean })[]): void {
    while (this.root.children.length < things.length) {
      const frame = new LineSegments(this.shape, this.light);
      frame.renderOrder = ORDER;
      this.root.add(frame);
    }
    this.root.children.forEach((frame, index) => {
      const thing = things[index];
      frame.visible = thing !== undefined;
      if (!thing) return;
      const { object: { size: [x, y, z] }, at: { p, q }, held } = thing;
      const more = held ? 0.03 : 0.01;
      frame.position.set(...p);
      frame.quaternion.set(...q);
      frame.scale.set(x + more, y + more, z + more);
    });
  }

  dispose(): void {
    this.root.removeFromParent();
    this.shape.dispose();
    this.light.dispose();
  }
}
