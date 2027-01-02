/** The physics module as the page sees it: plain arrays in, changed vertices out. Runs in a worker and in tests alike. */

/** One mesh as the solver reads it. Everything is in the resting pose, in the space the bones start from. */
export interface MeshShape {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly normals: Float32Array<ArrayBuffer>;
  readonly bones: Uint16Array<ArrayBuffer>;
  readonly shares: Float32Array<ArrayBuffer>;
  /** How much of each vertex belongs to soft parts of her body, from 0 to 1. */
  readonly soft: Float32Array<ArrayBuffer>;
  readonly cloth: ClothShape | null;
  readonly drape: DrapeShape | null;
}

/** What makes a mesh hair: it swings on bones of its own and slides off her. */
interface DrapeShape {
  /** How much each vertex gives way to her body; 0 at the roots. */
  readonly free: Float32Array<ArrayBuffer>;
  readonly index: Uint32Array<ArrayBuffer>;
  readonly settings: DrapeSettings;
}

/** Mesh data without what makes it special. */
export type PlainShape = Omit<MeshShape, 'cloth' | 'drape'>;

/** What makes a mesh a loose garment. */
export interface ClothShape {
  /** Away from her body, also on the inner side of a lining. */
  readonly outs: Float32Array<ArrayBuffer>;
  /** 0 holds a vertex to its bones, 1 lets it go as far as `reach`. */
  readonly loose: Float32Array<ArrayBuffer>;
  /** Metres a vertex may sink below the place its bones give it before it meets skin. */
  readonly sink: Float32Array<ArrayBuffer>;
  /** How much of a skirt each vertex is, from 0 to 1. That part lies freely on a seat. */
  readonly hangs: Float32Array<ArrayBuffer>;
  readonly index: Uint32Array<ArrayBuffer>;
  readonly settings: ClothSettings;
}

/** All in the order in which the solver reads them. */
const CLOTH = ['reach', 'stretch', 'fold', 'damping', 'drag', 'friction', 'thickness', 'stitch', 'gravity'] as const;
const TISSUE = ['cell', 'reach', 'pace', 'fade', 'stretch', 'press'] as const;
const DRAPE = ['gap', 'layer'] as const;
export type DrapeSettings = Readonly<Record<typeof DRAPE[number], number>>;
export type ClothSettings = Readonly<Record<typeof CLOTH[number], number>>;
export type TissueSettings = Readonly<Record<typeof TISSUE[number], number>>;

export interface FigureShape {
  readonly bones: number;
  /** Both ends of every limb at rest: place and radius. */
  readonly capsules: Float32Array<ArrayBuffer>;
  /** The first of them that is an arm or a hand, and the first after those. */
  readonly arms: readonly [first: number, end: number];
  /** Metres a second. */
  readonly breeze: readonly [number, number, number];
  readonly tissue: TissueSettings | null;
  /** Spots all over the outside of her, skin or clothes. Hair slides off it and a hand rests on it. */
  readonly surface: PlainShape | null;
  readonly meshes: readonly MeshShape[];
}

/** The ray through a finger that is on her: a place and a direction. */
export type Touch = readonly [x: number, y: number, z: number, toX: number, toY: number, toZ: number];

/** What she sits on, as a box: its middle, its turn and half its size, and how far she has sat down, from 0 to 1. */
export type Seat = readonly [x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number, a: number, b: number, c: number, sat: number];

/** Vertices that change, by their number in the mesh. A garment over soft tissue has two such parts. */
export interface PartView {
  readonly mesh: number;
  readonly vertices: Uint32Array;
}

