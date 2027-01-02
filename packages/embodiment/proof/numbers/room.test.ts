import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { ContactLog, type ContactEvent } from '../../../../companion-ui/src/lib/embodiment/actions/policy.js';
import { UP } from '../../../../companion-ui/src/lib/embodiment/objects/pose.js';
import { gapTo, obstaclesIn } from '../../../../companion-ui/src/lib/embodiment/world/navigate.js';
import type { SceneObject } from '../../../../companion-ui/src/lib/embodiment/world/scene.js';
import { RATES, soundness, towards, type Limit } from './trace.js';
import { begin, lead, SIDES, STUDIO, type Workshop } from './workshop.js';

const box = (id: string, x: number, z: number, width: number, depth: number): SceneObject =>
  ({ id, shape: 'box', size: [width, 1, depth], world: { p: [x, 0.5, z], q: [0, 0, 0, 1] }, mass: 0, anchors: [] });
/** Nobody gets to the bench past these. */
const FENCE = [box('fence', 0, -0.5, 1.9, 0.1), box('leftEnd', -0.9, -1.75, 0.1, 2.4), box('rightEnd', 0.9, -1.75, 0.1, 2.4)];
/** Half as wide as her hips are. */
const HIPS = 0.12;
const PAD = new Vector3(1.54, 0.81, -0.12);
const CUP = new Vector3(1.54, 0.81, 0.12);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

/** What holds for whoever walks: her hips go through nothing, and a sole on the ground stays where it came down. */
function walking(shop: Workshop): Readonly<Record<string, Limit>> {
  const { vrm, companion, room } = shop;
  const feet = SIDES.map((side) => {
    const ankle = vrm.humanoid.getRawBoneNode(`${side}Foot`)!;
    const { x, z } = ankle.getWorldPosition(new Vector3());
    // The heel and the ball of a foot that looks along +x, as she stands in front of the desk.
    return { points: [-0.05, 0.08].map(ahead => ankle.worldToLocal(new Vector3(x + ahead, companion.figure.floor, z))), ankle, down: null as Vector3[] | null };
  });
  const slide = (): number => Math.max(...feet.map((foot) => {
    const now = foot.points.map(point => foot.ankle.localToWorld(point.clone()));
    foot.down = now.every(({ y }) => y < 0.001) ? foot.down ?? now : null;
    return Math.max(0, ...foot.down?.map((was, at) => Math.hypot(was.x - now[at]!.x, was.z - now[at]!.z)) ?? []);
  }));
  const inside = (): number => {
    const { x, z } = shop.bone('hips');
    const own = companion.seat ? room.anchor(companion.seat)?.object : companion.posture === 'changing' ? 'bench' : undefined;
    const walls = Math.min(...STUDIO.size.map((size, axis) => size / 2 - Math.abs(axis === 0 ? x : z)));
    return (HIPS - Math.min(walls, ...obstaclesIn(room, 1.6, own).map(one => gapTo(one, [x, z])))) * 1000;
  };
  return { 'slide of a foot on the ground, mm': { most: 10, of: slide }, 'hips inside something, mm': { most: 0, of: inside } };
}

