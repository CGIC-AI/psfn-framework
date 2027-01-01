import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SkinnedMesh, Vector3, type BufferGeometry, type Material, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { Contact } from '../contact/contact.js';
import type { Shell } from '../contact/shell.js';
import { loadModel } from '../load-model.js';
import type { AvatarPackage, Outfit } from '../sidecars/index.js';
import { changed, edit, opened, SAMPLE, sampleFiles, sealed, type Files } from '../sidecars/sample-fixture.js';
import { FitCheck } from './fit.js';
import { Wardrobe, type WardrobePort } from './index.js';

type Json = Record<string, unknown>;
const read = (name: string): Uint8Array => readFileSync(join(import.meta.dirname, SAMPLE, name));
interface Pose { readonly turns: Readonly<Record<string, readonly [number, number, number, number]>>; readonly hips: readonly [number, number, number] }
/** Those of the fit matrix. */
const { POSE_NAMES, poseOf } = createRequire(import.meta.url)(join(import.meta.dirname, SAMPLE, '../tools/fit/poses.mjs')) as { readonly POSE_NAMES: readonly string[]; readonly poseOf: (name: string) => Pose };
let whole: Files;
let sample: AvatarPackage;
beforeAll(async () => { whole = await sealed(sampleFiles(read)); sample = await opened(whole); });

interface Stage { readonly vrm: VRM; readonly wardrobe: Wardrobe; readonly port: { dress: WardrobePort['dress']; refit: WardrobePort['refit'] } }
async function stage(avatar = sample): Promise<Stage> {
  const { vrm } = await loadModel(avatar.model, new AbortController().signal);
  const port: Stage['port'] = { dress: () => Promise.resolve(), refit: (swap) => { swap(); return Promise.resolve(); } };
  return { vrm: vrm!, port, wardrobe: new Wardrobe(vrm!, avatar, { dress: (...given) => port.dress(...given), refit: swap => port.refit(swap) }) };
}
const meshOf = (vrm: VRM, material: string): SkinnedMesh => {
  let found: SkinnedMesh | undefined;
  vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh && (object.material as Material).name === material) found = object; });
  return found!;
};
/** Triangles that are drawn. */
const shown = (mesh: SkinnedMesh): number => {
  const { array } = mesh.geometry.index!;
  let count = 0;
  for (let at = 0; at < array.length; at += 3) if (array[at] !== array[at + 1]) count += 1;
  return mesh.visible ? count : 0;
};
const points = ({ geometry }: { readonly geometry: BufferGeometry }): number[] => [...geometry.getAttribute('position').array];
/** Everything about her that a change touches. */
const look = ({ vrm, wardrobe }: Stage): unknown => {
  const meshes: unknown[] = [];
  vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh) meshes.push([object.name, object.visible, points(object), [...object.geometry.index!.array]]); });
  return { meshes, outfit: wardrobe.outfit, children: vrm.scene.children.map(({ name }) => name) };
};

