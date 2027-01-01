import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Ray, Vector3 } from 'three';
import { expect, it, vi } from 'vitest';
import { PERSON } from '../reach/posing.js';
import { Lap, Legs, Travel } from '../world/index.js';
import { STUDIO } from '../world/studio.js';
import { LiveObjects } from './live.js';
import { SAMPLE, Workshop, type ReadSample } from './figure-fixture.js';

const read: ReadSample = name => readFileSync(resolve(import.meta.dirname, SAMPLE, name));
const CUP = STUDIO.objects.find(({ id }) => id === 'cup')!.world;
const placeOf = ({ room }: Workshop): Vector3 => new Vector3(...room.place('cup')!.p);

it('tells the room where a thing is while she carries it, and nothing while it rests', async () => {
  const shop = await Workshop.open(read);
  const { room, objects } = shop;
  const at = room.revision;
  shop.run(1);
  expect(room.revision).toBe(at);
  objects.pickUp('left', 'cupGrip');
  shop.run(3, () => { expect(placeOf(shop).distanceTo(objects.poses.get('cup')!.place)).toBeLessThan(0.001); });
  expect(placeOf(shop).y).toBeGreaterThan(0.88);
  // Where it last stood is what counts while it is in her hand.
  expect(new Vector3(...shop.companion.objects!.rest('cup')!.p).distanceTo(new Vector3(...CUP.p))).toBeLessThan(0.002);
  objects.place('left', 'deskPad');
  shop.run(3);
  expect(shop.companion.objects!.rest('cup')).toBe(room.place('cup'));
  const after = room.revision;
  shop.run(1);
  expect(room.revision).toBe(after);
});

it('heeds whoever else moves a thing, also out of her hand', async () => {
  const shop = await Workshop.open(read);
  const { room, objects } = shop;
  room.move('cup', { p: [1.6, 0.81, -0.3], q: [0, 0, 0, 1] });
  shop.run(1);
  expect(placeOf(shop).distanceTo(new Vector3(1.6, 0.81, -0.3))).toBeLessThan(0.002);
  room.move('cup', CUP);
  objects.pickUp('left', 'cupGrip');
  shop.run(3);
  room.move('cup', { p: [1.6, 0.81, -0.3], q: [0, 0, 0, 1] });
  shop.run(1);
  expect([objects.holds('left'), objects.busy('left')]).toEqual([null, false]);
  expect(placeOf(shop).distanceTo(new Vector3(1.6, 0.81, -0.3))).toBeLessThan(0.002);
  // A desk that is gone carries nothing any more.
  room.move('desk', { p: [-2, 0.38, 2], q: [0, 0, 0, 1] });
  shop.run(1);
  expect(placeOf(shop).y).toBeLessThan(0.1);
});

it('does not go away with a thing in her hand, and leaves it behind in its place', async () => {
  const shop = await Workshop.open(read);
  const { companion, room, objects } = shop;
  objects.pickUp('right', 'cupGrip');
  shop.run(0.2);
  expect(companion.go({ to: 'seat', target: 'benchSeat' })).toBe(false);
  shop.run(3);
  expect(companion.go({ to: 'seat', target: 'benchSeat' })).toBe(false);
  companion.enter(null);
  expect(placeOf(shop).distanceTo(new Vector3(...CUP.p))).toBeLessThan(0.002);
  expect(companion.things).toBeNull();
  expect(room.place('cup')!.q).toHaveLength(4);
  shop.companion.advance(1 / 60, new Vector3(4, 1.4, 0), false);
});

