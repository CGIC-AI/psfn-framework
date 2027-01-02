import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { Quaternion, Vector3, type Object3D, type SkinnedMesh } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShapeCapsule, type VRM } from '@pixiv/three-vrm';
import { guessPlan } from '../../../companion-ui/src/lib/embodiment/physics/guess.js';
import { measureLimbs } from '../../../companion-ui/src/lib/embodiment/physics/limbs.js';
import { Solver, type FigureShape } from '../../../companion-ui/src/lib/embodiment/physics/solver.js';
import { Bench, LOOK, PARTS, pose, record, skinned, STEP, STEPS, type Recording } from './cloth-motion.js';
import { meshOf, openFigure } from './figure.js';
import { broken, depthIn, depthInSeat, edgesOf, excess, farthest, normalsOf, round, spread, Watch, type Gates, type Spread } from './measure.js';
import type { Rapier, Work } from './report.js';

/** Decided before the first run. Depth and jitter in millimetres, stretch as a share, cost in milliseconds on this machine. */
const GATES: Gates = { inBodyP95: 2, inBodyMost: 10, stretchP95: 0.05, jitterMost: 0.1, costP95: 4 };

/** One way to move the skirt. */
interface Mode {
  /** What is simulated, as points or joints. */
  readonly points: number;
  step: (step: number) => void;
  /** Brings the result to where a picture is drawn from. */
  show: () => void;
  /** Where the corners of the skirt are in the room, for the measurement only. */
  places: () => Float32Array;
  end: () => void;
}
type Open = () => Promise<Mode>;

/** The mesh of the skirt alone, and everything that is known about it. */
class Skirt {
  readonly mesh: FigureShape['meshes'][number];
  readonly cloth: NonNullable<FigureShape['meshes'][number]['cloth']>;
  readonly count: number;
  readonly pinned: readonly number[];
  readonly loose: readonly number[];
  constructor(readonly recording: Recording) {
    this.mesh = recording.figure.meshes[recording.skirt]!;
    this.cloth = this.mesh.cloth!;
    this.count = this.cloth.loose.length;
    const all = [...this.cloth.loose.keys()];
    this.pinned = all.filter(at => this.cloth.loose[at]! < 0.02);
    this.loose = all.filter(at => this.cloth.loose[at]! >= 0.02);
  }

  /** Moves places from her rest to where her bones are, as the graphics card does. */
  skin(from: Float32Array, step: number, into: Float32Array): void {
    const { bones, shares } = this.mesh;
    const matrices = this.recording.bones[step]!;
    for (let at = 0; at < this.count; at += 1) {
      const [x, y, z] = [from[at * 3]!, from[at * 3 + 1]!, from[at * 3 + 2]!];
      let [wx, wy, wz] = [0, 0, 0];
      for (let lane = at * 4; lane < at * 4 + 4; lane += 1) {
        const share = shares[lane]!;
        if (share === 0) continue;
        const m = bones[lane]! * 16;
        wx += share * (matrices[m]! * x + matrices[m + 4]! * y + matrices[m + 8]! * z + matrices[m + 12]!);
        wy += share * (matrices[m + 1]! * x + matrices[m + 5]! * y + matrices[m + 9]! * z + matrices[m + 13]!);
        wz += share * (matrices[m + 2]! * x + matrices[m + 6]! * y + matrices[m + 10]! * z + matrices[m + 14]!);
      }
      into[at * 3] = wx; into[at * 3 + 1] = wy; into[at * 3 + 2] = wz;
    }
  }

