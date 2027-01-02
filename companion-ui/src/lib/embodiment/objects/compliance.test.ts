import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { PERSON } from '../reach/posing.js';
import type { RigidBody } from '@dimforge/rapier3d-compat';
import { ContactLog, type ContactEvent } from '../actions/policy.js';
import { SAMPLE, Workshop, type ReadSample } from './figure-fixture.js';
import { Lap, Legs, Travel } from '../world/index.js';
import { KIND } from './room.js';

const read: ReadSample = name => readFileSync(resolve(import.meta.dirname, SAMPLE, name));
const SIDES = ['left', 'right'] as const;
const counts = ({ objects: { room: { world } } }: Workshop): readonly number[] => [world.bodies.len(), world.colliders.len(), world.impulseJoints.len()];

describe.each(SIDES)('the %s arm moved by forces', (side) => {
  const out = side === 'left' ? -1 : 1;
  /** In front of her, away from the desk. */
  const goal = new Vector3(1.3, 1.1, 0.25 * out);
  const held = async (yields: boolean): Promise<Workshop> => {
    const shop = await Workshop.open(read);
    shop.objects.yields(side, yields);
    shop.companion.posing!.reach(`${side}Hand`, goal, { owner: PERSON });
    shop.run(1.5);
    return shop;
  };
  /** Pushes her wrist down with a ball, and takes it away. Gives back how far it went and how far it stays away. */
  const push = (shop: Workshop): { readonly gave: number; readonly stays: number } => {
    const from = shop.bone(`${side}Hand`);
    let gave = 0;
    for (let step = 0; step < 90; step += 1) {
      const place = from.clone();
      place.y += 0.14 - Math.min(step, 60) / 60 * 0.14;
      shop.objects.operate([{ source: 'userRight', place, radius: 0.05 }]);
      shop.run(1 / 60);
      gave = Math.max(gave, shop.bone(`${side}Hand`).distanceTo(from));
    }
    shop.objects.operate([]);
    shop.run(1.5);
    return { gave, stays: shop.bone(`${side}Hand`).distanceTo(goal) };
  };

  it('follows the pose, gives way to a push and comes back', async () => {
    const stiff = await held(false);
    expect(stiff.objects.yielding(side)).toBe(false);
    const soft = await held(true);
    expect(soft.objects.yielding(side)).toBe(true);
    expect(soft.bone(`${side}Hand`).distanceTo(goal)).toBeLessThan(0.005);
    expect(soft.bone(`${side}LowerArm`).distanceTo(stiff.bone(`${side}LowerArm`))).toBeLessThan(0.005);
    expect(push(stiff).gave).toBeLessThan(0.002);
    const { gave, stays } = push(soft);
    expect(gave).toBeGreaterThan(0.03);
    expect(stays).toBeLessThan(0.005);
    expect(soft.objects.failure(side)).toBeNull();
  });

  it('leaves nothing behind however often it is switched', async () => {
    const shop = await held(false);
    const before = counts(shop);
    let jump = 0;
    let was = shop.bone(`${side}Hand`);
    for (let turn = 0; turn < 40; turn += 1) {
      shop.objects.yields(side, turn % 2 === 0);
      shop.objects.yields(side, turn % 2 === 0);
      shop.run(0.1, () => { const now = shop.bone(`${side}Hand`); jump = Math.max(jump, now.distanceTo(was)); was = now; });
    }
    expect(counts(shop)).toEqual(before);
    expect(jump).toBeLessThan(0.01);
    expect(was.distanceTo(goal)).toBeLessThan(0.005);
  });

  it.each([
    ['notFinite', (hand: RigidBody) => { hand.setTranslation({ x: NaN, y: 0, z: 0 }, true); }],
    ['apart', (hand: RigidBody) => { const { x, y, z } = hand.translation(); hand.setTranslation({ x: x + 0.5, y, z }, true); }],
  ] as const)('goes back to the pose when the simulation is lost: %s', async (failure, spoil) => {
    const shop = await held(true);
    const { objects } = shop;
    const hand = [...objects.room.world.bodies.getAll()].filter(body => body.isDynamic() && (body.collider(0).collisionGroups() >>> 16) === KIND[side]).at(-1)!;
    for (let step = 0; step < 20 && objects.yielding(side); step += 1) {
      spoil(hand);
      shop.run(1 / 60);
      for (const bone of ['UpperArm', 'LowerArm', 'Hand'] as const) expect(shop.bone(`${side}${bone}`).toArray().every(Number.isFinite)).toBe(true);
    }
    expect([objects.yielding(side), objects.failure(side)]).toEqual([false, failure]);
    shop.run(1.5);
    expect(shop.bone(`${side}Hand`).distanceTo(goal)).toBeLessThan(0.003);
    expect(objects.room.world.impulseJoints.len()).toBe(0);
    // And it may be tried again.
    objects.yields(side, true);
    shop.run(1);
    expect([objects.yielding(side), objects.failure(side)]).toEqual([true, null]);
    expect(shop.bone(`${side}Hand`).distanceTo(goal)).toBeLessThan(0.005);
  });

  it('carries the cup and puts it down, with both arms yielding', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    for (const one of SIDES) objects.yields(one, true);
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(3);
    expect([objects.state(side), objects.holds(side)]).toEqual(['succeeded', 'cup']);
    expect(push(shop).gave).toBeGreaterThan(0.02);
    expect(objects.holds(side)).toBe('cup');
    expect(objects.place(side, 'deskPad')).toBeNull();
    shop.run(3);
    expect(objects.state(side)).toBe('succeeded');
    expect(objects.poses.get('cup')!.place.distanceTo(new Vector3(1.54, 0.81, -0.12))).toBeLessThan(0.02);
    expect(SIDES.map(one => objects.failure(one))).toEqual([null, null]);
  });
});