describe('clothes', () => {
  it('hang on her live skeleton, bone for bone', async () => {
    const { vrm, wardrobe } = await stage();
    await wardrobe.putOn('jacket');
    const jacket = meshOf(vrm, 'Jacket');
    expect(jacket.skeleton).toBe(meshOf(vrm, 'Jumper').skeleton);
    // Its own list of bones is in another order. The cuff has to go where her hand takes it.
    const { skinIndex, skinWeight, position } = jacket.geometry.attributes;
    const places = Array.from({ length: position!.count }, (_, at) => position!.getX(at));
    const cuff = places.indexOf(Math.max(...places));
    const carriers = [0, 1, 2, 3].filter(at => skinWeight!.getComponent(cuff, at) > 0.01).map(at => jacket.skeleton.bones[skinIndex!.getComponent(cuff, at)]!.name);
    expect(carriers.every(name => name.startsWith('left') && /Arm|Hand/u.test(name))).toBe(true);
    const place = (): Vector3 => jacket.localToWorld(jacket.getVertexPosition(cuff, new Vector3()));
    const before = place();
    vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.z = 1;
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    expect(place().y - before.y).toBeGreaterThan(0.2);
  });

  it('take the place of what was worn there, and nothing else', async () => {
    const { wardrobe } = await stage();
    await wardrobe.putOn('jacket');
    await wardrobe.putOn('dungarees');
    await wardrobe.putOn('jacket');
    expect([...wardrobe.outfit.garments].sort()).toEqual(['dungarees', 'jacket']);
    await wardrobe.takeOff('jacket');
    expect(wardrobe.outfit.garments).toEqual(['dungarees']);
    await expect(wardrobe.putOn('cape')).rejects.toThrow('there is no garment "cape"');
    expect(wardrobe.outfit.garments).toEqual(['dungarees']);
  });

  it('hide what lies below as a union, in whatever order they come and go', async () => {
    const [one, other] = [await stage(), await stage()];
    const counts = ({ vrm }: Stage): number[] => ['Jumper', 'Knit', 'Skirt', 'Tights'].map(name => shown(meshOf(vrm, name)));
    const bare = counts(one);
    await one.wardrobe.putOn('jacket');
    const jacket = counts(one);
    await one.wardrobe.putOn('dungarees');
    const both = counts(one);
    await other.wardrobe.putOn('dungarees');
    const dungarees = counts(other);
    await other.wardrobe.putOn('jacket');
    expect(counts(other)).toEqual(both);
    expect(jacket[0]).toBeLessThan(bare[0]!);
    expect(jacket.slice(1)).toEqual(bare.slice(1));
    expect(dungarees[2]).toBe(0);
    // The regions of the two do not overlap, so both hide as much as each hides alone.
    expect(bare[0]! - both[0]!).toBe(2 * bare[0]! - jacket[0]! - dungarees[0]!);
    await one.wardrobe.takeOff('jacket');
    expect(counts(one)).toEqual(dungarees);
    await one.wardrobe.takeOff('dungarees');
    expect(counts(one)).toEqual(bare);
  });

  it('hide nothing when light passes them', async () => {
    const files = new Map(whole);
    files.set('garments/jacket.glb', changed(files.get('garments/jacket.glb')!, (one) => { (one.materials as Json[])[0]!.alphaMode = 'BLEND'; }));
    edit(files, 'sidecars/outfits.json', (one) => { (one.garments as Json[])[0]!.covers = []; });
    const avatar = await opened(await sealed(files));
    // Even if a package came by this check.
    const entry = { ...avatar.sidecars.outfits!.garments[0]!, covers: ['sleeves', 'chest'] };
    const { vrm, wardrobe } = await stage({ ...avatar, sidecars: { ...avatar.sidecars, outfits: { ...avatar.sidecars.outfits!, garments: [entry] } } });
    const before = shown(meshOf(vrm, 'Jumper'));
    await wardrobe.putOn('jacket');
    expect(shown(meshOf(vrm, 'Jumper'))).toBe(before);
  });

  it('never leave her without the jumper, tights and boots she always wears, not even between two pictures', async () => {
    const one = await stage();
    const seen: string[][] = [];
    const dressed = (): string[] => one.vrm.scene.children.flatMap(object => (object instanceof SkinnedMesh && object.visible ? [(object.material as Material).name] : []));
    one.port.refit = (swap) => { seen.push(dressed()); swap(); seen.push(dressed()); return Promise.resolve(); };
    for (const garments of [['jacket'], ['dungarees'], ['jacket', 'dungarees'], []]) await one.wardrobe.wear({ garments });
    expect(seen).toHaveLength(8);
    for (const names of seen) expect(names).toEqual(expect.arrayContaining(['Jumper', 'Tights']));
    // The skirt goes only in the same moment in which the dungarees come.
    for (const at of [0, 1, 2, 7]) expect(seen[at]).toContain('Skirt');
  });
});

