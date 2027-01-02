import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bone, BufferAttribute, CylinderGeometry, MeshBasicMaterial, Ray, SkinnedMesh, Vector3, type BufferGeometry } from 'three';
import { VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import { loadModel, type LoadedModel } from '../load-model.js';
import { companionModel } from '../model-fixture.js';
import { Physics, type Engine } from './physics.js';
import { parsePhysicsPlan } from './plan.js';
import { Solver } from './solver.js';
import type { FromWorker, ToWorker } from './worker.js';

const module = readFileSync(join(import.meta.dirname, 'solver.wasm'));
const STEP = 1 / 60;
const ROLES = { Skin: 'skin', Skirt: 'cloth' };
const PLAN = {
  schema: 'psfn.physics/1', springs: [] as number[],
  garments: [{ material: 'Skirt', loose: [{ bone: 'hips', from: 0, to: 0.1 }], settings: { reach: 0.3 } }],
};

/** The solver without a worker around it. Answers when `deliver` is called. */
class Beside implements Engine {
  onmessage: Engine['onmessage'] = null;
  onerror: Engine['onerror'] = null;
  ended = false;
  broken = false;
  milliseconds = 1;
  readonly asked: ToWorker[] = [];
  private solver: Solver | null = null;
  postMessage(message: ToWorker): void {
    this.asked.push(message);
    if (message.kind === 'build') void this.deliver();
  }
  async deliver(): Promise<void> {
    const message = this.asked.shift();
    if (!message) return;
    if (this.broken) { this.answer({ kind: 'failed', reason: 'broken' }); return; }
    if (message.kind === 'build') {
      const solver = this.solver = await Solver.start(module, message.figure);
      this.answer({ kind: 'built', parts: solver.parts, points: solver.points });
      return;
    }
    const { dt, settle, rate, touch, seat, generation, tick, kind: _, ...arrays } = message;
    this.solver!.rate = rate;
    const moved = this.solver!.step(arrays.bones, arrays.capsules, dt, settle, touch, seat);
    arrays.results.forEach(({ positions, normals }, part) => { this.solver!.read(part, positions, normals); });
    this.answer({ kind: 'stepped', generation, tick, moved, milliseconds: this.milliseconds, ...arrays });
  }
  terminate(): void { this.ended = true; }
  private answer(data: FromWorker): void { this.onmessage?.({ data } as MessageEvent<FromWorker>); }
}

/** The fixture figure with a body around her hips and a skirt around that. */
async function dressed(plan: object = PLAN): Promise<{ model: LoadedModel; vrm: VRM; skirt: BufferGeometry; skin: BufferGeometry }> {
  const model = await loadModel(companionModel(), new AbortController().signal);
  const vrm = model.vrm!;
  const hips = vrm.humanoid.getRawBoneNode('hips')!;
  const soft = new Bone();
  hips.add(soft);
  const other = new Bone();
  hips.add(other);
  vrm.scene.updateMatrixWorld(true);
  const tube = (name: string, top: number, bottom: number, height: number, bone: number): SkinnedMesh => {
    const geometry = new CylinderGeometry(top, bottom, height, 24, 8, true).translate(0, 1 - height / 2, 0);
    const { count } = geometry.attributes.position!;
    geometry.setAttribute('skinIndex', new BufferAttribute(Uint16Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : bone)), 4));
    geometry.setAttribute('skinWeight', new BufferAttribute(Float32Array.from({ length: count * 4 }, (_, at) => (at % 4 ? 0 : 1)), 4));
    return new SkinnedMesh(geometry, Object.assign(new MeshBasicMaterial(), { name }));
  };
  const [skin, skirt] = [tube('Skin', 0.1, 0.1, 0.5, 1), tube('Skirt', 0.12, 0.25, 0.3, 0)];
  const { Skeleton, Matrix4 } = await import('three');
  const bones = [other, soft];
  const skeleton = new Skeleton(bones, bones.map(bone => bone.matrixWorld.clone().invert()));
  for (const mesh of [skin, skirt]) { vrm.scene.add(mesh); mesh.bind(skeleton, new Matrix4()); }
  vrm.scene.updateMatrixWorld(true);
  model.gltf.parser.json.extras = { psfnPhysics: plan };
  vi.spyOn(model.gltf.parser, 'getDependency').mockImplementation((_, node) => Promise.resolve(node === 900 ? soft : node === 901 ? other : new Bone()));
  return { model, vrm, skirt: skirt.geometry, skin: skin.geometry };
}
const copy = (geometry: BufferGeometry): Float32Array => Float32Array.from(geometry.attributes.position!.array);
const farthest = (one: Float32Array, other: Float32Array): number => one.reduce((most, value, at) => Math.max(most, Math.abs(value - other[at]!)), 0);