interface Exports {
  readonly memory: WebAssembly.Memory;
  take(bytes: number): number;
  give(pointer: number, bytes: number): void;
  scene_new(bones: number, capsules: number, rate: number): number;
  scene_rate(scene: number, rate: number): void;
  scene_bones(scene: number): number;
  scene_capsules(scene: number): number;
  scene_arms(scene: number, first: number, end: number): void;
  scene_breeze(scene: number, x: number, y: number, z: number): void;
  scene_reset(scene: number): void;
  tissue_add(scene: number, settings: number, mesh: number, soft: number): void;
  surface_add(scene: number, mesh: number, soft: number): void;
  drape_add(scene: number, settings: number, mesh: number, free: number, corners: number, index: number): number;
  scene_seat(scene: number, on: number, ...seat: Seat): void;
  scene_touch(scene: number, on: number, ...ray: Touch): void;
  cloth_add(scene: number, settings: number, mesh: number, outs: number, loose: number, sink: number, hangs: number, soft: number, corners: number, index: number): number;
  flesh_add(scene: number, mesh: number, soft: number, cloth: number): number;
  scene_points(scene: number): number;
  part_size(scene: number, part: number): number;
  part_vertices(scene: number, part: number): number;
  part_positions(scene: number, part: number): number;
  part_normals(scene: number, part: number): number;
  step(scene: number, dt: number): number;
}

/** Small steps a second. Cloth gets stiffer and hits harder with more of them, for a price that grows along. */
const RATE = 240;
/** Enough time for cloth to fall into its folds before anybody sees it. */
const SETTLE = { steps: 75, dt: 1 / 60 } as const;
const REFUSED = 0xffff_ffff;

type Numbers = Float32Array | Uint16Array | Uint32Array;
type Put = (values: Numbers) => number;

export class Solver {
  readonly parts: readonly PartView[];
  /** How many points are simulated in all. */
  readonly points: number;
  private readonly scene: number;

  private constructor(private readonly wasm: Exports, private readonly figure: FigureShape) {
    this.scene = wasm.scene_new(figure.bones, figure.capsules.length / 8, RATE);
    this.write(wasm.scene_capsules(this.scene), figure.capsules);
    wasm.scene_arms(this.scene, ...figure.arms);
    wasm.scene_breeze(this.scene, ...figure.breeze);
    const { meshes, tissue, surface } = figure;
    if (tissue) this.lend((put) => { wasm.tissue_add(this.scene, put(Float32Array.from(TISSUE, name => tissue[name])), ...given(joined(meshes), put)); });
    if (surface) this.lend((put) => { wasm.surface_add(this.scene, ...given(surface, put)); });
    this.parts = meshes.flatMap((mesh, index) => this.add(mesh, index));
    this.points = wasm.scene_points(this.scene);
  }

  /** Small steps a second from now on. */
  set rate(rate: number) { this.wasm.scene_rate(this.scene, rate); }

  static async start(module: BufferSource, figure: FigureShape): Promise<Solver> {
    const { instance } = await WebAssembly.instantiate(module);
    return new Solver(instance.exports as unknown as Exports, figure);
  }

  /** The memory may have grown and moved since the last time, so no view of it is kept. */
  private write(pointer: number, values: Float32Array): void {
    new Float32Array(this.wasm.memory.buffer, pointer, values.length).set(values);
  }

