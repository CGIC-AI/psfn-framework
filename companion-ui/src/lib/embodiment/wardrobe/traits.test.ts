import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Mesh, Quaternion, Ray, Vector3, type BufferGeometry, type Object3D } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { seeded } from '../chance.js';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { triangleModel } from '../model-fixture.js';
import { missingIn, motionsOf, type AvatarPackage } from '../sidecars/index.js';
import { changed, edit, opened, SAMPLE, sampleFiles, sealed, type Files } from '../sidecars/sample-fixture.js';
import { Places, Wardrobe } from './index.js';

/* What the package of the sample says about her beside her model, on the figure that is shown. Each test changes a file of the package. */

type Json = Record<string, unknown>;
const read = (name: string): Uint8Array => readFileSync(join(import.meta.dirname, SAMPLE, name));
const signal = new AbortController().signal;
const STEP = 1 / 60;
const WATCHING = new Vector3(0, 1.45, 1.8);
let whole: Files;
beforeAll(() => { whole = sampleFiles(read); });

async function packed(change: (files: Files) => void = () => undefined, source = whole): Promise<AvatarPackage> {
  const files = new Map(source);
  change(files);
  return opened(await sealed(files));
}

/** She as the stage puts her together from her package. */
async function shown(avatar: AvatarPackage, { seed = 3, motions = false } = {}) {
  const model = await loadModel(avatar.model, signal);
  const vrm = model.vrm!;
  const dress = vi.fn(() => Promise.resolve());
  const shownAgain = vi.fn();
  const wardrobe = new Wardrobe(vrm, avatar, { dress, refit: (swap) => { swap(); return Promise.resolve(); } });
  const places = new Places(vrm, avatar.sidecars, { dress, changed: shownAgain });
  const companion = await Companion.from(model, vrm, { random: seeded(seed), traits: avatar.sidecars, places, contact: false });
  if (motions) await companion.learn(motionsOf(avatar), signal);
  const run = (seconds: number, each: () => void = () => undefined): void => {
    for (let step = 0; step < Math.round(seconds / STEP); step += 1) { companion.advance(STEP, WATCHING, false); each(); }
  };
  const weight = (name: string): number => vrm.expressionManager!.getExpression(name)?.weight ?? 0;
  return { vrm, companion, places, wardrobe, run, weight, dress, shownAgain };
}
const feel = (companion: Companion, expression: 'joy' | 'surprise'): void => {
  companion.react({ expression, intensity: 1, holdMs: 60_000 } as Parameters<Companion['react']>[0]);
};
/** What she says with her lips, without a sound of its own. */
const say = (companion: Companion, vowel: 'aa' | 'ou' | null, weight = 1): void => {
  companion.mouth.cue({ aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, ...(vowel && { [vowel]: weight }) });
};