async function start(plan?: object, engine = new Beside()) {
  const figure = await dressed(plan);
  const rest = copy(figure.skirt);
  const physics = (await Physics.from(figure.model.gltf, figure.vrm, ROLES, 1, () => engine))!;
  return { ...figure, rest, engine, physics };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('Physics', () => {
  it('moves loose cloth and holds its seam', async () => {
    const { physics, engine, skirt, rest } = await start();
    physics.advance(STEP, false);
    await engine.deliver();
    const now = copy(skirt);
    expect(farthest(now, rest)).toBeGreaterThan(0.01);
    expect([...now.slice(0, 24 * 3)]).toEqual([...rest.slice(0, 24 * 3)]);
  });

  it('lets a skirt lie on what she sits on', async () => {
    const lowest = async (springs: readonly number[]): Promise<number> => {
      const { physics, engine, skirt } = await start({ ...PLAN, springs });
      // Its rim would hang at 0.7 metres.
      physics.seat = [0, 0.4, 0, 0, 0, 0, 1, 1, 0.4, 1, 1];
      for (let step = 0; step < 90; step += 1) { physics.advance(STEP, false); await engine.deliver(); }
      const now = copy(skirt);
      return Math.min(...now.filter((_, at) => at % 3 === 1));
    };
    expect(await lowest([901])).toBeGreaterThan(0.8);
  });

  it('leaves what a hand carries to the hand', async () => {
    const figure = await dressed();
    const carrier = figure.vrm.humanoid.getRawBoneNode('leftHand')!;
    const hips = figure.vrm.humanoid.getRawBoneNode('hips')!;
    figure.vrm.scene.traverse((node) => {
      if (!(node instanceof SkinnedMesh)) return;
      const [first] = node.skeleton.bones;
      if (first?.parent === hips) carrier.attach(first);
    });
    const engine = new Beside();
    const rest = copy(figure.skirt);
    const physics = await Physics.from(figure.model.gltf, figure.vrm, ROLES, 1, () => engine);
    physics!.advance(STEP, false);
    await engine.deliver();
    expect(farthest(copy(figure.skirt), rest)).toBeLessThan(1e-5);
  });

  it('asks for one step at a time and catches up on the time that passed', async () => {
    const { physics, engine } = await start();
    physics.advance(STEP, false);
    physics.advance(0.01, false);
    physics.advance(0.01, false);
    expect(engine.asked).toHaveLength(1);
    await engine.deliver();
    physics.advance(0.01, false);
    expect(engine.asked[0]).toMatchObject({ kind: 'step', settle: false });
    expect((engine.asked[0] as { dt: number }).dt).toBeCloseTo(0.03);
  });

  it('gives a figure that keeps still the shape from her file, even when an answer comes late', async () => {
    const { physics, engine, skirt, rest } = await start();
    physics.advance(STEP, false);
    await engine.deliver();
    physics.advance(STEP, false);
    physics.advance(STEP, true);
    await engine.deliver();
    expect(farthest(copy(skirt), rest)).toBe(0);
    expect(physics.moving).toBe(false);
    physics.advance(STEP, false);
    expect(engine.asked[0]).toMatchObject({ settle: true });
  });

  it('lets everything follow the bones once the solver fails', async () => {
    const complaint = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { physics, engine, skirt, rest } = await start();
    physics.advance(STEP, false);
    await engine.deliver();
    engine.broken = true;
    physics.advance(STEP, false);
    await engine.deliver();
    expect(farthest(copy(skirt), rest)).toBe(0);
    expect(engine.ended).toBe(true);
    expect(complaint).toHaveBeenCalledOnce();
    physics.advance(STEP, false);
    expect(engine.asked).toHaveLength(0);
  });

  const steps = (engine: Beside) => engine.asked.flatMap(message => (message.kind === 'step' ? [message] : []));

  it('asks anew when an answer does not come, and drops it when it comes after all', async () => {
    const { physics, engine, skirt, rest } = await start();
    for (const _ of [1, 2, 3]) { physics.advance(STEP, false); await engine.deliver(); }
    for (let count = 0; count < 20; count += 1) physics.advance(STEP, false);
    expect(steps(engine)).toHaveLength(1);
    for (let count = 0; count < 20; count += 1) physics.advance(STEP, false);
    const [late, newer] = steps(engine);
    expect(newer!.tick).toBeGreaterThan(late!.tick);
    expect(newer!.bones).not.toBe(late!.bones);
    const before = copy(skirt);
    expect(farthest(before, rest)).toBeGreaterThan(0.01);
    await engine.deliver();
    expect(farthest(copy(skirt), before)).toBe(0);
    // It is not taken for the answer that is still awaited, either.
    physics.advance(STEP, false);
    expect(steps(engine)).toEqual([newer]);
    await engine.deliver();
    expect(farthest(copy(skirt), before)).toBeGreaterThan(0);
    physics.advance(STEP, false);
    expect(steps(engine)).toHaveLength(1);
  });

  it('gives her springs back when the solver falls silent, but not because of a single answer that is missing', async () => {
    const complaint = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { physics, engine, skirt, rest } = await start();
    physics.advance(STEP, false);
    await engine.deliver();
    const silent = (seconds: number): void => { for (let time = 0; time < seconds; time += STEP) physics.advance(STEP, false); };
    for (let round = 0; round < 6; round += 1) {
      silent(1);
      while (engine.asked.length > 0) await engine.deliver();
    }
    expect(engine.ended).toBe(false);
    silent(3);
    expect(engine.ended).toBe(true);
    expect(farthest(copy(skirt), rest)).toBe(0);
    expect(physics.busy).toBe(false);
    expect(complaint).toHaveBeenCalledOnce();
  });

  it('waits longer for the first folds, and does not count the time in which nothing was drawn', async () => {
    const { physics, engine } = await start();
    for (let time = 0; time < 4; time += STEP) physics.advance(STEP, false);
    expect(steps(engine)).toHaveLength(1);
    await engine.deliver();
    physics.advance(STEP, false);
    for (let count = 0; count < 5; count += 1) physics.advance(60, false);
    expect(steps(engine)).toHaveLength(1);
    expect(engine.ended).toBe(false);
  });

  it('does not wear what was computed before she was put somewhere else', async () => {
    const { physics, engine, skirt, rest } = await start();
    physics.advance(STEP, false);
    await engine.deliver();
    physics.advance(STEP, false);
    // As when she is put down in another place: still for a moment, and on at once.
    physics.advance(0, true);
    physics.advance(STEP, false);
    await engine.deliver();
    expect(farthest(copy(skirt), rest)).toBe(0);
    physics.advance(STEP, false);
    expect(steps(engine)).toMatchObject([{ settle: true }]);
    await engine.deliver();
    expect(farthest(copy(skirt), rest)).toBeGreaterThan(0.01);
  });

  it.each([[60, 2], [30, 2], [25, 1], [15, 1]])('spares time at %i pictures a second by asking for one of %i, and nobody sees it change', async (rate, span) => {
    const { physics, engine, skirt, vrm } = await start();
    const hips = vrm.humanoid.getRawBoneNode('hips')!;
    const asked: { dt: number; frame: number }[] = [];
    let frame = 0;
    let drawn = copy(skirt);
    const swing = async (count: number): Promise<number[]> => {
      const moves: number[] = [];
      for (const end = frame + count; frame < end; frame += 1) {
        hips.position.x = 0.1 * Math.sin(frame * 6 / rate);
        vrm.scene.updateMatrixWorld(true);
        physics.advance(1 / rate, false);
        // What is drawn now, before the next answer comes.
        const before = drawn;
        drawn = copy(skirt);
        moves.push(farthest(drawn, before));
        asked.push(...steps(engine).map(({ dt }) => ({ dt, frame })));
        await engine.deliver();
      }
      return moves;
    };
    await swing(63);
    const usual = Math.max(...await swing(126));
    physics.spare = true;
    const from = frame;
    const down = await swing(126);
    physics.spare = false;
    const until = frame;
    const back = await swing(126);
    const sparing = asked.filter(step => step.frame > from && step.frame < until);
    expect(sparing).toHaveLength(span === 2 ? 62 : 125);
    for (const { dt } of sparing) expect(dt).toBeCloseTo(span / rate);
    expect(asked.filter(step => step.frame > until + 1)).toHaveLength(124);
    // Cloth never waits for a picture and then jumps.
    expect(usual).toBeGreaterThan(0.002);
    for (const moves of [down, back]) {
      expect(Math.min(...moves)).toBeGreaterThan(0.0005);
      expect(Math.max(...moves)).toBeLessThan(usual * 1.5);
    }
  });

  it('ends a solver that cannot be built', async () => {
    const engine = new Beside();
    engine.broken = true;
    await expect(start(PLAN, engine)).rejects.toThrow('broken');
    expect(engine.ended).toBe(true);
  });

  it('does not wait forever for a solver that stays silent', async () => {
    const figure = await dressed();
    vi.useFakeTimers();
    const engine = new Beside();
    engine.deliver = () => Promise.resolve();
    const started = expect(Physics.from(figure.model.gltf, figure.vrm, ROLES, 1, () => engine)).rejects.toThrow('did not answer');
    await vi.runAllTimersAsync();
    await started;
    expect(engine.ended).toBe(true);
    vi.useRealTimers();
  });

  it('swings soft skin and what is worn over it', async () => {
    const { physics, engine, vrm, skin } = await start({ ...PLAN, garments: [], tissue: { nodes: [900], settings: { reach: 0.03 } } });
    const rest = copy(skin);
    physics.advance(STEP, false);
    await engine.deliver();
    expect(farthest(copy(skin), rest)).toBeLessThan(0.0005);
    for (let count = 1; count < 8; count += 1) {
      vrm.humanoid.getRawBoneNode('hips')!.position.add(new Vector3(0.02, 0, 0));
      vrm.scene.updateMatrixWorld(true);
      physics.advance(STEP, false);
      await engine.deliver();
    }
    expect(farthest(copy(skin), rest)).toBeGreaterThan(0.005);
  });

  it('hands the finger on her to the solver, and nothing while there is none', async () => {
    const { physics, engine } = await start();
    physics.advance(STEP, false, new Ray(new Vector3(0, 1, 2), new Vector3(0, 0, -1)));
    expect(engine.asked[0]).toMatchObject({ touch: [0, 1, 2, 0, 0, -1] });
    await engine.deliver();
    physics.advance(STEP, false);
    expect(engine.asked[0]).toMatchObject({ touch: null });
  });

  it('dresses a figure whose file counts in centimetres', async () => {
    const figure = await dressed();
    const rest = copy(figure.skirt);
    figure.vrm.scene.traverse((node) => {
      if (!(node instanceof SkinnedMesh) || !['Skin', 'Skirt'].includes((node.material as MeshBasicMaterial).name)) return;
      node.geometry.scale(100, 100, 100);
      if ((node.material as MeshBasicMaterial).name === 'Skirt') for (const inverse of node.skeleton.boneInverses) inverse.scale(new Vector3(0.01, 0.01, 0.01));
    });
    const engine = new Beside();
    const physics = (await Physics.from(figure.model.gltf, figure.vrm, ROLES, 1, () => engine))!;
    physics.advance(STEP, false);
    await engine.deliver();
    const metres = copy(figure.skirt).map(value => value / 100);
    expect(farthest(metres, rest)).toBeGreaterThan(0.01);
    expect(farthest(metres, rest)).toBeLessThan(0.05);
    expect(farthest(metres.slice(0, 24 * 3), rest.slice(0, 24 * 3))).toBeLessThan(1e-5);
  });

  it('takes larger steps on a slow device, and gives the springs back where that does not help', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const figure = await dressed({ ...PLAN, springs: [900] });
    const soft = await figure.model.gltf.parser.getDependency('node', 900) as Bone;
    const joint = new VRMSpringBoneJoint(soft, null);
    figure.vrm.springBoneManager!.addJoint(joint);
    const engine = new Beside();
    const physics = (await Physics.from(figure.model.gltf, figure.vrm, ROLES, 1, () => engine))!;
    expect(figure.vrm.springBoneManager!.joints.has(joint)).toBe(false);
    engine.milliseconds = 40;
    const rates = new Set<number>();
    for (let count = 0; count < 300 && !engine.ended; count += 1) {
      physics.advance(1 / 20, false);
      const [asked] = engine.asked;
      if (asked?.kind === 'step') rates.add(asked.rate);
      await engine.deliver();
    }
    expect([...rates]).toEqual([240, 160, 110]);
    expect(engine.ended).toBe(true);
    expect(figure.vrm.springBoneManager!.joints.has(joint)).toBe(true);
    expect(warned).toHaveBeenCalledOnce();
  });

  it('leaves a figure alone whose file says nothing', async () => {
    const { model, vrm } = await dressed({});
    expect(await Physics.from(model.gltf, vrm, ROLES, 1, () => new Beside())).toBeNull();
  });
});

