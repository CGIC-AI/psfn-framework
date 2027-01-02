import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { PERSON } from '../reach/posing.js';
import type { Scene, SceneObject } from '../world/scene.js';
import { STUDIO } from '../world/studio.js';
import { SAMPLE, Workshop, type ReadSample } from './figure-fixture.js';
import { UP } from './pose.js';
import { KIND } from './room.js';

const read: ReadSample = name => readFileSync(resolve(import.meta.dirname, SAMPLE, name));
const SIDES = ['left', 'right'] as const;
const CUP = STUDIO.objects.find(({ id }) => id === 'cup')!;
const DESK = STUDIO.objects.find(({ id }) => id === 'desk')!;
const BENCH = STUDIO.objects.find(({ id }) => id === 'bench')!;
const START = new Vector3(...CUP.world.p);
/** The studio with its cup changed, and other things in it. */
const studio = (cup: Partial<SceneObject>, ...more: readonly SceneObject[]): Scene =>
  ({ ...STUDIO, objects: [DESK, { ...CUP, ...cup }, ...more] });

/** Where the cup is, that it stands upright, that nobody has it, and that it meets hands again. */
function expectStanding({ objects }: Workshop, place: Vector3, within: number): void {
  const prop = objects.room.props.get('cup')!;
  expect(prop.pose.place.distanceTo(place)).toBeLessThan(within);
  expect(UP.clone().applyQuaternion(prop.pose.turn).angleTo(UP)).toBeLessThan(0.05);
  expect(new Vector3().copy(prop.body.linvel() as Vector3).length()).toBeLessThan(0.05);
  expect([prop.owner, prop.tie, objects.room.rests(prop)]).toEqual([null, null, true]);
  // A hand that rests close by feels it again only once it has gone.
  if (!prop.spares) expect(prop.collider.collisionGroups() & (KIND.left | KIND.right)).toBe(KIND.left | KIND.right);
}

it('takes the cup although her other hand lies on the one that goes', async () => {
  const moved = studio({ world: { p: [1.5403, 0.80996, -0.1197], q: CUP.world.q } }, BENCH);
  // So long she sits before she comes to the desk. Her hands are folded differently each time, and in the last one the other hand
  // leaves by way of the cup.
  for (const [scene, pictures] of [[moved, 30], [moved, 50], [moved, 65], [STUDIO, 168]] as const) {
    const shop = await Workshop.open(read, { scene });
    const { companion, objects } = shop;
    const draw = (count: number, goes: () => boolean = () => true): void => { for (let at = 0; at < count && goes(); at += 1) shop.picture(1 / 15); };
    for (const [order, more] of [[{ to: 'seat', target: 'benchSeat' }, pictures], [{ to: 'standing' }, 0], [{ to: 'approach', target: 'deskFront' }, 0]] as const) {
      expect(companion.go(order)).toBe(true);
      draw(200, () => companion.going === 'going');
      expect(companion.going).toBe('there');
      draw(more);
    }
    expect(objects.pickUp('right', 'cupGrip')).toBeNull();
    draw(100, () => objects.state('right') === 'running');
    expect(objects.state('right'), `after ${pictures} pictures on the bench`).toBe('succeeded');
  }
});