  /** The other way round: what a solver that works in the room has to pay before the graphics card moves the skirt along with her. */
  unskin(from: Float32Array, step: number, into: Float32Array): void {
    const { bones, shares } = this.mesh;
    const matrices = this.recording.bones[step]!;
    for (let at = 0; at < this.count; at += 1) {
      let [a, b, c, d, e, f, g, h, i, tx, ty, tz] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (let lane = at * 4; lane < at * 4 + 4; lane += 1) {
        const share = shares[lane]!;
        if (share === 0) continue;
        const m = bones[lane]! * 16;
        a += share * matrices[m]!; d += share * matrices[m + 1]!; g += share * matrices[m + 2]!;
        b += share * matrices[m + 4]!; e += share * matrices[m + 5]!; h += share * matrices[m + 6]!;
        c += share * matrices[m + 8]!; f += share * matrices[m + 9]!; i += share * matrices[m + 10]!;
        tx += share * matrices[m + 12]!; ty += share * matrices[m + 13]!; tz += share * matrices[m + 14]!;
      }
      const [x, y, z] = [from[at * 3]! - tx, from[at * 3 + 1]! - ty, from[at * 3 + 2]! - tz];
      const size = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
      into[at * 3] = ((e * i - f * h) * x + (c * h - b * i) * y + (b * f - c * e) * z) / size;
      into[at * 3 + 1] = ((f * g - d * i) * x + (a * i - c * g) * y + (c * d - a * f) * z) / size;
      into[at * 3 + 2] = ((d * h - e * g) * x + (b * g - a * h) * y + (a * e - b * d) * z) / size;
    }
  }
}

/** The skirt as her own bones carry it, with nothing that swings. */
const still = (skirt: Skirt): Open => () => {
  const places = new Float32Array(skirt.count * 3);
  let now = 0;
  return Promise.resolve({
    points: 0, step(step) { now = step; }, show() { /* Nothing changes. */ }, end() { /* Nothing was taken. */ },
    places() { skirt.skin(skirt.mesh.positions, now, places); return places; },
  });
};

/** The chains that the author of the model gave it. `rods` adds the same rods that the cloth gets, and the seat. */
const springs = (file: Uint8Array, roles: Readonly<Record<string, string>>, seed: number, rods: boolean): Open => async () => {
  const { vrm } = await openFigure(file);
  const mesh = meshOf(vrm, 'Skirt');
  const manager = vrm.springBoneManager!;
  const own = new Set<Object3D>(guessPlan(vrm, roles, 1)!.springs as readonly Object3D[]);
  for (const joint of [...manager.joints]) if (!own.has(joint.bone)) manager.deleteJoint(joint);
  const bench = new Bench(vrm);
  if (rods) feel(vrm, bench);
  let now = 0;
  return {
    points: manager.joints.size,
    step(step) { now = step; pose(vrm, step * STEP, seed); bench.follow(step * STEP, false); if (step === 0) manager.reset(); },
    // What it costs is taken from here, because posing her is no part of it.
    show() { if (now > 0) manager.update(STEP); },
    places() { vrm.scene.updateMatrixWorld(true); return skinned(mesh as SkinnedMesh).places; },
    end() { /* Nothing was taken. */ },
  };
};

/** Gives every joint the rods of her body and the seat to stay out of. */
function feel(vrm: VRM, bench: Bench): void {
  const shape = (offset: Vector3, tail: Vector3, radius: number): VRMSpringBoneCollider => new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeCapsule({ offset, tail, radius }));
  const colliders = measureLimbs(vrm, [meshOf(vrm, 'Tights')], {}).filter(({ arm }) => !arm).map(({ from, to, radii }) => {
    const collider = shape(new Vector3(), from.worldToLocal(to.getWorldPosition(new Vector3())), (radii[0] + radii[1]) / 2);
    from.add(collider);
    return collider;
  });
  for (const joint of vrm.springBoneManager!.joints) joint.colliderGroups = [{ colliders }, bench.lap.group];
}

