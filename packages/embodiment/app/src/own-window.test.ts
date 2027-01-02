import { expect, it } from 'vitest';
import { closing } from './own-window.js';
import type { SaveStatus } from './project.js';

function world(after: readonly SaveStatus[]) {
  let saves = 0;
  return {
    status: 'dirty' as SaveStatus,
    get saves() { return saves; },
    async saveNow() { this.status = after[Math.min(saves, after.length - 1)]!; saves += 1; },
  };
}

it('saves what is new before the window closes, also what changes meanwhile', async () => {
  const open = world(['dirty', 'saved']);
  expect(await closing(() => open)()).toBe(true);
  expect(open.saves).toBe(2);
});

it('keeps the window open once when something cannot be saved, and then lets the person go', async () => {
  const open = world(['failed']);
  const mayClose = closing(() => open);
  expect(await mayClose()).toBe(false);
  expect(await mayClose()).toBe(true);
  expect(open.saves).toBe(2);
});

it('has nothing to wait for without a world, or with one that another window saves', async () => {
  expect(await closing(() => null)()).toBe(true);
  const other = { ...world(['failed']), status: 'readOnly' as const };
  expect(await closing(() => other)()).toBe(true);
});
