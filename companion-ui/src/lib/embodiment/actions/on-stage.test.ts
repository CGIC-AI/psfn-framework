// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Beat } from '../beat.js';
import type { GestureState } from '../director.js';
import type { OneArmGestures } from '../one-arm.js';
import type { EmbodimentStage, StageObjects } from '../stage.js';
import type { Held } from '../reach/posing.js';
import { Room } from '../world/room.js';
import { STUDIO } from '../world/studio.js';
import { LocalController } from './local.js';
import { StageActions, type LineSound } from './on-stage.js';

/** A stage that remembers what it was asked for, and holds what it is told to hold. */
function setUp(objects: StageObjects | null = null, sound?: LineSound) {
  const held: { -readonly [Key in keyof Held]: Held[Key] }[] = [];
  const stage = {
    objects, touches: [], setSpeech: vi.fn(),
    abilities: { gestures: ['wave'], poses: true, travels: true, calm: false, paused: false } as EmbodimentStage['abilities'], gesture: 'none' as EmbodimentStage['gesture'], steps: 0, held,
    room: null as Room | null, going: 'none' as EmbodimentStage['going'], posture: 'standing', seat: null as string | null, sees: true,
    look: vi.fn<EmbodimentStage['look']>(), go: vi.fn<EmbodimentStage['go']>(() => true), halt: vi.fn(),
    act: vi.fn<EmbodimentStage['act']>(() => true), dropGesture: vi.fn(), setMouth: vi.fn(),
    reach: vi.fn<EmbodimentStage['reach']>((effector, target, { owner = '' } = {}) => {
      if (held.some(one => one.effector === effector && one.owner !== owner)) return false;
      held.splice(0, held.length, ...held.filter(one => one.effector !== effector));
      if (target) held.push({ effector, owner, pinned: false, frame: null, missing: 0.5, actual: { p: [0, 1, 0], q: [0, 0, 0, 1] } });
      return true;
    }),
  };
  const step = vi.fn();
  const caption = vi.fn();
  const actions = new StageActions(stage as unknown as EmbodimentStage, {
    caption, step, ...(sound && { sound }), anchors: () => [{ id: 'cup', kind: 'object', at: { x: 0.2, y: 1, z: 0.3 } }],
  });
  const results: string[] = [];
  const session = actions.connect((result) => { results.push(`${result.id} ${result.status}${'reason' in result ? ` ${result.reason}` : ''}`); });
  return { stage, held, step, caption, actions, results, session };
}
/** Longer than it takes until the clock is looked at again in a hidden page. */
const HIDDEN = 300;
const reach = { id: 'r', action: 'reach', hand: 'left', target: 'cup', durationMs: 100 };

beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('sends a hand to an anchor, and is done once it has stayed there', () => {
  const { stage, held, results, session } = setUp();
  session.submit(reach);
  vi.advanceTimersByTime(100);
  expect(stage.reach).toHaveBeenCalledWith('leftHand', [0.2, 1, 0.3], { owner: 'action' });
  held[0]!.missing = 0.01;
  vi.advanceTimersByTime(200);
  expect(results).toEqual(['r accepted', 'r running', 'r succeeded']);
  expect(held).toEqual([]);
});

it('gives up on a hand that comes no nearer, but not because of a picture that takes long', () => {
  const { stage, held, results, session } = setUp();
  session.submit(reach);
  vi.advanceTimersByTime(1500);
  expect(results).toEqual(['r accepted', 'r running']);
  held[0]!.missing = 0.1;
  vi.advanceTimersByTime(50);
  stage.steps = 29;
  vi.advanceTimersByTime(50);
  expect(results).toHaveLength(2);
  stage.steps = 30;
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('r failed unreachable');
});

it('does not call a gesture done that something cut short', () => {
  const { stage, results, session } = setUp();
  for (const [id, end] of [['a', 'over'], ['b', 'none']] as const) {
    session.submit({ id, action: 'gesture', name: 'wave', hand: 'both' });
    stage.gesture = 'playing';
    vi.advanceTimersByTime(50);
    stage.gesture = end;
    vi.advanceTimersByTime(50);
  }
  expect(results).toEqual(['a accepted', 'a running', 'a succeeded', 'b accepted', 'b running', 'b failed blocked']);
});

