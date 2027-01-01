import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { CLIP_SCHEMA, type Clip } from '../documents/clip.js';
import { armPose, GREETING } from '../documents/fixture.js';
import { loadModel } from '../load-model.js';
import { companionModel, humanoidModel, motionFile, solidModel } from '../model-fixture.js';
import { PERSON } from '../reach/posing.js';
import { POSED, type SavedPose } from '../reach/saved-pose.js';
import { createClipPlayer, mixed, type ClipSubject, type Moods, type StageClipPlayer } from './clip-player.js';

const signal = new AbortController().signal;
const WATCHING = new Vector3(0, 1.6, 2);
const CUP = new Vector3(-1, 1.2, 1.2);
const POSES: ReadonlyMap<string, SavedPose> = new Map([
  ['low', armPose(0, { height: 1, pins: [{ effector: 'leftFoot', at: [0.1, 0.1, 0], turn: [0, 0, 0, 1] }] })],
  ['high', armPose(-1.2, { height: 1, hips: [0, -0.2, 0], pins: [{ effector: 'leftFoot', at: [0.1, 0.1, 0], turn: [0, 0, 0, 1] }] })],
]);

interface Scene { readonly vrm: VRM; readonly companion: Companion; readonly player: StageClipPlayer; readonly subject: ClipSubject; readonly rest: ReturnType<typeof vi.fn>; readonly drape: ReturnType<typeof vi.fn<() => boolean>>; readonly run: (seconds: number, rate?: number, each?: () => void) => void }

