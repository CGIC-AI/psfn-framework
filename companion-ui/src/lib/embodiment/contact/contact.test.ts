// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Euler, Vector3, type Object3D } from 'three';
import { describe, expect, it } from 'vitest';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { seeded } from '../chance.js';
import { Companion } from '../companion.js';
import { loadModel, type LoadedModel } from '../load-model.js';
import { modelBuffer, solidModel } from '../model-fixture.js';
import { Hands } from '../hands.js';
import { Contact } from './contact.js';
import { swinging } from './figure.js';
import { Probe, Shell } from './shell.js';
import { Volume, type Spots } from './volume.js';

const ROLES = { Skin: 'skin', Hair: 'hair' };
const quarter = Math.PI / 2;

async function figure(): Promise<{ vrm: VRM; contact: Contact; at: (bone: VRMHumanBoneName) => Vector3; pose: (turns: Partial<Record<VRMHumanBoneName, [number, number, number]>>, hands?: Hands, dt?: number) => void }> {
  const vrm = (await loadModel(solidModel(), new AbortController().signal)).vrm!;
  vrm.scene.updateMatrixWorld(true);
  const contact = await Contact.of(vrm, ROLES, 1);
  return {
    vrm, contact,
    at: bone => vrm.humanoid.getRawBoneNode(bone)!.getWorldPosition(new Vector3()),
    pose(turns, hands, dt = 1 / 60) {
      vrm.humanoid.resetNormalizedPose();
      for (const [bone, turn] of Object.entries(turns)) vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName)!.quaternion.setFromEuler(new Euler(...turn));
      vrm.humanoid.autoUpdateHumanBones = true;
      vrm.humanoid.update();
      contact.advance(dt, hands ?? null);
      vrm.humanoid.autoUpdateHumanBones = false;
      vrm.update(dt);
      vrm.scene.updateMatrixWorld(true);
    },
  };
}

describe('Volume', () => {
  it('knows how far it is out of a ball, also from deep inside', () => {
    const count = 1500;
    const ways = Array.from({ length: count }, (_, at) => {
      const y = 1 - 2 * (at + 0.5) / count;
      const turn = at * Math.PI * (3 - Math.sqrt(5));
      return new Vector3(Math.cos(turn), 0, Math.sin(turn)).multiplyScalar(Math.sqrt(1 - y * y)).setY(y);
    });
    const spots: Spots = {
      count, positions: Float32Array.from(ways.flatMap(way => way.clone().multiplyScalar(0.1).toArray())), normals: Float32Array.from(ways.flatMap(way => way.toArray())),
      bones: new Uint16Array(count * 4), shares: new Float32Array(count * 4),
    };
    const volume = new Volume(spots, ways.map((_, at) => at), () => true, 0.01);
    const reading = new Probe();
    for (const far of [0.03, 0.07, 0.095, 0.1, 0.11, 0.125]) {
      const way = new Vector3(0.5, 0.6, -0.4).normalize();
      volume.read(...way.clone().multiplyScalar(far).toArray(), reading);
      expect(reading.distance).toBeCloseTo(far - 0.1, 2);
      expect(new Vector3(reading.x, reading.y, reading.z).normalize().dot(way)).toBeGreaterThan(0.95);
    }
    volume.read(1, 0, 0, reading);
    expect(reading.distance).toBe(Infinity);
  });
});

describe('Shell', () => {
  it('follows her bones, and tells a lock from her body without being told what anything is', async () => {
    const vrm = (await loadModel(solidModel(), new AbortController().signal)).vrm!;
    vrm.scene.updateMatrixWorld(true);
    const springs = swinging(vrm);
    expect([...springs.loose].map(({ name }) => name)).toEqual(['lock', 'lock-mid', 'lock-low']);
    expect(springs.soft.size).toBe(0);
    const shell = await Shell.of(vrm, {}, springs, 1);
    const knee = vrm.humanoid.getRawBoneNode('leftLowerLeg') as Object3D;
    vrm.humanoid.getRawBoneNode('leftUpperLeg')!.rotation.x = -quarter;
    vrm.scene.updateMatrixWorld(true);
    shell.pose();
    // The thigh points to the front now, so above it is out.
    const probe = new Probe();
    const middle = knee.getWorldPosition(new Vector3()).add(new Vector3(0, 0.05, -0.2));
    expect(shell.ask(middle, ['leftLeg'], probe)).toBe(true);
    expect(probe.distance).toBeCloseTo(-0.02, 2);
    expect(probe.out.y).toBeGreaterThan(0.95);
    expect(shell.ask(new Vector3(0, 5, 0), ['torso', 'leftLeg'], probe)).toBe(false);
  });
});