it('is blocked when the stage lets go of everything', () => {
  const { held, results, session } = setUp();
  session.submit(reach);
  vi.advanceTimersByTime(50);
  held.length = 0;
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('r failed blocked');
});

it('leaves an arm to the person who takes it, for as long as they hold it', () => {
  const { held, results, session } = setUp();
  session.submit(reach);
  vi.advanceTimersByTime(50);
  held[0]!.owner = 'person';
  vi.advanceTimersByTime(50);
  session.submit({ ...reach, id: 's' });
  vi.advanceTimersByTime(50);
  held.length = 0;
  vi.advanceTimersByTime(50);
  session.submit({ ...reach, id: 't' });
  vi.advanceTimersByTime(50);
  expect(results).toEqual(['r accepted', 'r running', 'r cancelled interrupted', 's rejected busy', 't accepted', 't running']);
});

it('keeps looking while a feeling comes and goes', () => {
  const { stage, session } = setUp();
  session.submit({ id: 'look', action: 'lookAt', target: 'viewer', durationMs: 3000 });
  session.submit({ id: 'joy', action: 'express', name: 'joy', weight: 0.5, durationMs: 100 });
  vi.advanceTimersByTime(1000);
  expect(stage.act.mock.calls.map(([{ gaze, expression }]) => [gaze, expression])).toEqual([['partner', 'neutral'], ['partner', 'joy'], ['partner', 'neutral']]);
  const ids = stage.act.mock.calls.map(([{ id }]) => id);
  expect(new Set(ids).size).toBe(3);
});

it('ends everything at once in a hidden page, with sound and reservations, and takes new commands afterwards', () => {
  const sound = { start: vi.fn(), state: () => ({ phase: 'playing', sample: 0 }) as const, stop: vi.fn() };
  const { stage, held, results, session } = setUp(null, sound);
  const hide = (hidden: boolean): void => { vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden); document.dispatchEvent(new Event('visibilitychange')); };
  session.submit({ id: 'line', action: 'say', text: 'Hi', mode: 'sound' });
  session.submit(reach);
  vi.advanceTimersByTime(50);
  hide(true);
  // No timer has run since.
  expect(results.slice(-2)).toEqual(['line cancelled localStop', 'r cancelled localStop']);
  expect(sound.stop).toHaveBeenCalledTimes(1);
  expect(held).toEqual([]);
  expect(session.state()).toMatchObject({ active: [], claimed: [], stopped: true });
  session.submit({ ...reach, id: 'hidden' });
  vi.advanceTimersByTime(HIDDEN);
  expect(results.at(-1)).toBe('hidden rejected localStop');
  hide(false);
  session.submit({ ...reach, id: 'back' });
  vi.advanceTimersByTime(50);
  expect(results.slice(-2)).toEqual(['back accepted', 'back running']);
  expect(stage.reach).toHaveBeenCalled();
});

it('keeps time in a hidden page, and after a sleep gets there in one jump', () => {
  const { step, session } = setUp();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  const before = session.state().tick;
  vi.advanceTimersByTime(1000);
  expect(Math.abs(session.state().tick - before - 60)).toBeLessThanOrEqual(1);
  step.mockClear();
  vi.spyOn(performance, 'now').mockReturnValue(3_600_000);
  vi.advanceTimersToNextTimer();
  expect(step.mock.calls.length).toBeLessThanOrEqual(6);
  expect(Math.abs(session.state().tick - 216_000)).toBeLessThanOrEqual(61);
});

it('ends each command once when the page stood still for longer than it lasts, without taking the steps', () => {
  const { results, session, step, held } = setUp();
  session.submit({ id: 'line', action: 'say', text: 'Hi', mode: 'caption' });
  session.submit({ id: 'joy', action: 'express', name: 'joy', weight: 0.5, durationMs: 3000 });
  session.submit({ ...reach, durationMs: 30_000 });
  vi.advanceTimersByTime(50);
  held[0]!.missing = 0.5;
  step.mockClear();
  const now = performance.now();
  vi.spyOn(performance, 'now').mockReturnValue(now + 70_000);
  vi.advanceTimersToNextTimer();
  expect(step.mock.calls.length).toBeLessThanOrEqual(6);
  expect(results.slice(6).sort()).toEqual(['joy succeeded', 'line succeeded', 'r failed timeout']);
  expect(held).toEqual([]);
  vi.advanceTimersByTime(500);
  expect(results).toHaveLength(9);
});

