import { describe, expect, it } from 'vitest';
import { Bone, Quaternion, Vector3 } from 'three';
import { VRMSpringBoneCollider, VRMSpringBoneColliderShapeSphere, VRMSpringBoneJoint, type VRM } from '@pixiv/three-vrm';
import type { EmbodimentExpression } from './protocol.js';
import { Accessories, type AccessoryWish } from './accessories.js';
import { loadModel, type LoadedModel } from './load-model.js';
import { companionModel, humanoidModel } from './model-fixture.js';

const load = (data: ArrayBuffer): Promise<LoadedModel> => loadModel(data, new AbortController().signal);

const NO_WISH: AccessoryWish = { ears: null, tail: null, twitches: 0 };

function step(
  vrm: VRM, accessories: Accessories, moods: Partial<Record<EmbodimentExpression, number>>, seconds: number,
  still = true, wish: Partial<AccessoryWish> = {},
): void {
  for (let time = 0; time < seconds; time += 1 / 60) {
    accessories.apply(new Map(Object.entries(moods) as [EmbodimentExpression, number][]), 1 / 60, still, 'idle', { ...NO_WISH, ...wish });
    vrm.update(1 / 60);
  }
  vrm.scene.updateMatrixWorld(true);
}
const place = (vrm: VRM, name: string): Vector3 => vrm.scene.getObjectByName(name)!.getWorldPosition(new Vector3());

