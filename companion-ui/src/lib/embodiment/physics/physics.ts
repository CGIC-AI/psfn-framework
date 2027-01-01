import { BufferAttribute, DynamicDrawUsage, Matrix4, Mesh, SkinnedMesh, Vector3, type Material, type Object3D } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { smoothstep } from '../ease.js';
import { carriers, measureLimbs, type Limb } from './limbs.js';
import { parsePhysicsPlan, type GarmentPlan } from './plan.js';
import { Skin } from './skin.js';
import type { ClothShape, FigureShape } from './solver.js';
import type { FromWorker, Result, ToWorker } from './worker.js';

/** The worker, or whatever a test puts in its place. */
export interface Engine {
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: ToWorker, transfer: Transferable[]): void;
  terminate(): void;
}

interface Garment {
  readonly position: BufferAttribute;
  readonly normal: BufferAttribute;
  /** As the file has them, for a figure that keeps still. */
  readonly rest: Result;
  vertices: Uint32Array;
}

const startEngine = (): Engine => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const MODULE = new URL('./solver.wasm', import.meta.url).href;
/** Below this nobody sees cloth move, in metres. */
const QUIET = 0.00005;
/** A page that was away this long has not missed a movement. */
const LONGEST = 1 / 15;

/**
 * Hands her pose to the solver and dresses her in what comes back. Results are in the resting pose: the graphics
 * card moves them along with the bones of the picture it draws, so cloth that sits tight never trails behind.
 */
export class Physics {
  /** Cloth still swings. */
  moving = false;
  milliseconds = 0;
  points = 0;
  private readonly scratch: { bones: Float32Array<ArrayBuffer>; capsules: Float32Array<ArrayBuffer>; results: readonly Result[] } | null;
  private free: Physics['scratch'] = null;
  /** Time that passed while the solver was busy. */
  private owed = 0;
  private settle = true;
  private still = false;
  private dead = false;

  private constructor(
    private readonly engine: Engine, private readonly mesh: SkinnedMesh, private readonly limbs: readonly Limb[], private readonly garments: readonly Garment[],
  ) {
    this.scratch = {
      bones: new Float32Array(mesh.skeleton.bones.length * 16), capsules: new Float32Array(limbs.length * 8),
      results: garments.map(({ vertices }) => ({ positions: new Float32Array(vertices.length * 3), normals: new Float32Array(vertices.length * 3) })),
    };
    this.free = this.scratch;
  }

