import {
  CanvasTexture, CylinderGeometry, Group, LatheGeometry, Mesh, MeshStandardMaterial, MultiplyBlending, MeshBasicMaterial, PlaneGeometry,
  RepeatWrapping, SRGBColorSpace, TorusGeometry, Vector2, Box3, Vector3, type BufferGeometry, type Material, type Object3D,
} from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { disposeScenes } from '../resources.js';
import type { Room } from './room.js';
import type { AnchorKind, Scene, SceneObject, Transform } from './scene.js';

/** How high the walls are, and the board along their foot, in metres. */
const WALL = { high: 6, board: 0.09, thick: 0.014 } as const;
/** The floor lies this much below 0, so that the shadows right on the ground of the stage stay above it. */
const BELOW = 0.002;
/** How wide the boards of the floor are, and how much wood one picture shows, in metres. */
const PICTURE = 1.6;
/** So many metres the floor and the walls go on outside of the room, for whoever looks at it from there. Whole pictures, so that none is moved. */
const BEYOND = 8 * PICTURE;
/** Edges are broken by this much, in metres. */
const ROUND = 0.012;

/** The same numbers every time: the grain of the wood shall not change from visit to visit. */
function dice(seed: number): () => number {
  let state = seed;
  return () => (state = state * 48271 % 2147483647) / 2147483647;
}

/** A picture drawn here. Where nothing can be drawn it stays white, and without a page there is none. */
function drawn(size: number, draw: (context: CanvasRenderingContext2D, random: () => number) => void): CanvasTexture {
  const canvas = globalThis.document?.createElement('canvas');
  if (canvas) canvas.width = canvas.height = size;
  const context = canvas?.getContext('2d');
  if (context) draw(context, dice(size + 7));
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  return texture;
}

/** Wood that grows along y. `boards` side by side, each with a tone and a grain of its own. */
const wood = (boards: number): CanvasTexture => drawn(1024, (context, random) => {
  const wide = 1024 / boards;
  for (let board = 0; board < boards; board += 1) {
    const left = board * wide;
    const tone = 92 + random() * 5;
    context.fillStyle = `hsl(${31 + random() * 3} 22% ${tone}%)`;
    context.fillRect(left, 0, wide, 1024);
    for (let line = 0; line < wide / 3; line += 1) {
      const x = left + random() * wide;
      const bend = (random() - 0.5) * 10;
      context.strokeStyle = `hsla(${24 + random() * 8} 35% ${48 + random() * 20}% / ${0.05 + random() * 0.13})`;
      context.lineWidth = 0.6 + random() * 2.2;
      context.beginPath();
      context.moveTo(x, 0);
      // Ends where it began, so that the picture can be repeated.
      context.bezierCurveTo(x + bend, 340, x - bend, 680, x, 1024);
      context.stroke();
    }
    if (boards === 1) continue;
    context.fillStyle = 'hsl(25 30% 30% / 0.5)';
    context.fillRect(left, 0, 1.6, 1024);
    context.fillRect(left, random() * 1024, wide, 1.6);
  }
});

/** The dimness under something that stands on the ground: dark below it, and gone a hand further. */
const shade = (): CanvasTexture => drawn(128, (context) => {
  context.fillStyle = '#fff';
  context.fillRect(0, 0, 128, 128);
  context.filter = 'blur(11px)';
  context.fillStyle = '#9a9492';
  context.fillRect(26, 26, 76, 76);
});
/** How much of that picture is under the thing itself. */
const UNDER = 76 / 128;

/** What a thing is made of. */
type Stuff = 'timber' | 'dark' | 'clay' | 'tea';
/** Something that stands on the floor or that she carries, in metres from its middle. */
type Part = readonly [geometry: BufferGeometry, stuff: Stuff, place?: readonly [number, number, number]];

/** One object as it is drawn: in its plain shape, or by the model of a file. */
interface Thing { readonly object: SceneObject; readonly group: Group; readonly under: Mesh<PlaneGeometry, MeshBasicMaterial>; model: Object3D | null }

/**
 * What the room looks like: a wooden floor, walls that let a camera outside see in, and a plain piece of furniture for
 * every object, until the host brings a better one. Where things are it reads from the `Room`, and it never says so itself.
 * After an edit of the room it builds anew what does not look the same any more.
 */
export class RoomView {
  readonly root = new Group();
  private readonly things = new Map<string, Thing>();
  private shell: Group;
  private readonly timber = wood(1);
  private readonly planks = wood(10);
  private readonly dim = shade();
  private scene: Scene;
  private seen = -1;
  /** Something that is drawn elsewhere than it is, while somebody drags it. */
  private led: { readonly id: string; readonly at: Transform } | null = null;

