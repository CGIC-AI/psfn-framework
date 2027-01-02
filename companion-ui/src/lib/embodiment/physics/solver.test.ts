import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Solver, type Seat, type FigureShape, type MeshShape, type PlainShape } from './solver.js';

const module = new Uint8Array(readFileSync(join(import.meta.dirname, 'solver.wasm')));
beforeAll(() => { expect(WebAssembly.validate(module)).toBe(true); });
const STEP = 1 / 60;
const STANDING = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const NOWHERE = Float32Array.of(0, -9, 0, 0.01, 0, -9, 0.1, 0.01);

/** All of it hangs on one bone. */
const held = (positions: number[], normal: readonly number[], soft: number): PlainShape => {
  const count = positions.length / 3;
  return {
    positions: new Float32Array(positions), normals: Float32Array.from({ length: count * 3 }, (_, at) => normal[at % 3]!),
    bones: new Uint16Array(count * 4), shares: Float32Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : 1)), soft: new Float32Array(count).fill(soft),
  };
};

/** A sheet of 11 by 11 points, half a metre wide, sticking out to the front from a rail at the height of one metre. */
const SIDE = 11;
const WIDTH = 0.5;
function sheet(): MeshShape {
  const points = Array.from({ length: SIDE * SIDE }, (_, at) => [at % SIDE, Math.floor(at / SIDE)] as const);
  return {
    ...held(points.flatMap(([x, z]) => [(x / (SIDE - 1) - 0.5) * WIDTH, 1, z / (SIDE - 1) * WIDTH]), [0, 1, 0], 0), drape: null,
    cloth: {
      outs: Float32Array.from({ length: points.length * 3 }, (_, at) => (at % 3 === 1 ? 1 : 0)), loose: Float32Array.from(points, ([, z]) => (z === 0 ? 0 : 1)),
      sink: new Float32Array(points.length).fill(1), hangs: new Float32Array(points.length).fill(1),
      index: Uint32Array.from(points.flatMap(([x, z], at) => (x < SIDE - 1 && z < SIDE - 1 ? [at, at + SIDE, at + 1, at + 1, at + SIDE, at + SIDE + 1] : []))),
      settings: { reach: 2, stretch: 0, fold: 1e-5, damping: 1.2, drag: 1, friction: 0.3, thickness: 0.005, stitch: 0, gravity: 9.81 },
    },
  };
}

/** The skin of a ball, ten centimetres in size. */
const RADIUS = 0.1;
const ball = (): MeshShape => {
  const points = Array.from({ length: 400 }, (_, at) => {
    const [y, turn] = [1 - 2 * (at + 0.5) / 400, at * 2.399963];
    const around = Math.sqrt(1 - y * y);
    return [Math.cos(turn) * around * RADIUS, y * RADIUS, Math.sin(turn) * around * RADIUS];
  });
  return { ...held(points.flat(), [0, 0, 1], 1), cloth: null, drape: null };
};
const JELLY = { cell: 0.04, reach: 0.04, pace: 3, fade: 0.3, stretch: 1e-6, press: 0 };
const figure = (meshes: readonly MeshShape[], more: Partial<FigureShape> = {}): FigureShape =>
  ({ bones: 1, capsules: NOWHERE, arms: [0, 0], breeze: [0, 0, 0], tissue: null, surface: null, meshes, ...more });
const moved = (x: number): Float32Array => { const bone = STANDING.slice(); bone[12] = x; return bone; };

function shown(solver: Solver, part = 0): (vertex: number) => [number, number, number] {
  const { vertices } = solver.parts[part]!;
  const [positions, normals] = [new Float32Array(vertices.length * 3), new Float32Array(vertices.length * 3)];
  solver.read(part, positions, normals);
  for (let at = 0; at < normals.length; at += 3) expect(Math.hypot(...normals.subarray(at, at + 3))).toBeCloseTo(1, 3);
  return (vertex) => { const at = vertices.indexOf(vertex) * 3; return [positions[at]!, positions[at + 1]!, positions[at + 2]!]; };
}
const last = SIDE * SIDE - 1;