it('takes nothing before somebody is there who could do it', () => {
  const { stage, results, session } = setUp();
  Object.assign(stage, { abilities: null });
  session.submit({ id: 'g', action: 'gesture', name: 'wave', hand: 'right' });
  session.submit(reach);
  session.submit({ id: 'w', action: 'moveTo', target: 'cup' });
  vi.advanceTimersByTime(500);
  expect(results).toEqual(['g rejected unsupported', 'r rejected unsupported', 'w rejected unsupported']);
  for (const way of [stage.act, stage.reach, stage.go]) expect(way).not.toHaveBeenCalled();
});

it('decides nothing by itself, so that whoever is connected is the only one that does', () => {
  const { stage, actions, session } = setUp();
  const local = new LocalController(actions.scheduler, () => undefined);
  const asked = (): number => [stage.act, stage.reach, stage.go].reduce((sum, { mock }) => sum + mock.calls.length, 0);
  vi.advanceTimersByTime(600_000);
  expect(asked()).toBe(0);
  session.submit(reach);
  vi.advanceTimersByTime(100);
  expect(asked()).toBeGreaterThan(0);
  expect(local.choices).toContain('Hello');
});

it('moves with the loop of its stage and starts none of its own', () => {
  const ask = vi.spyOn(globalThis, 'requestAnimationFrame');
  const beat = new Beat();
  const { stage } = setUp();
  ask.mockClear();
  const step = vi.fn();
  const picture = vi.fn();
  const leave = beat.join(picture);
  const actions = new StageActions({ ...stage, beat } as unknown as EmbodimentStage, { caption: vi.fn(), step });
  vi.advanceTimersByTime(1000);
  expect(picture.mock.calls.length).toBeGreaterThan(50);
  expect(Math.abs(step.mock.calls.length - 60)).toBeLessThanOrEqual(2);
  actions.dispose();
  leave();
  step.mockClear();
  vi.advanceTimersByTime(500);
  expect(step).not.toHaveBeenCalled();
});

it('does what it is told in the order of the calls, and a stop has the last word whatever came before it', () => {
  const { results, session, actions } = setUp();
  const look = { action: 'lookAt', target: 'viewer', durationMs: 3000 };
  session.submit({ ...look, id: 'a' });
  session.cancel('a');
  session.submit({ ...look, id: 'b' });
  actions.scheduler.stop();
  session.submit({ ...look, id: 'c' });
  actions.scheduler.resume();
  session.submit({ ...look, id: 'd' });
  expect(results).toEqual([]);
  vi.advanceTimersByTime(50);
  expect(results).toEqual(['a accepted', 'a cancelled interrupted', 'b accepted', 'b cancelled localStop', 'c rejected localStop', 'd accepted', 'd running']);
});

it('uses one arm where she can, and both where the whole body moves', () => {
  const { stage, actions, results, session } = setUp();
  expect(actions.scheduler.abilities.gestures).toEqual([{ name: 'wave', hands: ['both'] }]);
  let state: GestureState = 'playing';
  const arms = { hands: () => ['left', 'right'] as const, play: vi.fn(() => true), state: () => state, drop: vi.fn() } satisfies OneArmGestures;
  Object.assign(stage, { arms });
  expect(actions.scheduler.abilities.gestures).toEqual([{ name: 'wave', hands: ['left', 'right', 'both'] }]);
  session.submit({ id: 'wave', action: 'gesture', name: 'wave', hand: 'left' });
  session.submit({ ...reach, hand: 'right' });
  vi.advanceTimersByTime(50);
  expect(arms.play).toHaveBeenCalledExactlyOnceWith('wave', 'left');
  expect(stage.act).not.toHaveBeenCalled();
  expect([...session.state().claimed].sort()).toEqual(['leftArm', 'rightArm']);
  state = 'over';
  vi.advanceTimersByTime(50);
  expect(results).toEqual(['wave accepted', 'r accepted', 'wave running', 'r running', 'wave succeeded']);
  expect(arms.drop).toHaveBeenCalledWith('left');
});