describe('what a package says about her face', () => {
  it('shows a feeling with the expression it names', async () => {
    const usual = await shown(await packed());
    const other = await shown(await packed((files) => { edit(files, 'sidecars/expressions.json', (json) => { (json.aliases as Json).joy = 'surprised'; }); }));
    for (const { companion, run } of [usual, other]) { feel(companion, 'joy'); run(1.5); }
    expect([usual.weight('happy') > 0.8, usual.weight('surprised')]).toEqual([true, 0]);
    expect(other.weight('surprised')).toBeGreaterThan(0.8);
    // Only the small smile of her own is left there.
    expect(other.weight('happy')).toBeLessThan(0.2);
  });

  it('leaves as much of a smile on her lips while she speaks as it says, and at 0 smiles with cheeks and eyes alone', async () => {
    const lips = await Promise.all([0, 0.6, 1].map(async (share) => {
      const { companion, run, weight } = await shown(await packed((files) => { edit(files, 'sidecars/expressions.json', (json) => { json.lipsWhileTalking = share; }); }));
      feel(companion, 'joy');
      say(companion, null);
      run(1.5);
      expect(weight('happy'), 'the cheeks keep smiling').toBeGreaterThan(0.8);
      const closed = weight('happy (lips)');
      say(companion, 'aa');
      run(0.5);
      return [closed, weight('happy (lips)')] as const;
    }));
    expect(lips[0]![0]).toBeLessThan(0.01);
    expect(lips[1]![0]).toBeCloseTo(0.6 * 0.9, 1);
    expect(lips[2]![0]).toBeGreaterThan(0.85);
    // An open mouth takes its own room at any share, and nothing goes below 0.
    for (const [closed, open] of lips) { expect(open).toBeLessThanOrEqual(closed); expect(open).toBeGreaterThanOrEqual(0); }
  });

  it('lets a figure without vowels speak with what it names instead, and only such a figure', async () => {
    const vowels = { aa: { surprised: 0.5 }, ou: { surprised: 0.2, sad: 0.1 } };
    const words = { schema: 'psfn.sidecar.expressions/1', aliases: {}, vowels, lipsWhileTalking: 0.6 };
    const sparse = await packed((files) => {
      files.set('sidecars/expressions.json', new TextEncoder().encode(JSON.stringify(words)));
      edit(files, 'avatar.json', (json) => { (json.extensions as Json).expressions = 'sidecars/expressions.json'; });
    }, sampleFiles(read, 'sparse/'));
    expect(missingIn(sparse.names, sparse.sidecars).join()).not.toContain('mouth shapes');
    const her = await shown(sparse);
    say(her.companion, 'aa');
    her.run(0.2);
    expect(her.weight('surprised')).toBeCloseTo(0.5, 5);
    say(her.companion, 'ou', 0.5);
    her.run(0.2);
    expect([her.weight('surprised'), her.weight('sad')]).toEqual([expect.closeTo(0.1, 5), expect.closeTo(0.05, 5)]);
    feel(her.companion, 'surprise');
    say(her.companion, 'aa');
    her.run(1.5);
    expect(her.weight('surprised')).toBe(1);
    her.companion.react({ expression: 'neutral', intensity: 1, holdMs: 10 } as Parameters<Companion['react']>[0]);
    say(her.companion, null);
    her.run(4);
    expect(her.weight('surprised')).toBeCloseTo(0, 2);

    // Her own shapes go first where there are some.
    const full = await shown(await packed((files) => { edit(files, 'sidecars/expressions.json', (json) => { json.vowels = vowels; }); }));
    say(full.companion, 'aa');
    full.run(0.2);
    expect([full.weight('aa'), full.weight('surprised')]).toEqual([1, 0]);
  });

  it('refuses eyelids as a feeling or as a vowel', async () => {
    for (const [change, why] of [
      [(json: Json) => { (json.aliases as Json).joy = 'blink'; }, '"blink" shows no feeling'],
      [(json: Json) => { (json.aliases as Json).joy = 'aa'; }, '"aa" shows no feeling'],
      [(json: Json) => { json.vowels = { aa: { blink: 1 } }; }, '"blink" is no shape for a mouth'],
    ] as const) await expect(packed((files) => { edit(files, 'sidecars/expressions.json', change); })).rejects.toThrow(why);
  });
});