describe.each(SIDES)('the %s hand', (side) => {
  const other = side === 'left' ? 'right' : 'left';

  it('takes the cup, carries it upright and puts it down where it is told', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    const prop = objects.room.props.get('cup')!;
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    let moved = 0;
    shop.run(3, () => { if (!prop.tie) moved = Math.max(moved, prop.pose.place.distanceTo(START)); });
    expect([objects.state(side), objects.holds(side), prop.owner]).toEqual(['succeeded', 'cup', side]);
    // She does not push it on her way there, and it hangs on her hand afterwards.
    expect(moved).toBeLessThan(0.002);
    expect(prop.pose.place.y - START.y).toBeGreaterThan(0.08);
    expect(UP.clone().applyQuaternion(prop.pose.turn).angleTo(UP)).toBeLessThan(0.06);
    const shown = objects.poses.get('cup')!.place;
    const apart = (): number => shown.distanceTo(shop.bone(`${side}Hand`));
    const hand = apart();
    // All five fingertips are around it: none further from its side than a finger is thick.
    for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const) {
      const seen = shop.bone(`${side}${finger}Distal`).sub(prop.pose.place);
      expect(Math.hypot(seen.x, seen.z)).toBeLessThan(0.04 + 0.03);
    }
    expect(objects.place(side, 'deskPad')).toBeNull();
    // In the picture too it sticks to her hand, at any rhythm of the screen.
    let slid = 0;
    for (let picture = 0; picture < 60; picture += 1) shop.picture(1 / 73, () => { if (prop.tie) slid = Math.max(slid, Math.abs(apart() - hand)); });
    expect(slid).toBeLessThan(0.001);
    shop.run(2);
    expect([objects.state(side), objects.holds(side)]).toEqual(['succeeded', null]);
    expectStanding(shop, new Vector3(1.54, 0.81, -0.12), 0.01);
    // She has given her arm back.
    expect(shop.companion.posing!.held).toEqual([]);
  });

  it('leaves the cup resting or in her hand whenever she is interrupted', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    const ends = new Set<string>();
    for (let at = 3; at < 130; at += 14) {
      let from = objects.poses.get('cup')!.place.clone();
      expect(objects.pickUp(side, 'cupGrip')).toBeNull();
      shop.run(at / 60);
      objects.interrupt(side);
      shop.run(3);
      // What she lets go of stands right below.
      if (objects.holds(side)) { ends.add('held'); from = objects.poses.get('cup')!.place.clone().setY(START.y); objects.drop(side); shop.run(3); } else { ends.add('back'); expect(objects.state(side)).toBe('interrupted'); }
      expectStanding(shop, from, 0.03);
    }
    expect([...ends].sort()).toEqual(['back', 'held']);
  });

  it('keeps or sets down the cup whenever the placing is interrupted', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    const ends = new Set<string>();
    for (let at = 3; at < 130; at += 21) {
      if (!objects.holds(side)) { expect(objects.pickUp(side, 'cupGrip')).toBeNull(); shop.run(3); }
      expect(objects.place(side, 'deskPad')).toBeNull();
      shop.run(at / 60);
      objects.interrupt(side);
      shop.run(3);
      ends.add(objects.holds(side) ? 'held' : 'down');
      if (!objects.holds(side)) expectStanding(shop, new Vector3(1.54, 0.81, -0.12), 0.03);
      else expect(objects.room.props.get('cup')!.pose.place.y).toBeGreaterThan(0.8);
    }
    expect([...ends].sort()).toEqual(['down', 'held']);
  });

  it('gives a cup to one hand only', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    expect(objects.pickUp(other, 'cupGrip')).toBe('busy');
    expect(objects.pickUp(side, 'cupGrip')).toBe('busy');
    shop.run(3);
    expect(objects.pickUp(other, 'cupGrip')).toBe('busy');
    expect([objects.holds(side), objects.holds(other)]).toEqual(['cup', null]);
    expect(objects.place(other, 'deskPad')).toBe('busy');
  });

  it.each([0.8, 0.9])('picks it up and puts it down with arms of %f of their length', async (arms) => {
    const shop = await Workshop.open(read, { arms });
    const { objects } = shop;
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(3);
    expect([objects.state(side), objects.holds(side)]).toEqual(['succeeded', 'cup']);
    expect(objects.place(side, 'deskPad')).toBeNull();
    shop.run(3.5);
    expect([objects.state(side), objects.holds(side)]).toEqual(['succeeded', null]);
    expectStanding(shop, new Vector3(1.54, 0.81, -0.12), 0.015);
  });

  it('bends over the desk for the cup, and stands straight again with it in her hand', async () => {
    const shop = await Workshop.open(read);
    const { objects } = shop;
    const lean = (): number => shop.bone('head').sub(shop.bone('hips')).angleTo(UP) * 180 / Math.PI;
    const before = lean();
    let most = 0;
    objects.pickUp(side, 'cupGrip');
    shop.run(1.5, () => { most = Math.max(most, lean()); });
    expect(most).toBeGreaterThan(before + 12);
    let last = objects.poses.get('cup')!.place.clone();
    shop.run(1.5, () => {
      const now = objects.poses.get('cup')!.place;
      expect(now.distanceTo(last)).toBeLessThan(0.02);
      last = now.clone();
    });
    expect(objects.holds(side)).toBe('cup');
    expect(lean()).toBeLessThan(before + 3);
    // In front of her and clear of the desk, not in her belly.
    expect(last.y).toBeGreaterThan(START.y + 0.08);
    expect(last.x - shop.bone('hips').x).toBeGreaterThan(0.2);
  });

  it('leaves a pinned hand alone, and a cup in a hand that is pinned stays there', async () => {
    const shop = await Workshop.open(read);
    const { objects, companion } = shop;
    const posing = companion.posing!;
    posing.pin(`${side}Hand`, true);
    const pinned = shop.bone(`${side}Hand`);
    expect(objects.pickUp(side, 'cupGrip')).toBe('busy');
    shop.run(1);
    expect(shop.bone(`${side}Hand`).distanceTo(pinned)).toBeLessThan(0.01);
    expectStanding(shop, START, 0.002);
    posing.pin(`${side}Hand`, false);
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(3);

    posing.pin(`${side}Hand`, true);
    const held = objects.poses.get('cup')!.place.clone();
    shop.run(1);
    expect(objects.place(side, 'deskPad')).toBe('busy');
    expect(objects.holds(side)).toBe('cup');
    expect(objects.poses.get('cup')!.place.distanceTo(held)).toBeLessThan(0.02);
    posing.pin(`${side}Hand`, false);
    shop.run(0.5);
    expect(objects.place(side, 'deskPad')).toBeNull();
    shop.run(3);
    expect(objects.state(side)).toBe('succeeded');
    // A pin that comes while she is on her way has the last word.
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(0.4);
    posing.pin(`${side}Hand`, true);
    shop.run(1);
    expect([objects.state(side), objects.holds(side)]).toEqual(['interrupted', null]);
    expect(posing.held).toMatchObject([{ owner: null, pinned: true }]);
  });

  it('feels what it takes no more, and its arm does not either, but the rest of her still does', async () => {
    const shop = await Workshop.open(read);
    const { objects, objects: { room } } = shop;
    objects.pickUp(side, 'cupGrip');
    shop.run(2);
    const prop = room.props.get('cup')!;
    const meets = (kind: keyof typeof KIND): boolean => (prop.collider.collisionGroups() & KIND[kind]) !== 0;
    expect([meets(side), meets(other), meets('body'), meets('fixed'), meets('proxy')]).toEqual([false, true, true, true, false]);
  });

  it('does not reach it with short arms and leaves it alone', async () => {
    const shop = await Workshop.open(read, { arms: 0.15 });
    const { objects } = shop;
    expect(objects.pickUp(side, 'cupGrip')).toBeNull();
    shop.run(5);
    expect([objects.state(side), objects.holds(side)]).toEqual(['unreachable', null]);
    expectStanding(shop, START, 0.002);
    expect(shop.companion.posing!.held).toEqual([]);
  });

  it('lets a person take the hand, with the cup in it', async () => {
    const shop = await Workshop.open(read);
    const { objects, companion } = shop;
    objects.pickUp(side, 'cupGrip');
    shop.run(3);
    const wanted = new Vector3(1.4, 1.05, side === 'left' ? -0.2 : 0.2);
    companion.posing!.reach(`${side}Hand`, wanted, { owner: PERSON });
    shop.run(1.5);
    expect(shop.bone(`${side}Hand`).distanceTo(wanted)).toBeLessThan(0.02);
    expect(objects.holds(side)).toBe('cup');
    expect(objects.poses.get('cup')!.place.distanceTo(wanted)).toBeLessThan(0.16);
  });

  it('gives up when a person takes the hand on its way', async () => {
    const shop = await Workshop.open(read);
    shop.objects.pickUp(side, 'cupGrip');
    shop.run(0.4);
    shop.companion.posing!.reach(`${side}Hand`, new Vector3(1.3, 1.1, side === 'left' ? -0.3 : 0.3), { owner: PERSON });
    shop.run(2);
    expect([shop.objects.state(side), shop.objects.holds(side)]).toEqual(['interrupted', null]);
    expectStanding(shop, START, 0.002);
  });
});

