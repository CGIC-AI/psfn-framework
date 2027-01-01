import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Beat, isDue } from './beat.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const hide = (hidden: boolean): void => { vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden); document.dispatchEvent(new Event('visibilitychange')); };
/** What a second costs: pictures that were asked for, and how often this one was called. */
function second(member: ReturnType<typeof vi.fn>, ask: { mock: { calls: unknown[] } }): readonly [asked: number, called: number] {
  const [asked, called] = [ask.mock.calls.length, member.mock.calls.length];
  vi.advanceTimersByTime(1000);
  return [ask.mock.calls.length - asked, member.mock.calls.length - called];
}

it('asks for each picture once however many are in it, and again after every interruption', () => {
  const ask = vi.spyOn(globalThis, 'requestAnimationFrame');
  const beat = new Beat();
  const [first, other] = [vi.fn(), vi.fn()];
  const leaves = [beat.join(first), beat.join(other)];
  const usual = second(first, ask);
  expect(usual[0]).toBeGreaterThan(55);
  expect(usual[1]).toBe(usual[0]);
  expect(other.mock.calls.length).toBe(first.mock.calls.length);
  for (let cycle = 0; cycle < 3; cycle += 1) {
    hide(true);
    expect(second(first, ask)).toEqual([0, 4]);
    hide(false);
    const again = second(first, ask);
    expect(Math.abs(again[0] - usual[0])).toBeLessThanOrEqual(2);
    expect(Math.abs(again[1] - usual[1])).toBeLessThanOrEqual(2);
  }
  for (const leave of leaves) { leave(); leave(); }
  expect(second(first, ask)).toEqual([0, 0]);
  hide(true);
  expect(second(first, ask)).toEqual([0, 0]);
});

it('lets a headset lead, and goes on slowly where that falls silent', () => {
  const ask = vi.spyOn(globalThis, 'requestAnimationFrame');
  const beat = new Beat();
  const member = vi.fn();
  beat.join(member);
  beat.follows = true;
  ask.mockClear();
  expect(second(member, ask)).toEqual([0, 4]);
  beat.pulse(5);
  expect(member).toHaveBeenLastCalledWith(5);
  beat.follows = false;
  expect(second(member, ask)[0]).toBeGreaterThan(55);
});

it('keeps calling the others when one of them fails', () => {
  const report = vi.fn();
  vi.stubGlobal('reportError', report);
  const beat = new Beat();
  const member = vi.fn();
  beat.join(() => { throw new Error('mine'); });
  beat.join(member);
  beat.pulse(1);
  expect(member).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});

it.each([[60, 60, 60], [90, 60, 90], [120, 60, 60], [144, 60, 72], [60, 30, 30], [90, 30, 30], [120, 30, 30], [144, Infinity, 144]])('draws on a screen of %i Hz that shall show %f: %i', (screen, rate, drawn) => {
  let [last, count] = [0, 0];
  for (let moment = 1; moment <= screen; moment += 1) {
    const now = moment * 1000 / screen;
    if (!isDue(now - last, 1000 / screen, rate)) continue;
    last = now;
    count += 1;
  }
  expect(Math.abs(count - drawn)).toBeLessThanOrEqual(1);
});
