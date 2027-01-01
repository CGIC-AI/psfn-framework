// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Autosave, type SaveState } from './autosave.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** Each save takes as long as the test wants: `end` finishes the one under way. */
function begin() {
  const states: SaveState[] = [];
  const ends: ((right: boolean) => void)[] = [];
  const save = vi.fn(() => new Promise<boolean>((resolve) => { ends.push(resolve); }));
  const autosave = new Autosave(save, (state) => { states.push(state); });
  return { autosave, save, states, end: async (right = true) => { ends.shift()!(right); await vi.advanceTimersByTimeAsync(0); } };
}
const pass = (milliseconds: number): Promise<unknown> => vi.advanceTimersByTimeAsync(milliseconds);

it('saves two seconds after the last change, and then rests', async () => {
  const { autosave, save, states, end } = begin();
  autosave.touch();
  await pass(1500);
  autosave.touch();
  await pass(1999);
  expect(save).not.toHaveBeenCalled();
  await pass(1);
  expect(save).toHaveBeenCalledOnce();
  await end();
  await pass(100_000);
  expect(save).toHaveBeenCalledOnce();
  expect(states).toEqual(['dirty', 'saving', 'saved']);
});

it('saves every half minute while changes do not end', async () => {
  const { autosave, save, end } = begin();
  for (let second = 0; second < 65; second += 1) {
    autosave.touch();
    await pass(1000);
    if (save.mock.results.length && autosave.state === 'saving') await end();
  }
  expect(save).toHaveBeenCalledTimes(2);
});

it('saves again what changed while it was saving', async () => {
  const { autosave, save, states, end } = begin();
  autosave.touch();
  await pass(2000);
  autosave.touch();
  await end();
  expect(states.at(-1)).toBe('dirty');
  await pass(2000);
  expect(save).toHaveBeenCalledTimes(2);
  await end();
  expect(states).toEqual(['dirty', 'saving', 'dirty', 'saving', 'saved']);
});

it('says when it has failed, does not hurry, and tries again', async () => {
  const { autosave, save, states, end } = begin();
  autosave.touch();
  await pass(2000);
  await end(false);
  expect(autosave.state).toBe('failed');
  await pass(29_999);
  expect(save).toHaveBeenCalledOnce();
  await pass(1);
  expect(save).toHaveBeenCalledTimes(2);
  await end();
  expect(states).toEqual(['dirty', 'saving', 'failed', 'saving', 'saved']);
});
it('takes an error for a failure', async () => {
  const autosave = new Autosave(() => Promise.reject(new Error('gone')));
  autosave.touch();
  expect(await autosave.flush()).toBe(false);
  expect(autosave.state).toBe('failed');
});

it('saves at once when asked, with what changed during a save under way', async () => {
  const { autosave, save, end } = begin();
  autosave.touch();
  const first = autosave.flush();
  expect(save).toHaveBeenCalledOnce();
  autosave.touch();
  const second = autosave.flush();
  await end();
  expect(save).toHaveBeenCalledTimes(2);
  await end();
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(await autosave.flush()).toBe(true);
  expect(save).toHaveBeenCalledTimes(2);
});

it('saves when the page is hidden, and not when nothing has changed', () => {
  const { autosave, save } = begin();
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible', defaultView: new EventTarget() });
  const end = autosave.watch(page as unknown as Document);
  const turn = (state: DocumentVisibilityState): void => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); };
  turn('hidden');
  expect(save).not.toHaveBeenCalled();
  turn('visible');
  autosave.touch();
  turn('visible');
  expect(save).not.toHaveBeenCalled();
  turn('hidden');
  expect(save).toHaveBeenCalledOnce();
  end();
});

it('leaves everything alone once it is closed', async () => {
  const { autosave, save } = begin();
  autosave.touch();
  autosave.close();
  autosave.touch();
  await pass(100_000);
  expect(save).not.toHaveBeenCalled();
});