  /** Null when the file brings no physics of its own. She has to stand at rest, with every matrix up to date. */
  static async from(gltf: GLTF, vrm: VRM, roles: Readonly<Record<string, string>>, start = startEngine): Promise<Physics | null> {
    const plan = parsePhysicsPlan(gltf.parser.json.extras);
    if (!plan) return null;
    const meshes: SkinnedMesh[] = [];
    vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object); });
    const named = (mesh: Mesh): string => (mesh.material as Material).name;
    const dressed = plan.garments.flatMap((garment) => {
      const mesh = meshes.find(one => named(one) === garment.material);
      return mesh ? [{ garment, mesh }] : [];
    });
    const first = dressed[0]?.mesh;
    if (!first || dressed.some(({ mesh }) => mesh.skeleton !== first.skeleton)) return null;
    const bare = meshes.filter(mesh => roles[named(mesh)] === 'skin');
    const limbs = measureLimbs(vrm, bare, plan.limbs);
    const skin = new Skin(bare);
    const cloths = dressed.map(({ garment, mesh }) => shapeOf(vrm, mesh, garment, skin));
    const figure: FigureShape = { bones: first.skeleton.bones.length, capsules: writeLimbs(limbs), breeze: plan.breeze, cloths };
    const engine = start();
    try {
      const built = await new Promise<Extract<FromWorker, { kind: 'built' }>>((resolve, reject) => {
        engine.onerror = (event) => { reject(new Error(event.message || 'The physics could not be started.')); };
        engine.onmessage = ({ data }) => {
          if (data.kind === 'built') resolve(data);
          else reject(new Error(data.kind === 'failed' ? data.reason : 'The physics answered out of turn.'));
        };
        engine.postMessage({ kind: 'build', module: MODULE, figure }, []);
      });
      const garments = dressed.map(({ mesh }, index): Garment => {
        const { vertices } = built.cloths[index]!;
        const [position, normal] = (['position', 'normal'] as const).map((name) => {
          const attribute = new BufferAttribute(numbers(mesh.geometry.attributes[name]!, 3), 3).setUsage(DynamicDrawUsage);
          mesh.geometry.setAttribute(name, attribute);
          return attribute;
        }) as [BufferAttribute, BufferAttribute];
        return { position, normal, vertices, rest: { positions: pick(position, vertices), normals: pick(normal, vertices) } };
      });
      const physics = new Physics(engine, first, limbs, garments);
      physics.points = built.cloths.reduce((sum, cloth) => sum + cloth.points, 0);
      const retired = new Set(await Promise.all(plan.springs.map(node => gltf.parser.getDependency('node', node) as Promise<Object3D>)));
      for (const joint of [...vrm.springBoneManager?.joints ?? []]) if (retired.has(joint.bone)) vrm.springBoneManager?.deleteJoint(joint);
      engine.onmessage = ({ data }) => { physics.receive(data); };
      engine.onerror = (event) => { physics.stop(event.message); };
      return physics;
    } catch (error) {
      engine.terminate();
      throw error;
    }
  }

  /** Called once for every picture, when her pose is final. */
  advance(dt: number, still: boolean): void {
    if (this.dead) return;
    if (still) {
      if (!this.still) this.rest();
      this.still = true;
      return;
    }
    if (this.still) { this.still = false; this.settle = true; }
    this.owed = Math.min(LONGEST, this.owed + dt);
    const { free, mesh: { skeleton }, limbs } = this;
    if (!free) return;
    this.free = null;
    const matrix = new Matrix4();
    skeleton.bones.forEach((bone, index) => {
      matrix.multiplyMatrices(bone.matrixWorld, skeleton.boneInverses[index]!).toArray(free.bones, index * 16);
    });
    writeLimbs(limbs, free.capsules);
    this.engine.postMessage({ kind: 'step', dt: this.owed, settle: this.settle, ...free },
      [free.bones.buffer, free.capsules.buffer, ...free.results.flatMap(({ positions, normals }) => [positions.buffer, normals.buffer])]);
    this.owed = 0;
    this.settle = false;
  }

  private receive(message: FromWorker): void {
    if (this.dead) return;
    if (message.kind !== 'stepped') { this.stop(message.kind === 'failed' ? message.reason : 'The physics answered out of turn.'); return; }
    const { bones, capsules, results } = message;
    this.free = { bones, capsules, results };
    this.milliseconds = message.milliseconds;
    if (this.still) return;
    this.moving = message.moved > QUIET;
    this.garments.forEach((garment, index) => { wear(garment, results[index]!); });
  }

  /** As her bones alone would dress her. */
  private rest(): void {
    this.moving = false;
    for (const garment of this.garments) wear(garment, garment.rest);
  }

  private stop(reason: string): void {
    console.error('The physics has stopped; clothes follow the bones from now on.', reason);
    this.dispose();
    this.rest();
  }

  dispose(): void {
    this.dead = true;
    this.engine.terminate();
  }
}

function writeLimbs(limbs: readonly Limb[], into = new Float32Array(limbs.length * 8)): Float32Array<ArrayBuffer> {
  limbs.forEach(({ from, to, radii }, index) => {
    into.set([...from.matrixWorld.elements.slice(12, 15), radii[0], ...to.matrixWorld.elements.slice(12, 15), radii[1]], index * 8);
  });
  return into;
}

function wear({ position, normal, vertices }: Garment, { positions, normals }: Result): void {
  const [places, directions] = [position.array, normal.array];
  for (let at = 0, from = 0; at < vertices.length; at += 1, from += 3) {
    const to = vertices[at]! * 3;
    places[to] = positions[from]!;
    places[to + 1] = positions[from + 1]!;
    places[to + 2] = positions[from + 2]!;
    directions[to] = normals[from]!;
    directions[to + 1] = normals[from + 1]!;
    directions[to + 2] = normals[from + 2]!;
  }
  position.needsUpdate = true;
  normal.needsUpdate = true;
}

