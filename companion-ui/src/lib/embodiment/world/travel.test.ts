// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Quaternion, Vector3, type Object3D } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { deadlineOf } from '../actions/catalog.js';
import { Companion, type Home } from '../companion.js';
import { loadModel } from '../load-model.js';
import { humanoidModel, modelBuffer, motionFile } from '../model-fixture.js';
import { PERSON } from '../reach/posing.js';
import { POSED } from '../reach/saved-pose.js';
import { gapTo, obstaclesIn } from './navigate.js';
import { Lap, Legs, Room, Travel } from './index.js';
import type { Scene, SceneObject } from './scene.js';
import { STUDIO } from './studio.js';
import type { Order } from './travel.js';

const signal = new AbortController().signal;
const home = (room: Room): Home => ({ room, Lap, Legs, Travel });
const WATCHING = new Vector3(0, 1.5, 4);
const SAMPLE = resolve(import.meta.dirname, '../../../../../packages/embodiment/sample');
const SIDES = ['left', 'right'] as const;

/** The sample figure without its pictures, which nobody can decode here. */
function sampleModel(): ArrayBuffer {
  const file = readFileSync(`${SAMPLE}/figure.vrm`);
  const size = file.readUInt32LE(12);
  const json = JSON.parse(file.subarray(20, 20 + size).toString()) as Record<string, unknown> & { materials: { name: string }[] };
  delete json.images;
  delete json.textures;
  json.materials = json.materials.map(({ name }) => ({ name }));
  return modelBuffer(json, new Uint8Array(file.subarray(28 + size)));
}
const FIGURES = { 'VRM 0': () => humanoidModel('0'), 'VRM 1': () => humanoidModel('1'), 'the sample': sampleModel } as const;
type Name = keyof typeof FIGURES;
const NAMES = Object.keys(FIGURES) as Name[];

class Stage {
  readonly slides = { left: 0, right: 0 };
  /** The deepest she has been in anything but a seat, in metres, as a body of 0.12 m around the middle of her hips. */
  closest = Infinity;
  private readonly contacts = new Map<Object3D, { points: Vector3[]; down: Vector3[] | null }>();

  private constructor(readonly vrm: VRM, readonly companion: Companion, readonly room: Room) {
    for (const side of SIDES) {
      const ankle = vrm.humanoid.getRawBoneNode(`${side}Foot`)!;
      const { x, z } = ankle.getWorldPosition(new Vector3());
      // The heel and the ball of the foot.
      this.contacts.set(ankle, { points: [-0.05, 0.08].map(ahead => ankle.worldToLocal(new Vector3(x, companion.figure.floor, z + ahead))), down: null });
    }
    companion.enter(home(room));
  }

  static async open(name: Name, scene: Scene = STUDIO, motions = true): Promise<Stage> {
    const model = await loadModel(FIGURES[name](), signal);
    let chance = 7;
    const companion = await Companion.from(model, model.vrm!, { contact: false, random: () => (chance = (chance * 16807) % 2147483647) / 2147483647 });
    if (motions) {
      await companion.learn([
        { id: 'sway', kind: 'idle', loop: true, data: motionFile({ seconds: 2, lift: 0.3, hop: -0.01, forward: 0.01 }) },
        { id: 'wave', kind: 'gesture', gesture: 'wave', loop: false, data: motionFile({ seconds: 2, lift: 1.4 }) },
      ], signal);
    }
    const stage = new Stage(model.vrm!, companion, new Room(scene));
    stage.run(0.2);
    return stage;
  }

  place(bone: VRMHumanBoneName): Vector3 {
    this.vrm.scene.updateMatrixWorld();
    return this.vrm.humanoid.getRawBoneNode(bone)!.getWorldPosition(new Vector3());
  }

  /** One picture after the other. Whatever lies on the floor in two of them must not have moved in between. */
  run(seconds: number, { rate = 60, until = (): boolean => false, each = (): void => undefined } = {}): number {
    let frame = 0;
    for (; frame < Math.round(seconds * rate) && !until(); frame += 1) {
      this.companion.advance(1 / rate, WATCHING, false);
      this.look();
      each();
    }
    return frame / rate;
  }