it.each([30, 60, 72, 90, 144])('goes back to the pose when the simulation is lost at %i pictures a second, also after one that came late', async (rate) => {
  const shop = await Workshop.open(read);
  const { objects, companion } = shop;
  const goal = new Vector3(1.3, 1.1, 0.25);
  objects.yields('right', true);
  companion.posing!.reach('rightHand', goal, { owner: PERSON });
  const bones = ['rightUpperArm', 'rightLowerArm', 'rightHand'] as const;
  const expectSound = (): void => { for (const bone of bones) expect(shop.bone(bone).toArray().every(Number.isFinite), bone).toBe(true); };
  companion.stepped = expectSound;
  const pictures = (count: number): void => { for (let at = 0; at < count; at += 1) shop.picture(1 / rate, expectSound); };
  pictures(rate * 1.5);
  shop.picture(0.25, expectSound);
  const hand = [...objects.room.world.bodies.getAll()].filter(body => body.isDynamic() && (body.collider(0).collisionGroups() >>> 16) === KIND.right).at(-1)!;
  for (let picture = 0; picture < rate && objects.yielding('right'); picture += 1) { hand.setTranslation({ x: NaN, y: 0, z: 0 }, true); pictures(1); }
  expect([objects.yielding('right'), objects.failure('right')]).toEqual([false, 'notFinite']);
  pictures(rate * 1.5);
  expect(shop.bone('rightHand').distanceTo(goal)).toBeLessThan(0.003);
});

it('tells how a hand of the person touches her, front and back apart', async () => {
  const shop = await Workshop.open(read);
  const { objects } = shop;
  const told: ContactEvent[] = [];
  const log = new ContactLog();
  const listen = (): void => { shop.run(0.2, () => { told.push(...log.advance(objects.touches, () => 0)); }); };
  const touch = (place: Vector3): void => {
    objects.operate([{ source: 'userRight', place, radius: 0.05 }]);
    listen();
    objects.operate([]);
    listen();
  };
  const chest = shop.bone('upperChest');
  touch(chest.clone().add(new Vector3(0.12, 0.05, 0)));
  touch(chest.clone().add(new Vector3(-0.12, 0.05, 0)));
  touch(shop.bone('leftLowerArm').lerp(shop.bone('leftHand'), 0.5));
  const begun = (region: string): number => told.findIndex(event => event.phase === 'begin' && event.region === region);
  expect(begun('chest')).toBeGreaterThanOrEqual(0);
  expect(begun('back')).toBeGreaterThan(begun('chest'));
  expect(begun('arm')).toBeGreaterThan(begun('back'));
  expect(told.filter(({ phase }) => phase === 'begin')).toHaveLength(told.length / 2);
  expect(told.every(event => event.source === 'userRight' && (event.phase === 'end' || (event.intensity > 0 && event.intensity <= 1)))).toBe(true);
});

it('feels her foot as far as its flat sole goes, also beside its middle', async () => {
  const shop = await Workshop.open(read);
  const ankle = shop.bone('leftFoot');
  const touched = (ahead: number, aside: number): boolean => {
    // She looks along x, so her left is at -z.
    shop.objects.operate([{ source: 'userRight', place: new Vector3(ankle.x + ahead, 0.03, ankle.z - aside), radius: 0.01 }]);
    shop.run(0.05);
    return shop.objects.touches.some(({ region }) => region === 'foot');
  };
  for (const aside of [-0.03, 0.03]) for (const ahead of [-0.03, 0.05, 0.14]) expect(touched(ahead, aside), `${ahead} ${aside}`).toBe(true);
  for (const [ahead, aside] of [[0.3, 0], [-0.15, 0], [0.05, 0.1]] as const) expect(touched(ahead, aside), `${ahead} ${aside}`).toBe(false);
});

it('gives the same pose again for the same steps', async () => {
  const run = async (): Promise<number[]> => {
    const shop = await Workshop.open(read);
    shop.objects.yields('left', true);
    shop.objects.pickUp('left', 'cupGrip');
    shop.run(2);
    return [...shop.objects.poses.get('cup')!.place.toArray(), ...shop.bone('leftHand').toArray()];
  };
  expect(await run()).toEqual(await run());
});

it('has its arms where hers are from the first step in another place, also when forces move them', async () => {
  const shop = await Workshop.open(read);
  shop.companion.yielding = true;
  const [x, , z] = shop.room.scene.objects.find(({ id }) => id === 'desk')!.world.p;
  shop.companion.enter({ room: shop.room, Lap, Legs, Travel }, { x: x - 1.6, z, yaw: -Math.PI / 2 });
  await shop.companion.takeUp();
  for (let step = 0; step < 20; step += 1) {
    shop.picture(1 / 60);
    for (const { yields, wanted, actual } of shop.companion.things!.seen().arms) {
      expect(yields).toBe(true);
      wanted.forEach((place, at) => { expect(place.distanceTo(actual[at]!)).toBeLessThan(0.03); });
    }
  }
});
