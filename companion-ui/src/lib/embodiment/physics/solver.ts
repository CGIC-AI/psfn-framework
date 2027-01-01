/** The physics module as the page sees it: plain arrays in, changed vertices out. Runs in a worker and in tests alike. */

/** One garment as the solver builds it. Everything is in the resting pose, in the space the bones start from. */
export interface ClothShape {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly normals: Float32Array<ArrayBuffer>;
  /** Away from her body, also on the inner side of a lining. */
  readonly outs: Float32Array<ArrayBuffer>;
  readonly bones: Uint16Array<ArrayBuffer>;
  readonly shares: Float32Array<ArrayBuffer>;
  /** 0 holds a vertex to its bones, 1 lets it go as far as `reach`. */
  readonly loose: Float32Array<ArrayBuffer>;
  /** Metres a vertex may sink below the place its bones give it before it meets skin. */
  readonly sink: Float32Array<ArrayBuffer>;
  readonly index: Uint32Array<ArrayBuffer>;
  readonly settings: ClothSettings;
}

/** In the order in which the solver reads them. */
const SETTINGS = ['reach', 'stretch', 'fold', 'damping', 'drag', 'friction', 'thickness', 'stitch', 'gravity'] as const;
export type ClothSettings = Readonly<Record<typeof SETTINGS[number], number>>;

export interface FigureShape {
  readonly bones: number;
  /** Both ends of every limb at rest: place and radius. */
  readonly capsules: Float32Array<ArrayBuffer>;
  /** Metres a second. */
  readonly breeze: readonly [number, number, number];
  readonly cloths: readonly ClothShape[];
}

/** The vertices of one garment that change, by their number in the mesh. */
export interface ClothView {
  readonly points: number;
  readonly vertices: Uint32Array;
}

interface Exports {
  readonly memory: WebAssembly.Memory;
  take(bytes: number): number;
  give(pointer: number, bytes: number): void;
  scene_new(bones: number, capsules: number, rate: number): number;
  scene_bones(scene: number): number;
  scene_capsules(scene: number): number;
  scene_breeze(scene: number, x: number, y: number, z: number): void;
  scene_reset(scene: number): void;
  cloth_add(scene: number, settings: number, vertices: number, points: number, normals: number, outs: number, bones: number, shares: number,
    loose: number, sink: number, corners: number, index: number): number;
  cloth_size(scene: number, cloth: number): number;
  cloth_points(scene: number, cloth: number): number;
  cloth_vertices(scene: number, cloth: number): number;
  cloth_positions(scene: number, cloth: number): number;
  cloth_normals(scene: number, cloth: number): number;
  step(scene: number, dt: number): number;
}

/** Small steps a second. Cloth gets stiffer and hits harder with more of them, for a price that grows along. */
const RATE = 240;
/** Enough time for cloth to fall into its folds before anybody sees it. */
const SETTLE = { steps: 75, dt: 1 / 60 } as const;
const REFUSED = 0xffff_ffff;

export class Solver {
  readonly cloths: readonly ClothView[];
  private readonly scene: number;

  private constructor(private readonly wasm: Exports, private readonly figure: FigureShape) {
    this.scene = wasm.scene_new(figure.bones, figure.capsules.length / 8, RATE);
    this.write(wasm.scene_capsules(this.scene), figure.capsules);
    wasm.scene_breeze(this.scene, ...figure.breeze);
    this.cloths = figure.cloths.map(cloth => this.add(cloth));
  }

  static async start(module: BufferSource, figure: FigureShape): Promise<Solver> {
    const { instance } = await WebAssembly.instantiate(module);
    return new Solver(instance.exports as unknown as Exports, figure);
  }

  /** The memory may have grown and moved since the last time, so no view of it is kept. */
  private write(pointer: number, values: Float32Array): void {
    new Float32Array(this.wasm.memory.buffer, pointer, values.length).set(values);
  }

  private add(cloth: ClothShape): ClothView {
    const { wasm, scene } = this;
    const vertices = cloth.loose.length;
    if (cloth.positions.length !== vertices * 3 || cloth.normals.length !== vertices * 3 || cloth.sink.length !== vertices || cloth.outs.length !== vertices * 3
      || cloth.bones.length !== vertices * 4 || cloth.shares.length !== vertices * 4) throw new Error('The parts of a garment do not fit together.');
    const given: [pointer: number, bytes: number][] = [];
    const put = (values: Float32Array | Uint16Array | Uint32Array): number => {
      const pointer = wasm.take(values.byteLength);
      given.push([pointer, values.byteLength]);
      new Uint8Array(wasm.memory.buffer).set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), pointer);
      return pointer;
    };
    const id = wasm.cloth_add(scene, put(Float32Array.from(SETTINGS, name => cloth.settings[name])), vertices, put(cloth.positions), put(cloth.normals), put(cloth.outs),
      put(cloth.bones), put(cloth.shares), put(cloth.loose), put(cloth.sink), cloth.index.length, put(cloth.index));
    for (const [pointer, bytes] of given) wasm.give(pointer, bytes);
    if (id >>> 0 === REFUSED) throw new Error('A garment points at vertices it does not have.');
    const size = wasm.cloth_size(scene, id);
    return { points: wasm.cloth_points(scene, id), vertices: new Uint32Array(wasm.memory.buffer, wasm.cloth_vertices(scene, id), size).slice() };
  }

  /**
   * Moves everything on by `dt` seconds and returns how far the liveliest point went over the body, in metres.
   * `settle` first lets everything come to rest in this pose.
   */
  step(bones: Float32Array, capsules: Float32Array, dt: number, settle = false): number {
    const { wasm, scene, figure } = this;
    if (bones.length !== figure.bones * 16 || capsules.length !== figure.capsules.length) throw new Error('This pose belongs to another figure.');
    this.write(wasm.scene_bones(scene), bones);
    this.write(wasm.scene_capsules(scene), capsules);
    if (!settle) return wasm.step(scene, dt);
    wasm.scene_reset(scene);
    let moved = 0;
    for (let count = 0; count < SETTLE.steps; count += 1) moved = wasm.step(scene, SETTLE.dt);
    return moved;
  }

  /** Copies places and normals of one garment, in the resting pose, in the order of its `vertices`. */
  read(cloth: number, positions: Float32Array, normals: Float32Array): void {
    const { wasm, scene } = this;
    positions.set(new Float32Array(wasm.memory.buffer, wasm.cloth_positions(scene, cloth), positions.length));
    normals.set(new Float32Array(wasm.memory.buffer, wasm.cloth_normals(scene, cloth), normals.length));
  }
}
