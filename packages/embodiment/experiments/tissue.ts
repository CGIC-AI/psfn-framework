import { readFileSync } from 'node:fs';
import { Object3D, Quaternion, Vector3 } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShapeSphere, VRMSpringBoneJoint, VRMSpringBoneManager } from '@pixiv/three-vrm';
import { TISSUE } from '../../../companion-ui/src/lib/embodiment/physics/plan.js';
import { Solver, type MeshShape } from '../../../companion-ui/src/lib/embodiment/physics/solver.js';
import { broken, chance, depthIn, edgesOf, excess, farthest, normalsOf, round, spread, Watch, type Gates, type Spread } from './measure.js';
import type { Work } from './report.js';

/** Decided before the first run. Millimetres, shares and milliseconds on this machine. */
const GATES: Gates = { inFinger: 3, jitterMost: 0.1, left: 1, stretchP95: 0.2, volume: 0.1, costP95: 1 };
const STEP = 1 / 60;
/** When each part begins, in seconds: it is moved and stopped, pressed from the front, rubbed to the side, and let go. */
const PARTS = { rest: 0, move: 1, stop: 1.35, press: 3.5, rub: 4.5, free: 5.5, end: 8 } as const;
const STEPS = PARTS.end / STEP;
/** A dome on a flat back, such as a belly or a cheek is, in metres. It grows out of the body along z. */
const DOME = { radius: 0.09, rings: 14, around: 28, back: 0.02 } as const;
const FINGER = { radius: 0.03, deep: 0.025 } as const;

const part = (time: number, from: number, to: number): number => { const share = Math.min(1, Math.max(0, (time - from) / (to - from))); return share * share * (3 - 2 * share); };

interface Dome {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly normals: Float32Array<ArrayBuffer>;
  readonly index: Uint32Array<ArrayBuffer>;
  /** How soft each corner is: 0 where it goes over into the body. */
  readonly soft: Float32Array<ArrayBuffer>;
  readonly tip: number;
}
function dome(): Dome {
  const { radius, rings, around, back } = DOME;
  const places: number[] = [];
  // From the back over the rim to the tip.
  places.push(0, 0, -back);
  const row = (z: number, wide: number): void => { for (let at = 0; at < around; at += 1) { const turn = at / around * Math.PI * 2; places.push(Math.cos(turn) * wide, Math.sin(turn) * wide, z); } };
  row(-back, radius);
  for (let ring = 0; ring < rings; ring += 1) { const up = ring / rings * Math.PI / 2; row(Math.sin(up) * radius, Math.cos(up) * radius); }
  const tip = places.length / 3;
  places.push(0, 0, radius);
  const index: number[] = [];
  const corner = (ring: number, at: number): number => 1 + ring * around + at % around;
  for (let at = 0; at < around; at += 1) {
    index.push(0, corner(0, at + 1), corner(0, at));
    for (let ring = 0; ring < rings; ring += 1) index.push(corner(ring, at), corner(ring, at + 1), corner(ring + 1, at), corner(ring, at + 1), corner(ring + 1, at + 1), corner(ring + 1, at));
    index.push(corner(rings, at), corner(rings, at + 1), tip);
  }
  const positions = Float32Array.from(places);
  const normals = new Float32Array(positions.length);
  normalsOf(positions, index, normals);
  return { positions, normals, index: Uint32Array.from(index), soft: Float32Array.from({ length: tip + 1 }, (_, at) => part(positions[at * 3 + 2]!, 0, radius * 0.6)), tip };
}

/** Where the body is, and the finger, in every step. */
interface Input { readonly x: number; readonly finger: readonly [x: number, y: number, z: number] }
function inputs(seed: number): readonly Input[] {
  const random = chance(seed);
  const side = (random() - 0.5) * 0.02;
  return Array.from({ length: STEPS }, (_, step) => {
    const time = step * STEP;
    const x = 0.25 * part(time, PARTS.move, PARTS.stop);
    const near = part(time, PARTS.press, PARTS.press + 0.4) * (1 - part(time, PARTS.free, PARTS.free + 0.3));
    const touching = DOME.radius + FINGER.radius;
    return { x, finger: [x + side + 0.03 * part(time, PARTS.rub, PARTS.rub + 0.6), 0, touching + 0.1 - (0.1 + FINGER.deep) * near] };
  });
}