describe('Contact', () => {
  /** The forearm lies across her, and the motion leads it straight through her belly. */
  const FOLDED: Partial<Record<VRMHumanBoneName, [number, number, number]>> = { leftUpperArm: [0, 0, -1.35], leftLowerArm: [0, -quarter * 1.45, 0] };

  it('moves an arm out of her body without stretching it, and lets it go again', async () => {
    const { pose, at, contact, vrm } = await figure();
    const lengths = (): number[] => [at('leftUpperArm').distanceTo(at('leftLowerArm')), at('leftLowerArm').distanceTo(at('leftHand'))];
    vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.set(0, 0, -1.35);
    pose({});
    const bones = lengths();
    const shell = (contact as unknown as { shell: Shell }).shell;
    const probe = new Probe();
    const wristIn = (): number => (shell.ask(at('leftLowerArm').lerp(at('leftHand'), 0.9), ['torso'], probe) ? probe.distance : Infinity);
    pose(FOLDED);
    for (let frame = 0; frame < 10; frame += 1) pose(FOLDED);
    expect(wristIn()).toBeGreaterThan(0.024);
    lengths().forEach((length, bone) => { expect(length).toBeCloseTo(bones[bone]!, 4); });
    for (let frame = 0; frame < 120; frame += 1) pose({});
    expect(at('leftHand').distanceTo(new Vector3(0.75, 1.5, 0))).toBeLessThan(0.002);
  });

  it('leaves an arm alone that meets nothing', async () => {
    const { pose, at, vrm } = await figure();
    const turns: typeof FOLDED = { leftUpperArm: [0, 0, 0.4], rightUpperArm: [0.3, 0.2, 0] };
    pose(turns);
    const places = [at('leftHand'), at('rightHand')];
    for (const [bone, turn] of Object.entries(turns)) vrm.humanoid.getNormalizedBoneNode(bone as VRMHumanBoneName)!.rotation.set(...turn);
    vrm.humanoid.autoUpdateHumanBones = true;
    vrm.humanoid.update();
    vrm.scene.updateMatrixWorld(true);
    expect(at('leftHand').distanceTo(places[0]!)).toBeLessThan(1e-6);
    expect(at('rightHand').distanceTo(places[1]!)).toBeLessThan(1e-6);
  });

  it('keeps two hands from passing through each other', async () => {
    const { pose, at } = await figure();
    const praying: typeof FOLDED = { leftUpperArm: [0, -1.1, 0], leftLowerArm: [0, -1.05, 0], rightUpperArm: [0, 1.1, 0], rightLowerArm: [0, 1.05, 0] };
    for (let frame = 0; frame < 20; frame += 1) pose(praying);
    const [left, right] = [at('leftMiddleProximal'), at('rightMiddleProximal')];
    expect(left.distanceTo(right)).toBeGreaterThan(0.015);
  });

  it('lets fingers lie on a thigh, and lifts them off to tap', async () => {
    const { pose, at } = await figure();
    // The arm hangs down beside the leg with the palm towards it, and the fingers bend into the thigh.
    const curled = Object.fromEntries(['Index', 'Middle', 'Ring', 'Little'].flatMap(finger => [[`left${finger}Proximal`, [0, 0, -0.5]], [`left${finger}Intermediate`, [0, 0, -0.5]]]));
    const hanging: typeof FOLDED = { leftUpperArm: [0, 0, -1.62], ...curled };
    const hands = new Hands(() => 0.5);
    for (let frame = 0; frame < 30; frame += 1) pose(hanging, hands);
    const side = (bone: VRMHumanBoneName): number => at(bone).x - 0.1;
    expect(side('leftIndexDistal')).toBeGreaterThan(0.07);
    expect(hands.pose('left').fingers).toHaveLength(5);
    const lying = side('leftIndexDistal');
    const finger = hands.pose('left').fingers[1]!;
    (finger as { lift: number }).lift = 20;
    pose(hanging, hands);
    expect(side('leftIndexDistal')).toBeGreaterThan(lying + 0.004);
  });

  it('lays hair on her back when she leans, instead of letting it fall through her', async () => {
    const { pose, contact, vrm } = await figure();
    const shell = (contact as unknown as { shell: Shell }).shell;
    // She lies on her back, so the lock falls towards it from the front of her: turned over, her back is up.
    for (let frame = 0; frame < 240; frame += 1) pose({ hips: [quarter * 0.95, 0, 0] });
    const probe = new Probe();
    for (const name of ['lock-mid', 'lock-low', 'lock-end']) {
      const place = vrm.scene.getObjectByName(name)!.getWorldPosition(new Vector3());
      expect(shell.ask(place, ['torso'], probe) ? probe.distance : 1).toBeGreaterThan(0.006);
    }
  });

  const read = (name: string): Buffer => readFileSync(resolve(import.meta.dirname, '../../../../../packages/embodiment/sample', name));
  /** The sample figure with her clothes, without their pictures, which nothing here could read. */
  async function sample(): Promise<{ model: LoadedModel; vrm: VRM; materials: Record<string, string> }> {
    const file = read('figure.vrm');
    const size = file.readUInt32LE(12);
    const json = JSON.parse(file.subarray(20, 20 + size).toString()) as { images?: unknown; textures?: unknown; materials: { name: string }[] };
    delete json.images; delete json.textures;
    json.materials = json.materials.map(({ name }) => ({ name }));
    const model = await loadModel(modelBuffer(json, new Uint8Array(file.subarray(28 + size))), new AbortController().signal);
    const { materials } = JSON.parse(read('sidecars/body.json').toString()) as { materials: Record<string, string> };
    return { model, vrm: model.vrm!, materials };
  }
  async function dressed(feels: boolean): Promise<{ contact: Contact; hang: (pictures: number, turned: number) => Vector3[] }> {
    const { vrm, materials } = await sample();
    vrm.scene.updateMatrixWorld(true);
    const contact = await Contact.of(vrm, materials, 1);
    return {
      contact,
      hang: (pictures, turned) => Array.from({ length: pictures }, () => {
        vrm.humanoid.resetNormalizedPose();
        vrm.humanoid.getNormalizedBoneNode('leftUpperArm')!.rotation.z = turned;
        vrm.humanoid.autoUpdateHumanBones = true;
        vrm.humanoid.update();
        if (feels) contact.advance(1 / 60, null);
        vrm.humanoid.autoUpdateHumanBones = false;
        vrm.update(1 / 60);
        vrm.scene.updateMatrixWorld(true);
        return vrm.humanoid.getRawBoneNode('leftHand')!.getWorldPosition(new Vector3());
      }),
    };
  }

  it('lets her hands hang still beside a wide skirt while she breathes', async () => {
    const { model, vrm, materials } = await sample();
    const companion = await Companion.from(model, vrm, { roles: materials, random: seeded(7) });
    await companion.learn([{ id: 'breathing', kind: 'idle', loop: true, data: new Uint8Array(read('motions/breathing.vrma')).buffer }], new AbortController().signal);
    let most = 0;
    for (const side of ['left', 'right'] as const) {
      const was = new Vector3();
      for (let picture = 0; picture < 240; picture += 1) {
        companion.advance(1 / 60, new Vector3(0, 1.3, 3), false);
        const now = vrm.humanoid.getRawBoneNode(`${side}Hand`)!.getWorldPosition(new Vector3());
        if (picture > 60) most = Math.max(most, now.distanceTo(was));
        was.copy(now);
      }
    }
    // The cloth goes on below where a hand could rest on it. Its edge there is none, and pushes nobody.
    expect(most).toBeLessThan(0.002);
  });

  it('keeps a hand out of a skirt that it is led into, and forgets that with a new beginning', async () => {
    const [feeling, free] = [await dressed(true), await dressed(false)];
    const strayed = (turned: number): number[] => {
      const [own] = free.hang(1, turned);
      return feeling.hang(90, turned).slice(30).map(hand => hand.distanceTo(own!));
    };
    const led = strayed(-1.5);
    expect(Math.min(...led)).toBeGreaterThan(0.03);
    feeling.contact.reset();
    expect(feeling.hang(1, -0.5)[0]!.distanceTo(free.hang(1, -0.5)[0]!)).toBeLessThan(1e-3);
  });
});