it('refuses what it cannot do before anything changes', async () => {
  const pad: SceneObject = { id: 'book', shape: 'box', size: [0.1, 0.05, 0.1], world: { p: [1.54, 0.785, -0.12], q: [0, 0, 0, 1] }, mass: 0.5, anchors: [] };
  const { objects, run } = await Workshop.open(read, { scene: studio({}, pad) }).then(shop => ({ objects: shop.objects, run: shop.run.bind(shop) }));
  expect(objects.pickUp('left', 'nothing')).toBe('missingTarget');
  // A surface is no grip.
  expect(objects.pickUp('left', 'deskPad')).toBe('missingTarget');
  expect(objects.place('left', 'deskPad')).toBe('busy');
  expect(objects.pickUp('left', 'cupGrip')).toBeNull();
  run(3);
  expect(objects.place('left', 'deskPad')).toBe('blocked');
  expect(objects.holds('left')).toBe('cup');
  objects.room.props.get('book')!.body.setTranslation({ x: 0, y: 0.03, z: 1 }, true);
  run(1);
  expect(objects.place('left', 'deskPad')).toBeNull();
  // Somebody puts the book back while she is on her way.
  run(0.2);
  objects.room.props.get('book')!.body.setTranslation({ x: 1.54, y: 0.79, z: -0.12 }, true);
  run(3);
  expect([objects.state('left'), objects.holds('left')]).toEqual(['blocked', 'cup']);
});