describe('a change that fails', () => {
  it.each<[string, (one: Stage) => void, Partial<Outfit>]>([
    ['while new clothes are made ready', ({ port }) => { port.dress = () => Promise.reject(new Error('lost')); }, { garments: ['jacket'] }],
    ['after she was changed', ({ port }) => { let calls = 0; port.refit = (swap) => { swap(); calls += 1; return calls === 1 ? Promise.reject(new Error('lost')) : Promise.resolve(); }; }, { garments: ['jacket'], shape: { build: 1 } }],
    ['and the way back as well', ({ port }) => { port.refit = (swap) => { swap(); return Promise.reject(new Error('lost')); }; }, { garments: [], shape: { build: -1 } }],
    ['before she was changed', ({ port }) => { port.refit = () => Promise.reject(new Error('lost')); }, { garments: ['jacket'] }],
  ])('%s leaves her as she was', async (_, spoil, next) => {
    const one = await stage();
    await one.wardrobe.wear({ garments: ['dungarees'], shape: { shoulders: 0.5 } });
    const before = look(one);
    const { dress, refit } = one.port;
    spoil(one);
    await expect(one.wardrobe.wear(next)).rejects.toThrow('lost');
    expect(look(one)).toEqual(before);
    Object.assign(one.port, { dress, refit });
    await one.wardrobe.wear({ garments: ['jacket'] });
    expect(one.wardrobe.outfit.garments).toEqual(['jacket']);
  });

  it('frees what it had loaded, and leaves her skeleton alone', async () => {
    const one = await stage();
    const freed: Object3D[] = [];
    const gone = vi.fn();
    one.port.dress = (root) => { freed.push(root); root.traverse((object) => { if (object instanceof SkinnedMesh) object.geometry.addEventListener('dispose', gone); }); return Promise.reject(new Error('lost')); };
    const bones = vi.spyOn(meshOf(one.vrm, 'Jumper').skeleton, 'dispose');
    await expect(one.wardrobe.putOn('dungarees')).rejects.toThrow('lost');
    expect(freed).toHaveLength(1);
    expect(gone).toHaveBeenCalledTimes(2);
    expect(bones).not.toHaveBeenCalled();
  });

  it('because it does not fit her build changes nothing, and because she has left neither', async () => {
    const files = new Map(whole);
    edit(files, 'sidecars/outfits.json', (one) => {
      (one.garments as { shapes: Json }[])[0]!.shapes = { build: { min: -0.5, max: 0.5, morph: 'build' } };
    });
    const one = await stage(await opened(await sealed(files)));
    await one.wardrobe.wear({ shape: { build: 0.5 } });
    await one.wardrobe.putOn('jacket');
    const before = look(one);
    await expect(one.wardrobe.wear({ shape: { build: 0.6 } })).rejects.toThrow('"jacket" does not fit when "build" is 0.6');
    await expect(one.wardrobe.wear({ shape: { shoulders: 0.1 } })).rejects.toThrow('"jacket" does not fit');
    await expect(one.wardrobe.wear({ shape: { build: 2 } })).rejects.toThrow('goes from -1 to 1');
    expect(look(one)).toEqual(before);
    one.wardrobe.dispose();
    await expect(one.wardrobe.takeOff('jacket')).rejects.toThrow('She has left.');
    expect(look(one)).toEqual(before);
  });
});

describe('sliders', () => {
  it('move body and clothes together, and come back to the same numbers', async () => {
    const { vrm, wardrobe } = await stage();
    await wardrobe.wear({ garments: ['jacket', 'dungarees'] });
    const meshes = ['Jumper', 'Knit', 'Tights', 'Jacket', 'Denim'].map(name => meshOf(vrm, name));
    const rest = meshes.map(points);
    const face = points(meshOf(vrm, 'Skin'));
    await wardrobe.wear({ shape: { build: 1 } });
    const wide = meshes.map(points);
    meshes.forEach((_, at) => { expect(Math.max(...wide[at]!.map((value, i) => Math.abs(value - rest[at]![i]!)))).toBeGreaterThan(0.003); });
    await wardrobe.wear({ shape: { build: 0.5 } });
    meshes.map(points).forEach((half, at) => { half.forEach((value, i) => { if (Math.abs(value * 2 - rest[at]![i]! - wide[at]![i]!) > 1e-5) throw new Error('not half way'); }); });
    await wardrobe.wear({ shape: {} });
    expect(meshes.map(points)).toEqual(rest);
    expect(points(meshOf(vrm, 'Skin'))).toEqual(face);
  });

  it('give new clothes the shape she already has', async () => {
    const [one, other] = [await stage(), await stage()];
    await one.wardrobe.wear({ shape: { build: 0.8 } });
    await one.wardrobe.putOn('jacket');
    await other.wardrobe.putOn('jacket');
    await other.wardrobe.wear({ shape: { build: 0.8 } });
    expect(points(meshOf(one.vrm, 'Jacket'))).toEqual(points(meshOf(other.vrm, 'Jacket')));
  });
});