async function open(data: ArrayBuffer = humanoidModel('1')): Promise<Scene> {
  let chance = 7;
  const model = await loadModel(data, signal);
  const companion = await Companion.from(model, model.vrm!, { random: () => (chance = (chance * 16807) % 2147483647) / 2147483647 });
  await companion.learn([{ id: 'sway', kind: 'idle', loop: true, data: motionFile({ seconds: 2, lift: 0.3 }) }], signal);
  const rest = vi.fn();
  const drape = vi.fn(() => true);
  const subject: ClipSubject = {
    posing: companion.posing!, mask: null, rest, drape,
    assume: pose => companion.assume(pose),
    get pose() { return companion.pose; },
    get focus() { return companion.focus; },
    set focus(at) { companion.focus = at; },
    settle() { companion.advance(0, WATCHING, true); },
  };
  const player = createClipPlayer({ subject: () => subject, anchor: id => (id === 'viewer' ? WATCHING : id === 'cupGrip' ? CUP : null), changed: () => undefined });
  const run: Scene['run'] = (seconds, rate = 60, each = () => undefined) => {
    for (let picture = 0; picture < Math.round(seconds * rate); picture += 1) { player.advance(() => { companion.advance(1 / rate, WATCHING, false); }); each(); }
  };
  run(0.5);
  return { vrm: model.vrm!, companion, player, subject, rest, drape, run };
}
const place = ({ scene, humanoid }: VRM, bone: VRMHumanBoneName): Vector3 => { scene.updateMatrixWorld(); return humanoid.getRawBoneNode(bone)!.getWorldPosition(new Vector3()); };
const turns = ({ humanoid }: VRM): Quaternion[] => POSED.flatMap(name => humanoid.getNormalizedBoneNode(name)?.quaternion.clone() ?? []);
const widest = (some: readonly Quaternion[], others: readonly Quaternion[]): number => Math.max(...some.map((turn, at) => turn.angleTo(others[at]!)));

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('ClipPlayer', () => {
  it('shows a moment at once, and no time passes until it is played', async () => {
    const { vrm, companion, player, run } = await open();
    const heard = vi.fn();
    player.onChange(heard);
    expect(player.seek(GREETING, POSES, 60)).toBe(true);
    expect(player.state).toEqual({ clip: 'greeting', tick: 60, playing: false });
    expect(place(vrm, 'hips').y).toBeCloseTo(0.8, 3);
    expect(place(vrm, 'rightHand').y).toBeGreaterThan(1.5);
    expect(place(vrm, 'leftFoot').distanceTo(new Vector3(0.1, 0.1, 0))).toBeLessThan(0.003);
    expect(place(vrm, 'rightFoot').y).toBeGreaterThan(0.098);
    const [before, steps] = [turns(vrm), companion.steps];
    run(1);
    expect(turns(vrm)).toEqual(before);
    expect(companion.steps).toBe(steps);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('shows the same at a step however it got there', async () => {
    const { vrm, player } = await open();
    const at = (tick: number): Quaternion[] => { player.seek(GREETING, POSES, tick); return turns(vrm); };
    const first = new Map([0, 17, 44, 60, 75, 90].map(tick => [tick, at(tick)]));
    for (const tick of [75, 17, 90, 0, 60, 44]) expect(widest(at(tick), first.get(tick)!), `${tick}`).toBeLessThan(1e-6);
  });

  it('bends an arm the same wherever its hand was before', async () => {
    const { vrm, player } = await open();
    const held = (at: readonly [number, number, number]): SavedPose => armPose(0, { height: 1, pins: [{ effector: 'rightHand', at }] });
    const poses = new Map([['low', held([-0.25, 1.05, 0.15])], ['high', held([-0.1, 1.75, 0.15])]]);
    const at = (tick: number): Quaternion[] => { player.seek(GREETING, poses, tick); return turns(vrm); };
    const first = at(0);
    at(60);
    expect(place(vrm, 'rightHand').distanceTo(new Vector3(-0.1, 1.75, 0.15))).toBeLessThan(0.003);
    expect(widest(at(0), first)).toBeLessThan(1e-6);
  });

  it('is as fast for somebody who wants no motion', async () => {
    const { companion, player } = await open();
    player.seek(GREETING, POSES, 0);
    player.play(false);
    for (let picture = 0; picture < 144; picture += 1) player.advance(() => { companion.advance(1 / 144, WATCHING, true); });
    expect(Math.abs(player.state!.tick - 60)).toBeLessThanOrEqual(1);
  });

  it('plays in steps of its own: as fast and the same at 30, 60, 90 and 144 Hz', async () => {
    const seen: (readonly Quaternion[])[] = [];
    for (const rate of [60, 30, 90, 144]) {
      const scene = await open();
      const steps = scene.companion.steps;
      scene.player.seek(GREETING, POSES, 0);
      scene.player.play(false);
      const at: (readonly Quaternion[])[] = [];
      // The normalized bones are those of her last step; what a picture shows lies between two of them.
      scene.run(1, rate, () => { at[scene.player.state!.tick] = turns(scene.vrm); });
      expect(scene.player.state, `${rate}`).toMatchObject({ playing: true });
      expect(Math.abs(scene.player.state!.tick - 60)).toBeLessThanOrEqual(1);
      expect(scene.companion.steps - steps).toBe(scene.player.state!.tick + 1);
      if (seen.length === 0) seen.push(...at);
      else at.forEach((turned, tick) => { if (seen[tick]) expect(widest(turned, seen[tick]), `${rate} at ${tick}`).toBeLessThan(1e-4); });
    }
  });

  it('plays what scrubbing shows', async () => {
    const [played, scrubbed] = [await open(), await open()];
    played.player.seek(GREETING, POSES, 0);
    played.player.play(false);
    for (let tick = 1; tick < 120; tick += 1) {
      played.run(1 / 60);
      if (tick % 13 !== 0) continue;
      scrubbed.player.seek(GREETING, POSES, tick);
      for (const part of ['hips', 'rightHand', 'leftFoot', 'rightFoot'] as const) {
        // She breathes while it plays, which moves a hand that hangs free.
        expect(place(played.vrm, part).distanceTo(place(scrubbed.vrm, part)), `${part} at ${tick}`).toBeLessThan(part === 'rightHand' ? 0.03 : 0.01);
      }
    }
  });

  it('ends by itself, goes round when asked to, and begins again from its end', async () => {
    const { player, rest, run } = await open();
    player.seek(GREETING, POSES, 100);
    player.play(false);
    run(0.5);
    expect(player.state).toEqual({ clip: 'greeting', tick: 120, playing: false });
    player.play(true);
    expect(player.state).toMatchObject({ tick: 0, playing: true });
    run(2.5);
    expect(player.state).toEqual({ clip: 'greeting', tick: 30, playing: true });
    // It ends as it began, so nothing on her had to start anew.
    expect(rest).not.toHaveBeenCalled();
    player.pause();
    run(0.5);
    expect(player.state).toMatchObject({ tick: 30, playing: false });
  });

  it('gives her back to the pose that she held before, however the clip has ended', async () => {
    const { vrm, companion, player, run } = await open();
    const pose = POSES.get('high')!;
    companion.assume(pose);
    run(1);
    const before = place(vrm, 'rightHand');
    player.seek(GREETING, POSES, 0);
    expect(companion.pose).toBeNull();
    player.play(false);
    run(0.3);
    player.seek(GREETING, POSES, 10);
    player.stop();
    expect(companion.pose).toEqual(pose);
    run(1.5);
    expect(place(vrm, 'rightHand').distanceTo(before)).toBeLessThan(0.03);
  });

  it('keeps her soles on the ground in every step, also those nobody has pinned', async () => {
    const { vrm, player, run } = await open();
    const free = new Map([...POSES].map(([id, pose]) => [id, { ...pose, pins: [] }]));
    player.seek(GREETING, free, 0);
    player.play(true);
    run(2, 60, () => { for (const foot of ['leftFoot', 'rightFoot'] as const) expect(place(vrm, foot).y).toBeGreaterThan(0.098); });
  });

  it('turns her eyes to the anchor of each key, and leaves them as they were afterwards', async () => {
    const { companion, player, run } = await open();
    const before = companion.focus = new Vector3(3, 1, 0);
    player.seek(GREETING, POSES, 10);
    expect(companion.focus).toBe(WATCHING);
    player.play(false);
    run(1);
    expect(companion.focus).toBe(CUP);
    // The last key names nothing, so her gaze is what it was.
    player.seek(GREETING, POSES, 100);
    expect(companion.focus).toBe(before);
    player.seek(GREETING, POSES, 70);
    player.stop();
    expect(companion.focus).toBe(before);
  });

  it('puts the expressions in place of her feelings, and gives those back little by little', async () => {
    const { player, subject, run } = await open();
    const own: Moods = new Map([['sadness', 1]]);
    player.seek(GREETING, POSES, 60);
    expect([...subject.mask!(own)]).toEqual([['joy', 1], ['surprise', 0.5]]);
    player.stop();
    let last = 0;
    run(0.4, 60, () => {
      const { joy = 0, sadness = 0 } = Object.fromEntries(subject.mask!(own));
      expect(joy + sadness).toBeCloseTo(1, 9);
      expect(sadness).toBeGreaterThan(last);
      last = sadness;
    });
    run(0.1);
    expect([subject.mask, subject.posing.score]).toEqual([null, null]);
  });

  it('gives her back to her motion without a jolt', async () => {
    const { vrm, companion, player, run } = await open();
    player.seek(GREETING, POSES, 60);
    player.stop();
    expect(player.state).toBeNull();
    let last = place(vrm, 'rightHand');
    run(0.6, 60, () => { const now = place(vrm, 'rightHand'); expect(now.distanceTo(last)).toBeLessThan(0.08); last = now; });
    expect(companion.posing!.active).toBe(false);
  });

  it.each([['the tail', companionModel], ['a lock of hair', solidModel]] as const)('lets %s start from rest after a jump, and swing on while it plays', async (_, model) => {
    const { vrm, player, run } = await open(model());
    // No bone of the fixtures is turned at rest.
    const swung = (): number => Math.max(...[...vrm.springBoneManager!.joints].map(({ bone }) => bone.quaternion.angleTo(new Quaternion())));
    const wild = armPose(0, { height: 1, pins: [], bones: { hips: [0, Math.sin(0.9), 0, Math.cos(0.9)], spine: [Math.sin(0.35), 0, 0, Math.cos(0.35)] } });
    const clip: Clip = { schema: CLIP_SCHEMA, id: 'turn', duration: 20, keys: [{ tick: 0, pose: 'low', expressions: [] }, { tick: 10, pose: 'wild', expressions: [] }] };
    const poses = new Map([...POSES, ['wild', wild]]);
    player.seek(clip, poses, 0);
    player.play(false);
    run(10 / 60);
    const swinging = swung();
    expect(swinging).toBeGreaterThan(0.05);
    run(1 / 60);
    // No step of it starts them anew.
    expect(swung()).toBeGreaterThan(swinging * 0.5);
    player.seek(clip, poses, 10);
    expect(swung()).toBeLessThan(1e-6);
    player.play(false);
    run(1 / 60);
    // Nothing of the way there is left in them.
    expect(swung()).toBeLessThan(swinging * 0.5);
  });

  it('lets cloth fall once over a pose that she holds, as soon as that is possible', async () => {
    const { player, drape, run } = await open();
    drape.mockReturnValueOnce(false);
    player.seek(GREETING, POSES, 60);
    expect(drape).not.toHaveBeenCalled();
    run(0.5);
    expect(drape).toHaveBeenCalledTimes(2);
    player.again();
    run(0.5);
    expect(drape).toHaveBeenCalledTimes(3);
    player.seek(GREETING, POSES, 20);
    player.play(false);
    run(0.3);
    player.pause();
    run(0.3);
    expect(drape).toHaveBeenCalledTimes(3);
  });

  it('refuses a clip without all of its poses, one she cannot hold, and everything while nobody is there', async () => {
    const { companion, player } = await open();
    expect(player.seek(GREETING, new Map([['low', POSES.get('low')!]]), 0)).toBe(false);
    const far = new Map(POSES).set('high', armPose(0, { height: 1, pins: [{ effector: 'leftHand', at: [3, 1, 0] }] }));
    expect(player.seek(GREETING, far, 0)).toBe(false);
    expect([player.state, companion.posing!.active]).toEqual([null, false]);
    const alone = createClipPlayer({ subject: () => null, anchor: () => null, changed: () => undefined });
    expect(alone.seek(GREETING, POSES, 0)).toBe(false);
    alone.play(true);
    expect(alone.state).toBeNull();
  });

  it('leaves a hand to whoever holds it', async () => {
    const { vrm, companion, player, run } = await open();
    player.seek(GREETING, POSES, 0);
    player.play(true);
    const target = new Vector3(0.4, 1.2, 0.35);
    companion.posing!.reach('leftHand', target, { owner: PERSON });
    run(0.6);
    expect(place(vrm, 'leftHand').distanceTo(target)).toBeLessThan(0.03);
  });
});

it('mixes two faces by their share', () => {
  const own: Moods = new Map([['joy', 1], ['anger', 0.4]]);
  expect([...mixed(own, new Map([['joy', 0.2]]), 0.5)]).toEqual([['joy', 0.6], ['anger', 0.2]]);
  expect([...mixed(own, new Map(), 1)]).toEqual([]);
});