describe('parsePhysicsPlan', () => {
  it('keeps what it understands and drops the rest', () => {
    const plan = parsePhysicsPlan({ psfnPhysics: {
      ...PLAN, springs: [3, 'x', 1.5], limbs: { hips: 0.01, chest: 'wide' }, breeze: [1, 2],
      garments: [...PLAN.garments, { material: 'Nothing loose' }, 7], hair: [{ material: 'Hair', free: [{ bone: 'head', from: 0, to: 0.1 }], settings: { gap: 0.03 } }, { material: 'Bald' }], tissue: { nodes: [4], full: 0, settings: { cell: 0, reach: -1 } },
    } })!;
    expect(plan).toMatchObject({ springs: [3], limbs: { hips: 0.01 }, breeze: [0, 0, 0], tissue: { nodes: [4], full: 0.05, settings: { cell: 0.01, reach: 0 } } });
    expect(plan.hair).toEqual([expect.objectContaining({ material: 'Hair', thick: 0.015, settings: { gap: 0.03, layer: expect.closeTo(0.035, 5) as number } })]);
    expect(plan.garments.map(({ material }) => material)).toEqual(['Skirt']);
    expect(plan.garments[0]!.settings).toMatchObject({ reach: 0.3, gravity: 9.81 });
  });

  it.each([undefined, null, {}, { psfnPhysics: { ...PLAN, schema: 'psfn.physics/2' } }])('is null for %j', (extras) => {
    expect(parsePhysicsPlan(extras)).toBeNull();
  });
});
