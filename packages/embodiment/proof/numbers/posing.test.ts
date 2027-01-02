import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { RATES, soundness, towards } from './trace.js';
import { begin, lead, PERSON, SIDES, STUDIO, type Scene } from './workshop.js';

/** Nothing near her, so that only she decides what she can reach. */
const EMPTY: Scene = { ...STUDIO, objects: [{ ...STUDIO.objects.find(({ id }) => id === 'desk')!, world: { p: [2.6, 0.38, -2.2], q: [0, 0, 0, 1] } }] };
const DESK = STUDIO.objects.find(({ id }) => id === 'desk')!;
/** A hand that changes sides goes further than this in one step, in metres: the length of her forearm. */
const LEAP = 0.22;
const WAVE = { id: 'wave', provenance: 'chosen', expression: 'neutral', intensity: 1, holdMs: 2000, timestamp: '2026-01-01T00:00:00.000Z', gesture: 'wave' } as const;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('G04', () => {
  it.each(RATES)('a wrist is dragged while both feet are planted, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G04', 'planted feet', rate, { scene: EMPTY });
    const { companion, vrm, bone } = { companion: shop.companion, vrm: shop.vrm, bone: shop.bone.bind(shop) };
    for (const side of SIDES) companion.posing!.pin(`${side}Foot`, true);
    trace.ask({ pin: ['leftFoot', 'rightFoot'] });
    const anchors = SIDES.map(side => [side, bone(`${side}Foot`)] as const);
    const feet = Object.fromEntries(anchors.map(([side, anchor]) => [`${side} ankle from its anchor, mm`, { most: 10, of: () => bone(`${side}Foot`).distanceTo(anchor) * 1000 }]));
    const sound = { ...soundness(vrm), ...feet };
    let from = bone('leftHand');
    const hips = bone('hips');
    // In front of her, across her, and low beside her.
    for (const [ahead, up, out] of [[0.35, 0.4, -0.1], [0.3, 0.2, 0.2], [0.1, 0.05, -0.35]] as const) {
      const goal = hips.clone().add(new Vector3(ahead, up, out));
      const way = towards(from, goal, 0.6);
      trace.watch(sound);
      trace.play(1.1, { stall: true, lead: time => (time < 0.7 ? lead(shop, 'leftHand', way(time)) : undefined) });
      // It has been held there for half a second.
      trace.watch({ ...sound, 'wrist from its goal, mm': { most: 20, of: () => bone('leftHand').distanceTo(goal) * 1000 } });
      trace.play(0.6);
      from = goal;
    }
    trace.end();
  });

  it.each(RATES)('two hands are pulled further than they reach, along straight arms, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G04', 'beyond reach', rate, { scene: EMPTY });
    const posing = shop.companion.posing!;
    trace.watch({ ...soundness(shop.vrm), 'way of a hand in one step, m': { most: LEAP, of: wayOf(() => SIDES.map(side => shop.bone(`${side}Hand`))) } });
    trace.play(0.5);
    // Straight up over both shoulders, where the bend of an elbow has no side of its own, and then apart.
    const starts = SIDES.map(side => shop.bone(`${side}Hand`));
    const ups = SIDES.map(side => shop.bone(`${side}UpperArm`).add(new Vector3(0, 1.5, 0)));
    const sides = SIDES.map(side => shop.bone(`${side}UpperArm`).add(new Vector3(0, 0, side === 'left' ? -2 : 2)));
    for (const [from, to] of [[starts, ups], [ups, sides]] as const) {
      const ways = SIDES.map((_, which) => towards(from[which]!, to[which]!, 0.8));
      trace.play(1.4, { stall: true, lead: time => SIDES.map((side, which) => lead(shop, `${side}Hand`, ways[which]!(time))) });
    }
    const held = posing.held.filter(({ effector }) => effector.endsWith('Hand'));
    expect(held).toHaveLength(2);
    for (const { effector, missing } of held) {
      const which = effector === 'leftHand' ? 0 : 1;
      const far = shop.bone(effector as VRMHumanBoneName).distanceTo(sides[which]!);
      expect(missing, 'she says that she does not get there').toBeGreaterThan(0.5);
      trace.measure('residual that is told from the one that is seen, mm', Math.abs(far - missing) * 1000, 5);
    }
    trace.end();
  });

  it.each(RATES)('a desk is in the way of a forearm and then is not, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G04', 'desk in the way', rate, { scene: { ...STUDIO, objects: [DESK] } });
    const { objects } = shop;
    const depth = (): number => {
      const [elbow, wrist] = [shop.bone('rightLowerArm'), shop.bone('rightHand')];
      let least = Infinity;
      for (let share = 0; share <= 1; share += 0.05) least = Math.min(least, outside(elbow.clone().lerp(wrist, share)));
      return -least * 1000;
    };
    const sound = soundness(shop.vrm);
    trace.watch({ ...sound, 'middle of the forearm inside the desk, mm': { most: 0, of: depth } });
    const over = new Vector3(1.5, 0.95, 0.15);
    const under = new Vector3(1.5, 0.6, 0.15);
    for (const [from, to] of [[shop.bone('rightHand').setY(0.95), over], [over, under]] as const) {
      const way = towards(from, to, 0.6);
      trace.play(1.2, { stall: true, lead: time => lead(shop, 'rightHand', way(time)) });
    }
    expect(objects.blocked('right')).toBe(true);
    expect(shop.bone('rightHand').distanceTo(under)).toBeGreaterThan(0.1);
    objects.room.remove('desk');
    trace.ask({ remove: 'desk' });
    trace.watch(sound);
    trace.play(1);
    trace.measure('wrist from its goal without the desk, mm', shop.bone('rightHand').distanceTo(under) * 1000, 20);
    expect(objects.blocked('right')).toBe(false);
    trace.end();
  });

  it.each(RATES)('a hand is let go while the gesture below it changes, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G04', 'released into a gesture', rate, { scene: EMPTY });
    const { companion, vrm } = shop;
    const posing = companion.posing!;
    const left = shop.bone('leftHand').add(new Vector3(0.15, 0.25, 0));
    posing.reach('leftHand', left, { owner: PERSON });
    trace.ask({ effector: 'leftHand', to: left.toArray() });
    trace.play(0.8);
    posing.pin('leftHand', true);
    posing.reach('leftHand', null, { owner: PERSON });
    trace.ask({ pin: ['leftHand'] });
    trace.play(0.4);
    const pinned = shop.bone('leftHand');
    trace.watch({
      ...soundness(vrm), 'pinned wrist from its pin, mm': { most: 20, of: () => shop.bone('leftHand').distanceTo(pinned) * 1000 },
      'way of a hand in one step, m': { most: LEAP, of: wayOf(() => [shop.bone('rightHand')]) },
    });
    const way = towards(shop.bone('rightHand'), shop.bone('hips').add(new Vector3(0.35, 0.3, 0.15)), 0.4);
    trace.play(0.8, { lead: time => lead(shop, 'rightHand', way(time)) });
    companion.act(WAVE);
    trace.ask({ gesture: 'wave' });
    trace.play(0.3, { lead: () => undefined });
    posing.reach('rightHand', null, { owner: PERSON });
    trace.ask({ release: 'rightHand' });
    trace.play(1, { stall: true });
    expect(posing.held).toMatchObject([{ effector: 'leftHand', owner: null, pinned: true }]);
    expect(companion.gesture, 'the gesture goes on').toBe('playing');
    trace.end();
  });

  it.each(RATES)('the simulation of an arm loses its numbers after a late picture, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G04', 'invalid motor', rate);
    const { objects } = shop;
    const joints = (): number => objects.room.world.impulseJoints.len();
    const before = joints();
    objects.yields('right', true);
    const goal = new Vector3(1.3, 1.1, 0.25);
    trace.watch(soundness(shop.vrm));
    trace.play(1.2, { stall: true, lead: () => lead(shop, 'rightHand', goal) });
    expect([objects.yielding('right'), joints() > before]).toEqual([true, true]);
    const moving = objects.room.world.bodies.getAll().filter(body => body.isDynamic());
    for (const body of moving) body.setTranslation({ x: NaN, y: 0, z: 0 }, true);
    trace.ask({ spoil: moving.length });
    trace.play(1.2, { stall: true });
    expect([objects.yielding('right'), objects.failure('right')]).toEqual([false, 'notFinite']);
    trace.measure('joints without an owner', joints() - before, 0);
    trace.measure('wrist from its goal, mm', shop.bone('rightHand').distanceTo(goal) * 1000, 20);
    trace.end();
  });
});