describe('what a package says about her manners', () => {
  const behaving = (change: Json): Promise<AvatarPackage> => packed((files) => { edit(files, 'sidecars/behavior.json', (json) => { Object.assign(json, change); }); });
  /** Share of the time that each idle motion carries her. */
  async function idles(idle: Json): Promise<Record<string, number>> {
    const { companion } = await shown(await behaving({ idle }), { motions: true });
    const shares: Record<string, number> = {};
    const { director } = companion as unknown as { readonly director: { advance: (dt: number) => void; readonly layers: readonly { readonly motion: { readonly id: string }; readonly weight: number }[] } };
    for (let turn = 0; turn < 20_000; turn += 1) {
      director.advance(0.1);
      for (const { motion, weight } of director.layers) shares[motion.id] = (shares[motion.id] ?? 0) + weight / 20_000;
    }
    return shares;
  }

  it('gives each idle motion as many turns as it says', async () => {
    const even = await idles({ breathing: 1, 'hands-folded': 1, 'rise-on-toes': 1 });
    const seldom = await idles({ breathing: 1, 'hands-folded': 0.1, 'rise-on-toes': 0.1 });
    const never = await idles({ breathing: 1, 'hands-folded': 0, 'rise-on-toes': 0 });
    expect(even['hands-folded']).toBeGreaterThan(0.25);
    expect(seldom['hands-folded'] ?? 0).toBeLessThan(even['hands-folded']! / 2);
    expect(seldom['rise-on-toes'] ?? 0).toBeLessThan(even['rise-on-toes']! / 2);
    expect(Object.keys(never)).toEqual(['breathing']);
  }, 30_000);

  it('looks at the person for about the share of the time that it names, and neither stares nor looks away for ever', async () => {
    const share = async (eyeContact: number): Promise<number> => {
      const { companion } = await shown(await behaving({ eyeContact }));
      const ahead = { yaw: 0, pitch: 0 };
      const { gaze } = companion as unknown as { readonly gaze: { advance: (dt: number, asked: null, state: 'idle', partner: typeof ahead) => void; readonly offset: { readonly yaw: number; readonly pitch: number } } };
      let met = 0;
      for (let turn = 0; turn < 60_000; turn += 1) {
        gaze.advance(0.05, null, 'idle', ahead);
        if (gaze.offset.yaw === 0 && gaze.offset.pitch === 0) met += 1 / 60_000;
      }
      return met;
    };
    expect(await share(0.65)).toBeCloseTo(0.65, 1);
    const [least, most] = [await share(0), await share(1)];
    expect(least).toBeGreaterThan(0.35);
    expect(least).toBeLessThan(0.6);
    expect(most).toBeGreaterThan(0.88);
    expect(most).toBeLessThan(0.99);
  }, 30_000);

  it('offers only the gestures that suit her', async () => {
    const { companion } = await shown(await behaving({ gestures: ['wave'] }), { motions: true });
    expect([...companion.gestures].sort()).toEqual(['head_shake', 'nod', 'wave']);
  });
});