interface Mode { readonly points: number; step: (at: number) => void; show: () => void; places: () => Float32Array; end: () => void }
type Open = () => Promise<Mode>;

const still = (shape: Dome, given: readonly Input[]): Open => () => {
  let now = given[0]!;
  return Promise.resolve({ points: 0, step(at) { now = given[at]!; }, show() { /* Nothing changes. */ }, places: () => moved(shape.positions, now.x), end() { /* Nothing was taken. */ } });
};
const moved = (places: Float32Array, x: number): Float32Array => places.map((value, at) => (at % 3 === 0 ? value + x : value));

/** One spring bone in the middle, as authors rig such parts, with the values the engine gives to one it finds by name. */
const springs = (shape: Dome, given: readonly Input[]): Open => () => {
  const [root, bone, end, finger] = [new Object3D(), new Object3D(), new Object3D(), new Object3D()];
  root.add(bone);
  bone.add(end);
  end.position.z = DOME.radius;
  const collider = new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeSphere({ radius: FINGER.radius }));
  finger.add(collider);
  root.updateMatrixWorld(true);
  const manager = new VRMSpringBoneManager();
  manager.addJoint(new VRMSpringBoneJoint(bone, end, { stiffness: 2.2, dragForce: 0.35, gravityPower: 0, gravityDir: new Vector3(0, -1, 0), hitRadius: 0.005 }, [{ colliders: [collider] }]));
  manager.setInitState();
  const place = new Vector3();
  let now = 0;
  return Promise.resolve({
    points: 1,
    step(at) {
      now = at;
      root.position.x = given[at]!.x;
      finger.position.set(...given[at]!.finger);
      root.updateMatrixWorld(true);
      finger.updateMatrixWorld(true);
      if (at === 0) manager.reset();
      manager.update(STEP);
    },
    show() { /* The graphics card moves the corners with the bone. */ },
    places() {
      const turn = bone.getWorldQuaternion(new Quaternion());
      const all = new Float32Array(shape.positions.length);
      for (let at = 0; at < shape.soft.length; at += 1) {
        const from = new Vector3().fromArray(shape.positions, at * 3);
        place.copy(from).applyQuaternion(turn).lerp(from, 1 - shape.soft[at]!);
        place.x += given[now]!.x;
        place.toArray(all, at * 3);
      }
      return all;
    },
    end() { /* Nothing was taken. */ },
  });
};

/** The tissue solver that ships, with the settings it gives to any avatar. */
const own = (shape: Dome, given: readonly Input[], module: BufferSource, cell: number): Open => async () => {
  const count = shape.soft.length;
  const mesh: MeshShape = {
    positions: shape.positions, normals: shape.normals, bones: new Uint16Array(count * 4), shares: Float32Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : 1)),
    soft: shape.soft, cloth: null, drape: null,
  };
  const rod = ([x, y, z]: Input['finger']): Float32Array<ArrayBuffer> => Float32Array.of(x, y, z, FINGER.radius, x, y, z + 0.001, FINGER.radius);
  const solver = await Solver.start(module, {
    bones: 1, capsules: rod(given[0]!.finger), arms: [0, 0], breeze: [0, 0, 0], tissue: { ...TISSUE, cell }, surface: null, meshes: [mesh],
  });
  const { vertices } = solver.parts[0]!;
  const [changed, ways, all, normals] = [new Float32Array(vertices.length * 3), new Float32Array(vertices.length * 3), shape.positions.slice(), shape.normals.slice()];
  const bone = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  let now = 0;
  return {
    points: solver.points,
    step(at) { now = at; bone[12] = given[at]!.x; solver.step(bone, rod(given[at]!.finger), STEP, at === 0); },
    show() {
      solver.read(0, changed, ways);
      vertices.forEach((vertex, at) => { for (let axis = 0; axis < 3; axis += 1) { all[vertex * 3 + axis] = changed[at * 3 + axis]!; normals[vertex * 3 + axis] = ways[at * 3 + axis]!; } });
    },
    places: () => moved(all, given[now]!.x),
    end() { /* The memory goes with the instance. */ },
  };
};