  /** Lays values where the solver can read them for as long as `use` runs. */
  private lend<Value>(use: (put: Put) => Value): Value {
    const { wasm } = this;
    const taken: [pointer: number, bytes: number][] = [];
    const value = use((values) => {
      const pointer = wasm.take(values.byteLength);
      taken.push([pointer, values.byteLength]);
      new Uint8Array(wasm.memory.buffer).set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), pointer);
      return pointer;
    });
    for (const [pointer, bytes] of taken) wasm.give(pointer, bytes);
    return value;
  }

  private add(mesh: MeshShape, number: number): PartView[] {
    const { wasm, scene } = this;
    const parts: number[] = [];
    const { cloth, drape } = mesh;
    if (drape) {
      if (drape.free.length !== mesh.soft.length) throw new Error(UNFIT);
      const id = this.lend(put => wasm.drape_add(scene, put(Float32Array.from(DRAPE, name => drape.settings[name])), given(mesh, put)[0], put(drape.free),
        drape.index.length, put(drape.index)));
      if (id >>> 0 === REFUSED) throw new Error(ASTRAY);
      parts.push(id);
    }
    if (cloth) {
      const vertices = mesh.soft.length;
      if (cloth.outs.length !== vertices * 3 || cloth.loose.length !== vertices || cloth.sink.length !== vertices || cloth.hangs.length !== vertices) throw new Error(UNFIT);
      const id = this.lend((put) => {
        const [shape, soft] = given(mesh, put);
        return wasm.cloth_add(scene, put(Float32Array.from(CLOTH, name => cloth.settings[name])), shape, put(cloth.outs), put(cloth.loose), put(cloth.sink), put(cloth.hangs), soft,
          cloth.index.length, put(cloth.index));
      });
      if (id >>> 0 === REFUSED) throw new Error(ASTRAY);
      parts.push(id);
    }
    if (this.figure.tissue && !drape && mesh.soft.some(share => share > 0)) parts.push(this.lend(put => wasm.flesh_add(scene, ...given(mesh, put), parts[0] ?? REFUSED)));
    return parts.map(part => ({ mesh: number, vertices: new Uint32Array(wasm.memory.buffer, wasm.part_vertices(scene, part), wasm.part_size(scene, part)).slice() }));
  }

  /**
   * Moves everything on by `dt` seconds and returns how far the liveliest point went over the body, in metres.
   * `settle` first lets everything come to rest in this pose.
   */
  step(bones: Float32Array, capsules: Float32Array, dt: number, settle = false, touch: Touch | null = null, seat: Seat | null = null): number {
    const { wasm, scene, figure } = this;
    if (bones.length !== figure.bones * 16 || capsules.length !== figure.capsules.length) throw new Error('This pose belongs to another figure.');
    this.write(wasm.scene_bones(scene), bones);
    this.write(wasm.scene_capsules(scene), capsules);
    wasm.scene_touch(scene, touch ? 1 : 0, ...touch ?? [0, 0, 0, 0, 0, 0]);
    wasm.scene_seat(scene, seat ? 1 : 0, ...seat ?? [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
    if (!settle) return wasm.step(scene, dt);
    wasm.scene_reset(scene);
    let moved = 0;
    for (let count = 0; count < SETTLE.steps; count += 1) moved = wasm.step(scene, SETTLE.dt);
    return moved;
  }

  /** Copies places and normals of one part, in the resting pose, in the order of its `vertices`. */
  read(part: number, positions: Float32Array, normals: Float32Array): void {
    const { wasm, scene } = this;
    positions.set(new Float32Array(wasm.memory.buffer, wasm.part_positions(scene, part), positions.length));
    normals.set(new Float32Array(wasm.memory.buffer, wasm.part_normals(scene, part), normals.length));
  }
}

const ASTRAY = 'A mesh points at vertices it does not have.';
const UNFIT = 'The parts of a mesh do not fit together.';

/** Where the solver finds a mesh, and how soft it is. */
function given({ positions, normals, bones, shares, soft }: PlainShape, put: Put): [mesh: number, soft: number] {
  const vertices = soft.length;
  if (positions.length !== vertices * 3 || normals.length !== vertices * 3 || bones.length !== vertices * 4 || shares.length !== vertices * 4) throw new Error(UNFIT);
  return [put(Uint32Array.of(vertices, put(positions), put(normals), put(bones), put(shares))), put(soft)];
}

/** Soft tissue is one piece, whatever it is drawn with. */
function joined(meshes: readonly MeshShape[]): PlainShape {
  const soft = meshes.filter(mesh => mesh.soft.some(share => share > 0));
  const floats = (name: 'positions' | 'normals' | 'shares' | 'soft'): Float32Array<ArrayBuffer> => {
    const all = new Float32Array(soft.reduce((sum, mesh) => sum + mesh[name].length, 0));
    soft.reduce((at, mesh) => { all.set(mesh[name], at); return at + mesh[name].length; }, 0);
    return all;
  };
  const bones = new Uint16Array(soft.reduce((sum, mesh) => sum + mesh.bones.length, 0));
  soft.reduce((at, mesh) => { bones.set(mesh.bones, at); return at + mesh.bones.length; }, 0);
  return { positions: floats('positions'), normals: floats('normals'), shares: floats('shares'), soft: floats('soft'), bones };
}
