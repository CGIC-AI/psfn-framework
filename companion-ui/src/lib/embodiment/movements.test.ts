import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EmbodimentActionPayload } from '../../../../src/shared/contracts/embodiment-action.js';
import { leftOf } from './movements.js';

const NOW = Date.parse('2026-01-01T00:10:00.000Z');
const action: EmbodimentActionPayload = {
  id: 'one', provenance: 'chosen', expression: 'joy', intensity: 1, motion: 'dance', holdMs: 30_000, keepMs: 600_000,
  timestamp: '2026-01-01T00:00:00.000Z',
};
/** The movement as a stage gets it that is ready so many seconds after it has arrived. */
const after = (seconds: number, fields: Partial<EmbodimentActionPayload> = {}) =>
  leftOf([{ action: { ...action, ...fields }, arrived: NOW - seconds * 1000 }]);

beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });

it('hands over a movement with the time that is left of it', () => {
  expect(after(0)).toEqual([action]);
  expect(after(60)).toEqual([{ ...action, keepMs: 540_000 }]);
  expect(after(590)).toEqual([{ ...action, keepMs: undefined, holdMs: 10_000 }]);
  expect(after(2, { keepMs: undefined, holdMs: 6000 })).toEqual([{ ...action, keepMs: undefined, holdMs: 4000 }]);
});

it('gives a movement no more than its own time when the clock was set back', () => {
  expect(after(-3600)).toEqual([action]);
});

it('leaves out what she chose once its time is over', () => {
  expect(after(600)).toEqual([]);
  expect(after(6, { keepMs: undefined, holdMs: 6000 })).toEqual([]);
});

it('keeps how she feels, but not the pose she took on with it', () => {
  const feeling = { provenance: 'automatic', motion: undefined, pose: 'mood', keepMs: undefined, holdMs: 6000 } as const;
  expect(after(2, feeling)).toEqual([{ ...action, ...feeling, holdMs: 4000 }]);
  expect(after(300, feeling)).toEqual([{ ...action, ...feeling, pose: undefined, holdMs: 500 }]);
});