it('puts down what she holds when the person begins to edit, and only then', () => {
  const drop = vi.fn();
  const hands = { able: ['left', 'right'], holds: () => 'cup', state: () => 'idle', drop, blocked: () => false, interrupt: vi.fn() } as unknown as StageObjects;
  const { actions, results, session } = setUp(hands);
  session.submit({ id: 'look', action: 'lookAt', target: 'viewer', durationMs: 3000 });
  vi.advanceTimersByTime(50);
  actions.edit(true, { keeps: true });
  expect(drop).not.toHaveBeenCalled();
  actions.edit(true);
  expect(drop.mock.calls).toEqual([['left'], ['right']]);
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('look cancelled interrupted');
  actions.edit(false);
  expect(drop).toHaveBeenCalledTimes(2);
});

it('tells what there is to say when it does not know the words, also of a cup that is not there', () => {
  const { stage, actions } = setUp();
  const tell = vi.fn();
  const local = new LocalController(actions.scheduler, tell);
  for (const words of ['please wave', 'Hello!', 'pick up cup', '']) expect(local.enter(words)).toBe(false);
  expect(tell).toHaveBeenCalledTimes(4);
  for (const choice of local.choices) expect(tell.mock.lastCall![0]).toContain(choice);
  expect(tell.mock.lastCall![0]).not.toContain('Pick up cup');
  expect(local.enter('  look HERE ')).toBe(true);
  expect(stage.act).not.toHaveBeenCalled();
});

it('ends everything when it is disposed of, and says so', () => {
  const { actions, results, session, step } = setUp();
  session.submit(reach);
  vi.advanceTimersByTime(50);
  actions.dispose();
  expect(results.at(-1)).toBe('r cancelled localStop');
  step.mockClear();
  vi.advanceTimersByTime(500);
  expect(step).not.toHaveBeenCalled();
});

it('can be disposed of by whoever hears a result, and the others still hear theirs', () => {
  const { actions, results, session } = setUp();
  const complain = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  session.submit({ id: 'look', action: 'lookAt', target: 'viewer', durationMs: 30_000 });
  actions.connect(({ status }) => { if (status === 'succeeded') actions.dispose(); }).submit({ id: 'line', action: 'say', text: 'Hi', mode: 'caption' });
  vi.advanceTimersByTime(2000);
  expect(results).toEqual(['look accepted', 'look running', 'look cancelled localStop']);
  expect(complain).not.toHaveBeenCalled();
});

it('sends her to the anchors of the room, and says what came of it', () => {
  const { stage, actions, results, session } = setUp();
  stage.room = new Room(STUDIO);
  expect(session.state().anchors.map(({ id }) => id)).toEqual(['benchSeat', 'benchFront', 'deskFront', 'deskPad', 'cupGrip', 'cup']);
  for (const [id, end] of [['a', 'there'], ['b', 'blocked'], ['c', 'unreachable'], ['d', 'none']] as const) {
    session.submit({ id, action: 'sit', target: 'benchSeat' });
    stage.going = 'going';
    vi.advanceTimersByTime(50);
    stage.going = end;
    vi.advanceTimersByTime(50);
  }
  stage.go.mockReturnValueOnce(false);
  session.submit({ id: 'e', action: 'stand' });
  vi.advanceTimersByTime(50);
  expect(stage.go.mock.calls.slice(-2)).toEqual([[{ to: 'seat', target: 'benchSeat' }], [{ to: 'standing' }]]);
  expect(results.filter(line => !/accepted|running/u.test(line))).toEqual(['a succeeded', 'b failed blocked', 'c failed unreachable', 'd failed blocked', 'e failed blocked']);
  expect(stage.halt).toHaveBeenCalledTimes(5);
  // Without hands for the things of a room those actions are not on offer, and for somebody who wants less motion no way is.
  expect(actions.scheduler.abilities).toMatchObject({ moveTo: true, sit: true, stand: true, pickUp: [], place: [] });
  stage.abilities = { ...stage.abilities!, calm: true };
  expect(actions.scheduler.abilities).toMatchObject({ moveTo: false, sit: false, stand: true });
});