  /** `prepare` is told what an edit has added, for a stage that has to get things ready for its light. */
  constructor(private readonly room: Room, private readonly prepare: (added: Object3D) => void = () => undefined) {
    this.scene = room.scene;
    this.shell = this.buildShell();
    for (const object of room.objects) this.add(object);
    this.shade();
    this.follow();
  }

  /**
   * Everything but the walls takes shadows, and only what is small throws one: the lamp sees no further than around her.
   * A bench would lose half of its own as she walks by, and on a wall the end of the lamp's picture would show as an edge.
   */
  shade(): void {
    this.root.traverse((mesh) => { mesh.castShadow = false; mesh.receiveShadow = true; });
    for (const wall of this.shell.children) if (wall instanceof Group) for (const mesh of wall.children) mesh.receiveShadow = false;
    for (const { object: { mass }, group } of this.things.values()) if (mass > 0) group.traverse((mesh) => { mesh.castShadow = true; });
  }

  /** Puts everything where the room has it now. True when something has moved or looks different. */
  follow(): boolean {
    const { room } = this;
    if (room.revision === this.seen) return false;
    this.seen = room.revision;
    if (room.scene !== this.scene) this.rebuild(room.scene);
    for (const { object: { id, size }, group, under } of this.things.values()) {
      const { p, q } = this.place(id)!;
      group.position.set(...p);
      group.quaternion.set(...q);
      const gap = p[1] - size[1] / 2;
      under.position.set(p[0], 0.001, p[2]);
      under.rotation.y = Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] ** 2 + q[0] ** 2));
      under.visible = gap < 0.12;
      under.material.opacity = 1 - Math.max(0, gap) / 0.12;
    }
    return true;
  }

  /** Where something is drawn. Null when there is no such object. */
  place(id: string): Transform | null { return this.led?.id === id ? this.led.at : this.room.place(id); }

  /** Draws one object elsewhere than it is, or for null everything where it is. */
  lead(id: string, at: Transform): void;
  lead(id: null): void;
  lead(id: string | null, at?: Transform): void {
    this.led = id !== null && at ? { id, at } : null;
    this.seen = -1;
  }

  /** What the room names a file for that is not drawn yet, or not any more. */
  get wanting(): readonly { readonly id: string; readonly path: string }[] {
    return [...this.things.values()].flatMap(({ object: { id, asset }, model }) => (asset !== undefined && !model ? [{ id, path: asset }] : []));
  }

  /** Draws this in place of the plain shape of an object, with the middle of both at the same spot. */
  dress(id: string, model: Object3D): void {
    const thing = this.things.get(id);
    if (!thing) return;
    strip(thing);
    model.position.sub(new Box3().setFromObject(model).getCenter(new Vector3()));
    thing.model = model;
    thing.group.add(model);
    this.shade();
  }

  dispose(): void {
    disposeScenes([this.root]);
    for (const texture of [this.timber, this.planks, this.dim]) texture.dispose();
  }

  /** The floor, and one group for every wall. */
  private buildShell(): Group {
    const [width, depth] = this.scene.size;
    const [wide, deep] = [width + 2 * BEYOND, depth + 2 * BEYOND];
    const shell = new Group();
    this.planks.repeat.set(wide / PICTURE, deep / PICTURE);
    const floor = new Mesh(new PlaneGeometry(wide, deep), plain('floor', '#b58d68', 0.55, this.planks));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -BELOW;
    const [paint, white] = [plain('wall', '#d8cfc4', 0.95), plain('wall', '#efe9e0', 0.7)];
    shell.add(floor);
    for (const [turn, long, away] of [[0, wide, depth], [1, deep, width], [2, wide, depth], [3, deep, width]] as const) {
      // Seen from inside only.
      const wall = new Group();
      const sheet = new Mesh(new PlaneGeometry(long, WALL.high), paint);
      sheet.position.set(0, WALL.high / 2, -away / 2);
      const board = new Mesh(new PlaneGeometry(long, WALL.board), white);
      board.position.set(0, WALL.board / 2, -away / 2 + WALL.thick);
      // It leans into the room. Level, it would be a white line on the floor for whoever looks over this wall from outside.
      const ledge = new Mesh(new PlaneGeometry(long, WALL.thick * Math.SQRT2).rotateX(-Math.PI / 4), white);
      ledge.position.set(0, WALL.board + WALL.thick / 2, (WALL.thick - away) / 2);
      wall.add(sheet, board, ledge);
      wall.rotation.y = turn * Math.PI / 2;
      shell.add(wall);
    }
    this.root.add(shell);
    return shell;
  }

  private add(object: SceneObject): Group {
    const group = new Group();
    const stuff = new Map<Stuff, MeshStandardMaterial>();
    const made = (kind: Stuff): MeshStandardMaterial => {
      const material = stuff.get(kind) ?? this.make(kind);
      stuff.set(kind, material);
      return material;
    };
    for (const [geometry, kind, [a, b, c] = [0, 0, 0]] of partsOf(object)) {
      const mesh = new Mesh(geometry, made(kind));
      mesh.position.set(a, b, c);
      group.add(mesh);
    }
    const under = new Mesh(new PlaneGeometry(object.size[0] / UNDER, object.size[2] / UNDER).rotateX(-Math.PI / 2), new MeshBasicMaterial({
      map: this.dim, blending: MultiplyBlending, premultipliedAlpha: true, transparent: true, depthWrite: false, toneMapped: false,
    }));
    this.things.set(object.id, { object, group, under, model: null });
    this.root.add(group, under);
    return group;
  }

  private make(kind: Stuff): MeshStandardMaterial {
    switch (kind) {
      case 'timber': return plain('wood', '#c89a6c', 0.62, this.timber);
      case 'dark': return plain('wood', '#6d4f3b', 0.6, this.timber);
      case 'clay': return plain('ceramic', '#e9e2d6', 0.28);
      case 'tea': return plain('tea', '#6b3a1c', 0.08);
    }
  }

  /** Takes over an edited room. What looks the same stays as it is, also with the model of its file. */
  private rebuild(scene: Scene): void {
    const { size: [width, depth] } = this.scene;
    this.scene = scene;
    const added: Object3D[] = [];
    if (width !== scene.size[0] || depth !== scene.size[1]) {
      this.shell.removeFromParent();
      discard(this.shell);
      added.push(this.shell = this.buildShell());
    }
    for (const thing of [...this.things.values()]) {
      const object = scene.objects.find(({ id }) => id === thing.object.id);
      if (object && looksSame(thing, object)) { this.things.set(object.id, { ...thing, object }); continue; }
      strip(thing);
      discard(thing.under);
      thing.under.removeFromParent();
      thing.group.removeFromParent();
      this.things.delete(thing.object.id);
    }
    for (const object of scene.objects) if (!this.things.has(object.id)) added.push(this.add(object));
    for (const root of added) this.prepare(root);
    this.shade();
  }
}