describe('springs and saved looks', () => {
  it('tunes within what the author allows, and goes back exactly', async () => {
    const { vrm, wardrobe } = await stage();
    const settings = (): number[][] => [...vrm.springBoneManager!.joints].map(({ settings: { stiffness, dragForce, gravityPower } }) => [stiffness, dragForce, gravityPower]);
    const before = settings();
    wardrobe.tune({ hair: { stiffness: 2 } });
    const tuned = settings();
    expect(tuned).not.toEqual(before);
    expect(tuned.filter((one, at) => one[0] !== before[at]![0]).length).toBeLessThan(before.length);
    wardrobe.tune({ hair: { stiffness: 2 } });
    expect(settings()).toEqual(tuned);
    expect(() => { wardrobe.tune({ hair: { stiffness: 1 }, skirt: { drag: 1.9 } }); }).toThrow('The drag of "skirt" goes from 0.5 to 1.8');
    expect(() => { wardrobe.tune({ wings: {} }); }).toThrow('There is no chain "wings"');
    expect(() => { wardrobe.tune({ hair: { drag: Number.NaN } }); }).toThrow('drag');
    expect(settings()).toEqual(tuned);
    wardrobe.tune({});
    expect(settings()).toEqual(before);
  });

  it('takes up a look that went through JSON, and refuses one for another rig or beyond the bounds as a whole', async () => {
    const [one, other] = [await stage(), await stage()];
    await one.wardrobe.wear(one.wardrobe.presets.find(({ id }) => id === 'sturdy')!);
    one.wardrobe.tune({ hair: { gravity: 2 } });
    const saved = JSON.parse(JSON.stringify(one.wardrobe.saved())) as Json;
    await other.wardrobe.assume(saved);
    expect(look(other)).toEqual(look(one));
    expect(other.wardrobe.saved()).toEqual(saved);
    for (const bad of [{ rigId: 'otherRig' }, { springs: { hair: { stiffness: 3 } } }, { garments: ['cape'] }, { extra: 1 }]) {
      await expect(other.wardrobe.assume({ ...saved, garments: [], ...bad })).rejects.toThrow();
      expect(other.wardrobe.saved()).toEqual(saved);
    }
  });
});

it('returns everything after 20 changes, also when they come all at once', async () => {
  const one = await stage();
  const start = look(one);
  const alive = new Set<object>();
  let most = 0;
  one.port.dress = (root) => {
    root.traverse((object) => {
      if (!(object instanceof SkinnedMesh)) return;
      for (const thing of [object.geometry as BufferGeometry, object.material as Material]) {
        alive.add(thing);
        thing.addEventListener('dispose', () => { alive.delete(thing); });
      }
    });
    most = Math.max(most, alive.size);
    return Promise.resolve();
  };
  const sets = [['jacket'], ['dungarees'], ['jacket', 'dungarees'], []];
  await Promise.all(Array.from({ length: 20 }, (_, at) => one.wardrobe.wear({ garments: sets[at % 4]!, shape: { build: at % 3 - 1 } })));
  await one.wardrobe.wear({ garments: [], shape: {} });
  expect(most).toBeGreaterThan(0);
  expect(most).toBeLessThanOrEqual(6);
  expect(alive.size).toBe(0);
  expect(look(one)).toEqual(start);
});

