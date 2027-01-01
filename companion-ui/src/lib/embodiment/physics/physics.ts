import { BufferAttribute, DynamicDrawUsage, Matrix4, SkinnedMesh, Vector3, type Object3D, type Ray } from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM, VRMHumanBoneName, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import { approach, smoothstep } from '../ease.js';
import { guessPlan } from './guess.js';
import { materialOf } from '../roles.js';
import { carriers, measureLimbs, type Limb } from './limbs.js';
import { parsePhysicsPlan, type GarmentPlan, type HairPlan, type LooseArea, type NodeRef } from './plan.js';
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
  /** From where each of them stands at rest to where the file has it; null when that is the same. */
  readonly back: Ways | null;
  /** How much of each vertex hangs on the bones of a skirt, 0 to 1; null without one. */
  readonly skirt: Float32Array | null;
}

const startEngine = (): Engine => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const MODULE = new URL('./solver.wasm', import.meta.url).href;
/** Below this nobody sees cloth move, in metres. */
const QUIET = 0.00005;
/** She does not wait longer than this for a solver that stays silent, in milliseconds. */
const PATIENCE = 8000;
/** What the solver does at most in a second, in small steps, and what it falls back to on a weaker device. */
const RATES = [240, 160, 110] as const;
/** Longer than this for one picture, in milliseconds, and it takes larger steps; much longer, and it gives up. */
const SLOW = 11;
const HOPELESS = 26;
/** How long it is watched before that, in seconds. */
const WATCHED = 2;
/** A page that was away this long has not missed a movement. */
const LONGEST = 1 / 15;
/** Two pictures longer than this take more time than the solver makes up for at once, and a worker has time to spare between them anyway. */
const SPARED = 1 / 28;
/**
 * How long one answer may take while the page draws, in seconds, before her newest pose is asked for instead. Coming to
 * rest takes many steps at once. After so many misses in a row nobody waits any more.
 */
const OVERDUE = { step: 0.5, settle: 5 } as const;
const MISSES = 4;
/** Round volumes besides her own limbs that cloth stays out of, such as a seat. Where there is none it lies far below the floor. */
const OTHERS = 9;

/**
 * Hands her pose to the solver and dresses her in what comes back. Results are in the resting pose: the graphics
 * card moves them along with the bones of the picture it draws, so cloth that sits tight never trails behind.
 */
export class Physics {
  /** Something still swings. */
  moving = false;
  milliseconds = 0;
  /** Up to nine volumes in the room, as two ends with a radius each: x y z r, x y z r. */
  others: readonly (readonly number[])[] = [];
  /** How far the bones of a skirt have been laid over her lap, 0 to 1. It follows them instead of the simulation then. */
  laid = 0;
  /** What travels to the solver and back. Null while it is there. */
  private free: Pick<Extract<ToWorker, { kind: 'step' }>, 'bones' | 'capsules' | 'results'> | null;
  /** Counts how often she was put somewhere else. What was computed before that is not worn. */
  private generation = 0;
  /** The question that an answer is awaited for, for how long in seconds, and how many were given up since the last answer. */
  private asked = { tick: 0, settle: false };
  private waited = 0;
  private misses = 0;
  /** Time that passed while the solver was busy. */
  private owed = 0;
  private settle = true;
  private still = false;
  private dead = false;
  /** How long one answer took lately, and for how long that has been watched with these steps. */
  private typical = 0;
  private watched = 0;
  private pace = 0;
  /**
   * While the picture needs the time more, the solver is asked only for every second one. The one in between
   * shows cloth halfway, so it goes on from where it hangs and never stops and starts.
   */
  spare = false;
  /** For how many pictures an answer lasts, and how many of them are left. */
  private span = 1;
  private lasts = 0;

  private constructor(
    private readonly engine: Engine, private readonly joints: Joints, private readonly limbs: readonly Limb[], private readonly parts: readonly Part[],
    /** How many points are simulated. */
    readonly points: number,
    /** Brings back the springs the solver has replaced. */
    private readonly release: () => void,
  ) {
    this.free = this.blank();
  }

  private blank(): NonNullable<Physics['free']> {
    return {
      bones: new Float32Array(this.joints.bones.length * 16), capsules: withOthers(this.limbs, []),
      results: this.parts.map(({ vertices }) => ({ positions: new Float32Array(vertices.length * 3), normals: new Float32Array(vertices.length * 3) })),
    };
  }