it('keeps her eyes on an anchor that moves, and gives up on one behind her', () => {
  const { stage, results, session } = setUp();
  const room = stage.room = new Room(STUDIO);
  session.submit({ id: 'look', action: 'lookAt', target: 'cupGrip', durationMs: 60_000 });
  vi.advanceTimersByTime(50);
  const grip = stage.look.mock.lastCall![0]!;
  room.move('cup', { p: [1.54, 1.81, 0.12], q: [0, 0, 0, 1] });
  vi.advanceTimersByTime(50);
  expect(stage.look.mock.lastCall![0]![1]).toBeCloseTo(grip[1] + 1);
  stage.sees = false;
  stage.steps = 29;
  vi.advanceTimersByTime(50);
  expect(results).toHaveLength(2);
  stage.steps = 31;
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('look failed unreachable');
  expect(stage.look).toHaveBeenLastCalledWith(null);
  expect(stage.act).not.toHaveBeenCalled();
});

it('lets the hands for things pick up and put down', () => {
  let state = 'idle';
  const held: Record<string, string | null> = { left: null, right: null };
  const hands = {
    able: ['left', 'right'] as const, drop: vi.fn(), blocked: () => false,
    pickUp: vi.fn<StageObjects['pickUp']>(() => { state = 'running'; return null; }), place: vi.fn<StageObjects['place']>(() => 'unsupported'),
    state: () => state as ReturnType<StageObjects['state']>, holds: (hand: 'left' | 'right') => held[hand]!, interrupt: vi.fn(),
  };
  const { stage, results, session } = setUp(hands);
  stage.room = new Room(STUDIO);
  session.submit({ id: 'take', action: 'pickUp', hand: 'right', target: 'cupGrip' });
  vi.advanceTimersByTime(50);
  expect(hands.pickUp).toHaveBeenCalledWith('right', 'cupGrip');
  held.right = 'cup';
  state = 'succeeded';
  vi.advanceTimersByTime(50);
  expect(session.state().held).toEqual({ right: 'cup' });
  session.submit({ id: 'down', action: 'place', hand: 'right', target: 'deskPad' });
  vi.advanceTimersByTime(50);
  expect(results).toEqual(['take accepted', 'take running', 'take succeeded', 'down accepted', 'down failed unsupported']);
  expect(hands.interrupt).toHaveBeenCalledTimes(2);
});

it('sits down and gets up at the press of a button, on whatever seat the room has', () => {
  const { stage, actions } = setUp();
  const tell = vi.fn();
  const local = new LocalController(actions.scheduler, tell);
  expect(local.enter('sit')).toBe(true);
  expect(tell).toHaveBeenCalledWith('There is nothing to sit on.');
  stage.room = new Room(STUDIO);
  local.enter('Sit');
  vi.advanceTimersByTime(50);
  expect(stage.go).toHaveBeenLastCalledWith({ to: 'seat', target: 'benchSeat' });
  vi.advanceTimersByTime(50);
  local.enter('Stand');
  vi.advanceTimersByTime(50);
  expect(stage.go).toHaveBeenLastCalledWith({ to: 'standing' });
});