/** The solver that ships. `surface` also gives it the spots of her skin, as the stage does. */
const own = (skirt: Skirt, module: BufferSource, rate: number, surface: boolean): Open => async () => {
  const { recording, mesh } = skirt;
  const solver = await Solver.start(module, { ...recording.figure, surface: surface ? recording.figure.surface : null, meshes: [mesh] });
  solver.rate = rate;
  const { vertices } = solver.parts[0]!;
  const [moved, ways, all, normals, places] = [vertices.length * 3, vertices.length * 3, skirt.count * 3, skirt.count * 3, skirt.count * 3].map(size => new Float32Array(size)) as [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array];
  all.set(mesh.positions);
  let now = 0;
  return {
    points: solver.points,
    step(step) { now = step; solver.step(recording.bones[step]!, recording.rods[step]!, STEP, step === 0, null, recording.seats[step]); },
    show() {
      solver.read(0, moved, ways);
      vertices.forEach((vertex, at) => { for (let axis = 0; axis < 3; axis += 1) { all[vertex * 3 + axis] = moved[at * 3 + axis]!; normals[vertex * 3 + axis] = ways[at * 3 + axis]!; } });
    },
    places() { skirt.skin(all, now, places); return places; },
    end() { /* The memory goes with the instance. */ },
  };
};

interface Tuning {
  /** How fast a side that was stretched wants back, as a frequency. */
  readonly hertz: number;
  readonly substeps: number;
  readonly inner: number;
  /** Each limb as a hull around both of its ends, exactly as thick, or as a capsule with the mean of both. */
  readonly hull: boolean;
  /** How stiff folds are: the same kind of frequency, or none at all. */
  readonly bend: number | null;
  /** Without what looks for tangles of cloth, which costs time and finds none in a skirt with one layer. */
  readonly plain: boolean;
  /** Whether the cloth lies on her at all, to see what the contacts cost. */
  readonly touch: boolean;
  /** How much thinner her limbs are for it, in metres. Where the skirt is made to lie inside of them, they push at it without end. */
  readonly less: number;
  /** How soon the air stops it, once a second. */
  readonly damping: number;
  readonly friction: number;
}