const plain = (name: string, color: string, roughness: number, map: CanvasTexture | null = null): MeshStandardMaterial =>
  Object.assign(new MeshStandardMaterial({ color, roughness, metalness: 0, map }), { name });

/** Lets go of what was built here. Its pictures belong to the whole room and stay. */
function discard(root: Object3D): void {
  root.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    (mesh.geometry as BufferGeometry).dispose();
    (mesh.material as Material).dispose();
  });
}

/** Takes away what a thing looks like. A model of a file came with pictures of its own. */
function strip(thing: Thing): void {
  if (thing.model) disposeScenes([thing.model]);
  thing.model = null;
  discard(thing.group);
  thing.group.clear();
}

const has = ({ anchors }: SceneObject, kind: AnchorKind): boolean => anchors.some(anchor => anchor.kind === kind);

/** Whether an object looks the same as before. Its anchors count only for the plain shape, which a model hides. */
function looksSame({ object: old, model }: Thing, now: SceneObject): boolean {
  if (old.asset !== now.asset || old.shape !== now.shape || (old.mass > 0) !== (now.mass > 0)) return false;
  const alike = now.size.every((extent, axis) => extent === old.size[axis]);
  return alike && (model !== null || (has(old, 'seat') === has(now, 'seat') && has(old, 'surface') === has(now, 'surface')));
}

/** A bench where somebody sits, a desk where something is put down, a cup to carry, and otherwise a block or a pillar. */
function partsOf(object: SceneObject): readonly Part[] {
  const { shape, size: [x, y, z], mass } = object;
  if (shape === 'cylinder') return mass > 0 ? cup(x / 2, y) : [[pillar(x / 2, y), 'timber']];
  if (has(object, 'seat') && y > 0.2) return bench(x, y, z);
  if (has(object, 'surface') && y > 0.4) return desk(x, y, z);
  return [[board(x, y, z), 'timber']];
}

