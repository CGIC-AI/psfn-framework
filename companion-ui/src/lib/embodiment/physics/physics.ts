import { BufferAttribute, DynamicDrawUsage, Matrix4, Mesh, SkinnedMesh, Vector3, type Material, type Object3D, type Ray } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { smoothstep } from '../ease.js';
import { carriers, measureLimbs, type Limb } from './limbs.js';
import { parsePhysicsPlan, type GarmentPlan, type HairPlan, type LooseArea } from './plan.js';
import { Skin } from './skin.js';
import type { ClothShape, FigureShape, MeshShape, Touch } from './solver.js';
import { spotsOn } from './spots.js';
import type { FromWorker, Result, ToWorker } from './worker.js';

/** The worker, or whatever a test puts in its place. */
export interface Engine {
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: ToWorker, transfer: Transferable[]): void;
  terminate(): void;
}

/** Vertices of one mesh that the solver moves. */
interface Part {
  readonly position: BufferAttribute;
  readonly normal: BufferAttribute;
  /** As the file has them, for a figure that keeps still. */
  readonly rest: Result;
  /** In rising order. */
  readonly vertices: Uint32Array;
}

const startEngine = (): Engine => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const MODULE = new URL('./solver.wasm', import.meta.url).href;
/** Below this nobody sees cloth move, in metres. */
const QUIET = 0.00005;
/** She does not wait longer than this for a solver that stays silent, in milliseconds. */
const PATIENCE = 8000;
/** A page that was away this long has not missed a movement. */
const LONGEST = 1 / 15;

/**
 * Hands her pose to the solver and dresses her in what comes back. Results are in the resting pose: the graphics
 * card moves them along with the bones of the picture it draws, so cloth that sits tight never trails behind.
 */
export class Physics {
  /** Something still swings. */
  moving = false;
  milliseconds = 0;
  private readonly scratch: { bones: Float32Array<ArrayBuffer>; capsules: Float32Array<ArrayBuffer>; results: readonly Result[] } | null;
  private free: Physics['scratch'] = null;
  /** Time that passed while the solver was busy. */
  private owed = 0;
  private settle = true;
  private still = false;
  private dead = false;