describe('G06', () => {
  it.each(RATES)('she sits down, gets up, is interrupted halfway down and goes back to the desk, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G06', 'seat', rate);
    const { companion, room } = shop;
    trace.watch({ ...soundness(shop.vrm), ...walking(shop) });
    const go = (order: Parameters<typeof companion.go>[0], seconds: number): void => {
      expect(companion.go(order)).toBe(true);
      trace.ask(order);
      trace.play(seconds, { stall: true });
    };
    go({ to: 'seat', target: 'benchSeat' }, 9);
    expect([companion.going, companion.posture, companion.seat]).toEqual(['there', 'seated', 'benchSeat']);
    const seat = room.anchor('benchSeat')!;
    trace.measure('hips beside the middle of the seat, mm', Math.hypot(shop.bone('hips').x - seat.world.p[0], shop.bone('hips').z - seat.world.p[2]) * 1000, 120);
    go({ to: 'standing' }, 5);
    expect([companion.going, companion.posture]).toEqual(['there', 'standing']);

    // Halfway down she is told to stand.
    companion.go({ to: 'seat', target: 'benchSeat' });
    trace.ask({ to: 'seat', target: 'benchSeat' });
    for (let part = 0; part < 40 && companion.posture !== 'changing'; part += 1) trace.play(0.1);
    expect(companion.posture).toBe('changing');
    go({ to: 'standing' }, 5);
    expect([companion.going, companion.posture, companion.seat]).toEqual(['there', 'standing', null]);
    go({ to: 'approach', target: 'deskFront' }, 6);
    expect(companion.going).toBe('there');
    trace.end();
  });

  it.each(RATES)('a fence keeps her from the bench until it is gone, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G06', 'blocked way', rate, { scene: { ...STUDIO, objects: [...STUDIO.objects, ...FENCE] } });
    const { companion, room } = shop;
    trace.watch({ ...soundness(shop.vrm), ...walking(shop) });
    const from = { ...companion.standing };
    companion.go({ to: 'seat', target: 'benchSeat' });
    trace.ask({ to: 'seat', target: 'benchSeat' });
    trace.play(1, { stall: true });
    expect(companion.going).toBe('blocked');
    trace.measure('way she went although it was blocked, mm', Math.hypot(companion.standing.x - from.x, companion.standing.z - from.z) * 1000, 0);
    room.move('fence', { p: [0, 0.5, 2.9], q: [0, 0, 0, 1] });
    trace.ask({ move: 'fence' });
    companion.go({ to: 'seat', target: 'benchSeat' });
    trace.ask({ to: 'seat', target: 'benchSeat' });
    trace.play(9, { stall: true });
    expect([companion.going, companion.posture]).toEqual(['there', 'seated']);
    trace.end();
  });
});

describe('G08', () => {
  it.each(RATES)('either hand takes the cup and puts it down, also with shorter arms, at %i Hz', async (rate) => {
    for (const side of SIDES) for (const arms of [1, 0.8]) {
      const { shop, trace } = await begin('G08', `cup ${side} ${arms}`, rate, { arms });
      const { objects } = shop;
      const prop = objects.room.props.get('cup')!;
      const cup = (): Vector3 => prop.pose.place;
      let hand: number | null = null;
      const slip = (drawn: boolean): number => {
        if (!prop.tie) { hand = null; return 0; }
        const now = (drawn ? objects.poses.get('cup')!.place : cup()).distanceTo(shop.bone(`${side}Hand`));
        const first = hand ??= now;
        return Math.abs(now - first) * 1000;
      };
      let before = cup().clone();
      trace.watch({
        ...soundness(shop.vrm),
        'hands that own the cup': { most: 1, of: () => SIDES.filter(one => objects.holds(one) === 'cup').length },
        'lean of the cup, degrees': { most: 5, of: () => UP.clone().applyQuaternion(prop.pose.turn).angleTo(UP) * 180 / Math.PI },
        'way of the cup in one step, mm': { most: 60, of: () => { const way = cup().distanceTo(before) * 1000; before = cup().clone(); return way; } },
        'slip of the cup in her hand, mm': { most: 1, of: slip },
      });
      expect(objects.pickUp(side, 'cupGrip')).toBeNull();
      trace.ask({ pickUp: side });
      trace.play(3.2, { stall: true });
      expect([objects.state(side), objects.holds(side)]).toEqual(['succeeded', 'cup']);
      expect(cup().y - CUP.y).toBeGreaterThan(0.08);
      expect(objects.place(side, 'deskPad')).toBeNull();
      trace.ask({ place: side });
      trace.play(3.7, { stall: true });
      expect([objects.state(side), objects.holds(side), prop.owner, objects.room.rests(prop)]).toEqual(['succeeded', null, null, true]);
      trace.measure('cup from where it shall stand, mm', cup().distanceTo(PAD) * 1000, 20);
      trace.end();
    }
  });

  it.each(RATES)('arms that are far too short fail, and the cup stays, at %i Hz', async (rate) => {
    const { shop, trace } = await begin('G08', 'out of reach', rate, { arms: 0.15 });
    const { objects } = shop;
    const prop = objects.room.props.get('cup')!;
    // Arms of 8 cm cannot bend by much. Her own body and the desk press them back by up to five degrees, which is no flip.
    const { 'limbs that flipped': _, ...sound } = soundness(shop.vrm);
    trace.watch({ ...sound, 'way of the cup, mm': { most: 2, of: () => prop.pose.place.distanceTo(CUP) * 1000 } });
    expect(objects.pickUp('right', 'cupGrip')).toBeNull();
    trace.ask({ pickUp: 'right' });
    trace.play(5.5, { stall: true });
    expect([objects.state('right'), objects.holds('right')]).toEqual(['unreachable', null]);
    trace.end();
  });
});