/** The soft bodies of Rapier on the same corners: the waistband is led, the rest hangs on its sides and folds. */
const soft = (skirt: Skirt, rapier: Rapier, { hertz, substeps, inner, hull, bend, plain, touch, less, damping, friction }: Tuning): Open => () => {
  const { recording, count, pinned, cloth } = skirt;
  const world = new rapier.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = STEP;
  world.integrationParameters.numSolverIterations = substeps;
  if (plain) {
    const recovery = world.integrationParameters.softBodiesRecovery;
    recovery.selfCrossingDetection = recovery.crossBodyDetection = recovery.invertedCellDetection = recovery.overlapConstraints = recovery.overlapRigid = false;
    world.integrationParameters.softBodiesRecovery = recovery;
    world.integrationParameters.softBodiesMaxExtraSubsteps = 0;
  }
  const places = new Float32Array(count * 3);
  skirt.skin(skirt.mesh.positions, 0, places);
  const edges = edgesOf(cloth.index);
  const material = new rapier.SoftBodyMaterial();
  material.edgeSoftness = { naturalFrequency: hertz, dampingRatio: 1 };
  if (bend !== null) material.bendSoftness = { naturalFrequency: bend, dampingRatio: 1 };
  // Cloth of 200 g for each square metre weighs about this much as a skirt.
  const body = world.createSoftBody(new rapier.SoftBodyDesc(places.slice()).setEdges(edges.flat()).setDihedrals(bend === null ? [] : foldsOf(cloth.index)).setSurface(Uint32Array.from(cloth.index))
    .setOriented(false).setMaterial(material).setMass(0.12).setPinnedParticles([...pinned]).setParticleRadius(cloth.settings.thickness / 2).setLinearDamping(damping)
    .setSurfaceCollider(rapier.ColliderDesc.ball(0.01).setFriction(friction).setCollisionGroups(touch ? 0xffffffff : 0)).setAdditionalPgsIterations(inner).setCanSleep(false));
  const limbs = Array.from({ length: recording.body }, (_, rod) => {
    const at = recording.rods[0]!.subarray(rod * 8, rod * 8 + 8);
    const limb = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased());
    const long = Math.hypot(at[4]! - at[0]!, at[5]! - at[1]!, at[6]! - at[2]!);
    const desc = hull ? rapier.ColliderDesc.convexHull(hullOf(long, at[3]! - less, at[7]! - less))! : rapier.ColliderDesc.capsule(long / 2, (at[3]! + at[7]!) / 2 - less).setTranslation(0, long / 2, 0);
    world.createCollider(desc.setFriction(friction), limb);
    return limb;
  });
  const [, , , , , , , a, b, c] = recording.seats.find(seat => seat !== null)!;
  const bench = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased());
  world.createCollider(rapier.ColliderDesc.cuboid(a, b, c).setFriction(friction), bench);
  const [up, way] = [new Vector3(0, 1, 0), new Vector3()];
  let now = 0;
  const lead = (step: number, jump: boolean): void => {
    const rods = recording.rods[step]!;
    const [x, y, z] = recording.seats[step] ?? [0, -9, 0];
    bench.setTranslation({ x, y, z }, true);
    limbs.forEach((limb, rod) => {
      const at = rods.subarray(rod * 8, rod * 8 + 8);
      const turn = turned.setFromUnitVectors(up, way.set(at[4]! - at[0]!, at[5]! - at[1]!, at[6]! - at[2]!).normalize());
      const place = { x: at[0]!, y: at[1]!, z: at[2]! };
      if (jump) { limb.setTranslation(place, true); limb.setRotation(turn, true); }
      limb.setNextKinematicTranslation(place);
      limb.setNextKinematicRotation(turn);
    });
  };
  lead(0, true);
  const [targets, rest, normals] = [new Float32Array(count * 3), new Float32Array(count * 3), new Float32Array(count * 3)];
  // What the page would draw from: the places in her resting pose, because she moves on before the picture is drawn.
  const show = (): void => { const moved = body.particlePositions(); skirt.unskin(moved, now, rest); normalsOf(rest, cloth.index, normals); };
  const step = (at: number): void => {
    now = at;
    lead(at, false);
    skirt.skin(skirt.mesh.positions, at, targets);
    for (const pin of pinned) body.setParticleKinematicTarget(pin, { x: targets[pin * 3]!, y: targets[pin * 3 + 1]!, z: targets[pin * 3 + 2]! });
    world.step();
  };
  // The other solver settles before the first step as well.
  for (let wait = 0; wait < 75; wait += 1) step(0);
  return Promise.resolve({ points: count, step, show, places: () => body.particlePositions(), end: () => { world.free(); } });
};
const turned = new Quaternion();

/**
 * The smallest case that shows whether Rapier's cloth comes to rest on limbs: its own tube of cloth around two upright
 * rods that stand still. Millimetres that the liveliest corner still goes in one step after eight seconds.
 */
function bare(rapier: Rapier, substeps: number, rods: boolean): { readonly substeps: number; readonly rods: boolean; readonly jitter: Spread; readonly cost: Spread } {
  const world = new rapier.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = STEP;
  world.integrationParameters.numSolverIterations = substeps;
  const material = new rapier.SoftBodyMaterial();
  material.edgeSoftness = { naturalFrequency: 60, dampingRatio: 1 };
  const body = world.createSoftBody(rapier.SoftBodyDesc.clothTube({ x: 0, y: 1, z: 0 }, { x: 0, y: -0.43, z: 0 }, 0.115, 0.15, 48, 15).setMaterial(material).setMass(0.12)
    .setPinnedParticles([...Array(48).keys()]).setParticleRadius(0.003).setLinearDamping(5).setCanSleep(false));
  if (rods) for (const x of [-0.08, 0.08]) world.createCollider(rapier.ColliderDesc.capsule(0.25, 0.08).setTranslation(x, 0.75, 0));
  const [watch, jitter] = [new Watch(), new Array<number>()];
  let before = body.particlePositions();
  for (let step = 0; step < 600; step += 1) {
    watch.run(() => { world.step(); });
    const places = body.particlePositions();
    if (step >= 480) jitter.push(farthest(places, before) * 1000);
    before = places;
  }
  world.free();
  return { substeps, rods, jitter: spread(jitter), cost: spread(watch.times) };
}

