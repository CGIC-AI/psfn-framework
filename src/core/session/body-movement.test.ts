import { describe, expect, it } from 'vitest';
import { embodyEntry } from '../../test-support/embody-entry.js';
import { bodyMovementLine, newestWithBodyMovements } from './body-movement.js';
import type { SessionEntry } from './types.js';

const at = (id: number): Pick<SessionEntry, 'id' | 'channelId' | 'timestamp'> => ({ id, channelId: 'api:test', timestamp: id });
const said = (id: number): SessionEntry => ({ ...at(id), role: id % 2 === 1 ? 'user' : 'assistant', content: `line ${id}` });
const wave = (id: number): SessionEntry => embodyEntry(at(id), 'You show joy at 0.7, gesture wave, for 4 seconds.');

describe('her movements for readers of what was said', () => {
  it('reads a movement she made, and nothing else', () => {
    expect(bodyMovementLine(wave(2))).toBe('[body movement] joy at 0.7, gesture wave, for 4 seconds.');

    expect(bodyMovementLine(embodyEntry(at(2), 'You have moved a lot just now.', true))).toBeNull();
    expect(bodyMovementLine(said(1))).toBeNull();
    // What other tools left is none of its business, readable or not.
    expect(bodyMovementLine({ role: 'tool', authorName: 'search', metadata: '{"toolObservation":{"schemaVersion":99}}' })).toBeNull();
  });

  it('lets movements come along without taking the place of a message', () => {
    const entries = [said(1), wave(2), said(3), wave(4), wave(5), said(6), wave(7)];
    const ids = (limit: number): number[] => newestWithBodyMovements(entries, limit).map(entry => entry.id);

    expect(ids(1)).toEqual([4, 5, 6, 7]);
    expect(ids(2)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(ids(3)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(newestWithBodyMovements([], 3)).toEqual([]);
  });
});