it.each([['too heavy', { mass: 1.01 }], ['fixed', { mass: 0 }], ['too wide', { size: [0.2, 0.1, 0.2] }]] as const)('does not lift what is %s', async (_, cup) => {
  const { objects } = await Workshop.open(read, { scene: studio(cup) });
  expect(objects.pickUp('left', 'cupGrip')).toBe('unsupported');
  expect(objects.state('left')).toBe('idle');
});

it('lifts what weighs just one kilogram', async () => {
  const shop = await Workshop.open(read, { scene: studio({ mass: 1 }) });
  expect(shop.objects.pickUp('left', 'cupGrip')).toBeNull();
  shop.run(3);
  expect(shop.objects.holds('left')).toBe('cup');
});

it('takes a box by its side', async () => {
  const shop = await Workshop.open(read, { scene: studio({ shape: 'box', size: [0.07, 0.1, 0.07] }) });
  expect(shop.objects.pickUp('right', 'cupGrip')).toBeNull();
  shop.run(3);
  expect([shop.objects.state('right'), shop.objects.holds('right')]).toEqual(['succeeded', 'cup']);
  expect(shop.objects.place('right', 'deskPad')).toBeNull();
  shop.run(3);
  expectStanding(shop, new Vector3(1.54, 0.81, -0.12), 0.01);
});

it('puts a cup that fell over the edge back to where it stood', async () => {
  const shop = await Workshop.open(read);
  shop.objects.pickUp('left', 'cupGrip');
  shop.run(3);
  shop.companion.posing!.reach('leftHand', new Vector3(1.15, 1.1, -0.4), { owner: PERSON });
  shop.run(1.5);
  shop.objects.drop('left');
  let lowest = 9;
  shop.run(4, () => { lowest = Math.min(lowest, shop.objects.poses.get('cup')!.place.y); });
  expect(lowest).toBeLessThan(0.75);
  expectStanding(shop, START, 0.01);
});