/** Two triangles that share a side fold along it: both ends of the side, and the two corners across. */
function foldsOf(index: ArrayLike<number>): number[] {
  const across = new Map<string, number[]>();
  for (let at = 0; at < index.length; at += 3) for (let side = 0; side < 3; side += 1) {
    const ends = [index[at + side]!, index[at + (side + 1) % 3]!].sort((one, other) => one - other).join(' ');
    across.set(ends, [...across.get(ends) ?? [], index[at + (side + 2) % 3]!]);
  }
  return [...across].flatMap(([ends, corners]) => (corners.length === 2 ? [...ends.split(' ').map(Number), ...corners] : []));
}

/** Points around both ends of a rod that stands on its first end. */
function hullOf(long: number, first: number, second: number): Float32Array {
  const points: number[] = [];
  for (const [y, radius, way] of [[0, first, -1], [long, second, 1]] as const) {
    for (const [rise, rings] of [[0, 12], [0.5, 12], [0.87, 6]] as const) for (let at = 0; at < rings; at += 1) {
      const turn = at / rings * Math.PI * 2;
      const wide = Math.sqrt(1 - rise * rise) * radius;
      points.push(Math.cos(turn) * wide, y + way * rise * radius, Math.sin(turn) * wide);
    }
    points.push(0, y + way * radius, 0);
  }
  return Float32Array.from(points);
}

interface Quality {
  /** Millimetres that the worst corner of each step is inside of the rods, more than where its author has put it. */
  readonly inBody: Spread; readonly inSeat: Spread;
  /** The same against her real skin, from every sixth step. */
  readonly inSkin: Spread;
  /** Share of loose corners and steps with more than a millimetre. */
  readonly shareInBody: number;
  /** How much longer a side is than at rest, as a share. Shorter ones are folds. */
  readonly stretch: Spread;
  /** Millimetres that the liveliest corner goes in one step during the last two seconds, when she has stood still for six. */
  readonly jitter: Spread;
  /** The worst of it while she is on her feet, and from sitting down to standing again. */
  readonly upright: number; readonly seated: number;
}

async function judge(open: Open, skirt: Skirt): Promise<Quality> {
  const mode = await open();
  const { recording, loose } = skirt;
  const sides = edgesOf(skirt.cloth.index).filter(([one, other]) => skirt.cloth.loose[one]! >= 0.02 || skirt.cloth.loose[other]! >= 0.02);
  const rest = skirt.mesh.positions;
  const atRest = new Float32Array(rest.length);
  skirt.skin(rest, 0, atRest);
  const long = sides.map(([one, other]) => apart(rest, one, other));
  const [inBody, inSeat, inSkin, stretch, jitter]: number[][] = [[], [], [], [], []];
  // Her rods are a likeness: some of the skirt lies a little inside of them where its author has put it.
  const allowed = new Map(loose.map(at => [at, Math.max(0, depthIn(recording.rods[0]!, 0, recording.body, atRest[at * 3]!, atRest[at * 3 + 1]!, atRest[at * 3 + 2]!))]));
  let [deep, upright, seated] = [0, 0, 0];
  let before = new Float32Array(rest.length);
  for (let step = 0; step < STEPS; step += 1) {
    mode.step(step);
    mode.show();
    const places = mode.places();
    const rods = recording.rods[step]!;
    let [most, seat] = [0, 0];
    for (const at of loose) {
      const [x, y, z] = [places[at * 3]!, places[at * 3 + 1]!, places[at * 3 + 2]!];
      const depth = depthIn(rods, 0, recording.body, x, y, z) - allowed.get(at)!;
      if (depth > 0.001) deep += 1;
      most = Math.max(most, depth);
      seat = Math.max(seat, depthInSeat(recording.seats[step]!, x, y, z));
    }
    if (step >= PARTS.sit / STEP && step < PARTS.rest / STEP) seated = Math.max(seated, most * 1000); else upright = Math.max(upright, most * 1000);
    inBody!.push(most * 1000);
    if (step >= PARTS.wait / STEP && step < PARTS.rest / STEP) inSeat!.push(seat * 1000);
    if (step % LOOK === 0) inSkin!.push(belowSkin(places, loose, recording.skin[step / LOOK]!) * 1000);
    sides.forEach(([one, other], at) => { if (step % LOOK === 0) stretch!.push(Math.max(0, apart(places, one, other) / long[at]! - 1)); });
    if (step > (PARTS.end - 2) / STEP) jitter!.push(farthest(places, before, loose) * 1000);
    before = places.slice();
  }
  mode.end();
  return { inBody: spread(inBody!), inSeat: spread(inSeat!), inSkin: spread(inSkin!), shareInBody: round(deep / loose.length / STEPS), stretch: spread(stretch!), jitter: spread(jitter!), upright: round(upright), seated: round(seated) };
}