/** Plain numbers, whatever way the file has packed them. */
function numbers(attribute: Pick<BufferAttribute, 'count' | 'getComponent'>, size: number): Float32Array<ArrayBuffer> {
  const values = new Float32Array(attribute.count * size);
  for (let at = 0; at < values.length; at += 1) values[at] = attribute.getComponent(Math.floor(at / size), at % size);
  return values;
}

function pick(attribute: BufferAttribute, vertices: Uint32Array): Float32Array<ArrayBuffer> {
  return Float32Array.from({ length: vertices.length * 3 }, (_, at) => attribute.array[vertices[Math.floor(at / 3)]! * 3 + at % 3]!);
}

function shapeOf(vrm: VRM, mesh: SkinnedMesh, { loose: areas, settings, sink: deepest }: GarmentPlan, skin: Skin): ClothShape {
  const { geometry: { attributes: { position, normal, skinIndex, skinWeight }, index }, skeleton: { bones } } = mesh;
  if (!position || !normal || !skinIndex || !skinWeight || !index) throw new Error('A garment with physics needs normals, an index and a skin.');
  const carrier = carriers(vrm, bones);
  const places = areas.flatMap((area) => {
    const bone = vrm.humanoid.getRawBoneNode(area.bone as VRMHumanBoneName);
    if (!bone) return [];
    const under = new Set(bones.flatMap((_, at) => {
      let found = false;
      carrier[at]?.traverseAncestors((ancestor) => { found ||= ancestor === bone; });
      return found || carrier[at] === bone ? [at] : [];
    }));
    return [{ ...area, origin: bone.getWorldPosition(new Vector3()), way: new Vector3(...area.along).normalize(), under }];
  });
  const point = new Vector3();
  const shares = numbers(skinWeight, 4);
  const loose = new Float32Array(position.count);
  const sink = new Float32Array(position.count);
  const normals = numbers(normal, 3);
  const outs = normals.slice();
  const [out, side] = [new Vector3(), new Vector3()];
  const middle = vrm.humanoid.getRawBoneNode('hips')?.getWorldPosition(new Vector3()) ?? new Vector3();
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    point.fromBufferAttribute(position, vertex);
    mesh.applyBoneTransform(vertex, point).applyMatrix4(mesh.matrixWorld);
    for (const { origin, way, from, to, most, only, under } of places) {
      const share = smoothstep((point.clone().sub(origin).dot(way) - from) / (to - from)) * most;
      const mine = !only || [0, 1, 2, 3].reduce((sum, lane) => sum + (under.has(skinIndex.getComponent(vertex, lane)) ? shares[vertex * 4 + lane]! : 0), 0) > 0.5;
      if (mine && share > loose[vertex]!) loose[vertex] = share;
    }
    if (!loose[vertex]) continue;
    const below = skin.below(point);
    sink[vertex] = Math.min(deepest * loose[vertex]!, below?.room ?? Infinity);
    if (below) below.out.toArray(outs, vertex * 3);
    // A lining faces her. Without skin to ask, away from the middle of her body is out.
    else if (out.fromArray(outs, vertex * 3).dot(side.set(point.x - middle.x, 0, point.z - middle.z)) < 0) out.negate().toArray(outs, vertex * 3);
  }
  // Skins are bound where the file has drawn them, so the solver works in the space of the vertices themselves.
  if (!mesh.bindMatrix.equals(new Matrix4())) throw new Error('A garment with physics must be bound without a transform of its own.');
  return {
    positions: numbers(position, 3), normals, outs, bones: Uint16Array.from({ length: position.count * 4 }, (_, at) => skinIndex.getComponent(Math.floor(at / 4), at % 4)),
    shares, loose, sink, index: Uint32Array.from(index.array), settings,
  };
}