describe('G05', () => {
  it.each(RATES)('a pose with two pins is saved, given up and taken again, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G05', 'pose there and back', rate, { scene: EMPTY });
    const posing = shop.companion.posing!;
    const sound = soundness(shop.vrm);
    trace.watch(sound);
    const hips = shop.bone('hips');
    const ways = [['leftHand', new Vector3(0.3, 0.35, -0.2)], ['rightHand', new Vector3(0.25, 0.1, 0.25)]] as const;
    trace.play(1, { lead: () => ways.map(([hand, off]) => lead(shop, hand, hips.clone().add(off))) });
    posing.pin('leftHand', true, { turned: true });
    posing.pin('rightFoot', true);
    for (const [hand] of ways) posing.reach(hand, null, { owner: PERSON });
    trace.ask({ pin: ['leftHand', 'rightFoot'] });
    posing.reach('rightHand', shop.bone('rightHand'), { owner: PERSON });
    const saved = JSON.parse(JSON.stringify(posing.commit())) as ReturnType<typeof posing.saved>;
    posing.reach('rightHand', null, { owner: PERSON });
    expect(saved.pins.map(({ effector }) => effector).sort()).toEqual(['leftHand', 'rightFoot']);

    posing.reset();
    trace.ask({ clear: true });
    trace.play(1);
    expect(posing.active).toBe(false);
    // Somebody who opens the page anew.
    const again = await begin('G05', 'pose there and back', rate, { scene: EMPTY });
    const other = again.shop.companion.posing!;
    for (const [where, one] of [['the same figure', posing], ['a page opened anew', other]] as const) {
      expect(one.assume(saved)).toBe(true);
      (one === posing ? trace : again.trace).play(1.2, { stall: true });
      const now = one.saved();
      for (const [bone, turn] of Object.entries(saved.bones)) {
        const off = new Quaternion(...turn).angleTo(new Quaternion(...now.bones[bone as VRMHumanBoneName]!)) * 180 / Math.PI;
        trace.measure(`turn of a joint on ${where}, degrees`, off, 0.5);
      }
      trace.measure(`hips on ${where}, mm`, new Vector3(...now.hips).distanceTo(new Vector3(...saved.hips)) * 1000, 1);
      expect(now.pins).toHaveLength(saved.pins.length);
      for (const { effector, at } of saved.pins) {
        const pin = now.pins.find(found => found.effector === effector)!;
        trace.measure(`a pin on ${where}, mm`, new Vector3(...pin.at).distanceTo(new Vector3(...at)) * 1000, 1);
      }
    }
    trace.end();
  });
});

/** How far a point is from the desk, less than nothing inside. */
function outside(point: Vector3): number {
  const { size, world } = DESK;
  const [x, y, z] = point.toArray().map((one, axis) => Math.abs(one - world.p[axis]!) - size[axis]! / 2) as [number, number, number];
  const most = Math.max(x, y, z);
  return most < 0 ? most : Math.hypot(Math.max(x, 0), Math.max(y, 0), Math.max(z, 0));
}

/** How far the fastest of some points has come since it was asked last. */
function wayOf(places: () => Vector3[]): () => number {
  let before: Vector3[] | null = null;
  return () => {
    const now = places();
    const way = before ? Math.max(...now.map((one, which) => one.distanceTo(before![which]!))) : 0;
    before = now;
    return way;
  };
}