describe('Solver', () => {
  it('lets loose cloth fall around its seam without stretching it', async () => {
    const solver = await Solver.start(module, figure([sheet()]));
    for (let count = 0; count < 300; count += 1) solver.step(STANDING, NOWHERE, STEP);
    const at = shown(solver);
    const [, y, z] = at(last);
    expect(1 - y).toBeGreaterThan(WIDTH * 0.95);
    expect(1 - y).toBeLessThan(WIDTH * 1.03);
    expect(Math.abs(z)).toBeLessThan(0.1);
  });

  it('lays a skirt onto a seat, where it comes to rest, and lets it hang again', async () => {
    const solver = await Solver.start(module, figure([sheet()]));
    // The seat begins a hand's breadth in front of the rail, and the bones want the skirt five centimetres below its top.
    const [top, front, low] = [0.8, 0.1, STANDING.slice()];
    low[13] = top - 0.05 - 1;
    const seat: Seat = [0, top - 0.2, front + 0.3, 0, 0, 0, 1, 0.6, 0.2, 0.3, 1];
    const run = (steps: number, on: Seat | null, each: () => void = () => { /* Only time passes. */ }): void => {
      for (let count = 0; count < steps; count += 1) { solver.step(low, NOWHERE, STEP, false, null, on); each(); }
    };
    const inRoom = (): number[][] => [...solver.parts[0]!.vertices].map(shown(solver)).map(([x, y, z]) => [x, y + low[13]!, z]);
    run(300, seat, () => { for (const [, y, z] of inRoom()) expect(y! > top || z! < front).toBe(true); });
    const lies = inRoom();
    for (const [, y, z] of lies) if (z! > front + 0.05) expect(y).toBeLessThan(top + 0.02);
    run(1, seat);
    inRoom().forEach((place, at) => { expect(Math.hypot(...place.map((value, axis) => value - lies[at]![axis]!))).toBeLessThan(1e-4); });
    run(400, null);
    expect(shown(solver)(last)[1]).toBeLessThan(1 - WIDTH * 0.95);
  });

  it('keeps cloth outside of a limb', async () => {
    const limb = Float32Array.of(-1, 0.8, 0.2, 0.1, 1, 0.8, 0.2, 0.1);
    const solver = await Solver.start(module, figure([sheet()], { capsules: limb }));
    const closest = (): number => { const at = shown(solver); return Math.min(...[...solver.parts[0]!.vertices].map((vertex) => { const [, y, z] = at(vertex); return Math.hypot(y - 0.8, z - 0.2); })); };
    // Also in the moment in which it falls onto it.
    for (let count = 0; count < 240; count += 1) { solver.step(STANDING, limb, STEP); expect(closest()).toBeGreaterThan(0.098); }
    expect(closest()).toBeGreaterThan(0.1);
  });

  it('lays an arm on cloth that hangs over it', async () => {
    // The first one is the limb it is worn on.
    const rod = (y: number): Float32Array<ArrayBuffer> => Float32Array.of(-1, 0.8, -0.2, 0.05, 1, 0.8, -0.2, 0.05, -1, y, 0.25, 0.03, 1, y, 0.25, 0.03);
    const solver = await Solver.start(module, figure([sheet()], { capsules: rod(2), arms: [1, 2] }));
    solver.step(STANDING, rod(2), STEP);
    // Just below the sheet, which has begun to fall.
    for (let count = 0; count < 20; count += 1) solver.step(STANDING, rod(0.99), STEP);
    const middle = SIDE * 5 + 5;
    expect(shown(solver)(middle)[1]).toBeLessThan(0.99 - 0.03);
  });

  it('keeps cloth on skin that rises below it on a bone of its own', async () => {
    const spots = Array.from({ length: 900 }, (_, at) => [(at % 30) * 0.02 - 0.29, 0.97, Math.floor(at / 30) * 0.02]);
    const skin = held(spots.flat(), [0, 1, 0], 0);
    skin.bones.forEach((_, at) => { if (at % 4 === 0) skin.bones[at] = 1; });
    const solver = await Solver.start(module, figure([sheet()], { bones: 2, surface: skin }));
    const pose = (rise: number): Float32Array => { const second = STANDING.slice(); second[13] = rise; return Float32Array.of(...STANDING, ...second); };
    solver.step(pose(0), NOWHERE, STEP, true);
    for (let count = 0; count <= 60; count += 1) {
      solver.step(pose(Math.min(0.1, count * 0.005)), NOWHERE, STEP);
      const at = shown(solver);
      const lowest = Math.min(...[...solver.parts[0]!.vertices].filter(vertex => vertex >= SIDE * 2).map(vertex => at(vertex)[1]));
      expect(lowest).toBeGreaterThan(0.97 + Math.min(0.1, count * 0.005) + 0.002);
    }
  });

  it('gives soft tissue a swing that dies down, and never lets it go further than it may', async () => {
    const solver = await Solver.start(module, figure([ball()], { tissue: JELLY }));
    expect(solver.points).toBeGreaterThan(20);
    solver.step(STANDING, NOWHERE, STEP, true);
    const still = shown(solver)(0);
    const swing: number[] = [];
    for (let count = 1; count <= 180; count += 1) {
      solver.step(moved(Math.min(0.2, count * 0.02)), NOWHERE, STEP);
      swing.push(shown(solver)(0)[0] - still[0]);
    }
    expect(Math.min(...swing)).toBeLessThan(-0.005);
    expect(Math.max(...swing)).toBeGreaterThan(0.002);
    expect(Math.max(...swing.map(Math.abs))).toBeLessThanOrEqual(JELLY.reach + 1e-4);
    expect(Math.abs(swing.at(-1)!)).toBeLessThan(0.0005);
  });

  it('dents where something presses and bulges elsewhere', async () => {
    const finger = (x: number): Float32Array<ArrayBuffer> => Float32Array.of(x, -0.01, 0, 0.03, x, 0.01, 0, 0.03);
    const solver = await Solver.start(module, figure([ball()], { tissue: JELLY, capsules: finger(0.4) }));
    solver.step(STANDING, finger(0.4), STEP, true);
    const before = shown(solver);
    for (let count = 0; count <= 60; count += 1) solver.step(STANDING, finger(Math.max(0.115, 0.2 - count * 0.005)), STEP);
    const after = shown(solver);
    const vertices = [...solver.parts[0]!.vertices];
    const side = (way: (point: [number, number, number]) => number): number => vertices.reduce((best, vertex) => (way(before(vertex)) > way(before(best)) ? vertex : best));
    const near = side(([x]) => x);
    expect(after(near)[0]).toBeLessThan(before(near)[0] - 0.005);
    const grown = vertices.filter(vertex => Math.hypot(...after(vertex)) > Math.hypot(...before(vertex)) + 0.0005);
    expect(grown.length).toBeGreaterThan(0);
  });

  /** Three layers of hair hanging straight down, from 3 cm in front of a wall of skin to 3 cm inside it. */
  const LAYERS = [0.03, -0.01, -0.03];
  const hair = (): MeshShape => {
    const points = LAYERS.flatMap(z => Array.from({ length: 40 }, (_, at) => [(at % 4) * 0.02 - 0.03, 0.1 - Math.floor(at / 4) * 0.02, z]));
    const index = LAYERS.flatMap((_, layer) => Array.from({ length: 9 * 3 }, (_, at) => {
      const corner = layer * 40 + Math.floor(at / 3) * 4 + at % 3;
      return [corner, corner + 1, corner + 4, corner + 1, corner + 5, corner + 4];
    }).flat());
    return { ...held(points.flat(), [0, 0, 1], 0), cloth: null,
      drape: { free: new Float32Array(points.length).fill(1), index: Uint32Array.from(index), settings: { gap: 0.003, layer: 0.022 } } };
  };
  const wall = (): PlainShape => held(Array.from({ length: 400 }, (_, at) => [(at % 20) * 0.02 - 0.19, Math.floor(at / 20) * 0.02 - 0.2, 0]).flat(), [0, 0, 1], 0);

  it('lifts hair off her skin and keeps its layers in order', async () => {
    const solver = await Solver.start(module, figure([hair()], { surface: wall() }));
    for (let count = 0; count < 5; count += 1) solver.step(STANDING, NOWHERE, STEP);
    const at = shown(solver);
    for (let point = 0; point < 40; point += 1) {
      const [front, middle, back] = [0, 1, 2].map(layer => at(layer * 40 + point)[2]) as [number, number, number];
      expect(front).toBeCloseTo(0.03, 5);
      expect(middle).toBeLessThan(front);
      expect(back).toBeLessThan(middle);
      expect(back).toBeGreaterThan(0.0025);
    }
  });

  it('presses hair and soft skin under a hand, and lets them come back', async () => {
    const meshes = [ball(), hair()];
    const skin = held([...meshes[0]!.positions], [0, 0, 1], 1);
    const solver = await Solver.start(module, figure(meshes, { tissue: JELLY, surface: { ...skin, normals: Float32Array.from(skin.positions, value => value / RADIUS) } }));
    const touch = [0, 0, 1, 0, 0, -1] as const;
    const front = [...meshes[0]!.soft.keys()].reduce((best, vertex) => (meshes[0]!.positions[vertex * 3 + 2]! > meshes[0]!.positions[best * 3 + 2]! ? vertex : best));
    solver.step(STANDING, NOWHERE, STEP, true);
    const before = shown(solver)(front)[2];
    for (let count = 0; count < 60; count += 1) solver.step(STANDING, NOWHERE, STEP, false, touch);
    expect(shown(solver)(front)[2]).toBeLessThan(before - 0.005);
    for (let count = 0; count < 120; count += 1) solver.step(STANDING, NOWHERE, STEP);
    expect(shown(solver)(front)[2]).toBeCloseTo(before, 3);
    // A finger beside her touches nothing.
    for (let count = 0; count < 30; count += 1) solver.step(STANDING, NOWHERE, STEP, false, [0.5, 0, 1, 0, 0, -1]);
    expect(shown(solver)(front)[2]).toBeCloseTo(before, 3);
  });

  it('pushes hanging cloth back under a hand, no further the longer it stays, and lets it swing back', async () => {
    const lying = sheet();
    const hanging = { ...lying, positions: lying.positions.map((_, at) => (at % 3 === 1 ? 1 - lying.positions[at + 1]! : at % 3 === 2 ? 0 : lying.positions[at]!)) };
    const solver = await Solver.start(module, figure([hanging]));
    const touch = [0, 0.6, 1, 0, 0, -1] as const;
    const pressed = 8 * SIDE + 5;
    const after = (steps: number, hand: typeof touch | null): number => {
      for (let count = 0; count < steps; count += 1) solver.step(STANDING, NOWHERE, STEP, false, hand);
      return shown(solver)(pressed)[2];
    };
    expect(after(60, null)).toBeCloseTo(0, 2);
    const soon = after(60, touch);
    expect(soon).toBeLessThan(-0.01);
    expect(after(240, touch)).toBeGreaterThan(soon - 0.02);
    expect(Math.abs(after(300, null))).toBeLessThan(0.01);
  });

  it('refuses a garment that points at vertices it does not have', async () => {
    const broken = sheet();
    broken.cloth!.index[0] = 5000;
    await expect(Solver.start(module, figure([broken]))).rejects.toThrow('vertices it does not have');
  });
});
