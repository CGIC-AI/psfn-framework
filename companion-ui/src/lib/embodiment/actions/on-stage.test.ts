import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EmbodimentStage } from '../stage.js';
import type { Held } from '../reach/posing.js';
import { StageActions } from './on-stage.js';

/** A stage that remembers what it was asked for, and holds what it is told to hold. */
function setUp() {
  const held: { -readonly [Key in keyof Held]: Held[Key] }[] = [];
  const stage = {
    abilities: { gestures: ['wave'], poses: true } as EmbodimentStage['abilities'], gesture: 'none' as EmbodimentStage['gesture'], steps: 0, held,
    act: vi.fn<EmbodimentStage['act']>(() => true), dropGesture: vi.fn(), setMouth: vi.fn(),
    reach: vi.fn<EmbodimentStage['reach']>((effector, target, { owner = '' } = {}) => {
      if (held.some(one => one.effector === effector && one.owner !== owner)) return false;
      held.splice(0, held.length, ...held.filter(one => one.effector !== effector));
      if (target) held.push({ effector, owner, pinned: false, missing: 0.5 });
      return true;
    }),
  };
  const step = vi.fn();
  const actions = new StageActions(stage as unknown as EmbodimentStage, {
    caption: vi.fn(), step, anchors: () => [{ id: 'cup', kind: 'object', at: { x: 0.2, y: 1, z: 0.3 } }],
  });
  const results: string[] = [];
  const session = actions.connect((result) => { results.push(`${result.id} ${result.status}${'reason' in result ? ` ${result.reason}` : ''}`); });
  return { stage, held, step, actions, results, session };
}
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

it('goes on in a hidden page, and after a long sleep only as far as everything needs to be over', () => {
  const { step } = setUp();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  vi.advanceTimersByTime(1000);
  expect(step.mock.calls.length).toBeGreaterThanOrEqual(58);
  step.mockClear();
  vi.setSystemTime(0);
  vi.spyOn(performance, 'now').mockReturnValue(1e9);
  vi.advanceTimersToNextTimer();
  expect(step.mock.calls.length).toBeLessThanOrEqual(4200);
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