/** How Rapier holds the dome together: tetrahedra as constraints or as one system, or only its skin, which wants its shape back. */
interface Tuning { readonly kind: 'tetrahedra' | 'finite elements' | 'shape matching'; readonly cell: number; /** Young's modulus in pascal, or a frequency for shape matching. */ readonly stiff: number; readonly substeps: number; /** Collides with its skin and not with the sides of its cells. */ readonly skin?: true }

const soft = (shape: Dome, given: readonly Input[], rapier: Work['rapier'], { kind, cell, stiff, substeps, skin }: Tuning): Open => () => {
  const world = new rapier.World({ x: 0, y: 0, z: 0 });
  world.timestep = STEP;
  world.integrationParameters.numSolverIterations = substeps;
  const shell = kind === 'shape matching';
  const desc = shell ? rapier.SoftBodyDesc.trimesh(shape.positions, shape.index) : rapier.SoftBodyDesc.volumetric(shape.positions, shape.index, cell, true);
  if (!desc) throw new Error('Rapier could not fill the dome.');
  const material = new rapier.SoftBodyMaterial();
  if (shell) {
    for (const name of ['shapeMatchingSoftness', 'edgeSoftness', 'bendSoftness'] as const) material[name] = { naturalFrequency: stiff, dampingRatio: 0.3 };
  } else {
    material.youngModulus = stiff;
    material.poissonRatio = 0.45;
    material.elasticDampingRatio = 0.3;
    material.deformationDamping = 0.3;
    desc.setSkinCollision(skin ?? false);
    desc.setCellModel(rapier.SoftBodyCellModel.Corotational).setSolver(kind === 'finite elements' ? rapier.SoftBodySolver.Fem : rapier.SoftBodySolver.Constraints);
  }
  // As heavy as water: half a ball and the disc behind it.
  const mass = 1000 * (2 / 3 * Math.PI * DOME.radius ** 3 + Math.PI * DOME.radius ** 2 * DOME.back);
  const body = world.createSoftBody(desc.setMaterial(material).setMass(mass).setCanSleep(false));
  const rest = body.particlePositions();
  const pinned = Array.from({ length: body.numParticles() }, (_, at) => at).filter(at => rest[at * 3 + 2]! < 0.004);
  for (const pin of pinned) body.setParticlePinned(pin, true);
  const finger = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(...given[0]!.finger));
  world.createCollider(rapier.ColliderDesc.ball(FINGER.radius), finger);
  const mesh = Array.from({ length: body.numMeshes() }, (_, at) => at).find(at => body.isMeshSkinned(at)) ?? 0;
  const count = shape.positions.length;
  const [back, normals] = [new Float32Array(count), new Float32Array(count)];
  let now = 0;
  const step = (at: number): void => {
    now = at;
    const { x, finger: [fx, fy, fz] } = given[at]!;
    for (const pin of pinned) body.setParticleKinematicTarget(pin, { x: rest[pin * 3]! + x, y: rest[pin * 3 + 1]!, z: rest[pin * 3 + 2]! });
    finger.setNextKinematicTranslation({ x: fx, y: fy, z: fz });
    world.step();
  };
  const read = (): Float32Array => { const places = shell ? body.particlePositions() : body.meshVertices(mesh); if (places.length !== count) throw new Error(`Rapier gives back ${places.length / 3} corners of ${count / 3}.`); return places; };
  return Promise.resolve({
    points: body.numParticles(), step, places: read, end: () => { world.free(); },
    show() { const places = read(); const { x } = given[now]!; for (let at = 0; at < count; at += 3) { back[at] = places[at]! - x; back[at + 1] = places[at + 1]!; back[at + 2] = places[at + 2]!; } normalsOf(back, shape.index, normals); },
  });
};