describe('the places on her that a package names', () => {
  const at = (places: Places, id: string): Vector3 => new Vector3(...places.at(id)!.p);

  it('go along with her bones, and carry what is fixed to them', async () => {
    const { vrm, places, run, dress, shownAgain } = await shown(await packed());
    expect(places.ids).toEqual(expect.arrayContaining(['brooch', 'leftPalm', 'rightPalm', 'eyes', 'leftEar', 'rightEar']));
    run(0.5);
    vrm.scene.updateMatrixWorld(true);
    const wrist = vrm.humanoid.getRawBoneNode('leftHand')!.getWorldPosition(new Vector3());
    // As far from the wrist as the file says, wherever her arm is.
    expect(at(places, 'leftPalm').distanceTo(wrist)).toBeCloseTo(Math.hypot(0.05, 0.014), 3);
    const before = at(places, 'leftPalm');
    await places.fix('leftPalm', triangleModel());
    expect(dress).toHaveBeenCalledOnce();
    const thing = (): Mesh => { let found: Mesh | null = null; vrm.scene.getObjectByName('place leftPalm')!.traverse((object: Object3D) => { if (object instanceof Mesh) found = object; }); return found!; };
    const first = thing();
    const freed = vi.fn();
    (first.geometry as BufferGeometry).addEventListener('dispose', freed);
    vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.z = 1;
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    expect(at(places, 'leftPalm').distanceTo(before)).toBeGreaterThan(0.2);
    expect(first.getWorldPosition(new Vector3()).distanceTo(at(places, 'leftPalm'))).toBeLessThan(1e-6);
    expect(first.getWorldScale(new Vector3()).x).toBeCloseTo(1, 5);
    // Of two at once the later one stays, and what was there is given back.
    await Promise.all([places.fix('leftPalm', triangleModel()), places.fix('leftPalm', triangleModel())]);
    expect(freed).toHaveBeenCalledOnce();
    expect(vrm.scene.getObjectByName('place leftPalm')!.children).toHaveLength(1);
    await places.fix('leftPalm', null);
    expect(vrm.scene.getObjectByName('place leftPalm')!.children).toHaveLength(0);
    expect(shownAgain).toHaveBeenCalledTimes(3);
    await expect(places.fix('nose', null)).rejects.toThrow('There is no place "nose"');
    expect(places.at('nose')).toBeNull();
  });

  it('say where she looks from', async () => {
    const pitch = async (height: number): Promise<number> => {
      const { vrm, companion, run } = await shown(await packed((files) => {
        edit(files, 'sidecars/senses.json', (json) => { (json.anchors as { sense: string; local: { p: number[] } }[]).find(({ sense }) => sense === 'sight')!.local.p = [0, height, 0.1]; });
      }));
      companion.focus = new Vector3(0, 1.3, 1);
      run(2);
      const turn = vrm.humanoid.getNormalizedBoneNode('head')!.getWorldQuaternion(new Quaternion());
      return Math.asin(new Vector3(0, 0, 1).applyQuaternion(turn).y);
    };
    const [low, high] = [await pitch(0), await pitch(0.25)];
    // From higher up she has to look further down at the same place.
    expect(low - high).toBeGreaterThan(0.05);
  });

  it('count as a part of her when somebody touches them', async () => {
    const hat = { id: 'hat', bone: 'head', local: { p: [0, 0.55, 0], q: [0, 0, 0, 1] }, touch: 'ear', radius: 0.06 };
    const touched = async (regions: readonly object[]): Promise<(string | null)[]> => {
      const { vrm, companion } = await shown(await packed((files) => { edit(files, 'sidecars/senses.json', (json) => { json.regions = regions; }); }));
      vrm.scene.updateMatrixWorld(true);
      const head = vrm.humanoid.getRawBoneNode('head')!.getWorldPosition(new Vector3());
      return [0.5, 0.55, 0.6, 0.63].map(up => companion.touched(new Ray(new Vector3(head.x, head.y + up, 2), new Vector3(0, 0, -1))));
    };
    expect(await touched([hat])).toEqual(['ear', 'ear', 'ear', null]);
    expect(await touched([])).toEqual([null, null, null, null]);
  });

  it('make ears and a tail of the joints it names, which move a little by themselves', async () => {
    const nodes = ['lock-1-1', 'skirt-6-1'];
    const { vrm, run } = await shown(await packed((all) => {
      // Springs would move them as well.
      all.set('figure.vrm', changed(all.get('figure.vrm')!, (json) => { delete (json.extensions as Json).VRMC_springBone; }));
      edit(all, 'sidecars/body.json', (json) => { json.joints = [{ id: 'ear', node: nodes[0] }, { id: 'tail', node: nodes[1] }]; });
    }, sampleFiles(read, 'sparse/')));
    const pivots = nodes.map(name => vrm.scene.getObjectByName(name)!.parent!);
    const most = [0, 0];
    run(40, () => { pivots.forEach(({ quaternion }, index) => { most[index] = Math.max(most[index]!, quaternion.angleTo(new Quaternion())); }); });
    for (const turn of most) { expect(turn).toBeGreaterThan(0.02); expect(turn).toBeLessThan(1); }
    // Somebody whose package names none keeps them where they are.
    const plain = await shown(await packed(() => undefined, sampleFiles(read, 'sparse/')));
    expect(nodes.map(name => plain.vrm.scene.getObjectByName(name)!.parent!.name)).toEqual(['head', 'hips']);
  });

  it('refuses one name for two places, and eyes that are not in her head', async () => {
    await expect(packed((files) => { edit(files, 'sidecars/senses.json', (json) => { (json.anchors as Json[])[0]!.id = 'brooch'; }); })).rejects.toThrow('"brooch" is the name of two places');
    await expect(packed((files) => { edit(files, 'sidecars/senses.json', (json) => { (json.anchors as Json[])[0]!.bone = 'leftHand'; }); })).rejects.toThrow('somewhere else than in the head');
  });
});

it('keeps the strings of her springs in the hand of whoever tunes them, also where ears and tail hang on them', async () => {
  const { vrm, wardrobe } = await shown(await packed());
  const stiff = (vrm: VRM): number[] => [...vrm.springBoneManager!.joints].map(({ settings }) => settings.stiffness).sort((a, b) => a - b);
  const before = stiff(vrm).reduce((sum, one) => sum + one, 0);
  const { chains } = (await packed()).sidecars.physics!;
  wardrobe.tune(Object.fromEntries(chains.map(({ id, stiffness }) => [id, { stiffness: stiffness.max }])));
  expect(stiff(vrm).reduce((sum, one) => sum + one, 0)).toBeGreaterThan(before * 1.05);
});