  private look(): void {
    const { companion: { posture, seat }, room } = this;
    SIDES.forEach((side) => {
      const ankle = this.vrm.humanoid.getRawBoneNode(`${side}Foot`)!;
      const contact = this.contacts.get(ankle)!;
      ankle.updateWorldMatrix(true, false);
      const now = contact.points.map(point => ankle.localToWorld(point.clone()));
      expect(Math.min(...now.map(({ y }) => y)), `${side} foot above the floor`).toBeGreaterThan(-0.004);
      const down = now.every(({ y }) => y < 0.001);
      contact.down = down ? contact.down ?? now : null;
      contact.down?.forEach((was, at) => { this.slides[side] = Math.max(this.slides[side], Math.hypot(was.x - now[at]!.x, was.z - now[at]!.z)); });
    });
    const { x, z } = this.place('hips');
    const own = seat ? room.anchor(seat)?.object : undefined;
    for (const obstacle of obstaclesIn(room, 1.6, posture === 'standing' || posture === 'walking' ? undefined : own)) this.closest = Math.min(this.closest, gapTo(obstacle, [x, z]));
  }

  go(order: Order, seconds = 15, options: Parameters<Stage['run']>[1] = {}): number {
    expect(this.companion.go(order)).toBe(true);
    return this.run(seconds, { ...options, until: () => this.companion.going !== 'going' });
  }
  expectSteady(): void {
    for (const side of SIDES) expect(this.slides[side], `${side} foot`).toBeLessThan(0.01);
    expect(this.closest).toBeGreaterThan(0.12);
  }
}
const turns = (vrm: VRM): Quaternion[] => POSED.flatMap(name => vrm.humanoid.getRawBoneNode(name)?.quaternion.clone() ?? []);
const box = (id: string, x: number, z: number, width: number, depth: number): SceneObject =>
  ({ id, shape: 'box', size: [width, 1, depth], world: { p: [x, 0.5, z], q: [0, 0, 0, 1] }, mass: 0, anchors: [] });

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('Travel', () => {
  it.each(NAMES)('walks %s to the desk, stays there, sits down on the bench and gets up again', async (name) => {
    const stage = await Stage.open(name);
    const { companion } = stage;
    let fastest = 0;
    let quickest = 0;
    let last = companion.standing;
    const watch = (): void => {
      const now = companion.standing;
      fastest = Math.max(fastest, Math.hypot(now.x - last.x, now.z - last.z) * 60);
      quickest = Math.max(quickest, Math.abs(Math.atan2(Math.sin(now.yaw - last.yaw), Math.cos(now.yaw - last.yaw))) * 60 * 180 / Math.PI);
      last = now;
    };
    const walked = stage.go({ to: 'approach', target: 'deskFront' }, 15, { each: watch });
    expect(companion.going).toBe('there');
    expect(walked).toBeLessThan(6);
    expect(companion.standing.x).toBeCloseTo(1.12, 6);
    expect(companion.standing.yaw).toBeCloseTo(Math.PI / 2, 6);
    const there = stage.place('hips');
    expect(Math.hypot(there.x - 1.12, there.z)).toBeLessThan(0.05);
    stage.run(3);
    // She does not go back to where she came from.
    expect(stage.place('hips').distanceTo(there)).toBeLessThan(0.05);
    expect(companion.moving).toBe(false);

    stage.go({ to: 'seat', target: 'benchSeat' }, 20, { each: watch });
    expect(companion.going).toBe('there');
    expect(companion.posture).toBe('seated');
    const hips = stage.place('hips');
    expect(Math.hypot(hips.x, hips.z + 1.55)).toBeLessThan(0.005);
    expect(hips.y).toBeGreaterThan(0.5);
    for (const side of SIDES) expect(stage.place(`${side}LowerLeg`).z).toBeGreaterThan(hips.z + 0.2);
    stage.run(2, { each: () => { expect(stage.place('hips').distanceTo(hips)).toBeLessThan(0.005); } });

    stage.go({ to: 'standing' }, 4);
    expect(companion.going).toBe('there');
    expect(companion.posture).toBe('standing');
    expect(stage.place('hips').y).toBeGreaterThan(companion.figure.hips - companion.figure.floor - 0.04);
    stage.run(1);
    stage.expectSteady();
    expect(fastest).toBeLessThanOrEqual(1.0001);
    expect(quickest).toBeLessThanOrEqual(120.01);
  });

  it('steps back to a seat without turning, and has arrived only after six steps in which she is held up', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion } = stage;
    const held = { standing: 0, seated: 0 };
    const count = (posture: 'standing' | 'seated') => () => { held[posture] = companion.posture === posture ? held[posture] + 1 : 0; };
    stage.go({ to: 'approach', target: 'deskFront' }, 15, { each: count('standing') });
    let back: { z: number; most: number; turned: number } | null = null;
    stage.go({ to: 'seat', target: 'benchSeat' }, 15, { each: () => {
      count('seated')();
      const { z, yaw } = companion.standing;
      if (companion.posture !== 'changing') return;
      back ??= { z, most: z, turned: 0 };
      // The bench looks along +z, so that backwards is always less of it.
      expect(z).toBeLessThanOrEqual(back.most + 1e-9);
      back.most = z;
      back.turned = Math.max(back.turned, Math.abs(Math.sin(yaw / 2)));
    } });
    expect(back!.z - back!.most).toBeGreaterThan(0.1);
    expect(back!.turned).toBeLessThan(0.01);
    expect(held.standing).toBe(6);
    expect(held.seated).toBe(6);
    stage.expectSteady();
  });

  it('is on her feet before the action has to be over, also where only seven pictures are drawn in a second', async () => {
    const stage = await Stage.open('the sample');
    stage.go({ to: 'seat', target: 'benchSeat' }, 20);
    const { companion } = stage;
    companion.go({ to: 'standing' });
    const took = stage.run(20, { rate: 7, until: () => companion.going !== 'going' });
    expect(companion.going).toBe('there');
    expect(took * 60).toBeLessThan(deadlineOf({ id: 'up', action: 'stand' }));
  });

  it('goes on to the closer end when an order is taken back halfway down or up', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion, room } = stage;
    const high = stage.place('hips').y;
    stage.go({ to: 'seat', target: 'benchSeat' });
    const low = stage.place('hips').y;
    for (const to of ['seat', 'standing'] as const) {
      for (const share of [0.15, 0.35, 0.65, 0.85]) {
        // Share of the way down.
        const down = (): number => (high - stage.place('hips').y) / (high - low);
        companion.enter(home(room), { x: 0, z: -0.9, yaw: 0 }, to === 'seat' ? null : 'benchSeat');
        if (to === 'standing') stage.run(3, { until: () => companion.posture === 'seated' });
        companion.go(to === 'seat' ? { to, target: 'benchSeat' } : { to });
        stage.run(9, { until: () => companion.posture === 'changing' && (to === 'seat' ? down() > share : down() < share) });
        companion.halt();
        stage.run(5, { until: () => !companion.moving });
        expect(companion.posture, `${to} ${share}`).toBe(share > 0.5 ? 'seated' : 'standing');
      }
    }
  });

  it('can begin on a seat, by sitting down there', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion, room } = stage;
    expect(companion.enter(home(room), null, 'benchSeat')).toBe(true);
    expect(companion.seat).toBe('benchSeat');
    expect(stage.run(3, { until: () => companion.posture === 'seated' })).toBeLessThan(1.6);
    const { x, z } = stage.place('hips');
    expect(Math.hypot(x, z + 1.55)).toBeLessThan(0.005);
    stage.go({ to: 'standing' }, 4);
    expect(companion.going).toBe('there');
  });

  it.each(['VRM 0', 'the sample'] as const)('takes %s to the same places in the same poses at 30, 60, 72 and 90 pictures a second', async (name) => {
    const all = await Promise.all([30, 60, 72, 90].map(async (rate) => {
      const stage = await Stage.open(name);
      const taken: unknown[] = [];
      for (const [order, seconds] of [[{ to: 'approach', target: 'deskFront' }, 4], [{ to: 'seat', target: 'benchSeat' }, 9], [{ to: 'standing' }, 2]] as const) {
        stage.companion.go(order);
        stage.run(seconds, { rate });
        taken.push({ ...stage.companion.standing, going: stage.companion.going, posture: stage.companion.posture, steps: stage.companion.steps });
      }
      stage.expectSteady();
      return { taken, turns: turns(stage.vrm), hips: stage.place('hips') };
    }));
    for (const other of all) {
      expect(other.taken).toEqual(all[0]!.taken);
      other.turns.forEach((turn, at) => { expect(Math.abs(turn.dot(all[0]!.turns[at]!))).toBeGreaterThan(1 - 1e-6); });
      expect(other.hips.distanceTo(all[0]!.hips)).toBeLessThan(1e-4);
    }
  });

  it('goes around what stands in the way, and through no wall', async () => {
    const wall = (id: string, x: number): SceneObject => box(id, x, x > 0 ? 1 : -1, 0.2, 4);
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [wall('first', 0.9), { ...wall('second', 1.9), world: { p: [1.9, 0.5, -1], q: [0, 0, 0, 1] } }, {
      ...box('shelf', 2.9, 2.6, 0.2, 0.2), anchors: [{ id: 'behind', kind: 'approach', local: { p: [-0.35, -0.5, -0.6], q: [0, 0, 0, 1] } }],
    }] });
    let far = 0;
    const took = stage.go({ to: 'approach', target: 'behind' }, 15, { each: () => {
      const { x, z } = stage.place('hips');
      far = Math.max(far, Math.abs(x), Math.abs(z));
    } });
    expect(stage.companion.going).toBe('there');
    expect(took).toBeGreaterThan(5);
    expect(far).toBeLessThan(3 - 0.2);
    stage.expectSteady();
  });

  it('says when a way is blocked, and takes it once it is free', async () => {
    const ring = [box('north', 0, 1.1, 2.4, 0.2), box('south', 0, -0.9, 2.4, 0.2), box('west', -1.1, 0.1, 0.2, 1.8), box('east', 1.1, 0.1, 0.2, 1.8)];
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [...STUDIO.objects, ...ring] });
    stage.go({ to: 'approach', target: 'deskFront' }, 1);
    expect(stage.companion.going).toBe('blocked');
    expect(Math.hypot(stage.companion.standing.x, stage.companion.standing.z)).toBe(0);
    stage.room.move('east', { p: [-2.5, 0.5, 2.5], q: [0, 0, 0, 1] });
    stage.go({ to: 'approach', target: 'deskFront' });
    expect(stage.companion.going).toBe('there');
    stage.expectSteady();
  });

  it('does not step back to a seat when a board hangs there at the height of her hips', async () => {
    const board = (z: number): SceneObject => ({ ...box('board', 0, z, 1, 0.1), size: [1, 0.1, 0.1], world: { p: [0, 0.95, z], q: [0, 0, 0, 1] } });
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [...STUDIO.objects, board(2.8)] });
    const { companion, room } = stage;
    companion.go({ to: 'seat', target: 'benchSeat' });
    // It comes while she is on her way: behind her when she turns her back to the seat, and clear of where she stands until then.
    stage.run(15, { until: () => Math.hypot(companion.standing.x, companion.standing.z) > 0.2 });
    const { p: [x, , z] } = room.anchor('benchSeat')!.world;
    room.move('board', { p: [x, 0.95, z], q: [0, 0, 0, 1] });
    stage.run(15, { until: () => companion.going !== 'going' });
    expect(companion.going).toBe('blocked');
    expect(companion.posture).toBe('standing');
    stage.run(1);
    room.move('board', { p: [0, 0.95, 2.8], q: [0, 0, 0, 1] });
    stage.go({ to: 'seat', target: 'benchSeat' });
    expect(companion.going).toBe('there');
    stage.expectSteady();
  });

  it('says that she is stuck when something is put where she stands, goes nowhere meanwhile, and can be put beside it', async () => {
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [...STUDIO.objects, box('crate', -2.4, 2.4, 0.5, 0.5)] });
    const { companion, room } = stage;
    const order = { to: 'approach', target: 'deskFront' } as const;
    expect(companion.stuck).toBe(false);
    room.move('crate', { p: [0, 0.5, 0], q: [0, 0, 0, 1] });
    expect(companion.stuck).toBe(true);
    expect(companion.go(order)).toBe(false);
    stage.run(1);
    expect(companion.posture).toBe('standing');
    expect(companion.standing).toMatchObject({ x: 0, z: 0 });
    const aside = companion.aside!;
    companion.enter(home(room), aside);
    expect(companion.stuck).toBe(false);
    expect(Math.hypot(aside.x, aside.z)).toBeLessThan(1);
    stage.closest = Infinity;
    stage.go(order);
    expect(companion.going).toBe('there');
    stage.expectSteady();
    // The same when it is only taken away again.
    room.move('crate', { p: [1.12, 0.5, 0], q: [0, 0, 0, 1] });
    expect(companion.stuck).toBe(true);
    room.move('crate', { p: [-2.4, 0.5, 2.4], q: [0, 0, 0, 1] });
    expect(companion.stuck).toBe(false);
    expect(companion.go(order)).toBe(true);
  });

  it('begins beside a thing that stands where the room lets somebody in', async () => {
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [...STUDIO.objects, box('crate', 0, 0, 0.5, 0.5)] });
    const { x, z } = stage.companion.standing;
    expect(stage.companion.stuck).toBe(false);
    expect(Math.hypot(x, z)).toBeGreaterThan(0.4);
    expect(Math.hypot(x, z)).toBeLessThan(1);
    stage.go({ to: 'approach', target: 'deskFront' });
    expect(stage.companion.going).toBe('there');
    stage.expectSteady();
  });

  it.each([0.2, 0.24])('goes only through a door that leaves her %f m and 3 cm more on either side', (radius) => {
    const foot = { x: 0, z: 0, yaw: 0 };
    const build = { radius, height: 1.6, size: 1, stance: { left: { ...foot, x: 0.08 }, right: { ...foot, x: -0.08 } }, hips: 0.9, ankle: 0.08, above: 0.05, under: 0.1, thigh: 0.4, shin: 0.4 };
    /** One door in a wall across the room, its middle on that of a cell of the floor. */
    const through = (width: number): Travel['going'] => {
      const [low, high] = [0.05 - width / 2, 0.05 + width / 2];
      const walls = [box('low', 0.72, (low - 3) / 2, 0.06, low + 3), box('high', 0.72, (high + 3) / 2, 0.06, 3 - high)];
      const travel = new Travel(new Room({ ...STUDIO, objects: [...STUDIO.objects, ...walls] }), build, null);
      travel.go({ to: 'approach', target: 'deskFront' });
      return travel.going;
    };
    expect(through(2 * (radius + 0.03) - 0.004)).toBe('blocked');
    expect(through(2 * (radius + 0.03) + 0.004)).toBe('going');
  });

  it('looks for another way once when something gets in between, and gives up the second time', async () => {
    const goal: SceneObject = { ...box('shelf', 0, 2.85, 1, 0.2), anchors: [{ id: 'shelfFront', kind: 'approach', local: { p: [0, -0.5, -0.55], q: [0, 0, 0, 1] } }] };
    for (const [times, end] of [[1, 'there'], [2, 'blocked']] as const) {
      const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [goal, box('crate', -2.5, -2.5, 0.4, 0.4), box('beam', 0, -2.8, 5.9, 0.1)] });
      const { companion, room } = stage;
      companion.go({ to: 'approach', target: 'shelfFront' });
      stage.run(4, { until: () => companion.standing.z > 0.2 });
      room.move('crate', { p: [0, 0.5, 1.2], q: [0, 0, 0, 1] });
      stage.run(1, { until: () => Math.abs(companion.standing.x) > 0.1 });
      // She is on her way around it when the rest is closed too.
      if (times === 2) room.move('beam', { p: [0, 0.5, 1.9], q: [0, 0, 0, 1] });
      stage.run(15, { until: () => companion.going !== 'going' });
      expect(companion.going).toBe(end);
      expect(companion.posture).toBe('standing');
      stage.run(0.5);
      stage.expectSteady();
    }
  });

  it('comes to a safe end from wherever it is interrupted', async () => {
    const stage = await Stage.open('VRM 0');
    const { companion } = stage;
    const settle = (): void => { stage.run(8, { until: () => !companion.moving }); expect(companion.moving).toBe(false); };
    const ends = new Set<string>();
    for (let after = 0.1; after < 7.2; after += 0.45) {
      // Every interruption begins where the one before has left her.
      companion.go({ to: 'seat', target: 'benchSeat' });
      stage.run(after);
      const { posture } = companion;
      companion.halt();
      expect(companion.going).toBe('none');
      settle();
      ends.add(`${posture} ${companion.posture}`);
      expect(['standing', 'seated']).toContain(companion.posture);
      if (companion.posture === 'seated') {
        for (const early of [0.2, 1.1, 1.9]) {
          companion.go({ to: 'standing' });
          stage.run(early);
          companion.halt();
          settle();
          ends.add(`up ${companion.posture}`);
          if (!companion.seat) { stage.go({ to: 'seat', target: 'benchSeat' }); expect(companion.going).toBe('there'); }
        }
        stage.go({ to: 'standing' }, 4);
      }
      // Away from the seat again, so that the next one has a way to go.
      stage.go({ to: 'approach', target: 'deskFront' });
      expect(companion.going).toBe('there');
    }
    stage.expectSteady();
    for (const end of ['walking standing', 'changing standing', 'changing seated', 'up standing', 'up seated']) expect(ends).toContain(end);
  }, 60_000);

  it('does the newest thing it is asked once it is held up again', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion } = stage;
    companion.go({ to: 'seat', target: 'benchSeat' });
    stage.run(15, { until: () => companion.posture === 'changing' });
    stage.run(0.3);
    stage.go({ to: 'approach', target: 'deskFront' });
    expect(companion.going).toBe('there');
    expect(companion.standing.x).toBeCloseTo(1.12, 6);
    stage.expectSteady();
  });

  it('refuses what cannot be, and repeats itself at no cost', async () => {
    const seat = (height: number): Scene => ({ ...STUDIO, objects: STUDIO.objects.map(object => object.id !== 'bench' ? object : {
      ...object, size: [object.size[0], height, object.size[2]], world: { ...object.world, p: [0, height / 2, -1.55] },
      anchors: object.anchors.map(anchor => ({ ...anchor, local: { ...anchor.local, p: [0, anchor.kind === 'seat' ? height / 2 : -height / 2, anchor.local.p[2]] } })),
    }) });
    for (const height of [0.12, 1.1]) {
      const stage = await Stage.open('VRM 1', seat(height));
      stage.go({ to: 'seat', target: 'benchSeat' }, 1);
      expect(stage.companion.going, `${height} m`).toBe('unreachable');
    }
    const stage = await Stage.open('VRM 1', { ...STUDIO, objects: [...STUDIO.objects, box('crate', -2.6, 2.6, 0.4, 0.4)] });
    const { companion, room } = stage;
    for (const [order, why] of [[{ to: 'approach', target: 'nowhere' }, 'missingTarget'], [{ to: 'approach', target: 'benchSeat' }, 'missingTarget'], [{ to: 'standing' }, 'there']] as const) {
      stage.go(order, 1);
      expect(companion.going).toBe(why);
    }
    stage.go({ to: 'seat', target: 'benchSeat' });
    const again = stage.go({ to: 'seat', target: 'benchSeat' });
    expect(companion.going).toBe('there');
    expect(again).toBeLessThan(0.15);
    stage.go({ to: 'approach', target: 'deskFront' }, 1);
    expect(companion.going).toBe('blocked');
    expect(companion.posture).toBe('seated');
    // Nothing may stand where she would get up to.
    room.move('crate', { p: [0, 0.5, -0.6], q: [0, 0, 0, 1] });
    stage.go({ to: 'standing' }, 1);
    expect(companion.going).toBe('blocked');
    expect(companion.posture).toBe('seated');
    room.move('crate', { p: [-2.6, 0.5, 2.6], q: [0, 0, 0, 1] });
    // And a seat that is pulled away is none.
    room.move('bench', { p: [0, 0.225, -2], q: [0, 0, 0, 1] });
    stage.run(4, { until: () => companion.posture === 'standing' });
    expect(companion.posture).toBe('standing');
    for (const side of SIDES) expect(stage.slides[side]).toBeLessThan(0.01);
  });

  it.each(NAMES)('lets %s wave and reach on a seat without leaving it', async (name) => {
    const stage = await Stage.open(name);
    const { companion } = stage;
    stage.go({ to: 'seat', target: 'benchSeat' });
    const hips = stage.place('hips');
    const feet = SIDES.map(side => stage.place(`${side}Foot`));
    const expectSeated = (within: number): void => {
      expect(stage.place('hips').distanceTo(hips)).toBeLessThan(within);
      SIDES.forEach((side, at) => { expect(stage.place(`${side}Foot`).distanceTo(feet[at]!)).toBeLessThan(within); });
    };
    const low = stage.place('rightHand').y;
    expect(companion.act({ id: 'wave', timestamp: new Date(0).toISOString(), provenance: 'chosen', expression: 'joy', intensity: 0.5, gesture: 'wave', holdMs: 3000 } as never)).toBe(true);
    let high = low;
    stage.run(2.5, { each: () => { expectSeated(0.006); high = Math.max(high, stage.place('rightHand').y, stage.place('leftHand').y); } });
    expect(high).toBeGreaterThan(low + 0.2);
    stage.run(2);
    const target = stage.place('rightUpperArm').add(new Vector3(0.04, -0.12, 0.33));
    expect(companion.reach('rightHand', target, { owner: 'test' })).toBe(true);
    stage.run(2, { each: () => { expectSeated(0.012); } });
    expect(stage.place('rightHand').distanceTo(target)).toBeLessThan(0.03);
    companion.reach('rightHand', null, { owner: 'test' });
    stage.run(1);
    expect(companion.posing!.held).toEqual([]);
    stage.go({ to: 'standing' }, 4);
    expect(companion.going).toBe('there');
    stage.expectSteady();
  });

  it('does not walk away from a pinned foot, and carries along a hand that is held', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion } = stage;
    companion.posing!.pin('leftFoot', true);
    stage.run(0.1);
    expect(companion.go({ to: 'approach', target: 'deskFront' })).toBe(false);
    companion.posing!.pin('leftFoot', false);
    stage.run(1);
    companion.posing!.pin('rightHand', true);
    stage.go({ to: 'approach', target: 'deskFront' });
    expect(companion.going).toBe('there');
    stage.expectSteady();
    // A foot that is taken on the way stops her.
    companion.go({ to: 'seat', target: 'benchSeat' });
    stage.run(1);
    expect(companion.reach('leftHand', new Vector3(0, 1, 0), { owner: 'test' })).toBe(false);
    companion.posing!.reach('rightFoot', stage.place('rightFoot'), { owner: PERSON });
    stage.run(3);
    expect(companion.going).toBe('none');
    expect(companion.posture).toBe('standing');
  });

  it('looks at a place, as far as her neck goes, and stands elsewhere only while she has the room', async () => {
    const stage = await Stage.open('VRM 1');
    const { companion, vrm } = stage;
    companion.focus = new Vector3(2, 1.4, 1.5);
    stage.run(1.5);
    expect(companion.sees).toBe(true);
    const ahead = new Vector3(0, 0, 1).applyQuaternion(vrm.humanoid.getNormalizedBoneNode('head')!.getWorldQuaternion(new Quaternion()));
    expect(ahead.x).toBeGreaterThan(0.55);
    companion.focus = null;
    stage.run(1.5);
    companion.focus = new Vector3(0, 1.4, -2);
    stage.run(0.2);
    expect(companion.sees).toBe(false);
    companion.focus = null;
    stage.go({ to: 'approach', target: 'deskFront' });
    companion.away = true;
    stage.run(0.1);
    expect(companion.travels).toBe(false);
    expect(Math.hypot(stage.place('hips').x, stage.place('hips').z)).toBeLessThan(0.06);
    companion.away = false;
    stage.run(0.1);
    expect(stage.place('hips').x).toBeCloseTo(1.12, 1);
    companion.enter(null);
    stage.run(0.1);
    expect(companion.go({ to: 'standing' })).toBe(false);
    expect(vrm.scene.position.length()).toBe(0);
  });
});
