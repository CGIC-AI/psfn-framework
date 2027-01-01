import {
  BoxGeometry, ConeGeometry, CylinderGeometry, EdgesGeometry, Group, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, Quaternion,
  Sprite, SpriteMaterial, Vector3, type BufferGeometry, type CanvasTexture, type Object3D, type PerspectiveCamera,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { rotate, within } from '../world/place.js';
import type { AnchorKind, Scene, SceneObject, Transform } from '../world/scene.js';
import { findTarget, type Grip } from './room-drag.js';
import { drawIcon, type Icon } from './room-icons.js';
import { HIT } from './room-pick.js';

/** How wide a mark looks, in CSS pixels: of what is chosen, and of everything else. */
const WIDE = { chosen: 30, other: 18 } as const;
/** How far the two handles are from the shape they belong to, and at least from its middle, in CSS pixels. */
const BESIDE = { shape: 28, middle: 2 * HIT + 4 } as const;
/** The arrow of an anchor, in metres. */
const ARROW = { long: 0.16, thick: 0.007, head: 0.05 } as const;
const COLOR = 0x9680eb;
/** Over her and the furniture, but below the marks. */
const ORDER = { shape: 1000, arrow: 1001, mark: 1002, handle: 1003 } as const;

interface Shape { readonly object: SceneObject; readonly lines: LineSegments; readonly body: Mesh }
interface Mark { readonly id: string; readonly kind: AnchorKind; readonly object: string; readonly local: Transform; readonly sprite: Sprite; readonly arrow: Mesh }
interface MarksLook {
  readonly selected: string | null;
  /** Where an object, and an anchor, are drawn now. */
  readonly place: (object: string) => Transform;
  readonly anchor: (id: string, place: Transform) => Transform;
  /** The height goes by itself while things are put on the ground. */
  readonly raises: boolean;
}

/** What can be taken in a room, drawn over it: solid shapes, anchors with a picture and a direction, and the handles of what is chosen. */
export class RoomMarks {
  readonly group = new Group();
  private readonly icons = new Map<Icon, CanvasTexture>();
  private shapes: Shape[] = [];
  private marks: Mark[] = [];
  private readonly arrow = arrow();
  private readonly flat = (opacity: number): MeshBasicMaterial => new MeshBasicMaterial({ color: COLOR, opacity, transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
  private readonly paints = {
    line: new LineBasicMaterial({ color: COLOR, opacity: 0.4, transparent: true, depthTest: false, toneMapped: false }),
    chosen: new LineBasicMaterial({ color: 0xffffff, transparent: true, depthTest: false, toneMapped: false }),
    body: this.flat(0.28), arrow: this.flat(1),
  };
  private readonly handles: Readonly<Record<'height' | 'turn', Sprite>>;
  private readonly focused: Sprite;
  /** What is chosen looks smaller than a finger. */
  private small = false;

  constructor() {
    this.group.visible = false;
    this.handles = { height: this.sprite('height', ORDER.handle), turn: this.sprite('turn', ORDER.handle) };
    this.focused = this.sprite('focused', ORDER.arrow);
    this.group.add(this.handles.height, this.handles.turn, this.focused);
  }

  /** Builds the marks of a room. Those of the room before go away. */
  build({ objects }: Scene): void {
    this.clear();
    for (const object of objects) {
      const body = new Mesh(solidOf(object), this.paints.body);
      const lines = new LineSegments(new EdgesGeometry(body.geometry, 30), this.paints.line);
      body.renderOrder = lines.renderOrder = ORDER.shape;
      this.shapes.push({ object, lines, body });
      this.group.add(lines, body);
      for (const { id, kind, local } of object.anchors) {
        const pointer = new Mesh(this.arrow, this.paints.arrow);
        pointer.renderOrder = ORDER.arrow;
        const mark = { id, kind, object: object.id, local, sprite: this.sprite(kind, ORDER.mark), arrow: pointer };
        this.marks.push(mark);
        this.group.add(mark.sprite, pointer);
      }
    }
  }

  update(scene: Scene, camera: PerspectiveCamera, height: number, { selected, place, anchor, raises }: MarksLook): void {
    const target = selected === null ? null : findTarget(scene, selected);
    const wide = (pixels: number): number => 2 * pixels / (camera.projectionMatrix.elements[5]! * Math.max(1, height));
    for (const { object: { id }, lines, body } of this.shapes) {
      const at = place(id);
      for (const one of [lines, body]) put(one, at);
      const chosen = target?.object.id === id;
      lines.material = chosen ? this.paints.chosen : this.paints.line;
      body.visible = chosen && !target.anchor;
    }
    this.focused.visible = false;
    for (const { id, kind, object, local, sprite, arrow: pointer } of this.marks) {
      const at = anchor(id, within(place(object), local));
      sprite.position.set(...at.p);
      sprite.scale.setScalar(wide(target?.object.id === object ? WIDE.chosen : WIDE.other));
      sprite.material.opacity = target?.object.id === object ? 1 : 0.75;
      put(pointer, at);
      // A surface looks up, and everything else along +z.
      if (kind === 'surface') pointer.quaternion.multiply(UPWARDS);
      if (id !== selected) continue;
      this.focused.visible = true;
      this.focused.position.copy(sprite.position);
      this.focused.scale.setScalar(sprite.scale.x * 1.35);
    }
    const { height: raise, turn } = this.handles;
    raise.visible = target !== null && raises;
    turn.visible = target !== null;
    if (!target) return;
    const at = target.anchor ? anchor(target.id, within(place(target.object.id), target.anchor.local)) : place(target.id);
    const pixel = pixelAt(camera, height, new Vector3(...at.p));
    this.small = Math.min(...target.object.size) / 2 < HIT * pixel;
    const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    for (const [handle, way] of [[raise, up], [turn, right]] as const) {
      const reach = target.anchor ? 0 : spanOf(target.object, at, way);
      handle.position.set(...at.p).addScaledVector(way, Math.max(reach + BESIDE.shape * pixel, BESIDE.middle * pixel));
      handle.scale.setScalar(wide(WIDE.chosen));
    }
  }

  /**
   * The handle or the anchor of what is chosen that is closest to the finger. `away` counts CSS pixels. An anchor that
   * covers the middle of a small thing leaves the finger to the thing, until the anchor itself is chosen from a list.
   */
  pick(selected: string | null, scene: Scene, away: (place: Vector3) => number): { readonly grip: Grip } | { readonly id: string } | null {
    const owner = selected === null ? null : findTarget(scene, selected)?.object.id;
    const middle = this.shapes.find(({ object }) => object.id === owner)?.body.position;
    if (!owner || !middle) return null;
    const covered = this.small && away(middle) <= HIT;
    const near = [
      ...(['height', 'turn'] as const).filter(grip => this.handles[grip].visible).map(grip => ({ hit: { grip }, sprite: this.handles[grip] })),
      ...this.marks.filter(mark => mark.object === owner && (mark.id === selected || !covered)).map(({ id, sprite }) => ({ hit: { id }, sprite })),
    ].map(({ hit, sprite }) => ({ hit, off: away(sprite.position) })).filter(({ off }) => off <= HIT).sort((a, b) => a.off - b.off);
    return near[0]?.hit ?? null;
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
    for (const sprite of [this.focused, ...Object.values(this.handles)]) sprite.material.dispose();
    for (const material of Object.values(this.paints)) material.dispose();
    for (const texture of this.icons.values()) texture.dispose();
    this.arrow.dispose();
  }

  private clear(): void {
    for (const { lines, body } of this.shapes) for (const one of [lines, body]) { one.geometry.dispose(); one.removeFromParent(); }
    for (const { sprite, arrow: pointer } of this.marks) { sprite.material.dispose(); sprite.removeFromParent(); pointer.removeFromParent(); }
    [this.shapes, this.marks] = [[], []];
  }

  private sprite(icon: Icon, order: number): Sprite {
    const map = this.icons.get(icon) ?? drawIcon(icon);
    this.icons.set(icon, map);
    const sprite = new Sprite(new SpriteMaterial({ map, depthTest: false, depthWrite: false, sizeAttenuation: false, toneMapped: false }));
    sprite.renderOrder = order;
    return sprite;
  }
}

/** From +z to +y. */
const UPWARDS = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);

/** How many metres a CSS pixel is at a place. */
export function pixelAt(camera: PerspectiveCamera, height: number, place: Vector3): number {
  const deep = place.clone().applyMatrix4(camera.matrixWorldInverse).z;
  return 2 * Math.max(0.01, -deep) / (camera.projectionMatrix.elements[5]! * Math.max(1, height));
}

function put(object: Object3D, { p, q }: Transform): void {
  object.position.set(...p);
  object.quaternion.set(...q);
}

function solidOf({ shape, size: [x, y, z] }: SceneObject): BufferGeometry {
  return shape === 'cylinder' ? new CylinderGeometry(x / 2, x / 2, y, 32) : new BoxGeometry(x, y, z);
}

/** How far a shape reaches from its middle in some direction. */
function spanOf({ size }: SceneObject, { q }: Transform, way: Vector3): number {
  return size.reduce((sum, extent, axis) => sum + Math.abs(way.dot(new Vector3(...rotate(q, [Number(axis === 0), Number(axis === 1), Number(axis === 2)])))) * extent / 2, 0);
}

/** Along +z. */
function arrow(): BufferGeometry {
  const { long, thick, head } = ARROW;
  return mergeGeometries([
    new CylinderGeometry(thick, thick, long - head, 8).rotateX(Math.PI / 2).translate(0, 0, (long - head) / 2),
    new ConeGeometry(thick * 3, head, 12).rotateX(Math.PI / 2).translate(0, 0, long - head / 2),
  ]);
}