interface Quality {
  /** How far the tip goes past the body after the stop, in millimetres, and after how many seconds it stays within half a millimetre. */
  readonly swing: number; readonly calmAfter: number | null;
  /** The worst corner inside of the finger while it presses, and how far the tip gives way, in millimetres. */
  readonly inFinger: number; readonly gives: number;
  /** The largest change of what the skin encloses while it is pressed, as a share. */
  readonly volume: number;
  readonly stretch: Spread; readonly jitter: Spread;
  /** What is left of the dent at the end, in millimetres. */
  readonly left: number;
}

async function judge(open: Open, shape: Dome, given: readonly Input[]): Promise<Quality> {
  const mode = await open();
  const edges = edgesOf(shape.index).filter(([one, other]) => shape.soft[one]! + shape.soft[other]! > 0);
  const apart = (places: Float32Array, [one, other]: readonly [number, number]): number => Math.hypot(places[one * 3]! - places[other * 3]!, places[one * 3 + 1]! - places[other * 3 + 1]!, places[one * 3 + 2]! - places[other * 3 + 2]!);
  const long = edges.map(edge => apart(shape.positions, edge));
  const whole = enclosed(shape.positions, shape.index);
  const [stretch, jitter]: number[][] = [[], []];
  let [swing, calm, inFinger, gives, volume, left] = [0, 0, 0, 0, 0, 0];
  let rest: Float32Array = new Float32Array(0);
  let before: Float32Array = new Float32Array(shape.positions.length);
  for (let at = 0; at < STEPS; at += 1) {
    mode.step(at);
    mode.show();
    const time = at * STEP;
    const places = moved(mode.places(), -given[at]!.x);
    if (time < PARTS.move) rest = places.slice();
    const tip = shape.tip * 3;
    const out = Math.hypot(places[tip]! - rest[tip]!, places[tip + 1]! - rest[tip + 1]!, places[tip + 2]! - rest[tip + 2]!) * 1000;
    if (time >= PARTS.stop && time < PARTS.press) { swing = Math.max(swing, out); if (out > 0.5) calm = time; }
    if (time >= PARTS.press && time < PARTS.free) {
      gives = Math.max(gives, out);
      const [x, y, z] = given[at]!.finger;
      const ball = [x - given[at]!.x, y, z, FINGER.radius, x - given[at]!.x, y, z + 0.001, FINGER.radius];
      for (let corner = 0; corner < shape.soft.length; corner += 1) inFinger = Math.max(inFinger, depthIn(ball, 0, 1, places[corner * 3]!, places[corner * 3 + 1]!, places[corner * 3 + 2]!) * 1000);
      volume = Math.max(volume, Math.abs(enclosed(places, shape.index) / whole - 1));
      edges.forEach((edge, number) => { stretch!.push(Math.max(0, apart(places, edge) / long[number]! - 1)); });
    }
    if (time > PARTS.end - 1) jitter!.push(farthest(places, before) * 1000);
    if (at === STEPS - 1) left = farthest(places, rest) * 1000;
    before = places;
  }
  mode.end();
  return { swing: round(swing), calmAfter: calm >= PARTS.press - STEP * 2 ? null : round(Math.max(0, calm - PARTS.stop)), inFinger: round(inFinger), gives: round(gives), volume: round(volume), stretch: spread(stretch!), jitter: spread(jitter!), left: round(left) };
}