it('gives way to a finger on her arm only when it shall', async () => {
  const shop = await Workshop.open(read);
  const { companion } = shop;
  const goal = new Vector3(1.3, 1.1, -0.25);
  companion.posing!.reach('leftHand', goal, { owner: PERSON });
  shop.run(1.5);
  /** From above onto the middle of her forearm, and then further forward. */
  const push = (): number => {
    const from = shop.bone('leftLowerArm').lerp(shop.bone('leftHand'), 0.5);
    let gave = 0;
    for (let step = 0; step < 60; step += 1) {
      companion.feel(new Ray(new Vector3(from.x, 3, from.z + 0.02 + Math.min(step, 40) / 40 * 0.05), new Vector3(0, -1, 0)));
      shop.run(1 / 60);
      gave = Math.max(gave, shop.bone('leftHand').distanceTo(goal));
    }
    companion.feel(null);
    shop.run(1.5);
    expect(shop.bone('leftHand').distanceTo(goal)).toBeLessThan(0.006);
    return gave;
  };
  expect(push()).toBeLessThan(0.003);
  companion.yielding = true;
  shop.run(0.5);
  expect(companion.yielding).toBe(true);
  expect(push()).toBeGreaterThan(0.01);
});

it('keeps the cup up when the stage lets go of her, also out of the hand of a person', async () => {
  const shop = await Workshop.open(read);
  const { companion, objects } = shop;
  /** She is let go of, as by a pause, and neither the cup nor the hand moves much in any step after that. */
  const stays = (most: number): void => {
    companion.letGo();
    const at = placeOf(shop);
    let last = at;
    shop.run(1.5, () => {
      const now = placeOf(shop);
      expect(now.distanceTo(last)).toBeLessThan(most);
      expect(now.distanceTo(shop.bone('leftHand'))).toBeLessThan(0.25);
      last = now;
    });
    expect(last.distanceTo(at)).toBeLessThan(0.03);
    expect(objects.holds('left')).toBe('cup');
  };
  objects.pickUp('left', 'cupGrip');
  shop.run(3);
  expect(placeOf(shop).y).toBeGreaterThan(0.88);
  stays(0.005);
  const { posing } = companion;
  // The person has just let go of that hand, or has not yet.
  for (const over of [true, false]) {
    const { y } = placeOf(shop);
    posing!.reach('leftHand', shop.bone('leftHand').add(new Vector3(-0.05, 0.1, 0)), { owner: PERSON });
    shop.run(1);
    if (over) posing!.reach('leftHand', null, { owner: PERSON });
    // Her wrist turns back at once, and the cup with it.
    stays(0.05);
    expect(placeOf(shop).y).toBeGreaterThan(y + 0.05);
  }
  // What is only under way ends.
  objects.place('left', 'deskPad');
  shop.run(0.3);
  companion.letGo();
  expect([objects.state('left'), objects.holds('left')]).toEqual(['interrupted', 'cup']);
  objects.drop('left');
  shop.run(1);
  companion.posing!.reach('rightHand', shop.bone('rightHand').add(new Vector3(0.1, 0.1, 0)));
  companion.letGo();
  expect(companion.posing!.held).toEqual([]);
});

it('opens the things of a room for the last who asked, and frees what came too late', async () => {
  const shop = await Workshop.open(read);
  const { companion, room } = shop;
  const load = LiveObjects.open.bind(LiveObjects);
  let ready = (): void => undefined;
  const loading = new Promise<void>((resolve) => { ready = resolve; });
  const open = vi.spyOn(LiveObjects, 'open').mockImplementation(async (...all) => { await loading; return load(...all); });
  const freed = vi.spyOn(LiveObjects.prototype, 'dispose');
  const home = { room, Lap, Legs, Travel };
  companion.enter(home);
  freed.mockClear();
  const first = companion.takeUp();
  // What makes them solid is still being loaded.
  await vi.waitFor(() => { expect(open).toHaveBeenCalledOnce(); });
  companion.enter(null);
  companion.enter(home);
  const second = companion.takeUp();
  await vi.waitFor(() => { expect(open).toHaveBeenCalledTimes(2); });
  ready();
  await Promise.all([first, second]);
  expect([open.mock.calls.length, freed.mock.calls.length]).toEqual([2, 1]);
  expect(companion.objects).toBe(await open.mock.results[1]!.value);
  companion.enter(home);
  freed.mockClear();
  const late = companion.takeUp();
  await vi.waitFor(() => { expect(open).toHaveBeenCalledTimes(3); });
  companion.dispose();
  await late;
  expect(freed).toHaveBeenCalledOnce();
  expect(companion.objects).toBeNull();
  vi.restoreAllMocks();
});