  /**
   * Null when nothing about her can swing. She has to stand at rest, with every matrix up to date. `size` is 1 for a figure
   * of common size.
   */
  static async from(gltf: GLTF, vrm: VRM, roles: Readonly<Record<string, string>>, size = 1, start = startEngine): Promise<Physics | null> {
    const plan = parsePhysicsPlan(gltf.parser.json.extras) ?? guessPlan(vrm, roles, size);
    if (!plan) return null;
    const meshes: SkinnedMesh[] = [];
    vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push(object); });
    const nodes = (wanted: readonly NodeRef[]): Promise<Object3D[]> =>
      Promise.all(wanted.map(node => (typeof node === 'number' ? gltf.parser.getDependency('node', node) as Promise<Object3D> : node)));
    const soft = new Set(await nodes(plan.tissue?.nodes ?? []));
    const moved = meshes.flatMap((mesh) => {
      const garment = plan.garments.find(({ material }) => material === materialOf(mesh)) ?? null;
      const hair = plan.hair.find(({ material }) => material === materialOf(mesh)) ?? null;
      const softness = softnessOf(mesh, soft, plan.tissue?.full ?? 1);
      return garment || hair || softness.some(share => share > 0) ? [{ mesh, garment, hair, softness }] : [];
    });
    if (moved.length === 0) return null;
    const outside = meshes.filter(mesh => ['skin', 'cloth'].includes(roles[materialOf(mesh)] ?? ''));
    const joints = new Joints([...new Set([...moved.map(({ mesh }) => mesh), ...outside])]);
    const bare = meshes.filter(mesh => roles[materialOf(mesh)] === 'skin');
    const limbs = measureLimbs(vrm, bare, plan.limbs);
    const skin = new Skin(bare);
    const resolved = async (areas: readonly LooseArea[]): Promise<readonly Area[]> =>
      Promise.all(areas.map(async area => ('nodes' in area ? { ...area, nodes: new Set(await nodes(area.nodes)) } : area)));
    const shapes = await Promise.all(moved.map(async ({ mesh, garment, hair, softness }) => shapeOf(vrm, mesh, {
      garment: garment && { ...garment, loose: await resolved(garment.loose) }, hair: hair && { ...hair, free: await resolved(hair.free) },
    }, softness, skin, joints)));
    const figure: FigureShape = {
      bones: joints.bones.length, capsules: withOthers(limbs, []), arms: armsIn(limbs), breeze: plan.breeze, tissue: plan.tissue?.settings ?? null,
      surface: spotsOn(outside.map((mesh) => {
        const known = moved.findIndex(one => one.mesh === mesh);
        return shapes[known] ?? shapeOf(vrm, mesh, {}, new Float32Array(mesh.geometry.attributes.position?.count ?? 0), skin, joints);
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
      const replaced = new Set(await nodes(plan.springs));
      const attributes = moved.map(({ mesh: { geometry } }) => (['position', 'normal'] as const).map((name) => {
        const attribute = new BufferAttribute(numbers(geometry.attributes[name]!, 3), 3).setUsage(DynamicDrawUsage);
        geometry.setAttribute(name, attribute);
        return attribute;
      }) as [BufferAttribute, BufferAttribute]);
      const parts = built.parts.map(({ mesh, vertices }): Part => {
        const [position, normal] = attributes[mesh]!;
        const { mesh: one, garment } = moved[mesh]!;
        const ways = standing(one);
        return { position, normal, vertices, back: ways && backwards(ways, vertices), skirt: garment && skirtOf(vrm, one, vertices, replaced), rest: { positions: pick(position, vertices), normals: pick(normal, vertices) } };
      });
      const springs = vrm.springBoneManager;
      const retired: VRMSpringBoneJoint[] = [...springs?.joints ?? []].filter(({ bone }) => replaced.has(bone));
      for (const joint of retired) springs?.deleteJoint(joint);
      const physics = new Physics(engine, joints, limbs, parts, built.points, () => { for (const joint of retired) { joint.reset(); springs?.addJoint(joint); } });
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

  /** Lets everything come to rest in the next pose instead of swinging there. Until that is done it hangs as it did. */
  anew(): void {
    this.settle = true;
    this.generation += 1;
    this.lasts = 0;
  }

  /** Called once for every picture, when her pose is final. `hand` is the ray through a finger on her. */
  advance(dt: number, still: boolean, hand: Ray | null = null): void {
    if (this.dead) return;
    if (still) {
      if (!this.still) this.rest();
      this.still = true;
      return;
    }
    if (this.still) { this.still = false; this.anew(); }
    this.owed = Math.min(LONGEST, this.owed + dt);
    this.span = this.spare && dt <= SPARED ? 2 : 1;
    if (this.lasts > 0 && this.free) {
      this.lasts -= 1;
      this.dress(this.free.results, 1 / (this.lasts + 1));
      if (this.lasts > 0) return;
    }
    const { joints, limbs } = this;
    const free = this.free ?? this.giveUpOn(dt);
    if (!free) return;
    this.free = null;
    this.waited = 0;
    this.asked = { tick: this.asked.tick + 1, settle: this.settle };
    const matrix = new Matrix4();
    joints.bones.forEach((bone, index) => {
      matrix.multiplyMatrices(bone.matrixWorld, joints.home[index]!).toArray(free.bones, index * 16);
    });
    withOthers(limbs, this.others, free.capsules);
    this.engine.postMessage({ kind: 'step', generation: this.generation, tick: this.asked.tick, dt: this.owed, settle: this.settle, rate: RATES[this.pace]!, touch: hand && [...hand.origin.toArray(), ...hand.direction.toArray()] satisfies Touch, ...free },
      [free.bones.buffer, free.capsules.buffer, ...free.results.flatMap(({ positions, normals }) => [positions.buffer, normals.buffer])]);
    this.watched += this.settle ? 0 : this.owed;
    this.owed = 0;
    this.settle = false;
  }

  /** Room for another question once the last one has waited too long. Time in which nothing is drawn does not count. */
  private giveUpOn(dt: number): Physics['free'] {
    this.waited += Math.min(LONGEST, dt);
    if (this.waited < OVERDUE[this.asked.settle ? 'settle' : 'step']) return null;
    this.misses += 1;
    if (this.misses === MISSES) {
      this.stop('It has not answered for too long.');
      return null;
    }
    this.settle ||= this.asked.settle;
    return this.blank();
  }

  private receive(message: FromWorker): void {
    if (this.dead) return;
    if (message.kind !== 'stepped') { this.stop(message.kind === 'failed' ? message.reason : 'The physics answered out of turn.'); return; }
    const { bones, capsules, results } = message;
    // Something newer has been asked for meanwhile.
    if (message.tick !== this.asked.tick || this.free) return;
    this.misses = 0;
    this.free = { bones, capsules, results };
    this.milliseconds = message.milliseconds;
    if (!this.keepsUp()) return;
    if (this.still || message.generation !== this.generation) return;
    this.moving = message.moved > QUIET;
    this.parts.forEach((part, index) => { unfold(part, results[index]!, this.laid); });
    if (this.span > 1) this.lasts = this.span;
    else this.dress(results);
  }

  private dress(results: readonly Result[], share = 1): void {
    this.parts.forEach((part, index) => { wear(part, results[index]!, share); });
  }

  /** Takes larger steps where the device is too slow, and hands cloth and flesh back to the springs where that is not enough. */
  private keepsUp(): boolean {
    const each = this.milliseconds / this.span;
    this.typical = this.watched === 0 ? each : approach(this.typical, each, 1, 30);
    if (this.watched < WATCHED || this.typical < SLOW) return true;
    if (this.pace < RATES.length - 1) {
      this.pace += 1;
      this.watched = 0;
      return true;
    }
    if (this.typical < HOPELESS) return true;
    console.warn('This device is too slow for simulated cloth; it follows the springs from now on.');
    this.dispose();
    this.rest();
    return false;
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

  /** Lets go of her: her springs swing again, and her cloth lies as at rest. */
  leave(): void { this.dispose(); this.rest(); }

  dispose(): void {
    if (!this.dead) this.release();
    this.dead = true;
    this.engine.terminate();
  }
}

/** What hangs on bones below her hips that used to swing. */
function skirtOf(vrm: VRM, mesh: SkinnedMesh, vertices: Uint32Array, replaced: ReadonlySet<Object3D>): Float32Array | null {
  const hips = vrm.humanoid.getRawBoneNode('hips');
  const shares = softnessOf(mesh, new Set(carriers(vrm, mesh.skeleton.bones).flatMap((carrier, at) => {
    const bone = mesh.skeleton.bones[at]!;
    return carrier === hips && replaced.has(bone) ? [bone] : [];
  })), 0.3);
  return shares.some(share => share > 0) ? Float32Array.from(vertices, vertex => shares[vertex]!) : null;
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

function withOthers(limbs: readonly Limb[], others: Physics['others'], into = new Float32Array((limbs.length + OTHERS) * 8)): Float32Array<ArrayBuffer> {
  writeLimbs(limbs, into);
  for (let at = 0; at < OTHERS; at += 1) into.set(others[at] ?? [0, -50, 0, 0.01, 0, -50.1, 0, 0.01], (limbs.length + at) * 8);
  return into;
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

/** From where the solver has the vertices to where the file counts them, and as far back to their bones as a skirt is `laid`. */
function unfold({ back, skirt, rest }: Part, { positions, normals }: Result, laid: number): void {
  carry(positions, back);
  carry(normals, back, true);
  if (!skirt || laid === 0) return;
  for (let at = 0; at < positions.length; at += 1) {
    const share = laid * skirt[Math.floor(at / 3)]!;
    positions[at]! += (rest.positions[at]! - positions[at]!) * share;
    normals[at]! += (rest.normals[at]! - normals[at]!) * share;
  }
}

/** `share` is how far it goes from what is worn already. */
function wear({ position, normal, vertices }: Part, { positions, normals }: Result, share = 1): void {
  if (vertices.length === 0) return;
  const [places, directions] = [position.array, normal.array];
  for (let at = 0, from = 0; at < vertices.length; at += 1, from += 3) {
    const to = vertices[at]! * 3;
    for (let axis = 0; axis < 3; axis += 1) {
      places[to + axis] = places[to + axis]! * (1 - share) + positions[from + axis]! * share;
      directions[to + axis] = directions[to + axis]! * (1 - share) + normals[from + axis]! * share;
    }
  }
  const first = vertices[0]! * 3;
  for (const attribute of [position, normal]) {
    attribute.addUpdateRange(first, vertices.at(-1)! * 3 + 3 - first);
    attribute.needsUpdate = true;
  }
}

/** The bones of all meshes as one list, since most exporters give every mesh a skeleton of its own, and where they rest. */
class Joints {
  readonly bones: readonly Object3D[];
  /** From where each bone rests back to its own middle. */
  readonly home: readonly Matrix4[];
  private readonly numbers: ReadonlyMap<Object3D, number>;

  constructor(meshes: readonly SkinnedMesh[]) {
    this.bones = [...new Set(meshes.flatMap(({ skeleton }) => skeleton.bones))];
    this.home = this.bones.map(({ matrixWorld }) => matrixWorld.clone().invert());
    this.numbers = new Map(this.bones.map((bone, at) => [bone, at]));
  }

  numberOf(bone: Object3D | undefined): number { return (bone && this.numbers.get(bone)) ?? 0; }
}

/** Twelve numbers for each vertex: what takes it from the file to where it stands at rest, column after column. */
type Ways = Float32Array<ArrayBuffer>;
/** A hundredth of a millimetre is rounding. */
const ROUNDING = 1e-5;

/** Null when the file has drawn every vertex where it stands. Many skins are bound with other arms than they rest with. */
function standing(mesh: SkinnedMesh): Ways | null {
  const { skeleton: { bones, boneInverses }, geometry: { attributes: { skinIndex, skinWeight } } } = mesh;
  if (!skinIndex || !skinWeight) throw new Error('A mesh with physics needs a skin.');
  const ways = bones.map((bone, at) => new Matrix4().multiplyMatrices(bone.matrixWorld, boneInverses[at]!).multiply(mesh.bindMatrix).elements);
  if (ways.every(way => way.every((value, at) => Math.abs(value - (at % 5 === 0 ? 1 : 0)) < ROUNDING))) return null;
  const all = new Float32Array(skinIndex.count * 12);
  for (let vertex = 0; vertex < skinIndex.count; vertex += 1) {
    for (let lane = 0; lane < 4; lane += 1) {
      const [share, way] = [skinWeight.getComponent(vertex, lane), ways[skinIndex.getComponent(vertex, lane)]];
      if (!share || !way) continue;
      for (let column = 0; column < 4; column += 1) for (let row = 0; row < 3; row += 1) all[vertex * 12 + column * 3 + row]! += share * way[column * 4 + row]!;
    }
  }
  return all;
}

/** The ways back for some of the vertices. */
function backwards(ways: Ways, vertices: Uint32Array): Ways {
  const [one, back] = [new Matrix4(), new Float32Array(vertices.length * 12)];
  vertices.forEach((vertex, at) => {
    const w = ways.subarray(vertex * 12, vertex * 12 + 12);
    one.set(w[0]!, w[3]!, w[6]!, w[9]!, w[1]!, w[4]!, w[7]!, w[10]!, w[2]!, w[5]!, w[8]!, w[11]!, 0, 0, 0, 1).invert();
    for (let column = 0; column < 4; column += 1) for (let row = 0; row < 3; row += 1) back[at * 12 + column * 3 + row] = one.elements[column * 4 + row]!;
  });
  return back;
}

/** Moves each place its own way, or only turns directions. */
function carry(values: Float32Array<ArrayBuffer>, ways: Ways | null, turns = false): Float32Array<ArrayBuffer> {
  if (!ways) return values;
  for (let at = 0, way = 0; at < values.length; at += 3, way += 12) {
    const [x, y, z] = [values[at]!, values[at + 1]!, values[at + 2]!];
    let long = 0;
    for (let row = 0; row < 3; row += 1) {
      const value = values[at + row] = ways[way + row]! * x + ways[way + 3 + row]! * y + ways[way + 6 + row]! * z + (turns ? 0 : ways[way + 9 + row]!);
      long += value * value;
    }
    if (turns && long > 0) { long = Math.sqrt(long); values[at]! /= long; values[at + 1]! /= long; values[at + 2]! /= long; }
  }
  return values;
}

/** A loose area whose nodes have been found. */
type Area = Exclude<LooseArea, { nodes: unknown }> | { readonly nodes: ReadonlySet<Object3D>; readonly most: number };
type Loose<Plan> = Omit<Plan, 'loose' | 'free'> & { readonly [Name in Extract<keyof Plan, 'loose' | 'free'>]: readonly Area[] };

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

function shapeOf(vrm: VRM, mesh: SkinnedMesh, { garment, hair }: { garment?: Loose<GarmentPlan> | null; hair?: Loose<HairPlan> | null }, soft: Float32Array<ArrayBuffer>, skin: Skin, joints: Joints): MeshShape {
  const { attributes: { position, normal, skinIndex, skinWeight }, index } = mesh.geometry;
  if (!position || !normal || !skinIndex || !skinWeight) throw new Error('A mesh with physics needs normals and a skin.');
  const ways = standing(mesh);
  const numbered = mesh.skeleton.bones.map(bone => joints.numberOf(bone));
  return {
    positions: carry(numbers(position, 3), ways), normals: carry(numbers(normal, 3), ways, true), shares: numbers(skinWeight, 4), soft,
    bones: Uint16Array.from({ length: position.count * 4 }, (_, at) => numbered[skinIndex.getComponent(Math.floor(at / 4), at % 4)] ?? 0),
    cloth: garment ? clothOf(vrm, mesh, garment, skin, ways) : null,
    drape: hair && index ? { free: shareOf(vrm, mesh, hair.free), index: Uint32Array.from(index.array), settings: hair.settings } : null,
  };
}

const OF_A_HAND = /Hand|Thumb|Index|Middle|Ring|Little/u;

/** How much each vertex belongs to the areas of a plan. What a hand carries keeps to it, as a glove does: between thumb and palm no loose cloth finds its place. */
function shareOf(vrm: VRM, mesh: SkinnedMesh, areas: readonly Area[], see?: (vertex: number, point: Vector3, share: number) => void): Float32Array<ArrayBuffer> {
  const { geometry: { attributes: { position, skinIndex, skinWeight } }, skeleton: { bones } } = mesh;
  if (!position || !skinIndex || !skinWeight) throw new Error('A mesh with physics needs a skin.');
  const carrier = carriers(vrm, bones);
  const hanging = areas.flatMap(area => ('nodes' in area ? [{ most: area.most, on: bones.map(bone => area.nodes.has(bone)) }] : []));
  const places = areas.flatMap((area) => {
    if ('nodes' in area) return [];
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
    for (const { most, on } of hanging) {
      let sum = 0;
      for (let lane = 0; lane < 4; lane += 1) if (on[skinIndex.getComponent(vertex, lane)]) sum += skinWeight.getComponent(vertex, lane);
      shares[vertex] = Math.max(shares[vertex]!, smoothstep(sum / 0.6) * most);
    }
    let held = 0;
    for (let lane = 0; lane < 4; lane += 1) if (gloved[skinIndex.getComponent(vertex, lane)]) held += skinWeight.getComponent(vertex, lane);
    const mine = shares[vertex]! *= 1 - smoothstep(held / 0.5);
    if (mine) see?.(vertex, point, mine);
  }
  return shares;
}

function clothOf(vrm: VRM, mesh: SkinnedMesh, { loose: areas, settings, sink: deepest }: Loose<GarmentPlan>, skin: Skin, ways: Ways | null): ClothShape {
  const { attributes: { position, normal }, index } = mesh.geometry;
  if (!position || !normal || !index) throw new Error('A garment with physics needs an index.');
  const sink = new Float32Array(position.count);
  const outs = carry(numbers(normal, 3), ways, true);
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