describe('fit', () => {
  it.each([-1, 0, 1])('keeps her own clothes below the others in every pose, with both sliders at %d', async (share) => {
    expect(POSE_NAMES).toEqual(expect.arrayContaining(['squat', 'crossed', 'overhead', 'twist']));
    const { vrm, wardrobe } = await stage();
    await wardrobe.wear({ garments: ['jacket', 'dungarees'], shape: { build: share, shoulders: share } });
    vrm.scene.updateMatrixWorld(true);
    const [jacket, dungarees] = ['jacket', 'dungarees'].map(name => [vrm.scene.getObjectByName(name)!]) as [Object3D[], Object3D[]];
    const own = ['Jumper', 'Knit', 'Tights'].map(name => meshOf(vrm, name));
    const checks = [new FitCheck(own, jacket), new FitCheck(own, dungarees), new FitCheck(dungarees, jacket)];
    for (const name of POSE_NAMES) {
      const { turns, hips } = poseOf(name);
      vrm.humanoid.resetNormalizedPose();
      for (const [bone, turn] of Object.entries(turns)) vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName)?.quaternion.set(...turn);
      vrm.humanoid.getNormalizedBoneNode('hips')!.position.set(...hips);
      vrm.humanoid.update();
      vrm.scene.updateMatrixWorld(true);
      for (const check of checks) {
        const { covered, worst } = check.measure();
        expect(covered).toBeGreaterThan(100);
        expect(worst, name).toBeLessThan(0.002);
      }
    }
  });

  it('notices a garment that is too tight', async () => {
    const { vrm, wardrobe } = await stage();
    await wardrobe.wear({ garments: ['jacket'] });
    vrm.scene.updateMatrixWorld(true);
    const jumper = meshOf(vrm, 'Jumper');
    const check = new FitCheck([jumper], [vrm.scene.getObjectByName('jacket')!]);
    expect(check.measure().worst).toBe(0);
    const { position, normal } = jumper.geometry.attributes;
    for (let at = 0; at < position!.count; at += 1) position!.setXYZ(at, position!.getX(at) + normal!.getX(at) * 0.025, position!.getY(at) + normal!.getY(at) * 0.025, position!.getZ(at) + normal!.getZ(at) * 0.025);
    expect(check.measure().worst).toBeGreaterThan(0.005);
  });
});

it('lets hands and hair learn her new outside from her points alone', async () => {
  const one = await stage();
  const arm = async (): Promise<number> => {
    one.vrm.scene.updateMatrixWorld(true);
    const { outside } = (await Contact.of(one.vrm, { ...sample.sidecars.body!.materials, Jacket: 'cloth', Denim: 'cloth', Buttons: 'metal' }, 1) as unknown as { readonly shell: Shell }).shell;
    // Her left upper arm is wide where it is highest.
    return Math.max(...outside.positions.filter((_, at) => at % 3 === 1 && Math.abs(outside.positions[at - 1]! - 0.3) < 0.02));
  };
  const before = await arm();
  await one.wardrobe.wear({ garments: ['jacket'], shape: { build: 1 } });
  expect(await arm()).toBeGreaterThan(before + 0.005);
});

it('the sparse figure stands, breathes and looks, without eyes that turn or lips that move', async () => {
  const avatar = await opened(await sealed(sampleFiles(read, 'sparse/')));
  const model = await loadModel(avatar.model, new AbortController().signal);
  const companion = await Companion.from(model, model.vrm!, { random: () => 0.5 });
  const wardrobe = new Wardrobe(model.vrm!, avatar, { dress: () => Promise.resolve(), refit: () => Promise.resolve() });
  expect([wardrobe.choices, wardrobe.sliders, wardrobe.presets]).toEqual([[], [], []]);
  const head = model.vrm!.humanoid.getRawBoneNode('head')!;
  const before = head.getWorldQuaternion(head.quaternion.clone());
  for (let step = 0; step < 120; step += 1) companion.advance(1 / 60, new Vector3(3, 1.4, 3), false);
  model.vrm!.scene.updateMatrixWorld(true);
  const now = head.getWorldQuaternion(head.quaternion.clone());
  expect(now.toArray().every(Number.isFinite)).toBe(true);
  expect(now.angleTo(before)).toBeGreaterThan(0.01);
});