it('fetches the cup step by step, each only after the one before, and sets it down again', () => {
  const held: Record<string, string | null> = { left: null, right: null };
  let state: ReturnType<StageObjects['state']> = 'idle';
  const begin = (): null => { state = 'running'; return null; };
  const hands = {
    able: ['left', 'right'] as const, pickUp: vi.fn<StageObjects['pickUp']>(begin), place: vi.fn<StageObjects['place']>(begin), state: () => state,
    holds: (hand: 'left' | 'right') => held[hand]!, interrupt: vi.fn(), drop: vi.fn(), blocked: () => false,
  };
  const { stage, actions } = setUp(hands);
  const tell = vi.fn();
  const local = new LocalController(actions.scheduler, tell);
  const wait = (): void => { vi.advanceTimersByTime(100); };
  expect(local.choices).toEqual(['Hello', 'Look here', 'Stand', 'Stop', 'Resume']);
  stage.room = new Room(STUDIO);
  expect(local.choices).toEqual(['Hello', 'Look here', 'Sit', 'Stand', 'Pick up cup', 'Set it down', 'Stop', 'Resume']);
  stage.posture = 'seated';
  stage.going = 'going';
  local.enter('pick up cup');
  wait();
  expect(stage.go.mock.calls).toEqual([[{ to: 'standing' }]]);
  stage.posture = 'standing';
  stage.going = 'there';
  vi.advanceTimersByTime(17);
  stage.going = 'going';
  wait();
  expect(stage.go).toHaveBeenLastCalledWith({ to: 'approach', target: 'deskFront' });
  expect(hands.pickUp).not.toHaveBeenCalled();
  // Something is in the way: she takes nothing from afar.
  stage.going = 'blocked';
  wait();
  expect(hands.pickUp).not.toHaveBeenCalled();
  expect(tell.mock.calls).toEqual([['Walking there did not work: something is in the way.']]);
  stage.going = 'there';
  local.enter('Pick up cup');
  wait();
  expect(hands.pickUp).toHaveBeenCalledExactlyOnceWith('right', 'cupGrip');
  held.right = 'cup';
  state = 'succeeded';
  wait();
  local.enter('Pick up cup');
  expect(tell).toHaveBeenLastCalledWith('One hand holds something already.');
  local.enter('Set it down');
  wait();
  expect(hands.place).toHaveBeenCalledExactlyOnceWith('right', 'deskPad');
  held.right = null;
  state = 'succeeded';
  wait();
  local.enter('Set it down');
  expect(tell).toHaveBeenLastCalledWith('There is nothing to put down.');
  expect(tell).toHaveBeenCalledTimes(3);
});

it('keeps her request for the cup until she stands, and drops it when she does not get there', () => {
  const pickUp = vi.fn<StageObjects['pickUp']>(() => null);
  const { stage, actions } = setUp({ able: ['right'], pickUp, holds: () => null, state: () => 'running', interrupt: vi.fn(), drop: vi.fn(), blocked: () => false } as unknown as StageObjects);
  const tell = vi.fn();
  const local = new LocalController(actions.scheduler, tell);
  const wait = (): void => { vi.advanceTimersByTime(100); };
  stage.room = new Room(STUDIO);
  const getUp = (): void => { stage.posture = 'changing'; stage.going = 'going'; local.enter('Stand'); wait(); local.enter('Pick up cup'); wait(); };
  getUp();
  expect(stage.go.mock.calls).toEqual([[{ to: 'standing' }]]);
  stage.posture = 'standing';
  stage.going = 'there';
  wait();
  expect(stage.go).toHaveBeenLastCalledWith({ to: 'approach', target: 'deskFront' });
  expect(pickUp).toHaveBeenCalledExactlyOnceWith('right', 'cupGrip');
  expect(tell).not.toHaveBeenCalled();
  // In one go, before anything of it has happened.
  actions.scheduler.stop();
  actions.scheduler.resume();
  wait();
  pickUp.mockClear();
  stage.posture = 'changing';
  local.enter('Stand');
  local.enter('Stand');
  local.enter('Pick up cup');
  stage.posture = 'standing';
  wait();
  expect(pickUp).toHaveBeenCalledOnce();
  expect(tell.mock.calls.flat()).toEqual(['Standing up did not work: something else is still going on there.']);
  for (const [end, says] of [
    [() => { local.enter('Stop'); wait(); local.enter('Resume'); }, []],
    [() => { stage.going = 'blocked'; }, ['Standing up did not work: something is in the way.']],
    [() => { actions.scheduler.suspend(true); }, ['Getting up did not work, so the cup stays where it is.']],
  ] as const) {
    actions.scheduler.stop();
    actions.scheduler.resume();
    wait();
    stage.go.mockClear();
    tell.mockClear();
    getUp();
    end();
    wait();
    stage.going = 'there';
    wait();
    expect(stage.go.mock.calls).toEqual([[{ to: 'standing' }]]);
    expect(tell.mock.calls.flat()).toEqual(says);
  }
});