  private constructor(
    private readonly engine: Engine, private readonly mesh: SkinnedMesh, private readonly limbs: readonly Limb[], private readonly parts: readonly Part[],
    /** How many points are simulated. */
    readonly points: number,
  ) {
    this.scratch = {
      bones: new Float32Array(mesh.skeleton.bones.length * 16), capsules: new Float32Array(limbs.length * 8),
      results: parts.map(({ vertices }) => ({ positions: new Float32Array(vertices.length * 3), normals: new Float32Array(vertices.length * 3) })),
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
    const nodes = (numbers: readonly number[]): Promise<Object3D[]> => Promise.all(numbers.map(node => gltf.parser.getDependency('node', node) as Promise<Object3D>));
    const soft = new Set(await nodes(plan.tissue?.nodes ?? []));
    const moved = meshes.flatMap((mesh) => {
      const garment = plan.garments.find(({ material }) => material === named(mesh)) ?? null;
      const hair = plan.hair.find(({ material }) => material === named(mesh)) ?? null;
      const softness = softnessOf(mesh, soft, plan.tissue?.full ?? 1);
      return garment || hair || softness.some(share => share > 0) ? [{ mesh, garment, hair, softness }] : [];
    });
    const first = moved[0]?.mesh;
    if (!first || moved.some(({ mesh }) => mesh.skeleton !== first.skeleton)) return null;
    const bare = meshes.filter(mesh => roles[named(mesh)] === 'skin');
    const limbs = measureLimbs(vrm, bare, plan.limbs);
    const skin = new Skin(bare);
    const outside = meshes.filter(mesh => mesh.skeleton === first.skeleton && ['skin', 'cloth'].includes(roles[named(mesh)] ?? ''));
    const shapes = moved.map(({ mesh, garment, hair, softness }) => shapeOf(vrm, mesh, { garment, hair }, softness, skin));
    const figure: FigureShape = {
      bones: first.skeleton.bones.length, capsules: writeLimbs(limbs), arms: armsIn(limbs), breeze: plan.breeze, tissue: plan.tissue?.settings ?? null,
      surface: spotsOn(outside.map((mesh) => {
        const known = moved.findIndex(one => one.mesh === mesh);
        return shapes[known] ?? shapeOf(vrm, mesh, {}, new Float32Array(mesh.geometry.attributes.position?.count ?? 0), skin);
      }), limbs),
      meshes: shapes,
    };
    const engine = start();
    let patience: ReturnType<typeof setTimeout> | undefined;
    try {
      const built = await new Promise<Extract<FromWorker, { kind: 'built' }>>((resolve, reject) => {
        patience = setTimeout(() => { reject(new Error('The physics did not answer.')); }, PATIENCE);
        engine.onerror = (event) => { reject(new Error(event.message || 'The physics could not be started.')); };
        engine.onmessage = ({ data }) => {
          if (data.kind === 'built') resolve(data);
          else reject(new Error(data.kind === 'failed' ? data.reason : 'The physics answered out of turn.'));
        };
        engine.postMessage({ kind: 'build', module: MODULE, figure }, []);
      });
      const attributes = moved.map(({ mesh: { geometry } }) => (['position', 'normal'] as const).map((name) => {
        const attribute = new BufferAttribute(numbers(geometry.attributes[name]!, 3), 3).setUsage(DynamicDrawUsage);
        geometry.setAttribute(name, attribute);
        return attribute;
      }) as [BufferAttribute, BufferAttribute]);
      const parts = built.parts.map(({ mesh, vertices }): Part => {
        const [position, normal] = attributes[mesh]!;
        return { position, normal, vertices, rest: { positions: pick(position, vertices), normals: pick(normal, vertices) } };
      });
      const physics = new Physics(engine, first, limbs, parts, built.points);
      const retired = new Set(await nodes(plan.springs));
      for (const joint of [...vrm.springBoneManager?.joints ?? []]) if (retired.has(joint.bone)) vrm.springBoneManager?.deleteJoint(joint);
      for (const { mesh, hair } of moved) if (hair) thicken(vrm, mesh, hair.thick);
      engine.onmessage = ({ data }) => { physics.receive(data); };
      engine.onerror = (event) => { physics.stop(event.message); };
      return physics;
    } catch (error) {
      engine.terminate();
      throw error;
    } finally {
      clearTimeout(patience);
    }
  }

  /** True while a result is under way. */
  get busy(): boolean { return !this.dead && this.free === null; }

  /** Called once for every picture, when her pose is final. `hand` is the ray through a finger on her. */
  advance(dt: number, still: boolean, hand: Ray | null = null): void {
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
    this.engine.postMessage({ kind: 'step', dt: this.owed, settle: this.settle, touch: hand && [...hand.origin.toArray(), ...hand.direction.toArray()] satisfies Touch, ...free },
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
    this.parts.forEach((part, index) => { wear(part, results[index]!); });
  }

  /** As her bones alone would move her. */
  private rest(): void {
    this.moving = false;
    for (const part of this.parts) wear(part, part.rest);
  }

  private stop(reason: string): void {
    console.error('The physics has stopped; everything follows the bones from now on.', reason);
    this.dispose();
    this.rest();
  }

  dispose(): void {
    this.dead = true;
    this.engine.terminate();
  }
}

/** Her hair springs are thin lines. This gives them the width of a lock. Arms stay out of it: a lock would lie on one like on a shelf. */
function thicken(vrm: VRM, mesh: SkinnedMesh, thick: number): void {
  const own = new Set<Object3D>(mesh.skeleton.bones);
  for (const joint of vrm.springBoneManager?.joints ?? []) {
    if (own.has(joint.bone) && hangs(mesh, joint.bone)) joint.settings.hitRadius = Math.max(joint.settings.hitRadius, thick);
  }
}

/** Something of the mesh hangs on this bone. */
function hangs({ skeleton, geometry: { attributes: { skinIndex, skinWeight } } }: SkinnedMesh, bone: Object3D): boolean {
  const mine = skeleton.bones.findIndex(one => one === bone);
  for (let at = 0; skinIndex && skinWeight && at < skinIndex.count * 4; at += 1) {
    if (skinIndex.getComponent(Math.floor(at / 4), at % 4) === mine && skinWeight.getComponent(Math.floor(at / 4), at % 4) > 0.1) return true;
  }
  return false;
}

function armsIn(limbs: readonly Limb[]): [number, number] {
  const first = limbs.findIndex(({ arm }) => arm);
  return first < 0 ? [0, 0] : [first, first + limbs.filter(({ arm }) => arm).length];
}

function writeLimbs(limbs: readonly Limb[], into = new Float32Array(limbs.length * 8)): Float32Array<ArrayBuffer> {
  const [start, end] = [new Vector3(), new Vector3()];
  limbs.forEach(({ from, to, radii, beyond }, index) => {
    start.setFromMatrixPosition(from.matrixWorld);
    end.setFromMatrixPosition(to.matrixWorld);
    end.addScaledVector(end, beyond).addScaledVector(start, -beyond);
    into.set([start.x, start.y, start.z, radii[0], end.x, end.y, end.z, radii[1]], index * 8);
  });
  return into;
}

function wear({ position, normal, vertices }: Part, { positions, normals }: Result): void {
  if (vertices.length === 0) return;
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
  const first = vertices[0]! * 3;
  for (const attribute of [position, normal]) {
    attribute.addUpdateRange(first, vertices.at(-1)! * 3 + 3 - first);
    attribute.needsUpdate = true;
  }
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

/** How much of every vertex hangs on soft nodes. */
function softnessOf(mesh: SkinnedMesh, soft: ReadonlySet<Object3D>, full: number): Float32Array<ArrayBuffer> {
  const { skinIndex, skinWeight } = mesh.geometry.attributes;
  const softness = new Float32Array(skinIndex?.count ?? 0);
  if (!skinIndex || !skinWeight || soft.size === 0) return softness;
  const mine = mesh.skeleton.bones.map(bone => soft.has(bone));
  for (let vertex = 0; vertex < softness.length; vertex += 1) {
    let sum = 0;
    for (let lane = 0; lane < 4; lane += 1) if (mine[skinIndex.getComponent(vertex, lane)]) sum += skinWeight.getComponent(vertex, lane);
    softness[vertex] = smoothstep(sum / full);
  }
  return softness;
}

function shapeOf(vrm: VRM, mesh: SkinnedMesh, { garment, hair }: { garment?: GarmentPlan | null; hair?: HairPlan | null }, soft: Float32Array<ArrayBuffer>, skin: Skin): MeshShape {
  const { attributes: { position, normal, skinIndex, skinWeight }, index } = mesh.geometry;
  if (!position || !normal || !skinIndex || !skinWeight) throw new Error('A mesh with physics needs normals and a skin.');
  // Skins are bound where the file has drawn them, so the solver works in the space of the vertices themselves.
  if (!mesh.bindMatrix.equals(new Matrix4())) throw new Error('A mesh with physics must be bound without a transform of its own.');
  return {
    positions: numbers(position, 3), normals: numbers(normal, 3), shares: numbers(skinWeight, 4), soft,
    bones: Uint16Array.from({ length: position.count * 4 }, (_, at) => skinIndex.getComponent(Math.floor(at / 4), at % 4)),
    cloth: garment ? clothOf(vrm, mesh, garment, skin) : null,
    drape: hair && index ? { free: shareOf(vrm, mesh, hair.free), index: Uint32Array.from(index.array), settings: hair.settings } : null,
  };
}

const OF_A_HAND = /Hand|Thumb|Index|Middle|Ring|Little/u;

/** How much each vertex belongs to the areas of a plan. What a hand carries keeps to it, as a glove does: between thumb and palm no loose cloth finds its place. */
function shareOf(vrm: VRM, mesh: SkinnedMesh, areas: readonly LooseArea[], see?: (vertex: number, point: Vector3, share: number) => void): Float32Array<ArrayBuffer> {
  const { geometry: { attributes: { position, skinIndex, skinWeight } }, skeleton: { bones } } = mesh;
  if (!position || !skinIndex || !skinWeight) throw new Error('A mesh with physics needs a skin.');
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
  const hands = new Set(Object.entries(vrm.humanoid.humanBones).flatMap(([name, { node }]) => OF_A_HAND.test(name) ? [node] : []));
  const gloved = carrier.map(bone => bone !== null && hands.has(bone));
  const point = new Vector3();
  const shares = new Float32Array(position.count);
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    point.fromBufferAttribute(position, vertex);
    mesh.applyBoneTransform(vertex, point).applyMatrix4(mesh.matrixWorld);
    for (const { origin, way, from, to, most, only, under } of places) {
      const share = smoothstep((point.clone().sub(origin).dot(way) - from) / (to - from)) * most;
      const mine = !only || [0, 1, 2, 3].reduce((sum, lane) => sum + (under.has(skinIndex.getComponent(vertex, lane)) ? skinWeight.getComponent(vertex, lane) : 0), 0) > 0.5;
      if (mine && share > shares[vertex]!) shares[vertex] = share;
    }
    let held = 0;
    for (let lane = 0; lane < 4; lane += 1) if (gloved[skinIndex.getComponent(vertex, lane)]) held += skinWeight.getComponent(vertex, lane);
    const mine = shares[vertex]! *= 1 - smoothstep(held / 0.5);
    if (mine) see?.(vertex, point, mine);
  }
  return shares;
}

function clothOf(vrm: VRM, mesh: SkinnedMesh, { loose: areas, settings, sink: deepest }: GarmentPlan, skin: Skin): ClothShape {
  const { attributes: { position, normal }, index } = mesh.geometry;
  if (!position || !normal || !index) throw new Error('A garment with physics needs an index.');
  const sink = new Float32Array(position.count);
  const outs = numbers(normal, 3);
  const [out, side] = [new Vector3(), new Vector3()];
  const middle = vrm.humanoid.getRawBoneNode('hips')?.getWorldPosition(new Vector3()) ?? new Vector3();
  const loose = shareOf(vrm, mesh, areas, (vertex, point, share) => {
    const below = skin.below(point);
    sink[vertex] = Math.min(deepest * share, below?.room ?? Infinity);
    if (below) below.out.toArray(outs, vertex * 3);
    // A lining faces her. Without skin to ask, away from the middle of her body is out.
    else if (out.fromArray(outs, vertex * 3).dot(side.set(point.x - middle.x, 0, point.z - middle.z)) < 0) out.negate().toArray(outs, vertex * 3);
  });
  return { outs, loose, sink, index: Uint32Array.from(index.array), settings };
}