const apart = (places: ArrayLike<number>, one: number, other: number): number =>
  Math.hypot(places[one * 3]! - places[other * 3]!, places[one * 3 + 1]! - places[other * 3 + 1]!, places[one * 3 + 2]! - places[other * 3 + 2]!);

/** The deepest corner below the nearest spot of skin, in metres. Nothing further than four centimetres from skin counts. */
function belowSkin(places: Float32Array, loose: readonly number[], skin: Recording['skin'][number]): number {
  const SIZE = 0.04;
  const key = (x: number, y: number, z: number): number => (x + 512) * 1048576 + (y + 512) * 1024 + z + 512;
  const cells = new Map<number, number[]>();
  for (let at = 0; at < skin.places.length; at += 3) {
    const cell = key(Math.floor(skin.places[at]! / SIZE), Math.floor(skin.places[at + 1]! / SIZE), Math.floor(skin.places[at + 2]! / SIZE));
    const known = cells.get(cell);
    if (known) known.push(at); else cells.set(cell, [at]);
  }
  let deepest = 0;
  for (const corner of loose) {
    const [x, y, z] = [places[corner * 3]!, places[corner * 3 + 1]!, places[corner * 3 + 2]!];
    let [closest, room] = [SIZE, 0];
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) for (const dz of [-1, 0, 1]) {
      for (const at of cells.get(key(Math.floor(x / SIZE) + dx, Math.floor(y / SIZE) + dy, Math.floor(z / SIZE) + dz)) ?? []) {
        const way = [x - skin.places[at]!, y - skin.places[at + 1]!, z - skin.places[at + 2]!] as const;
        const far = Math.hypot(...way);
        if (far < closest) { closest = far; room = way[0] * skin.ways[at]! + way[1] * skin.ways[at + 1]! + way[2] * skin.ways[at + 2]!; }
      }
    }
    deepest = Math.max(deepest, -room);
  }
  return deepest;
}

interface Cost { readonly step: Spread; readonly show: Spread; readonly processor: number }

/** What it costs to have the solver beside the page: pose and results go to a worker and come back at once, without a copy. */
async function roundTrip(skirt: Skirt): Promise<Spread> {
  const worker = new Worker("const { parentPort: page } = require('node:worker_threads'); page.on('message', all => page.postMessage(all, all.map(({ buffer }) => buffer)));", { eval: true });
  const watch = new Array<number>();
  let all = [skirt.recording.bones[0]!.slice(), skirt.recording.rods[0]!.slice(), new Float32Array(skirt.count * 3), new Float32Array(skirt.count * 3)];
  for (let trip = 0; trip < 1100; trip += 1) {
    const start = performance.now();
    all = await new Promise((resolve) => { worker.once('message', resolve); worker.postMessage(all, all.map(({ buffer }) => buffer)); });
    if (trip >= 100) watch.push(performance.now() - start);
  }
  await worker.terminate();
  return spread(watch);
}