describe('Accessories', () => {
  it('leaves everything where it was modelled until there is a feeling', async () => {
    const { gltf, vrm } = await load(companionModel());
    vrm!.scene.updateMatrixWorld(true);
    const before = ['ear', 'tail', 'tail-mid', 'tail-tip'].map(name => place(vrm!, name));
    const accessories = await Accessories.read(gltf, vrm!);
    step(vrm!, accessories, {}, 0.5);
    ['ear', 'tail', 'tail-mid', 'tail-tip'].forEach((name, index) => {
      expect(place(vrm!, name).distanceTo(before[index]!)).toBeLessThan(0.002);
    });
  });

  it('raises the tail with joy and lets it sink again', async () => {
    const { gltf, vrm } = await load(companionModel());
    const accessories = await Accessories.read(gltf, vrm!);
    step(vrm!, accessories, {}, 0.2);
    const rest = place(vrm!, 'tail-tip');
    // The pose turns the hanging tail straight back.
    step(vrm!, accessories, { joy: 1 }, 3);
    const joyful = place(vrm!, 'tail-tip');
    expect(rest.y - place(vrm!, 'tail').y).toBeCloseTo(-0.4, 2);
    expect(joyful.y - place(vrm!, 'tail').y).toBeGreaterThan(-0.08);
    step(vrm!, accessories, { joy: 0 }, 3);
    expect(place(vrm!, 'tail-tip').distanceTo(rest)).toBeLessThan(0.02);
  });

  it('keeps the tail swinging on its springs while it is posed', async () => {
    const { gltf, vrm } = await load(companionModel());
    const accessories = await Accessories.read(gltf, vrm!);
    step(vrm!, accessories, { joy: 1 }, 2);
    const settled = place(vrm!, 'tail-tip').sub(place(vrm!, 'tail'));
    vrm!.humanoid.getNormalizedBoneNode('hips')!.position.x += 0.3;
    step(vrm!, accessories, { joy: 1 }, 1 / 60);
    expect(place(vrm!, 'tail-tip').sub(place(vrm!, 'tail')).distanceTo(settled)).toBeGreaterThan(0.02);
  });

  it.each([true, false])('keeps the tips of ears and tail out of head and hips however she is shaken: %s', async (solid) => {
    const { gltf, vrm } = await load(companionModel());
    const springs = vrm!.springBoneManager!;
    const ear = vrm!.scene.getObjectByName('ear')!;
    const tip = Object.assign(new Bone(), { name: 'ear-tip' });
    tip.position.set(0, 0.1, 0);
    ear.add(tip);
    springs.addJoint(new VRMSpringBoneJoint(ear, tip, { stiffness: 0.5, dragForce: 0.2 }));
    const balls = [['head', new Vector3(0, 0.1, 0), 0.07], ['hips', new Vector3(0, -0.38, 0), 0.08]] as const;
    const ball = ([bone, offset, radius]: typeof balls[number]): VRMSpringBoneCollider => {
      const collider = new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeSphere({ offset, radius }));
      vrm!.humanoid.getRawBoneNode(bone)!.add(collider);
      return collider;
    };
    const group = { colliders: balls.map(ball) };
    if (solid) for (const joint of springs.joints) joint.colliderGroups = [group];
    // The joints are made anew here, and have to keep what they bump into.
    const accessories = await Accessories.read(gltf, vrm!);
    const [head, hips] = (['head', 'hips'] as const).map(bone => vrm!.humanoid.getNormalizedBoneNode(bone)!) as [Bone, Bone];
    const home = hips.position.clone();
    const gaps = { head: Infinity, hips: Infinity };
    for (let count = 0; count < 600; count += 1) {
      const swing = Math.sin(count / 60 * Math.PI * 3);
      hips.position.copy(home).add(new Vector3(0.1 * Math.sin(count / 7), 0, 0.15 * swing));
      head.rotation.set(0.3 * swing, 0, 0.7 * Math.sin(count / 60 * Math.PI * 4));
      step(vrm!, accessories, {}, 1 / 60);
      balls.forEach(([bone, offset, radius]) => {
        const middle = vrm!.humanoid.getRawBoneNode(bone)!.localToWorld(offset.clone());
        gaps[bone] = Math.min(gaps[bone], place(vrm!, bone === 'head' ? 'ear-tip' : 'tail-tip').distanceTo(middle) - radius);
      });
    }
    for (const gap of Object.values(gaps)) {
      // A spring is pushed out once in each step and keeps its length, so a hard shake leaves a little.
      if (solid) expect(gap).toBeGreaterThan(-0.012);
      else expect(gap).toBeLessThan(-0.05);
    }
  });

  it('lets the tail sway and an ear twitch while nothing else happens', async () => {
    const { gltf, vrm } = await load(companionModel());
    const accessories = await Accessories.read(gltf, vrm!);
    const ear = vrm!.scene.getObjectByName('ear')!;
    const resting = ear.getWorldQuaternion(new Quaternion());
    const tips: Vector3[] = [];
    let twitching = 0;
    for (let time = 0; time < 30; time += 1 / 60) {
      step(vrm!, accessories, {}, 1 / 60, false);
      tips.push(place(vrm!, 'tail-tip'));
      if (ear.getWorldQuaternion(new Quaternion()).angleTo(resting) > 0.05) twitching += 1 / 60;
    }
    const reach = tips.reduce((most, tip) => Math.max(most, tip.distanceTo(tips[0]!)), 0);
    expect(reach).toBeGreaterThan(0.01);
    expect(reach).toBeLessThan(0.2);
    // Mostly slowly enough that nobody would call it wagging, with a flick of the tip in between, and never a jump.
    const paces = tips.slice(1).map((tip, index) => tip.distanceTo(tips[index]!)).sort((a, b) => a - b);
    expect(paces[Math.floor(paces.length * 0.8)]).toBeLessThan(0.0025);
    expect(paces.at(-1)).toBeLessThan(0.03);
    expect(twitching).toBeGreaterThan(0.1);
    expect(twitching).toBeLessThan(15);
  });

  it('leaves a model alone that has no such data or a later version of it', async () => {
    const plain = await load(humanoidModel('1'));
    const none = await Accessories.read(plain.gltf, plain.vrm!);
    expect(() => { none.apply(new Map([['joy', 1]]), 0.1, false, 'listening', { ears: 'up', tail: 'wag', twitches: 1 }); }).not.toThrow();
    const later = await load(companionModel());
    later.gltf.parser.json.extras.psfnCompanion.schema = 'psfn.companion-motion/9';
    const accessories = await Accessories.read(later.gltf, later.vrm!);
    const before = place(later.vrm!, 'tail-tip');
    step(later.vrm!, accessories, { joy: 1 }, 1);
    expect(place(later.vrm!, 'tail-tip').distanceTo(before)).toBeLessThan(0.002);
  });
});