it('leaves what is pinned to the person: actions that need it are busy, and the others play around it', () => {
  const arms = { hands: () => ['left', 'right'] as const, play: vi.fn(() => true), state: () => 'playing' as const, drop: vi.fn() } satisfies OneArmGestures;
  const { stage, held, actions, results, session } = setUp({ able: ['left', 'right'], holds: () => null, drop: vi.fn(), blocked: () => false } as unknown as StageObjects);
  Object.assign(stage, { arms, room: new Room(STUDIO) });
  const pin = { owner: null, pinned: true, missing: 0, actual: { p: [0, 1, 0], q: [0, 0, 0, 1] } } as const;
  session.submit({ ...reach, id: 'before', hand: 'right' });
  vi.advanceTimersByTime(50);
  held.splice(0, held.length, { ...pin, effector: 'rightHand', frame: 'root' });
  vi.advanceTimersByTime(50);
  results.length = 0;
  session.submit({ ...reach, id: 'pinned', hand: 'right' });
  session.submit({ id: 'take', action: 'pickUp', hand: 'right', target: 'cupGrip' });
  session.submit({ id: 'both', action: 'gesture', name: 'wave', hand: 'both' });
  session.submit({ id: 'same', action: 'gesture', name: 'wave', hand: 'right' });
  session.submit({ id: 'other', action: 'gesture', name: 'wave', hand: 'left' });
  vi.advanceTimersByTime(50);
  expect(results).toEqual(['pinned rejected busy', 'take rejected busy', 'both rejected busy', 'same rejected busy', 'other accepted', 'other running']);
  session.cancel('other');
  arms.play.mockClear();
  new LocalController(actions.scheduler, vi.fn()).enter('Hello');
  vi.advanceTimersByTime(50);
  expect(arms.play).toHaveBeenCalledExactlyOnceWith('wave', 'left');
  results.length = 0;
  held.splice(0, held.length, { ...pin, effector: 'leftFoot', frame: 'world' });
  vi.advanceTimersByTime(50);
  session.submit({ id: 'go', action: 'moveTo', target: 'deskFront' });
  session.submit({ ...reach, id: 'free', hand: 'right' });
  held.length = 0;
  vi.advanceTimersByTime(50);
  session.submit({ id: 'again', action: 'moveTo', target: 'deskFront' });
  vi.advanceTimersByTime(50);
  expect(results.slice(0, 3)).toEqual(['go rejected busy', 'free accepted', 'free running']);
  expect(results).toContain('again accepted');
});

it('says that furniture is in the way of a hand, and not that it is too far away', () => {
  const hands = { able: [], blocked: () => true, holds: () => null } as unknown as StageObjects;
  const { stage, held, results, session } = setUp(hands);
  session.submit(reach);
  vi.advanceTimersByTime(50);
  held[0]!.missing = 0.1;
  vi.advanceTimersByTime(50);
  stage.steps = 30;
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('r failed blocked');
});

it('is heard from the press of a button on, with the line to read, and is silent and alone when it is over', async () => {
  const closed = vi.fn();
  vi.stubGlobal('AudioContext', class {
    state = 'running'; currentTime = 0; resume = () => Promise.resolve(); close = () => { closed(); return Promise.resolve(); };
    getOutputTimestamp = () => ({});
  });
  vi.stubGlobal('GainNode', class { connect() {} disconnect() {} gain = { setValueAtTime() {}, linearRampToValueAtTime() {} }; });
  const { stage, actions, results, session, caption } = setUp();
  const line = { action: 'say', text: 'Hi', mode: 'sound' };
  session.submit({ id: 'quiet', ...line });
  await Promise.all([actions.unmute(), actions.unmute()]);
  expect(closed).toHaveBeenCalledTimes(1);
  expect(stage.setSpeech).toHaveBeenLastCalledWith(actions.speech!.loudness);
  session.submit({ id: 'loud', ...line });
  vi.advanceTimersByTime(50);
  expect(caption.mock.calls).toEqual([['Hi']]);
  actions.mute();
  vi.advanceTimersByTime(50);
  expect(caption).toHaveBeenLastCalledWith(null);
  expect(stage.setSpeech).toHaveBeenLastCalledWith(null);
  expect(results).toEqual(['quiet rejected audioUnavailable', 'loud accepted', 'loud failed audioUnavailable']);
  await actions.unmute();
  const disconnect = vi.spyOn(actions.link, 'disconnect');
  actions.dispose();
  expect([closed.mock.calls.length, disconnect.mock.calls.length, actions.speech]).toEqual([3, 1, null]);
  vi.unstubAllGlobals();
});