/** The same motion again with nothing between the steps but the watch. */
async function time(open: Open, springy: boolean): Promise<Cost> {
  const mode = await open();
  const [stepping, showing] = [new Watch(), new Watch()];
  for (let step = 0; step < 120; step += 1) { mode.step(step); mode.show(); }
  const start = process.cpuUsage();
  // The first step lets everything settle and costs as much as many others.
  for (let step = 1; step < STEPS; step += 1) { stepping.run(() => { mode.step(step); }); showing.run(() => { mode.show(); }); }
  const { user, system } = process.cpuUsage(start);
  mode.end();
  const [step, show] = [spread(stepping.times), spread(showing.times)];
  // Springs turn bones, which the graphics card moves the mesh with: there is nothing to bring over, and posing her is not theirs.
  return springy ? { step: show, show: { p50: 0, p95: 0, most: 0 }, processor: NaN } : { step, show, processor: round((user + system) / 1000 / (STEPS - 1)) };
}

export async function cloth({ sample, solver, seed, quick, only, rapier }: Work): Promise<object> {
  const file = readFileSync(`${sample}/figure.vrm`);
  const { materials: roles } = JSON.parse(readFileSync(`${sample}/sidecars/body.json`, 'utf8')) as { materials: Record<string, string> };
  const skirt = new Skirt(await record(file, roles, seed));
  const module = readFileSync(solver);
  const { cloth: { settings: cloth } } = skirt;
  const usual: Tuning = { hertz: 60, substeps: 4, inner: 3, hull: true, bend: null, plain: true, touch: true, less: 0, damping: 5, friction: cloth.friction };
  const changes: readonly Partial<Tuning>[] = [
    {}, { plain: false }, { touch: false }, { hull: false }, { hertz: 30 }, { hertz: 120 }, { substeps: 8 }, { substeps: 12 }, { hertz: 120, substeps: 12 }, { inner: 10 }, { bend: 2 }, { less: 0.006 }, { friction: 0 }, { damping: 1.2 },
  ];
  const modes: { name: string; settings: object; open: Open; springy?: true }[] = [
    { name: 'nothing', settings: {}, open: still(skirt) },
    { name: 'springs', settings: { colliders: 'as authored' }, open: springs(file, roles, seed, false), springy: true },
    { name: 'springs with the same rods', settings: { colliders: 'rods of her body, and her lap with the seat as the stage has them' }, open: springs(file, roles, seed, true), springy: true },
    ...[240, 160, 110].map(rate => ({ name: `own cloth ${rate}`, settings: { rate, surface: true }, open: own(skirt, module, rate, true) })),
    { name: 'own cloth 240, rods only', settings: { rate: 240, surface: false }, open: own(skirt, module, 240, false) },
    ...(quick ? changes.slice(0, 1) : changes).map((change) => {
      const tuning = { ...usual, ...change };
      return { name: `Rapier soft body${Object.entries(change).map(([name, value]) => `, ${name} ${String(value)}`).join('')}`, settings: tuning, open: soft(skirt, rapier, tuning) };
    }),
  ];
  const results = [];
  for (const { name, settings, open, springy } of modes) {
    if (only && !only.includes(name)) continue;
    const { points, end } = await open();
    end();
    const quality = await judge(open, skirt);
    const cost = await time(open, springy ?? false);
    const numbers = { inBodyP95: quality.inBody.p95, inBodyMost: quality.inBody.most, stretchP95: quality.stretch.p95, jitterMost: quality.jitter.most, costP95: cost.step.p95 + cost.show.p95 };
    results.push({ name, settings, points, quality, cost, misses: broken(GATES, numbers), excess: round(excess(GATES, numbers)) });
  }
  return {
    gates: GATES, garment: { corners: skirt.count, loose: skirt.loose.length, pinned: skirt.pinned.length, triangles: skirt.cloth.index.length / 3, bytesForEachPicture: skirt.count * 24 },
    motion: { seconds: PARTS.end, steps: STEPS, parts: PARTS }, rods: skirt.recording.body, results,
    roundTrip: await roundTrip(skirt), bare: only ? [] : [bare(rapier, 4, false), bare(rapier, 4, true), ...(quick ? [] : [bare(rapier, 12, true)])],
  };
}