describe('G09', () => {
  for (const forces of [false, true]) {
    it.each(RATES)(`an arm moved by ${forces ? 'forces' : 'the pose'} meets the desk, and every touch ends, at %i Hz`, async (rate) => {
      const desk = STUDIO.objects.find(({ id }) => id === 'desk')!;
      const { shop, trace } = await begin('G09', forces ? 'forces' : 'pose', rate, { scene: { ...STUDIO, objects: [desk] } });
      const { objects } = shop;
      objects.yields('right', forces);
      const top = desk.world.p[1] + desk.size[1] / 2;
      const over = (place: Vector3): boolean => Math.abs(place.x - desk.world.p[0]) < desk.size[0] / 2 && Math.abs(place.z - desk.world.p[2]) < desk.size[2] / 2;
      const depth = (): number => Math.max(-1000, ...['rightHand', 'rightMiddleDistal'].map(bone => shop.bone(bone as 'rightHand')).filter(over).map(({ y }) => (top - y) * 1000));
      trace.watch({ ...soundness(shop.vrm), 'bones of the hand below the top of the desk, mm': { most: 0, of: depth } });
      const log = new ContactLog();
      const told: ContactEvent[] = [];
      const each = (): void => { told.push(...log.advance(objects.touches, () => shop.companion.steps)); };
      const high = new Vector3(1.5, 0.95, 0.15);
      for (const [from, to] of [[shop.bone('rightHand').setY(0.95), high], [high, new Vector3(1.5, 0.6, 0.15)], [new Vector3(1.5, 0.6, 0.15), high]] as const) {
        const way = towards(from, to, 0.5);
        trace.play(1, { stall: true, each, lead: time => lead(shop, 'rightHand', way(time)) });
      }
      // Somebody puts a hand on her arm and takes it away.
      const place = shop.bone('rightLowerArm').lerp(shop.bone('rightHand'), 0.5);
      objects.operate([{ source: 'userRight', place, radius: 0.05 }]);
      trace.ask({ touch: place.toArray() });
      trace.play(0.4, { each });
      objects.operate([]);
      trace.ask({ touch: null });
      trace.play(0.6, { each });
      const begun = told.filter(({ phase }) => phase === 'begin');
      expect(begun.length).toBeGreaterThan(0);
      for (const { source, region } of begun) {
        const phases = told.filter(one => one.source === source && one.region === region).map(({ phase }) => phase);
        expect(phases.every((phase, at) => phase === (at % 2 === 0 ? 'begin' : 'end')) && phases.length % 2 === 0, `${source} ${region}: ${phases.join(' ')}`).toBe(true);
      }
      expect([objects.yielding('right'), objects.failure('right')]).toEqual([forces, null]);
      trace.end();
    });
  }
});