it('ends everything while the stage is paused, and goes on by itself unless the person has stopped it', () => {
  const sound = { start: vi.fn(), state: () => ({ phase: 'playing', sample: 0 }) as const, stop: vi.fn() };
  const { stage, actions, results, session, caption } = setUp(null, sound);
  const pause = (paused: boolean): void => { stage.abilities = { ...stage.abilities!, paused }; vi.advanceTimersByTime(50); };
  session.submit({ id: 'line', action: 'say', text: 'Hi', mode: 'sound' });
  session.submit(reach);
  vi.advanceTimersByTime(50);
  pause(true);
  expect(results.slice(-2)).toEqual(['line cancelled localStop', 'r cancelled localStop']);
  expect(sound.stop).toHaveBeenCalledTimes(1);
  expect(caption).toHaveBeenLastCalledWith(null);
  expect(session.state().stopped).toBe(true);
  session.submit({ ...reach, id: 'during' });
  pause(false);
  session.submit({ ...reach, id: 'after' });
  vi.advanceTimersByTime(50);
  expect(results.slice(6)).toEqual(['during rejected localStop', 'after accepted', 'after running']);
  actions.scheduler.stop();
  pause(true);
  pause(false);
  session.submit({ ...reach, id: 'stopped' });
  vi.advanceTimersByTime(50);
  expect(results.at(-1)).toBe('stopped rejected localStop');
});

it('is silent at once when the stage rests between two steps', () => {
  const sound = { start: vi.fn(), state: () => ({ phase: 'playing', sample: 0 }) as const, stop: vi.fn() };
  const { stage, actions } = setUp();
  const beat = new Beat();
  const leading = new StageActions({ ...stage, beat } as unknown as EmbodimentStage, { caption: vi.fn(), sound });
  leading.connect(() => undefined).submit({ id: 'line', action: 'say', text: 'Hi', mode: 'sound' });
  vi.advanceTimersByTime(50);
  beat.pulse(performance.now());
  sound.stop.mockClear();
  Object.assign(stage.abilities!, { paused: true });
  beat.pulse(performance.now());
  expect(sound.stop).toHaveBeenCalledTimes(1);
  leading.dispose();
  actions.dispose();
});

it('offers a controller only the sound that somebody plays for it', () => {
  const whole = { start: vi.fn(), state: () => ({ phase: 'waiting' }) as const, stop: vi.fn() };
  const receive = vi.fn(() => true);
  for (const [sound, modes, answer] of [[whole, ['caption'], ['line rejected audioUnavailable', 'invalid']], [{ ...whole, receive }, ['caption', 'sound'], ['line accepted']]] as const) {
    const sent: { session: string; kind: string; body: Record<string, unknown> }[] = [];
    const socket = Object.assign(new EventTarget(), { bufferedAmount: 0, send: (text: string) => { sent.push(JSON.parse(text) as typeof sent[number]); }, close: vi.fn() });
    vi.stubGlobal('WebSocket', class { constructor() { return socket; } });
    const { actions, session } = setUp(null, sound);
    expect(actions.link.connect({ address: 'ws://127.0.0.1:18457/', token: 'example', allows: { commands: true, text: false, contact: false } })).toBeNull();
    socket.dispatchEvent(new Event('open'));
    let seq = 0;
    const say = (kind: string, body: object): void => {
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ v: 1, session: sent[0]!.session, seq: seq += 1, kind, body }) }));
      vi.advanceTimersByTime(50);
    };
    say('welcome', {});
    expect(sent.find(({ kind }) => kind === 'ready')!.body.capabilities).toMatchObject({ say: modes });
    say('command', { id: 'line', action: 'say', text: 'Hi', mode: 'sound' });
    say('audio', { id: 'line', offset: 0, pcm: 'AAA=', final: false, cues: [] });
    expect(sent.slice(2).map(({ body: { id, status, reason } }) => [id, status, reason].filter(Boolean).join(' '))).toEqual(answer);
    // The page itself may always play its own.
    session.submit({ id: 'own', action: 'say', text: 'Hi', mode: 'sound' });
    expect(actions.scheduler.abilities.say).toEqual(['caption', 'sound']);
    actions.dispose();
  }
  expect(receive).toHaveBeenCalledOnce();
  expect(whole.start).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});