/** What a closed surface has inside, in cubic metres. */
function enclosed(places: Float32Array, index: ArrayLike<number>): number {
  let six = 0;
  for (let at = 0; at < index.length; at += 3) {
    const [a, b, c] = [index[at]! * 3, index[at + 1]! * 3, index[at + 2]! * 3];
    six += places[a]! * (places[b + 1]! * places[c + 2]! - places[b + 2]! * places[c + 1]!) + places[a + 1]! * (places[b + 2]! * places[c]! - places[b]! * places[c + 2]!)
      + places[a + 2]! * (places[b]! * places[c + 1]! - places[b + 1]! * places[c]!);
  }
  return Math.abs(six / 6);
}

async function time(open: Open): Promise<{ readonly step: Spread; readonly show: Spread; readonly processor: number }> {
  const mode = await open();
  const [stepping, showing] = [new Watch(), new Watch()];
  for (let at = 0; at < STEPS; at += 1) { mode.step(at); mode.show(); }
  const start = process.cpuUsage();
  for (let at = 1; at < STEPS; at += 1) { stepping.run(() => { mode.step(at); }); showing.run(() => { mode.show(); }); }
  const { user, system } = process.cpuUsage(start);
  mode.end();
  return { step: spread(stepping.times), show: spread(showing.times), processor: round((user + system) / 1000 / (STEPS - 1)) };
}

export async function tissue({ solver, seed, quick, only, rapier }: Work): Promise<object> {
  const shape = dome();
  const given = inputs(seed);
  const module = readFileSync(solver);
  const grid: Tuning[] = quick ? [{ kind: 'tetrahedra', cell: 0.03, stiff: 10000, substeps: 4 }] : [
    ...[3000, 10000, 30000].map(stiff => ({ kind: 'tetrahedra', cell: 0.03, stiff, substeps: 4 }) as const), { kind: 'tetrahedra', cell: 0.02, stiff: 10000, substeps: 4 }, { kind: 'tetrahedra', cell: 0.03, stiff: 10000, substeps: 4, skin: true }, { kind: 'tetrahedra', cell: 0.03, stiff: 10000, substeps: 1, skin: true },
    ...[3000, 10000, 30000].map(stiff => ({ kind: 'finite elements', cell: 0.03, stiff, substeps: 4 }) as const), { kind: 'finite elements', cell: 0.03, stiff: 10000, substeps: 2 },
    ...[4, 8, 16].map(stiff => ({ kind: 'shape matching', cell: 0, stiff, substeps: 4 }) as const),
  ];
  const modes: { name: string; settings: object; open: Open }[] = [
    { name: 'nothing', settings: {}, open: still(shape, given) },
    { name: 'springs', settings: { joints: 1 }, open: springs(shape, given) },
    ...[0.03, 0.02].map(cell => ({ name: `own tissue, ${cell * 1000} mm cells`, settings: { ...TISSUE, cell }, open: own(shape, given, module, cell) })),
    ...grid.map(tuning => ({ name: `Rapier ${tuning.kind}, ${tuning.cell * 1000} mm, ${tuning.stiff}, ${tuning.substeps} substeps${'skin' in tuning ? ', by its skin' : ''}`, settings: tuning, open: soft(shape, given, rapier, tuning) })),
  ];
  const results = [];
  for (const { name, settings, open } of modes) {
    if (only && !only.includes(name)) continue;
    const { points, end } = await open();
    end();
    const quality = await judge(open, shape, given);
    const cost = await time(open);
    const numbers = { inFinger: quality.inFinger, jitterMost: quality.jitter.most, left: quality.left, stretchP95: quality.stretch.p95, volume: quality.volume, costP95: cost.step.p95 + cost.show.p95 };
    results.push({ name, settings, points, quality, cost, misses: broken(GATES, numbers), excess: round(excess(GATES, numbers)) });
  }
  return { gates: GATES, proxy: { corners: shape.soft.length, triangles: shape.index.length / 3, ...DOME, finger: FINGER }, motion: { seconds: PARTS.end, steps: STEPS, parts: PARTS }, results };
}