/** A block with broken edges. The grain runs along its longest side, as large as on everything else. */
function board(x: number, y: number, z: number): BufferGeometry {
  const round = Math.min(ROUND, x / 4, y / 4, z / 4);
  const block = new RoundedBoxGeometry(x, y, z, 2, round);
  const { position, normal, uv } = block.attributes;
  const long = Math.max(x, y, z);
  for (let at = 0; at < position!.count; at += 1) {
    const place = [position!.getX(at), position!.getY(at), position!.getZ(at)] as const;
    const way = [normal!.getX(at), normal!.getY(at), normal!.getZ(at)].map(Math.abs);
    const facing = way.indexOf(Math.max(...way));
    const along = long === x ? 0 : long === y ? 1 : 2;
    const across = [0, 1, 2].find(axis => axis !== facing && axis !== along)!;
    const end = [0, 1, 2].find(axis => axis !== facing && axis !== across)!;
    uv!.setXY(at, place[across]! / 0.5, place[facing === along ? end : along]! / PICTURE);
  }
  return block;
}

function bench(x: number, y: number, z: number): readonly Part[] {
  const thick = Math.min(0.055, y / 4);
  const side = 0.05;
  const stand = y - thick;
  const at = x / 2 - side * 2.2;
  const lath = (z - 0.012) / 2;
  return [
    // Two planks with a gap between them.
    ...[-1, 1].map((half): Part => [board(x, thick, lath), 'timber', [0, (y - thick) / 2, half * (lath + 0.012) / 2]]),
    ...[-at, at].flatMap((place): Part[] => [
      ...[-1, 1].map((half): Part => [board(side, stand, side), 'dark', [place, -thick / 2, half * (z / 2 - side)]]),
      [board(side * 0.8, side, z - side * 3), 'dark', [place, (y - thick) / 2 - thick / 2 - side / 2 - 0.001, 0]],
    ]),
    [board(at * 2 - side, side * 0.9, side * 0.6), 'dark', [0, -y * 0.18, 0]],
  ];
}

function desk(x: number, y: number, z: number): readonly Part[] {
  const thick = 0.035;
  const side = 0.05;
  const apron = 0.09;
  const stand = y - thick;
  const [far, wide] = [x / 2 - side, z / 2 - side];
  return [
    [board(x, thick, z), 'timber', [0, (y - thick) / 2, 0]],
    ...[-far, far].flatMap(a => [-wide, wide].map((b): Part => [board(side, stand, side), 'dark', [a, -thick / 2, b]])),
    ...[-far, far].map((a): Part => [board(side * 0.5, apron, wide * 2 - side), 'dark', [a, y / 2 - thick - apron / 2, 0]]),
    ...[-wide, wide].map((b): Part => [board(far * 2 - side, apron, side * 0.5), 'dark', [0, y / 2 - thick - apron / 2, b]]),
  ];
}

const pillar = (radius: number, high: number): BufferGeometry => {
  const round = Math.min(ROUND, radius / 4, high / 4);
  return new LatheGeometry([[0, -high / 2], [radius - round, -high / 2], [radius, round - high / 2], [radius, high / 2 - round], [radius - round, high / 2], [0, high / 2]].map(([a, b]) => new Vector2(a, b)), 48);
};

/** With a rim, a hollow and a handle on the far side. What she touches is still the plain cylinder. */
function cup(radius: number, high: number): readonly Part[] {
  const [half, wall] = [high / 2, radius * 0.09];
  const line = ([[0, -half], [0.72, -half], [0.8, 0.03 * high - half], [0.94, 0.22 * high - half], [1, 0.55 * high - half], [1, half - wall / 2]] as const)
    .map(([a, b]) => new Vector2(a * radius, b));
  const inside = line.slice(2).reverse().map(({ x, y }) => new Vector2(x - wall, Math.max(y, wall * 2 - half)));
  const body = new LatheGeometry([...line, new Vector2(radius - wall / 2, half), ...inside, new Vector2(0, wall * 2 - half)], 48);
  const drink = new CylinderGeometry(radius * 0.88, radius * 0.88, 0.001, 40);
  const handle = new TorusGeometry(high * 0.26, high * 0.055, 12, 28, Math.PI * 1.1).rotateZ(-Math.PI * 0.55).rotateY(-Math.PI / 2);
  return [[body, 'clay'], [drink, 'tea', [0, half * 0.55, 0]], [handle, 'clay', [0, 0.02 * high, radius * 0.92]]];
}
